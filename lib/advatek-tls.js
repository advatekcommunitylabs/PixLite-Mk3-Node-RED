"use strict";

// Verify the Advatek Mk3 certificate profile before exposing the socket to HTTP.
// Profile construction performs no process or network I/O.
const tls = require("node:tls");
const { X509Certificate, randomBytes, constants } = require("node:crypto");
const { execFile } = require("node:child_process");
const { readFileSync } = require("node:fs");
const { mkdtemp, writeFile, rm } = require("node:fs/promises");
const { tmpdir, homedir } = require("node:os");
const path = require("node:path");
const { performance } = require("node:perf_hooks");

const ROOT_SHA256 = "221B86C50A93C056979C28E7822FD30C58C01E48B7A34B5F8C4AB78D58510344";
const ROOT_FILE = require.resolve("./certs/advatek-device-root-ca-1.pem");
const ANY_EKU = "2.5.29.37.0";
const SERVER_EKU = "1.3.6.1.5.5.7.3.1";
const TOTAL_TIMEOUT_MS = 5000;
const PROCESS_TIMEOUT_MS = 1500;
const WINDOWS_SETUP_TIMEOUT_MS = 4000;
const SETUP_CLOSE_TIMEOUT_MS = 3000;
const FAILED_SETUP_CLEANUP_TIMEOUT_MS = 3000;
const profiles = new WeakMap();
// Windows ignores POSIX modes. Validate a private user-profile directory and
// its ancestors to prevent replacement through parent DELETE_CHILD rights.
// Static PowerShell scripts avoid interpolation; direct .NET calls avoid module
// autoload. Recheck owner, group and DACL on each connection.
const PRIVATE_DIRECTORY_COMMON = [
    "$ErrorActionPreference = 'Stop'",
    "$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User",
    "$acl = [System.Security.AccessControl.DirectorySecurity]::new()",
    "$acl.SetOwner($sid)",
    "$acl.SetAccessRuleProtection($true, $false)",
    "$rule = [System.Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')",
    "$acl.AddAccessRule($rule)",
    "$system = [System.Security.Principal.SecurityIdentifier]::new('S-1-5-18')",
    "$systemRule = [System.Security.AccessControl.FileSystemAccessRule]::new($system, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')",
    "$acl.AddAccessRule($systemRule)",
    "function Assert-RealDirectory([string]$target) { if (![System.IO.Directory]::Exists($target) -or ([System.IO.File]::GetAttributes($target) -band [System.IO.FileAttributes]::ReparsePoint)) { throw 'PrivateDirectory' } }",
    // A null DACL grants unrestricted access, unlike an empty deny-all DACL.
    // Inspect raw ACEs because GetAccessRules can omit unsupported ACE types.
    "function Assert-InspectableAcl($security) { $binary = $security.GetSecurityDescriptorBinaryForm(); $raw = [System.Security.AccessControl.RawSecurityDescriptor]::new($binary, 0); if ($null -eq $raw.DiscretionaryAcl -or !$security.AreAccessRulesCanonical) { throw 'PrivateAcl' }; foreach ($ace in $raw.DiscretionaryAcl) { if ($ace -isnot [System.Security.AccessControl.CommonAce] -or $ace.IsCallback -or ($ace.AceType -ne [System.Security.AccessControl.AceType]::AccessAllowed -and $ace.AceType -ne [System.Security.AccessControl.AceType]::AccessDenied)) { throw 'PrivateAcl' } } }",
    "function Assert-PrivateDirectory([string]$target) { Assert-RealDirectory $target; $actual = [System.IO.Directory]::GetAccessControl($target, ([System.Security.AccessControl.AccessControlSections]::Access -bor [System.Security.AccessControl.AccessControlSections]::Owner -bor [System.Security.AccessControl.AccessControlSections]::Group)); Assert-InspectableAcl $actual; if (!$actual.AreAccessRulesProtected -or $actual.GetOwner([System.Security.Principal.SecurityIdentifier]) -ne $sid) { throw 'PrivateDirectory' }; $hasOwner = $false; $hasSystem = $false; foreach ($entry in $actual.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) { if ($entry.IsInherited -or $entry.AccessControlType -ne 'Allow' -or $entry.FileSystemRights -ne 'FullControl' -or $entry.InheritanceFlags -ne 'ContainerInherit,ObjectInherit' -or $entry.PropagationFlags -ne 'None' -or ($entry.IdentityReference -ne $sid -and $entry.IdentityReference -ne $system)) { throw 'PrivateDirectory' }; if ($entry.IdentityReference -eq $sid) { $hasOwner = $true }; if ($entry.IdentityReference -eq $system) { $hasSystem = $true } }; if (!$hasOwner -or !$hasSystem) { throw 'PrivateDirectory' } }"
].join("; ");
const PRIVATE_BASE_CREATION_SCRIPT = "if (![System.IO.Directory]::Exists($basePath)) { [System.IO.Directory]::CreateDirectory($basePath, $acl) | Out-Null }";
const PRIVATE_BASE_SCRIPT = PRIVATE_DIRECTORY_COMMON + "; " + [
    "$homePath = [System.Environment]::GetFolderPath('UserProfile')",
    "$basePath = [System.IO.Path]::GetFullPath($env:PIXLITE_TLS_PRIVATE_BASE)",
    "if ($basePath -ne [System.IO.Path]::Combine($homePath, '.pixlite-mk3-tls')) { throw 'PrivateDirectory' }",
    "$trusted = @($sid.Value, 'S-1-5-18', 'S-1-5-32-544', 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')",
    "$ancestor = [System.IO.DirectoryInfo]::new($homePath)",
    // Ignore InheritOnly ACEs on the current object. Other principals may
    // create distinct subdirectories in an existing ancestor, but cannot have
    // write-data/EA/attributes, DELETE_CHILD, DELETE, DACL/owner or generic write.
    "while ($null -ne $ancestor) { Assert-RealDirectory $ancestor.FullName; $parentAcl = [System.IO.Directory]::GetAccessControl($ancestor.FullName, ([System.Security.AccessControl.AccessControlSections]::Access -bor [System.Security.AccessControl.AccessControlSections]::Owner -bor [System.Security.AccessControl.AccessControlSections]::Group)); Assert-InspectableAcl $parentAcl; if ($trusted -notcontains $parentAcl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value) { throw 'PrivateAncestor' }; foreach ($entry in $parentAcl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) { if ($entry.AccessControlType -ne 'Allow' -or ($entry.PropagationFlags -band [System.Security.AccessControl.PropagationFlags]::InheritOnly)) { continue }; $rights = [long]$entry.FileSystemRights -band 4294967295; if (($trusted -notcontains $entry.IdentityReference.Value) -and ($rights -band 0x500D0152)) { throw 'PrivateAncestor' } }; $ancestor = $ancestor.Parent }",
    // DirectorySecurity applies protected permissions when creating the directory.
    // Validate existing directories without changing their permissions.
    PRIVATE_BASE_CREATION_SCRIPT,
    "Assert-PrivateDirectory $basePath"
].join("; ");
// Failed setup permits only nonrecursive deletion of a validated empty child.
// Never create paths, repair permissions or remove certificate material here.
const FAILED_SETUP_CLEANUP_SCRIPT = PRIVATE_BASE_SCRIPT.replace(PRIVATE_BASE_CREATION_SCRIPT, "Assert-RealDirectory $basePath") + "; " + [
    "$childPath = [System.IO.Path]::GetFullPath($env:PIXLITE_TLS_PRIVATE_DIRECTORY)",
    "if ([System.IO.Path]::GetDirectoryName($childPath) -ne $basePath -or [System.IO.Path]::GetFileName($childPath) -notmatch '^pixlite-mk3-tls-[a-f0-9]{32}$' -or [System.IO.File]::Exists($childPath)) { throw 'PrivateDirectory' }",
    // Exists() also returns false for access errors and dangling reparse targets.
    // Only explicit not-found exceptions establish absence. Every other error
    // preserves the candidate and reports incomplete cleanup to the caller.
    "$missing = $false; try { $attributes = [System.IO.File]::GetAttributes($childPath) } catch [System.IO.FileNotFoundException] { $missing = $true } catch [System.IO.DirectoryNotFoundException] { $missing = $true }; if (!$missing) { if (($attributes -band [System.IO.FileAttributes]::ReparsePoint) -or !($attributes -band [System.IO.FileAttributes]::Directory)) { throw 'PrivateDirectory' }; Assert-PrivateDirectory $childPath; [System.IO.Directory]::Delete($childPath, $false) }"
].join("; ");

