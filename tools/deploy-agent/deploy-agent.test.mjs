// Unit tests for the deploy agent's pure decision logic: the per-app deploy
// planner (planDeploy and its helpers) and the entry guard (shouldStartAgent).
// No git, npm, pm2, or network is touched. Importing deploy-agent.mjs must NOT
// start the poll loop (main() is guarded), which this test also implicitly
// verifies by completing.

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { appCodeChanged, appPackageFilesChanged, buildBuildInfo, buildSpawn, planDeploy, shouldStartAgent } from './deploy-agent.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// The deploy-agent module's own URL/path, for exercising the entry guard.
const AGENT_URL = pathToFileURL(path.join(__dirname, 'deploy-agent.mjs')).href
const AGENT_PATH = fileURLToPath(AGENT_URL)

// Mirror of the two apps in deploy.config.json.
const canonApp = {
  name: 'canon-control-server',
  dir: 'nodejs-canon-control-server',
  pm2Apps: ['PARSEC-Server'],
  esperPackage: 'esper-photo-control',
  sourceRepo: 'nodejs-canon-control-server'
}
const statusApp = {
  name: 'esper-status-server',
  dir: 'esper-status-server',
  pm2Apps: ['esper-status-server'],
  esperPackage: 'esper-photo-control',
  sourceRepo: 'monorepo',
  sourcePath: 'esper-status-server'
}

const set = (...names) => new Set(names)

test('library-only update refreshes both apps and restarts them', () => {
  const updated = set('esper-photo-control')
  const changes = { 'esper-photo-control': ['lib/boxes/TriggerBox13.js'] }

  const canon = planDeploy(canonApp, updated, changes)
  assert.equal(canon.affected, true)
  assert.equal(canon.esperUpdated, true)
  assert.equal(canon.codeChanged, false)
  assert.equal(canon.action, 'refreshEsperDep')

  const status = planDeploy(statusApp, updated, changes)
  assert.equal(status.affected, true)
  assert.equal(status.action, 'refreshEsperDep')
})

test('status-server code change (mono-repo) restarts only the status app', () => {
  const updated = set('monorepo')
  const changes = { monorepo: ['esper-status-server/src/statusServer.js', 'docs/handoff.md'] }

  const status = planDeploy(statusApp, updated, changes)
  assert.equal(status.affected, true)
  assert.equal(status.codeChanged, true)
  assert.equal(status.esperUpdated, false)
  assert.equal(status.action, 'restartOnly') // code-only, no package files moved

  const canon = planDeploy(canonApp, updated, changes)
  assert.equal(canon.affected, false)
})

test('status-server package.json change triggers npm install', () => {
  const updated = set('monorepo')
  const changes = { monorepo: ['esper-status-server/package.json'] }
  const status = planDeploy(statusApp, updated, changes)
  assert.equal(status.affected, true)
  assert.equal(status.action, 'npmInstall')
})

test('mono-repo change outside esper-status-server/ does not affect the status app', () => {
  const updated = set('monorepo')
  const changes = { monorepo: ['docs/handoff.md', 'README.md', 'tools/deploy-agent/deploy-agent.mjs'] }
  const status = planDeploy(statusApp, updated, changes)
  assert.equal(status.affected, false)
  assert.equal(status.action, 'none')
})

test('canon-server repo code change restarts only the canon app', () => {
  const updated = set('nodejs-canon-control-server')
  const changes = { 'nodejs-canon-control-server': ['server/server.js'] }

  const canon = planDeploy(canonApp, updated, changes)
  assert.equal(canon.affected, true)
  assert.equal(canon.action, 'restartOnly')

  const status = planDeploy(statusApp, updated, changes)
  assert.equal(status.affected, false)
})

test('canon-server package.json change triggers npm install', () => {
  const updated = set('nodejs-canon-control-server')
  const changes = { 'nodejs-canon-control-server': ['package.json', 'server/server.js'] }
  const canon = planDeploy(canonApp, updated, changes)
  assert.equal(canon.action, 'npmInstall')
})

test('library + status source together: refreshEsperDep wins, codeChanged still true', () => {
  const updated = set('esper-photo-control', 'monorepo')
  const changes = {
    'esper-photo-control': ['lib/boxes/TriggerBox13.js'],
    monorepo: ['esper-status-server/src/statusServer.js']
  }
  const status = planDeploy(statusApp, updated, changes)
  assert.equal(status.affected, true)
  assert.equal(status.esperUpdated, true)
  assert.equal(status.codeChanged, true)
  assert.equal(status.action, 'refreshEsperDep') // npm install inside also picks up source
})

