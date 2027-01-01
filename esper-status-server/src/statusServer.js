// Standalone ESPER trigger-box status & control server.
//
// Reports the state of ESPER camera trigger boxes over a small HTTP/JSON API
// and, when launched with --enable-control, can send half-release (focus) and
// full-release (capture) commands to them. Control endpoints are inert unless
// that switch is present, so day-to-day monitoring can never actuate hardware.
//
// This tool is intentionally lightweight (no Express, no socket.io) and depends
// only on esper-photo-control. It complements — it does not replace — the
// trigger routes built into parsec-camera-server.
//
// Robustness: the esper-photo-control library can surface a non-responsive or
// invalid trigger box as an unhandled promise rejection. We install a global
// guard that logs such rejections and keeps the process alive, and every box
// operation is individually time-bounded by the BoxManager.

import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import BoxManager from './boxManager.js'
import MockTriggerBox from './mockTriggerBox.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
// Repo root: esper-status-server/src -> esper-status-server -> monorepo root.
const REPO_ROOT = path.resolve(__dirname, '..', '..')
// Build-info stamp written by the deploy agent (Option B, stamp-at-deploy).
const BUILD_INFO_FILE = path.join(REPO_ROOT, '.deploy-agent', 'build-info.json')

const SERVER_NAME = 'esper-status-server'
const DEFAULT_PORT = 8791
const DEFAULT_HOST = '0.0.0.0'
const DEFAULT_TIMEOUT_MS = 10000

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function sendJson (res, status, body) {
  const payload = JSON.stringify(body, null, 2)
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store'
  })
  res.end(payload)
}

function sendError (res, status, message, extra = {}) {
  sendJson(res, status, { error: message, ...extra })
}

function parseNumber (value, fallback) {
  if (value === null || value === undefined || value === '') return fallback
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

/**
 * Read this server's version from its own package.json at runtime, so it is
 * never hardcoded-stale again (the old `const VERSION = '0.1.0'` could not
 * distinguish builds). Falls back to 'unknown' if unreadable.
 */
function readServerVersion () {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'))
    return pkg.version ?? 'unknown'
  } catch {
    return 'unknown'
  }
}

/**
 * Build-info for the `/` endpoint (Option B). The deploy agent stamps
 * `.deploy-agent/build-info.json` at deploy time with the authoritative monorepo
 * + library SHAs and a timestamp; we read it here. No runtime `git` dependency.
 *
 * Graceful fallback: if the stamp is missing or unreadable (e.g. a manual run
 * that bypassed the deploy agent), we still report the server version and mark
 * build as unavailable rather than failing the request.
 *
 * @param {string} [buildInfoFile] Override path (for testing).
 * @returns {{ version: string, build: object }}
 */
export function readBuildInfo ({ buildInfoFile = BUILD_INFO_FILE } = {}) {
  const version = readServerVersion()
  let build
  try {
    const raw = JSON.parse(fs.readFileSync(buildInfoFile, 'utf8'))
    build = { ...raw, available: true }
  } catch {
    build = { available: false, reason: 'build-info.json not found (deploy agent has not stamped this checkout)' }
  }
  return { version, build }
}

function describeEndpoints (controlEnabled) {
  return {
    read: [
      'GET /',
      'GET /status',
      'GET /boxes',
      'GET /boxes/:port/info'
    ],
    control: controlEnabled
      ? [
          'POST /boxes/:port/focus/start',
          'POST /boxes/:port/focus/stop',
          'POST /boxes/:port/shutter/release',
          'POST /boxes/:port/capture'
        ]
      : 'disabled (restart with --enable-control to activate)'
  }
}

// Map a box-operation failure onto an appropriate HTTP status/message.
function respondToBoxError (res, err, port) {
  const msg = err?.message ?? String(err)
  if (/did not become ready|Timed out/i.test(msg)) {
    return sendError(res, 504, `Box at ${port} did not respond: ${msg}`)
  }
  if (/Validation failed|Max retries|not a trigger box/i.test(msg)) {
    return sendError(res, 422, `Box at ${port} is not responding as a valid trigger box: ${msg}`)
  }
  return sendError(res, 500, `Box command failed on ${port}: ${msg}`)
}

// ---------------------------------------------------------------------------
// Request handlers
// ---------------------------------------------------------------------------