async function observeSetupClose(closed) {
    let deadline;
    try {
        return await Promise.race([closed, new Promise(resolve => {
            deadline = setTimeout(() => resolve(false), SETUP_CLOSE_TIMEOUT_MS);
        })]);
    } finally { clearTimeout(deadline); }
}

function cleanupFailedSetup(powershell, base, candidate) {
    return new Promise(resolve => {
        execFile(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand",
            Buffer.from(FAILED_SETUP_CLEANUP_SCRIPT, "utf16le").toString("base64")], {
            shell: false, windowsHide: true, timeout: FAILED_SETUP_CLEANUP_TIMEOUT_MS, maxBuffer: 8192,
            // Cleanup must run independently of an aborted verification request.
            // Pass only SystemRoot and the two workspace paths.
            env: { SystemRoot: process.env.SystemRoot, PIXLITE_TLS_PRIVATE_BASE: base, PIXLITE_TLS_PRIVATE_DIRECTORY: candidate }
        }, error => resolve(!error));
    }).catch(() => false);
}
const PRIVATE_CHILD_SCRIPT = PRIVATE_DIRECTORY_COMMON + "; " + [
    "$basePath = [System.IO.Path]::GetFullPath($env:PIXLITE_TLS_PRIVATE_BASE)",
    "$childPath = [System.IO.Path]::GetFullPath($env:PIXLITE_TLS_PRIVATE_DIRECTORY)",
    "Assert-PrivateDirectory $basePath",
    "if ([System.IO.Path]::GetDirectoryName($childPath) -ne $basePath -or [System.IO.Path]::GetFileName($childPath) -notmatch '^pixlite-mk3-tls-[a-f0-9]{32}$' -or [System.IO.Directory]::Exists($childPath) -or [System.IO.File]::Exists($childPath)) { throw 'PrivateDirectory' }",
    "[System.IO.Directory]::CreateDirectory($childPath, $acl) | Out-Null",
    "Assert-PrivateDirectory $childPath"
].join("; ");