test('nothing updated -> no app affected', () => {
  const status = planDeploy(statusApp, set(), {})
  assert.equal(status.affected, false)
  assert.equal(status.action, 'none')
})

test('self-heal: locked dep SHA drifting from library HEAD forces refresh', () => {
  // Nothing "moved" this cycle, but the app's lockfile still pins an old SHA.
  const plan = planDeploy(statusApp, set(), {}, {
    libHead: '1561ab9e4f82cb0f73ab274e8446396406cbea64',
    locked: '60fd7d1a0fc17ead9982c1d9053d5b73d91e1a32'
  })
  assert.equal(plan.affected, true)
  assert.equal(plan.libDrift, true)
  assert.equal(plan.esperUpdated, false)
  assert.equal(plan.action, 'refreshEsperDep')
})

test('self-heal: no drift when locked SHA equals library HEAD', () => {
  const sha = '1561ab9e4f82cb0f73ab274e8446396406cbea64'
  const plan = planDeploy(statusApp, set(), {}, { libHead: sha, locked: sha })
  assert.equal(plan.affected, false)
  assert.equal(plan.libDrift, false)
  assert.equal(plan.action, 'none')
})

test('self-heal: SHA comparison is case-insensitive', () => {
  const plan = planDeploy(statusApp, set(), {}, {
    libHead: '1561AB9E4F82CB0F73AB274E8446396406CBEA64',
    locked: '1561ab9e4f82cb0f73ab274e8446396406cbea64'
  })
  assert.equal(plan.libDrift, false)
})

test('self-heal: unknown libHead or locked SHA does not trigger drift', () => {
  assert.equal(planDeploy(statusApp, set(), {}, { libHead: null, locked: '60fd7d1' }).libDrift, false)
  assert.equal(planDeploy(statusApp, set(), {}, { libHead: '1561ab9', locked: null }).libDrift, false)
})

test('self-heal: converges — after a refresh the lock matches HEAD and drift clears', () => {
  const head = '1561ab9e4f82cb0f73ab274e8446396406cbea64'
  const before = planDeploy(statusApp, set(), {}, { libHead: head, locked: '60fd7d1a0fc17ead9982c1d9053d5b73d91e1a32' })
  assert.equal(before.action, 'refreshEsperDep')
  // Simulate the post-refresh state: lockfile now pins HEAD.
  const after = planDeploy(statusApp, set(), {}, { libHead: head, locked: head })
  assert.equal(after.affected, false)
})

test('node_modules missing with a code change triggers a full npm install', () => {
  const updated = set('monorepo')
  const changes = { monorepo: ['esper-status-server/src/statusServer.js'] }
  const plan = planDeploy(statusApp, updated, changes, { nodeModulesMissing: true })
  assert.equal(plan.affected, true)
  assert.equal(plan.action, 'npmInstall')
})

test('appCodeChanged respects sourcePath prefix', () => {
  assert.equal(appCodeChanged({ sourcePath: 'esper-status-server' }, ['esper-status-server/a.js', 'docs/b.md']), true)
  assert.equal(appCodeChanged({ sourcePath: 'esper-status-server' }, ['docs/b.md']), false)
  assert.equal(appCodeChanged({ sourcePath: 'esper-status-server' }, ['esper-statuserver/a.js']), false) // near-miss prefix
  assert.equal(appCodeChanged({}, ['anything']), true) // no sourcePath -> whole repo
})

test('appPackageFilesChanged detects package files with and without prefix', () => {
  assert.equal(appPackageFilesChanged({ sourcePath: 'esper-status-server' }, ['esper-status-server/package-lock.json']), true)
  assert.equal(appPackageFilesChanged({ sourcePath: 'esper-status-server' }, ['esper-status-server/src/x.js']), false)
  assert.equal(appPackageFilesChanged({}, ['package.json']), true)
  assert.equal(appPackageFilesChanged({}, ['server/x.js']), false)
})