async function handleStatus (res, ctx) {
  const ports = await ctx.boxManager.listPorts()
  const boxes = await Promise.all(ports.map(async (port) => {
    try {
      const info = await ctx.boxManager.withBox(port, async (box) => ({
        mode: box.mode,
        boxId: box.boxId,
        firmware: await box.getFirmwareVersion()
      }))
      return { port, reachable: true, ...info }
    } catch (err) {
      return { port, reachable: false, error: err?.message ?? String(err) }
    }
  }))
  return sendJson(res, 200, {
    scannedAt: new Date().toISOString(),
    count: boxes.length,
    boxes
  })
}

async function handleInfo (res, ctx, port) {
  try {
    const info = await ctx.boxManager.withBox(port, async (box) => ({
      mode: box.mode,
      boxId: box.boxId,
      firmware: await box.getFirmwareVersion(),
      boxName: await box.getBoxName(),
      bulbTime: await box.getBulbTime(),
      sequencerDelays: await box.getSequencerDelays(),
      focusOutput: await box.getFocusOutput(),
      shutterOutput: await box.getShutterOutput(),
      freeMemory: await box.getFreeMemory(),
      frontLightEnabled: await box.isFrontLightEnabled(),
      simpleMode: await box.isSimpleMode(),
      sequencerMode: await box.isSequencerMode(),
      inputDelay: await box.getInputDelay(),
      linkDelay: await box.getLinkDelay(),
      linkEnabled: await box.isLinkEnabled()
    }))
    return sendJson(res, 200, { port, ...info })
  } catch (err) {
    return respondToBoxError(res, err, port)
  }
}

async function handleControl (res, ctx, port, action, sub, url) {
  try {
    if (action === 'focus' && sub === 'start') {
      const waitAfter = parseNumber(url.searchParams.get('wait'), 0)
      await ctx.boxManager.withBox(port, (box) => box.startFocus(waitAfter))
      return sendJson(res, 200, { port, command: 'focus/start', waitAfter, success: true })
    }

    if (action === 'focus' && sub === 'stop') {
      await ctx.boxManager.withBox(port, (box) => box.stopFocus())
      return sendJson(res, 200, { port, command: 'focus/stop', success: true })
    }

    if (action === 'shutter' && sub === 'release') {
      await ctx.boxManager.withBox(port, (box) => box.releaseShutter())
      return sendJson(res, 200, { port, command: 'shutter/release', success: true })
    }

    if (action === 'capture' && !sub) {
      // Full autofocus-and-shoot sequence (mirrors the library's own example):
      // enable link -> hold focus -> release shutter -> release focus.
      const focusWait = parseNumber(url.searchParams.get('focuswait'), 1000)
      await ctx.boxManager.withBox(port, async (box) => {
        await box.enableLink(true)
        await box.startFocus(focusWait)
        await box.releaseShutter()
        await box.stopFocus()
      })
      return sendJson(res, 200, { port, command: 'capture', focusWait, success: true })
    }

    return sendError(res, 404, `Unknown control route: ${action}/${sub ?? ''}`)
  } catch (err) {
    return respondToBoxError(res, err, port)
  }
}

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

async function route (req, res, ctx) {
  const url = new URL(req.url, 'http://localhost')
  const path = url.pathname.replace(/\/+$/, '') || '/'
  const seg = path.split('/').filter(Boolean)
  const method = req.method

  if (method === 'GET' && path === '/') {
    const { version, build } = readBuildInfo()
    return sendJson(res, 200, {
      name: SERVER_NAME,
      version,
      build,
      controlEnabled: ctx.controlEnabled,
      endpoints: describeEndpoints(ctx.controlEnabled)
    })
  }

  if (method === 'GET' && path === '/status') {
    return handleStatus(res, ctx)
  }

  if (method === 'GET' && path === '/boxes') {
    const ports = await ctx.boxManager.listPorts()
    return sendJson(res, 200, { ports })
  }

  if (seg[0] === 'boxes' && seg.length >= 3) {
    // The port segment must be URI-encoded (e.g. %2Fdev%2FttyUSB0 on Linux).
    const port = decodeURIComponent(seg[1])
    const action = seg[2]
    const sub = seg[3]

    if (method === 'GET' && action === 'info' && !sub) {
      return handleInfo(res, ctx, port)
    }

    const isControlRoute =
      (method === 'POST' && action === 'focus' && (sub === 'start' || sub === 'stop')) ||
      (method === 'POST' && action === 'shutter' && sub === 'release') ||
      (method === 'POST' && action === 'capture' && !sub)

    if (isControlRoute) {
      if (!ctx.controlEnabled) {
        return sendError(
          res,
          403,
          'Control endpoints are disabled on this server. Restart it with --enable-control to use them.'
        )
      }
      return handleControl(res, ctx, port, action, sub, url)
    }

    return sendError(res, 404, `Unknown box route: /${seg.join('/')}`)
  }

  return sendError(res, 404, `Not found: ${method} ${path}`)
}

