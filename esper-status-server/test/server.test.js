// Automated tests for esper-status-server. These run entirely against the
// simulated trigger box (MockTriggerBox), so no hardware is required. They
// exercise routing, the control gate, status scanning, full info read-out, the
// capture command sequence, and timeout handling.

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createApp, readBuildInfo } from '../src/statusServer.js'
import BoxManager from '../src/boxManager.js'
import MockTriggerBox from '../src/mockTriggerBox.js'

// Builds a BoxManager backed by mock boxes, keeping track of every box it
// creates so tests can inspect the commands that were issued.
function makeMockManager (opts = {}) {
  const created = []
  const boxManager = new BoxManager({
    createBox: (port) => {
      const box = new MockTriggerBox(port, opts.box ?? {})
      created.push(box)
      return box
    },
    listPorts: async () => opts.ports ?? ['COM_M1', 'COM_M2'],
    timeoutMs: opts.timeoutMs ?? 2000
  })
  boxManager.created = created
  return boxManager
}

// Starts the server on an ephemeral port, runs the callback, then shuts down.
async function withServer (ctx, fn) {
  const app = createApp(ctx)
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${app.address().port}`
  try {
    return await fn(base, app)
  } finally {
    app.closeAllConnections()
    await new Promise((resolve) => app.close(resolve))
  }
}

test('GET / reports service info and control disabled by default', async () => {
  await withServer({ controlEnabled: false, boxManager: makeMockManager() }, async (base) => {
    const res = await fetch(`${base}/`)
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.name, 'esper-status-server')
    assert.equal(body.controlEnabled, false)
    assert.equal(typeof body.endpoints.control, 'string') // disabled => string hint
  })
})

test('control endpoints return 403 when gated', async () => {
  await withServer({ controlEnabled: false, boxManager: makeMockManager() }, async (base) => {
    const res = await fetch(`${base}/boxes/COM_M1/shutter/release`, { method: 'POST' })
    assert.equal(res.status, 403)
    const body = await res.json()
    assert.match(body.error, /disabled/i)
  })
})

test('control endpoints work when enabled', async () => {
  await withServer({ controlEnabled: true, boxManager: makeMockManager() }, async (base) => {
    const res = await fetch(`${base}/boxes/COM_M1/shutter/release`, { method: 'POST' })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.success, true)
    assert.equal(body.command, 'shutter/release')
  })
})

test('GET /boxes lists candidate ports', async () => {
  await withServer({ controlEnabled: false, boxManager: makeMockManager({ ports: ['A', 'B', 'C'] }) }, async (base) => {
    const res = await fetch(`${base}/boxes`)
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.deepEqual(body.ports, ['A', 'B', 'C'])
  })
})

test('GET /status scans all mock boxes as reachable', async () => {
  await withServer({ controlEnabled: false, boxManager: makeMockManager({ ports: ['M1', 'M2'] }) }, async (base) => {
    const res = await fetch(`${base}/status`)
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.count, 2)
    assert.ok(body.boxes.every((b) => b.reachable))
    assert.ok(body.boxes.every((b) => typeof b.firmware === 'string'))
  })
})

test('GET /boxes/:port/info returns a full read-out', async () => {
  await withServer({ controlEnabled: false, boxManager: makeMockManager() }, async (base) => {
    const res = await fetch(`${base}/boxes/COM_M1/info`)
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.port, 'COM_M1')
    assert.ok(body.firmware)
    assert.ok('bulbTime' in body)
    assert.ok('sequencerDelays' in body)
    assert.ok('freeMemory' in body)
    assert.ok(Array.isArray(body.focusOutput))
  })
})

test('capture runs enableLink -> startFocus -> releaseShutter -> stopFocus', async () => {
  const boxManager = makeMockManager()
  await withServer({ controlEnabled: true, boxManager }, async (base) => {
    const res = await fetch(`${base}/boxes/COM_M1/capture?focuswait=250`, { method: 'POST' })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.success, true)
    assert.equal(body.focusWait, 250)

    const box = boxManager.created[0]
    assert.ok(box, 'a mock box should have been created')
    assert.deepEqual(box.calls, [
      ['enableLink', true],
      ['startFocus', 250],
      ['releaseShutter'],
      ['stopFocus']
    ])
  })
})

test('focus start/stop issue the right commands', async () => {
  const boxManager = makeMockManager()
  await withServer({ controlEnabled: true, boxManager }, async (base) => {
    await fetch(`${base}/boxes/COM_M1/focus/start?wait=100`, { method: 'POST' })
    await fetch(`${base}/boxes/COM_M1/focus/stop`, { method: 'POST' })

    // Each request opens its own connection, so the two commands land on
    // separate mock instances (one per request).
    assert.deepEqual(boxManager.created[0].calls, [['startFocus', 100]])
    assert.deepEqual(boxManager.created[1].calls, [['stopFocus']])
  })
})

test('a non-responsive box yields 504 and the request still settles', async () => {
  // Manager timeout (150ms) is shorter than the mock's ready delay (1000ms).
  const boxManager = makeMockManager({ timeoutMs: 150, box: { readyDelayMs: 1000 } })
  await withServer({ controlEnabled: false, boxManager }, async (base) => {
    const res = await fetch(`${base}/boxes/SLOW/info`)
    assert.equal(res.status, 504)
    const body = await res.json()
    assert.match(body.error, /did not respond|Timed out/i)
  })
})

test('unknown routes return 404', async () => {
  await withServer({ controlEnabled: false, boxManager: makeMockManager() }, async (base) => {
    const res = await fetch(`${base}/nope`)
    assert.equal(res.status, 404)
  })
})

// ------------------------------------------------- build-info (`/` endpoint)
//
// Option B (stamp-at-deploy): the deploy agent writes .deploy-agent/build-info.json;
// readBuildInfo() reads it and the `/` endpoint surfaces it. These tests cover
// both the happy path (stamp present) and the graceful fallback (no stamp).

test('readBuildInfo: version comes from package.json, not a hardcoded constant', () => {
  const { version } = readBuildInfo({ buildInfoFile: path.join(os.tmpdir(), 'definitely-missing-build-info.json') })
  // The real package.json version — proves we read it at runtime.
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(version, pkg.version)
})

test('readBuildInfo: returns available:true with the stamped contents when the file exists', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'build-info-'))
  const file = path.join(dir, 'build-info.json')
  const stamp = {
    monorepo: { sha: 'abc1234' },
    library: { name: 'esper-photo-control', sha: 'def5678', version: '0.2.0' },
    deployedAt: '2027-01-01T00:00:00.000Z'
  }
  fs.writeFileSync(file, JSON.stringify(stamp))
  const { version, build } = readBuildInfo({ buildInfoFile: file })
  assert.equal(build.available, true)
  assert.equal(build.monorepo.sha, 'abc1234')
  assert.equal(build.library.version, '0.2.0')
  assert.equal(build.deployedAt, stamp.deployedAt)
  assert.equal(typeof version, 'string') // server version still reported
})

test('readBuildInfo: graceful fallback when the stamp is missing', () => {
  const { version, build } = readBuildInfo({ buildInfoFile: path.join(os.tmpdir(), 'no-such-build-info.json') })
  assert.equal(build.available, false)
  assert.match(build.reason, /not found/i)
  assert.equal(typeof version, 'string') // version still reported even without a stamp
})

test('GET / surfaces build info alongside version and endpoints', async () => {
  await withServer({ controlEnabled: false, boxManager: makeMockManager() }, async (base) => {
    const res = await fetch(`${base}/`)
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.name, 'esper-status-server')
    assert.equal(typeof body.version, 'string')
    assert.ok(body.build, 'build object should be present')
    assert.equal(typeof body.build.available, 'boolean')
    // In the test environment there is no deploy-agent stamp, so we expect the
    // graceful fallback rather than a crash.
    assert.equal(body.build.available, false)
  })
})
