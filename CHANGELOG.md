# Changelog

## 1.2.2

- Separate the two rooms in the ISAAC Attraction cues example so each set of three wires is easier to follow. Only node positions changed.

## 1.2.1

- Add optional Monitoring and Attraction cues examples for ISAAC users with Advatek PixLite Mk3.

## 1.2.0

- Add an optional persistent WebSocket connection for SHOWTime commands, reads and monitoring.
- Allow one command to wait up to 100 ms for monitoring to finish on the same WebSocket.
- Keep on-demand HTTPS as the default for existing flows.

## 1.1.2

- Add support for Node-RED 4.x.

## 1.1.1

- List each Node-RED node and its purpose in the README.

## 1.1.0

- Add shared PixLite statistics, selected readings and health monitoring with API v1.10 support.
- Add scene and playlist transfers with progress, upload verification and device-populated choices.
- Update device discovery for firmware 4.0.0 and add Node.js 22 support.

## 1.0.0

- First stable release of PixLite Mk3 SHOWTime control and device discovery.
- Include four example flows with blank controller connections and verified Advatek HTTPS defaults.

## 0.1.0-beta.14 through 0.1.0-beta.16

- Improve README paragraph spacing and list the development environment.
- Update npm publication metadata.

## 0.1.0-beta.13

- First public beta with scene and playlist playback, playback controls, output modes, status and media reads, and device discovery.
- Recognise PixLite Mk3 family model names, including the T16X-S Mk3.