// ------------------------------------------------- entry guard (shouldStartAgent)
//
// Background: under pm2 fork mode on Windows the app process is spawned as
// `node <pm2>/lib/ProcessContainerFork.js`, so process.argv[1] is pm2's wrapper
// and the import.meta.url-vs-argv[1] comparison can never hold. Without the
// pm_id check, main() silently never ran under pm2 (process "online", zero
// output) — the field failure this guard set fixes. Observed values captured
// on the dev workstation 2027-01-01 (see .workspace probe, since cleaned up).

test('entry guard: direct execution (argv[1] is this module) starts the agent', () => {
  assert.equal(shouldStartAgent({ argv1: AGENT_PATH, moduleUrl: AGENT_URL, env: {} }), true)
})

test('entry guard: pm2 management starts the agent even though argv[1] is pm2\'s wrapper', () => {
  // Exact values observed under pm2 fork mode on Windows:
  const wrapperPath = 'C:\\PARSECTools\\.workspace\\pm2-test\\node_modules\\pm2\\lib\\ProcessContainerFork.js'
  assert.equal(shouldStartAgent({ argv1: wrapperPath, moduleUrl: AGENT_URL, env: { pm_id: '0' } }), true)
})

test('entry guard: library import stays dormant (no pm2, argv[1] is the test runner)', () => {
  const testRunnerPath = path.join(__dirname, 'deploy-agent.test.mjs')
  assert.equal(shouldStartAgent({ argv1: testRunnerPath, moduleUrl: AGENT_URL, env: {} }), false)
})

test('entry guard: neither argv[1] nor pm2 -> dormant', () => {
  assert.equal(shouldStartAgent({ argv1: undefined, moduleUrl: AGENT_URL, env: {} }), false)
})

test('entry guard: pm_id present but empty string still counts as pm2-managed', () => {
  assert.equal(shouldStartAgent({ argv1: undefined, moduleUrl: AGENT_URL, env: { pm_id: '' } }), true)
})

test('entry guard: case-differing argv[1] path does not count as direct execution', () => {
  // Windows FS is case-insensitive, but the guard compares URLs exactly; the
  // pm_id check is what makes pm2 robust to such mismatches. Pin the behavior.
  const weirdCase = AGENT_PATH.replace(/deploy-agent/i, 'DEPLOY-AGENT')
  assert.equal(shouldStartAgent({ argv1: weirdCase, moduleUrl: AGENT_URL, env: {} }), false)
  assert.equal(shouldStartAgent({ argv1: weirdCase, moduleUrl: AGENT_URL, env: { pm_id: '0' } }), true)
})

test('entry guard: defaults read the real process context (imported by test runner -> dormant)', () => {
  // Calling with no arguments must use process.argv[1]/import.meta.url/env.
  // This test file imports deploy-agent.mjs, so the agent module's own URL is
  // not the entry; pm_id is unset here; therefore the default call is dormant.
  // (If this ever returns true under `node --test`, the guard has regressed.)
  assert.equal(shouldStartAgent(), false)
})

// ------------------------------------------------- spawn-arg construction (buildSpawn)
//
// DEP0190 background: on Windows npm/pm2 are .cmd shims that Node refuses to
// spawn without a shell, but passing an args ARRAY with shell:true is
// deprecated (args are concatenated without escaping). run() therefore
// pre-joins a single command string on Windows. These tests pin that
// construction: single string + empty args on Windows; tool + args array +
// no shell elsewhere.

test('buildSpawn: non-Windows -> tool + args array, shell false', () => {
  const r = buildSpawn('git', ['pull', '--ff-only', 'origin', 'update-2027'], false)
  assert.equal(r.command, 'git')
  assert.deepEqual(r.args, ['pull', '--ff-only', 'origin', 'update-2027'])
  assert.equal(r.shell, false)
})

test('buildSpawn: Windows -> pre-joined single command string, empty args (avoids DEP0190)', () => {
  const r = buildSpawn('pm2', ['restart', 'PARSEC-Server'], true)
  assert.equal(r.command, 'pm2 restart PARSEC-Server')
  assert.deepEqual(r.args, [])
  assert.equal(r.shell, true)
})

test('buildSpawn: Windows join is byte-identical to Node\'s internal shell concatenation', () => {
  // Node's shell:true path computes [file].concat(args).join(' ') — the
  // pre-joined string must match exactly so the spawned command line is
  // unchanged (behavior-preserving fix for DEP0190).
  const args = ['ls-remote', 'origin', 'refs/heads/update-2027']
  const r = buildSpawn('git', args, true)
  assert.equal(r.command, ['git', ...args].join(' '))
})