class AdvatekTLSError extends Error {
    constructor(code) { super(code); this.code = code; }
}
const failure = code => new AdvatekTLSError(code);

// X509Certificate.keyUsage reports extended key usage (EKU), not basic key usage.
const issuerPurposeOK = cert => cert.keyUsage === undefined ||
    cert.keyUsage.includes(ANY_EKU) || cert.keyUsage.includes(SERVER_EKU);

async function removeTemporaryDirectory(directory, temporaryBase) {
    const resolved = path.resolve(directory);
    const base = path.resolve(temporaryBase);
    const samePath = (a, b) => process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
    if (!samePath(path.dirname(resolved), base) || samePath(resolved, base) ||
        !/^pixlite-mk3-tls-[a-zA-Z0-9]+$/.test(path.basename(resolved))) throw failure("tls_verifier");
    // Exact absolute target checked above. Never recurse over a computed path
    // without proving it is one immediate, uniquely named verification directory.
    await rm(resolved, { recursive: true, force: true });
}

function createAdvatekProfile(options = {}) {
    try {
        if (!options || typeof options !== "object") throw failure("tls_profile");
        const { expectedMac, opensslPath, ca } = options;
        if (typeof expectedMac !== "string" ||
            !/^(?:[a-f0-9]{12}|(?:[a-f0-9]{2}:){5}[a-f0-9]{2}|(?:[a-f0-9]{2}-){5}[a-f0-9]{2})$/i.test(expectedMac) ||
            typeof opensslPath !== "string" || !path.isAbsolute(opensslPath)) throw failure("tls_profile");
        const value = ca === undefined || ca === "" ? readFileSync(ROOT_FILE) : ca;
        if (!(typeof value === "string" || Buffer.isBuffer(value)) || Buffer.byteLength(value) > 16384) throw failure("tls_profile");
        const pem = value.toString();
        if (!/^\s*-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\s*$/.test(pem)) throw failure("tls_profile");
        const root = new X509Certificate(pem);
        if (root.fingerprint256.replaceAll(":", "") !== ROOT_SHA256 || !root.ca ||
            !issuerPurposeOK(root) || !root.checkIssued(root) || !root.verify(root.publicKey)) throw failure("tls_profile");
        const profile = Object.freeze({});
        profiles.set(profile, { rootPEM: root.toString(), expectedMac: expectedMac.replace(/[:-]/g, "").toLowerCase(), opensslPath });
        return profile;
    } catch { throw failure("tls_profile"); }
}