/**
 * Builds the HTTP server (without listening). Exported for testing.
 * @param {object} options
 * @param {boolean} [options.controlEnabled] Whether control endpoints are live.
 * @param {BoxManager} options.boxManager Connection manager to use.
 * @param {object} [options.log] Logger (defaults to console).
 * @returns {import('node:http').Server}
 */
export function createApp ({ controlEnabled = false, boxManager, log = console } = {}) {
  return http.createServer(async (req, res) => {
    try {
      await route(req, res, { controlEnabled, boxManager, log })
    } catch (err) {
      log.error(`[${SERVER_NAME}] Unhandled route error: ${err?.stack ?? err}`)
      if (!res.headersSent) sendError(res, 500, 'Internal server error')
    }
  })
}

// ---------------------------------------------------------------------------
// Command-line entry point
// ---------------------------------------------------------------------------

export function parseArgs (argv) {
  const args = {
    controlEnabled: false,
    mock: false,
    port: DEFAULT_PORT,
    host: DEFAULT_HOST,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    help: false
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--enable-control') args.controlEnabled = true
    else if (a === '--mock') args.mock = true
    else if (a === '--port') args.port = parseNumber(argv[++i], DEFAULT_PORT)
    else if (a === '--host') args.host = argv[++i] ?? DEFAULT_HOST
    else if (a === '--timeout') args.timeoutMs = parseNumber(argv[++i], DEFAULT_TIMEOUT_MS)
    else if (a === '--help' || a === '-h') args.help = true
  }
  return args
}

function printUsage () {
  console.log(`${SERVER_NAME} v${readServerVersion()}

Usage: node src/statusServer.js [options]

Options:
  --enable-control   Activate the focus/shutter control endpoints (off by default).
  --mock             Run against simulated trigger boxes (no hardware required).
  --port <n>         HTTP port to listen on (default ${DEFAULT_PORT}).
  --host <addr>      Address to bind (default ${DEFAULT_HOST}).
  --timeout <ms>     Per-box operation timeout in ms (default ${DEFAULT_TIMEOUT_MS}).
  -h, --help         Show this help.

Control endpoints remain disabled unless --enable-control is present.`)
}

function main () {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    printUsage()
    return
  }

  // Safety net: esper-photo-control can surface a non-responsive or invalid
  // trigger box as an unhandled promise rejection. Log it and keep running so
  // one bad port never takes down the server.
  process.on('unhandledRejection', (reason) => {
    console.error(`[${SERVER_NAME}] Guarded unhandled rejection (likely a non-responsive trigger box): ${reason?.message ?? reason}`)
  })

  let boxManager
  if (args.mock) {
    boxManager = new BoxManager({
      createBox: (port) => new MockTriggerBox(port),
      listPorts: async () => ['COM_MOCK_1', 'COM_MOCK_2', 'COM_MOCK_3'],
      timeoutMs: args.timeoutMs
    })
    console.log(`[${SERVER_NAME}] Running in MOCK mode (simulated trigger boxes)`)
  } else {
    boxManager = new BoxManager({ timeoutMs: args.timeoutMs })
  }

  const app = createApp({ controlEnabled: args.controlEnabled, boxManager })
  app.listen(args.port, args.host, () => {
    console.log(`[${SERVER_NAME}] v${readServerVersion()} listening on http://${args.host}:${args.port}`)
    console.log(`[${SERVER_NAME}] Control endpoints: ${args.controlEnabled ? 'ENABLED (--enable-control)' : 'DISABLED (restart with --enable-control to activate)'}`)
  })
}

// Run main() when this file is the entry point — either executed directly
// (`node src/statusServer.js`) or managed by pm2. The direct-execution check
// compares module URLs, but under pm2 on Windows that comparison can fail:
// pm2 may spawn node with its own wrapper, so argv[1] is not this script and
// main() would silently never run (process stays "online" via pm2's metrics
// bridge, yet binds nothing — observed in the field). The explicit pm_id
// check covers that case. When imported as a library (tests), neither
// condition holds and main() stays dormant.
const invokedHref = process.argv[1] ? pathToFileURL(process.argv[1]).href : ''
const directExecution = import.meta.url === invokedHref
const underPm2 = process.env.pm_id !== undefined
if (directExecution || underPm2) {
  main()
}