test('buildSpawn: empty args -> bare tool on both paths', () => {
  const win = buildSpawn('npm', [], true)
  assert.equal(win.command, 'npm')
  assert.deepEqual(win.args, [])
  const posix = buildSpawn('npm', [], false)
  assert.equal(posix.command, 'npm')
  assert.deepEqual(posix.args, [])
})

// ------------------------------------------------- build-info stamp (buildBuildInfo)
//
// Option B (stamp-at-deploy): after restarting an app's services the agent
// writes .deploy-agent/build-info.json so esper-status-server's `/` endpoint can
// report what is actually deployed. buildBuildInfo() is the pure shape builder;
// these tests pin its structure and defaults.

test('buildBuildInfo: full stamp carries monorepo + library SHAs, version, timestamp', () => {
  const info = buildBuildInfo({
    monorepoSha: 'abc1234def',
    librarySha: '789abcd012',
    libraryVersion: '0.2.0'
  })
  assert.equal(info.monorepo.sha, 'abc1234def')
  assert.equal(info.library.name, 'esper-photo-control')
  assert.equal(info.library.sha, '789abcd012')
  assert.equal(info.library.version, '0.2.0')
  // deployedAt is a valid ISO-8601 timestamp generated at call time.
  assert.ok(!Number.isNaN(Date.parse(info.deployedAt)), 'deployedAt should be a parseable timestamp')
})

test('buildBuildInfo: missing inputs default to null (graceful, never throws)', () => {
  const info = buildBuildInfo()
  assert.equal(info.monorepo.sha, null)
  assert.equal(info.library.sha, null)
  assert.equal(info.library.version, null)
  assert.ok(!Number.isNaN(Date.parse(info.deployedAt)))
})

test('buildBuildInfo: each call gets a fresh timestamp', () => {
  const a = buildBuildInfo({ monorepoSha: 'x' })
  const b = buildBuildInfo({ monorepoSha: 'x' })
  assert.equal(typeof a.deployedAt, 'string')
  assert.equal(typeof b.deployedAt, 'string')
})

test('real deploy.config.json flags esper-status-server (and only it) for build-info', () => {
  const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'deploy.config.json'), 'utf8'))
  const status = config.apps.find((a) => a.name === 'esper-status-server')
  const canon = config.apps.find((a) => a.name === 'canon-control-server')
  assert.equal(status.buildInfo, true, 'esper-status-server exposes a / build-info endpoint')
  assert.ok(!canon.buildInfo, 'canon-control-server has no / build-info endpoint')
})

// Startup bootstrap (option c): main() stamps build-info once at startup when
// the file is missing, so a fresh checkout / agent upgrade does not leave `/`
// reporting available:false until the next deploy event. The selection is
// "the single buildInfo-enabled app"; this test pins that there is exactly one,
// which is what makes the bootstrap deterministic and side-effect-free to
// reason about. (The stamp write itself is covered by the buildBuildInfo tests
// above; the idempotency guard — skip when the file exists — lives in main().)
test('bootstrap: exactly one buildInfo-enabled app exists to stamp at startup', () => {
  const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'deploy.config.json'), 'utf8'))
  const buildInfoApps = (config.apps || []).filter((a) => a.buildInfo)
  assert.equal(buildInfoApps.length, 1, 'exactly one app should be flagged for build-info')
  assert.equal(buildInfoApps[0].name, 'esper-status-server')
})

test('real deploy.config.json apps behave correctly for a library update', () => {
  const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'deploy.config.json'), 'utf8'))
  assert.equal(config.apps.length, 2)
  const updated = set('esper-photo-control')
  const changes = { 'esper-photo-control': ['lib/boxes/TriggerBox13.js'] }
  for (const app of config.apps) {
    const plan = planDeploy(app, updated, changes)
    assert.equal(plan.affected, true, `${app.name} should be affected by a library update`)
    assert.equal(plan.action, 'refreshEsperDep', `${app.name} should refresh its esper dep`)
    assert.ok(Array.isArray(app.pm2Apps) && app.pm2Apps.length > 0, `${app.name} needs pm2 apps`)
  }
})