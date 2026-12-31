# esper-status-server

A small, standalone REST server that reports the status of **ESPER camera
trigger boxes** and — only when you explicitly ask for it — can send commands
to them. It is part of the PARSEC mono-repo and depends solely on
[`esper-photo-control`](../esper-photo-control).

It is intentionally lightweight (plain Node `http`, no Express or socket.io)
and **complements** the trigger routes built into `parsec-camera-server` rather
than replacing them. Use it when you want a focused view of the trigger boxes
on a machine, especially while testing changes to `esper-photo-control`.

## Why the control switch exists

Trigger boxes physically fire camera shutters and relays. To make sure a
monitoring request can never actuate hardware by accident, all *control*
endpoints are **disabled unless the server is launched with
`--enable-control`**. Read-only endpoints always work.

## Running it

```bash
npm install

# Read-only monitoring (safe):
npm start

# Enable focus/shutter control:
npm run start:control        # or: node src/statusServer.js --enable-control

# Try it with no hardware attached (simulated boxes):
npm run start:mock           # mock mode + control enabled
```

### Command-line options

| Option | Default | Meaning |
| --- | --- | --- |
| `--enable-control` | off | Activate the focus/shutter control endpoints. |
| `--mock` | off | Run against simulated trigger boxes (no hardware needed). |
| `--port <n>` | `8791` | HTTP port to listen on. |
| `--host <addr>` | `0.0.0.0` | Address to bind. |
| `--timeout <ms>` | `10000` | Per-box operation timeout. |
| `-h`, `--help` | | Show usage. |

The server speaks plain **HTTP** and is meant for a trusted local network.

## Endpoints

### Read-only (always available)

| Method & path | Description |
| --- | --- |
| `GET /` | Service info, version, and whether control is enabled. |
| `GET /status` | Scan every detected trigger box; report which are reachable, with mode, box ID, and firmware. |
| `GET /boxes` | List candidate serial ports (FTDI devices) without connecting. |
| `GET /boxes/:port/info` | Full read-out of one box: name, ID, firmware, bulb time, delays, focus/shutter arrays, free memory, mode, link state, etc. |

### Control (require `--enable-control`)

| Method & path | Description |
| --- | --- |
| `POST /boxes/:port/focus/start` | **Half-release** — engage focus/autofocus hold. Optional `?wait=<ms>`. |
| `POST /boxes/:port/focus/stop` | Release the focus hold. |
| `POST /boxes/:port/shutter/release` | **Full-release** — fire a single shutter pulse (capture an image). |
| `POST /boxes/:port/capture` | Full autofocus-and-shoot sequence: enable link → hold focus → release shutter → release focus. Optional `?focuswait=<ms>` (default 1000). |

> **Note on `:port`:** the port value must be URI-encoded. On Linux a path like
> `/dev/ttyUSB0` becomes `%2Fdev%2FttyUSB0`; on Windows `COM3` needs no change.

### Example

```bash
# What boxes are present?
curl http://localhost:8791/status

# Read one box in detail (encoded Linux port):
curl http://localhost:8791/boxes/%2Fdev%2FttyUSB0/info

# Capture an image (server must be running with --enable-control):
curl -X POST http://localhost:8791/boxes/%2Fdev%2FttyUSB0/capture
```

## Design notes

- **One connection per request.** Each endpoint opens the serial connection,
  does its work, and closes it. Simpler and more robust than holding ports open.
- **Per-box serialization.** Requests targeting the same box are queued so two
  commands never collide on a single serial line. Different boxes run in
  parallel.
- **Timeouts everywhere.** Every wait is bounded (`--timeout`), so an
  unresponsive box produces a clean `504` instead of a hung request.
- **Crash-resistant by design.** The `esper-photo-control` library can surface a
  non-responsive or invalid box as an *unhandled promise rejection*. This server
  installs a global guard that logs those and keeps running, so one bad port
  never takes the service down. (A cleaner fix inside the library itself is a
  possible follow-up.)

## Testing

```bash
npm test
```

The test suite runs entirely against the simulated trigger box
(`src/mockTriggerBox.js`), so **no hardware is required**. It covers routing,
the control gate, status scanning, the full info read-out, the capture command
sequence, and timeout handling.