function peerChain(socket, profile) {
    let peer = socket.getPeerCertificate(true);
    let bytes = 0;
    const chain = [];
    const seen = new Set();
    while (peer?.raw) {
        if (!Buffer.isBuffer(peer.raw) || peer.raw.length > 16384 || (bytes += peer.raw.length) > 49152) throw failure("tls_trust");
        const cert = new X509Certificate(peer.raw);
        if (seen.has(cert.fingerprint256)) {
            // Node closes its issuer graph by pointing a self-issued root at itself.
            if (!cert.checkIssued(cert)) throw failure("tls_trust");
            break;
        }
        seen.add(cert.fingerprint256);
        chain.push(cert);
        if (chain.length > 3) throw failure("tls_trust");
        peer = peer.issuerCertificate;
    }
    const leaf = chain[0];
    // Exact string comparison also rejects extra/duplicate CNs and other DN
    // attributes. No SAN, wildcard, escaped identity or hostname fallback.
    if (!leaf || leaf.ca || leaf.subjectAltName !== undefined ||
        leaf.subject.toLowerCase() !== "cn=" + profile.expectedMac) throw failure("tls_identity");
    if (leaf.keyUsage?.length !== 1 || leaf.keyUsage[0] !== ANY_EKU ||
        chain.slice(1).some(cert => !cert.ca || !issuerPurposeOK(cert))) throw failure("tls_purpose");
    return chain;
}

