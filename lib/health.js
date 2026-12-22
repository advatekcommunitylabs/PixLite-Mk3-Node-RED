"use strict";

const { PixLiteError, record, integer } = require("./controls");
const { METRICS } = require("./monitoring");

function describe(reading, health, quality) {
    const label = METRICS[reading.metric]?.label || "Reading";
    const place = reading.controllerName || reading.controllerId || "Controller";
    const scope = reading.universe !== undefined ? `, ${reading.protocol} universe ${reading.universe}`
        : reading.port !== undefined ? `, port ${reading.port}` : reading.index !== undefined ? `, ${reading.scope || "input"} ${reading.index}` : "";
    const value = quality !== "reported" ? "" : reading.metric === "powerState" && reading.value === "OvrCur" ? "overcurrent; output power disabled"
        : String(reading.value) + (reading.unit && !["state", "text", "boolean"].includes(reading.unit) ? " " + reading.unit : "");
    return `${place}${scope}: ${label}. ${quality === "reported" ? health + " (" + value + ")" : "Data " + quality}`;
}

function healthSettings(config) {
    const comparison = config.comparison ?? "above";
    if (!["above", "below", "equals"].includes(comparison)) throw new PixLiteError("invalid_config", "Choose a health comparison");
    const number = (value, label) => {
        if (value === "" || value === null || typeof value === "boolean" || !Number.isFinite(Number(value))) throw new PixLiteError("invalid_config", label + " must be a finite number");
        return Number(value);
    };
    const warning = config.warning === "" || config.warning === undefined ? null : comparison === "equals" ? String(config.warning) : number(config.warning, "Warning threshold");
    const error = comparison === "equals" ? String(config.error ?? "OvrCur") : number(config.error ?? 70, "Error threshold");
    const hysteresis = number(config.hysteresis ?? 0, "Hysteresis");
    if (hysteresis < 0 || warning !== null && comparison !== "equals" &&
        (comparison === "above" ? error < warning : error > warning)) throw new PixLiteError("invalid_config", "Check threshold ordering and nonnegative hysteresis");
    return { comparison, warning, error, hysteresis,
        sustainMs: integer(number(config.sustainMs ?? 0, "Sustain time (ms)"), 0, 3600000, "Sustain time (ms)"),
        staleMs: integer(Number(config.staleMs ?? 30000), 100, 3600000, "Stale timeout (ms)") };
}

class Health {
    constructor(config) { this.config = healthSettings(config); this.health = "unknown"; this.quality = "unavailable"; }

    update(reading, now = Date.now()) {
        if (!record(reading)) throw new PixLiteError("invalid_input", "Supply a PixLite reading with quality metadata");
        const fields = Object.getOwnPropertyDescriptors(reading), copied = {};
        if (Object.keys(fields).length > 256) throw new PixLiteError("invalid_input", "Reading contains too many properties");
        for (const [key, descriptor] of Object.entries(fields)) {
            if (!Object.hasOwn(descriptor, "value")) throw new PixLiteError("invalid_input", "Reading properties must be data values");
            if (key !== "__proto__") Object.defineProperty(copied, key, { value: descriptor.value, enumerable: true, writable: true, configurable: true });
        }
        reading = copied;
        if (!["reported", "unavailable", "unsupported", "paused", "stale"].includes(reading.quality)) throw new PixLiteError("invalid_input", "Supply a PixLite reading with quality metadata");
        for (const key of ["metric", "scope", "unit", "controllerName", "controllerId", "deviceId", "protocol"]) {
            if (reading[key] !== undefined && (typeof reading[key] !== "string" || reading[key].length > 255)) throw new PixLiteError("invalid_input", "Reading identity and units must be bounded text");
        }
        for (const key of ["port", "index", "universe"]) if (reading[key] !== undefined && (!Number.isSafeInteger(reading[key]) || reading[key] < 1 || reading[key] > 65535)) throw new PixLiteError("invalid_input", "Reading indices must be positive bounded integers");
        const c = this.config, value = reading.value;
        if (reading.quality === "reported") {
            if (!["number", "boolean", "string"].includes(typeof value) || typeof value === "number" && !Number.isFinite(value) || typeof value === "string" && value.length > 1024) throw new PixLiteError("invalid_input", "Health comparisons require a finite number, Boolean or bounded text reading");
            if (c.comparison !== "equals" && typeof value !== "number") throw new PixLiteError("invalid_input", "Numeric health comparisons require a numeric reading");
            if (typeof reading.observedAt !== "string" || !Number.isFinite(Date.parse(reading.observedAt)) || Date.parse(reading.observedAt) > now + 1000) throw new PixLiteError("invalid_input", "Reported reading requires a valid observation timestamp");
        }
        const priorQuality = this.quality, priorHealth = this.health;
        const observed = Date.parse(reading.observedAt);
        if (reading.quality === "reported" && Number.isFinite(observed) && this.acceptedAt !== undefined && observed <= this.acceptedAt) {
            return { ...this.last, quality: this.quality, health: this.health, effectiveHealth: this.quality === "reported" ? this.health : "unknown",
                ignored: true, reason: "out_of_order_observation" };
        }
        this.last = reading;
        this.quality = reading.quality;
        if (this.quality === "reported" && (!Number.isFinite(observed) || observed > now + 1000 || now - observed >= this.config.staleMs)) this.quality = "stale";
        let event;
        if (this.quality !== "reported") {
            this.pending = undefined;
            if (priorQuality !== this.quality) event = "data_" + this.quality;
        } else {
            this.acceptedAt = observed;
            const matches = (threshold, level) => {
                if (threshold === null) return false;
                if (c.comparison === "equals") return String(value) === threshold;
                const retained = this.health === level || this.health === "error" && level === "warning";
                return c.comparison === "above" ? retained && c.hysteresis > 0 ? value > threshold - c.hysteresis : value >= threshold
                    : retained && c.hysteresis > 0 ? value < threshold + c.hysteresis : value <= threshold;
            };
            const target = matches(c.error, "error") ? "error" : matches(c.warning, "warning") ? "warning" : "healthy";
            if (target === this.health) this.pending = undefined;
            else if (!this.pending || this.pending.target !== target) this.pending = { target, since: now, observation: observed };
            // A sustained change needs another valid observation, not a timer using an old value.
            if (this.pending && (c.sustainMs === 0 || observed > this.pending.observation && now - this.pending.since >= c.sustainMs)) {
                this.health = target; this.pending = undefined;
            }
            if (this.health !== priorHealth) event = priorHealth === "error" || priorHealth === "warning"
                ? this.health === "healthy" ? "recovered" : "health_changed" : "health_changed";
            else if (priorQuality !== "reported") event = "data_restored";
        }
        return { ...reading, quality: this.quality, health: this.health, effectiveHealth: this.quality === "reported" ? this.health : "unknown",
            conditionCode: String(reading.metric || "reading") + "/" + (this.quality === "reported" ? this.health : this.quality),
            message: describe(reading, this.health, this.quality),
            ...(this.pending ? { pendingHealth: this.pending.target } : {}), ...(event ? { event } : {}) };
    }

    stale(now = Date.now()) {
        if (!this.last || this.quality !== "reported") return null;
        return this.update({ ...this.last, quality: "stale" }, now);
    }
}

module.exports = { Health, healthSettings };