async function connectVerifiedTLS(options = {}) {
    if (!options || typeof options !== "object") throw failure("tls_profile");
    const { host, port, profile, signal } = options;
    const settings = profile && profiles.get(profile);
    if (!settings || typeof host !== "string" || !/^[a-zA-Z0-9._:-]+$/.test(host) ||
        !Number.isInteger(port) || port < 1 || port > 65535) throw failure("tls_profile");
    if (signal?.aborted) throw failure("cancelled");
    const controller = new AbortController();
    let socket;
    let directory;
    let setupCandidate;
    let setupClosed;
    let setupPowershell;
    let timedOut = false;
    let released = false;
    const deadline = performance.now() + TOTAL_TIMEOUT_MS;
    const temporaryBase = path.resolve(process.platform === "win32" ? path.join(homedir(), ".pixlite-mk3-tls") : tmpdir());
    const abort = () => controller.abort();
    const destroy = () => { if (!released) socket?.destroy(); };
    controller.signal.addEventListener("abort", destroy, { once: true });
    signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, TOTAL_TIMEOUT_MS);
    const check = () => {
        if (performance.now() >= deadline) { timedOut = true; controller.abort(); }
        if (controller.signal.aborted) throw failure(timedOut ? "tls_verifier" : "cancelled");
    };
    const stageFiles = async files => {
        // A failed or cancelled write must settle with its sibling before
        // cleanup can remove their directory. Aborting writes is best effort.
        const results = await Promise.allSettled(files.map(async ([file, data]) =>
            writeFile(file, data, { mode: 0o600, flag: "wx", signal: controller.signal })));
        check();
        if (results.some(result => result.status === "rejected")) throw failure("tls_verifier");
    };
    try {
        check();
        const execute = (executable, args, certificateCheck = false, extraEnvironment = {}, timeout = PROCESS_TIMEOUT_MS, observeChild) => new Promise((resolve, reject) => {
            check();
            const remaining = Math.max(1, Math.ceil(deadline - performance.now()));
            const child = execFile(executable, args, {
                shell: false, windowsHide: true, signal: controller.signal, timeout: Math.min(timeout, remaining), maxBuffer: 8192,
                env: { ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
                    ...(directory ? { OPENSSL_CONF: path.join(directory, "openssl.cnf") } : {}), ...extraEnvironment }
            }, (error, stdout, stderr) => {
                try { check(); } catch (expired) { reject(expired); return; }
                if (error) {
                    const code = !certificateCheck || error.killed || typeof error.code !== "number" ? "tls_verifier" :
                        /error (?:9|10) at \d+ depth lookup/.test(stderr) ? "tls_validity" : "tls_trust";
                    return reject(failure(code));
                }
                resolve(stdout);
            });
            observeChild?.(child);
            check();
        });
        // One process validates the base and child directories for each connection.
        // Recursive cleanup is allowed only after both scripts and the cancellation
        // check succeed.
        if (process.platform === "win32") {
            if (!process.env.SystemRoot || !path.isAbsolute(process.env.SystemRoot)) throw failure("tls_verifier");
            setupPowershell = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
            setupCandidate = path.join(temporaryBase, "pixlite-mk3-tls-" + randomBytes(16).toString("hex"));
            await execute(setupPowershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand",
                Buffer.from(PRIVATE_BASE_SCRIPT + ";" + PRIVATE_CHILD_SCRIPT, "utf16le").toString("base64")], false,
            { PIXLITE_TLS_PRIVATE_BASE: temporaryBase, PIXLITE_TLS_PRIVATE_DIRECTORY: setupCandidate }, WINDOWS_SETUP_TIMEOUT_MS, child => {
                // AbortError may invoke execFile's callback before the process
                // has exited. Cleanup cannot race that still-running script.
                setupClosed = new Promise(resolve => child.once("close", () => resolve(true)));
            });
            check();
            directory = setupCandidate;
            setupCandidate = undefined;
        } else directory = await mkdtemp(path.join(temporaryBase, "pixlite-mk3-tls-"));
        check();
        const rootFile = path.join(directory, "root.pem");
        const leafFile = path.join(directory, "leaf.pem");
        const issuerFile = path.join(directory, "issuer.pem");
        const configFile = path.join(directory, "openssl.cnf");
        await stageFiles([[rootFile, settings.rootPEM], [configFile, ""]]);
        const run = (args, certificateCheck = false) => execute(settings.opensslPath, args, certificateCheck);
        // Check OpenSSL on every connection; an executable can change at the same path.
        // Use an absolute path without a shell or PATH lookup.
        if (!/^OpenSSL 3\.5\.\d+\b/.test(await run(["version"]))) throw failure("tls_verifier");
        check();
        socket = tls.connect({ host, port, rejectUnauthorized: false, minVersion: "TLSv1.2",
            secureOptions: constants.SSL_OP_NO_RENEGOTIATION,
            ALPNProtocols: ["http/1.1"], signal: controller.signal });
        // The channel must retain the peer authenticated by this gate.
        // OpenSSL's context flag applies to the client, unlike Node's
        // disableRenegotiation handshake counter, which is server-side here.
        await new Promise((resolve, reject) => {
            const closed = () => reject(failure("tls_verifier"));
            socket.once("error", () => {
                socket.destroy();
                reject(failure(controller.signal.aborted ?
                    (timedOut ? "tls_verifier" : "cancelled") : "tls_verifier"));
            });
            socket.once("close", closed);
            socket.once("secureConnect", () => { socket.removeListener("close", closed); resolve(); });
        });
        check();
        if (socket.alpnProtocol && socket.alpnProtocol !== "http/1.1") throw failure("tls_verifier");
        const chain = peerChain(socket, settings);
        await stageFiles([[leafFile, chain[0].toString()],
            [issuerFile, chain.slice(1).map(cert => cert.toString()).join("\n")]]);
        // -trusted disables all default CA stores. No partial chain, downloads,
        // ignored critical extensions or time/security bypasses. Explicit policy
        // processing retains policyConstraints/inhibitAnyPolicy semantics.
        await run(["verify", "-purpose", "any", "-x509_strict", "-policy_check", "-auth_level", "2",
            "-verify_depth", "1", "-check_ss_sig", "-trusted", rootFile,
            ...(chain.length > 1 ? ["-untrusted", issuerFile] : []), "-verify_hostname", settings.expectedMac, leafFile], true);
        // The Advatek leaf profile excludes basic key usage and Netscape certificate type.
        // Treat another extension layout as a different profile.
        if ((await run(["x509", "-in", leafFile, "-noout", "-ext", "keyUsage,nsCertType"])).trim() !== "") throw failure("tls_purpose");
        check();
        if (socket.destroyed) throw failure("tls_verifier");
        // Cleanup before handing over the socket, so an abort during cleanup
        // cannot release an already cancelled connection to the HTTP caller.
        await removeTemporaryDirectory(directory, temporaryBase);
        directory = undefined;
        check();
        if (socket.destroyed) throw failure("tls_verifier");
        released = true;
        return socket;
    } catch (error) {
        controller.abort();
        socket?.destroy();
        const safeError = error instanceof AdvatekTLSError ? error : failure("tls_verifier");
        if (setupCandidate && setupClosed) {
            // The five-second deadline bounds socket verification, not failure cleanup.
            // A failed setup may also need bounded process-close and cleanup waits.
            const closed = await observeSetupClose(setupClosed);
            if (!closed || !await cleanupFailedSetup(setupPowershell, temporaryBase, setupCandidate)) {
                // No path or native error escapes. A residual empty candidate
                // may remain when safe cleanup cannot be established.
                safeError.cleanupIncomplete = true;
            }
        }
        throw safeError;
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        controller.signal.removeEventListener("abort", destroy);
        if (directory) await removeTemporaryDirectory(directory, temporaryBase).catch(() => {});
    }
}

module.exports = { createAdvatekProfile, connectVerifiedTLS };
