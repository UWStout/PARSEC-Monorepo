#!/usr/bin/env node
/**
 * PARSEC deploy agent
 * ===================
 * Polls GitHub (outbound only — NAT friendly) for new commits on the tracked
 * branch of each repo in this mono-repo, pulls them, refreshes npm dependencies
 * when needed, and restarts pm2-managed services.
 *
 * Runs as a long-lived process (recommended: under pm2 alongside the apps it
 * deploys). Use `--once` for a single manual cycle.
 *
 * Design rules:
 *  - Never crash on network/git/npm errors: log, retry next cycle.
 *  - Satellites are deterministic test machines: local divergence is discarded
 *    (hard reset) with a loud warning.
 *  - All runtime artifacts (logs, state, lock) live in <repoRoot>/.deploy-agent/
 *    which is gitignored.
 *
 * Deploy model (config.apps):
 *  Each entry in `apps` describes one deployable service:
 *    - name        : label used in logs
 *    - dir         : working directory (relative to repo root) for npm work
 *    - pm2Apps     : pm2 process names to restart when this app is redeployed
 *    - esperPackage: git dependency on esper-photo-control to re-resolve when
 *                    that library's repo moves (both lockfiles pin a SHA, so a
 *                    plain `npm install` would NOT pick up a new library commit)
 *    - sourceRepo  : name of a tracked repo whose changes indicate an app code
 *                    change (e.g. "nodejs-canon-control-server", or "monorepo"
 *                    for services that live inside the mono-repo itself)
 *    - sourcePath  : optional path prefix within sourceRepo. When set, only
 *                    changed files under `<sourcePath>/` count as a code change
 *                    (used for esper-status-server, which is a directory in the
 *                    mono-repo rather than its own submodule).
 *
 *  An app is "affected" when either its library (esperPackage) moved, or its
 *  sourceRepo moved with changes under its sourcePath. Dependency work then:
 *    - library moved      -> refreshEsperDep (drop lock entry + npm install),
 *                            which also installs any other package.json changes;
 *    - only app pkg files -> npm install;
 *    - code-only change   -> no npm work, just restart.
 *  Services are restarted only if that app's dependency work succeeded.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.join(__dirname, 'deploy.config.json');
const ROOT = path.resolve(__dirname, '..', '..'); // tools/deploy-agent -> repo root
const RUNTIME_DIR = path.join(ROOT, '.deploy-agent');
const LOG_FILE = path.join(RUNTIME_DIR, 'deploy-agent.log');
const STATE_FILE = path.join(RUNTIME_DIR, 'state.json');
const BUILD_INFO_FILE = path.join(RUNTIME_DIR, 'build-info.json');
const LOCK_FILE = path.join(RUNTIME_DIR, 'lock');
const LOG_MAX_BYTES = 5 * 1024 * 1024;

const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
const BRANCH = config.branch || 'update-2027';
const TIMEOUTS = Object.entries(config.timeoutsSeconds || {})
  .reduce((acc, [k, v]) => ({ ...acc, [k]: v * 1000 }), {});
const T = {
  lsRemote: TIMEOUTS.lsRemote ?? 60_000,
  git: TIMEOUTS.git ?? 300_000,
  npmInstall: TIMEOUTS.npmInstall ?? 900_000,
  npmUpdate: TIMEOUTS.npmUpdate ?? 300_000,
  pm2: TIMEOUTS.pm2 ?? 30_000
};

const ONCE = process.argv.includes('--once');

// ---------------------------------------------------------------- utilities

function log (msg, level = 'INFO') {
  const line = `${new Date().toISOString()} [${level}] ${msg}`;
  console.log(line);
  try {
    fs.mkdirSync(RUNTIME_DIR, { recursive: true });
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > LOG_MAX_BYTES) {
      fs.renameSync(LOG_FILE, `${LOG_FILE}.old`);
    }
    fs.appendFileSync(LOG_FILE, line + '\n');
  } catch { /* logging must never kill the agent */ }
}

/**
 * Build the spawn arguments for run(). Exported for unit testing.
 *
 * On Windows npm/pm2 are .cmd shims and Node refuses to spawn them without a
 * shell (CVE-2024-27980 hardening), so `shell: true` is required there. But
 * passing an args ARRAY alongside shell:true is deprecated (DEP0190: the args
 * are concatenated without escaping), so on Windows we pre-join everything into
 * a single command string and pass an empty args array — byte-identical to what
 * Node's own shell path computes (`[file].concat(args).join(' ')`), minus the
 * warning.
 *
 * Safety note: every argument the agent passes (git/npm/pm2 subcommands, flags,
 * branch names, SHAs, pm2 app names) is a trusted single token — no spaces,
 * quotes, or shell metacharacters — so joining is exact. If an argument that
 * could contain spaces is ever introduced, quote it here first.
 */
export function buildSpawn (tool, args, useShell) {
  if (!useShell) return { command: tool, args, shell: false };
  return { command: [tool, ...args].join(' '), args: [], shell: true };
}

/** Run an external tool. shell:true on Windows so npm.cmd/pm2.cmd resolve (see buildSpawn). */
function run (tool, args, { cwd = ROOT, timeout = T.git } = {}) {
  const { command, args: spawnArgs, shell } = buildSpawn(tool, args, process.platform === 'win32');
  const res = spawnSync(command, spawnArgs, {
    cwd,
    shell,
    timeout,
    windowsHide: true,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024
  });
  if (res.error) throw new Error(`${tool} ${args.join(' ')} failed to start: ${res.error.message}`);
  if (res.status !== 0) {
    const tail = ((res.stderr || '') + (res.stdout || '')).trim().split('\n').slice(-5).join(' | ');
    throw new Error(`${tool} ${args.join(' ')} exited ${res.status}: ${tail}`);
  }
  return (res.stdout || '').trim();
}

function git (args, opts = {}) { return run('git', args, opts); }

function readState () {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return {}; }
}
function writeState (state) {
  try {
    fs.mkdirSync(RUNTIME_DIR, { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  } catch (err) { log(`could not write state file: ${err.message}`, 'WARN'); }
}

/**
 * Stamp the build-info file consumed by esper-status-server's `/` endpoint.
 *
 * Option B (stamp-at-deploy): the deploy agent is the thing that KNOWS what it
 * deployed, so it records the authoritative monorepo + library SHAs and a
timestamp here. The server reads this file at startup — no runtime `git`
 * dependency, no subprocess per request (deliberate: these satellites' pm2
 * runtime environments have already bitten us once with PATH assumptions).
 *
 * Written AFTER each app's services are restarted, so the stamp reflects what
 * is actually running. Pure + exported for unit testing; I/O lives in the
 * caller.
 */
export function buildBuildInfo ({ monorepoSha = null, librarySha = null, libraryVersion = null } = {}) {
  return {
    monorepo: { sha: monorepoSha },
    library: { name: 'esper-photo-control', sha: librarySha, version: libraryVersion },
    deployedAt: new Date().toISOString()
  };
}

function writeBuildInfo (info) {
  try {
    fs.mkdirSync(RUNTIME_DIR, { recursive: true });
    fs.writeFileSync(BUILD_INFO_FILE, JSON.stringify(info, null, 2));
  } catch (err) { log(`could not write build-info file: ${err.message}`, 'WARN'); }
}

// ------------------------------------------------------------------- lock

function acquireLock () {
  try {
    fs.mkdirSync(RUNTIME_DIR, { recursive: true });
    const fd = fs.openSync(LOCK_FILE, 'wx');
    fs.writeSync(fd, String(process.pid));
    fs.closeSync(fd);
    return true;
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    // Steal the lock if it is stale (older than 4x poll interval).
    try {
      const ageMs = Date.now() - fs.statSync(LOCK_FILE).mtimeMs;
      if (ageMs > 4 * (config.pollIntervalSeconds || 45) * 1000) {
        log('stale lock file found; stealing it', 'WARN');
        fs.unlinkSync(LOCK_FILE);
        return acquireLock();
      }
    } catch { /* fall through */ }
    return false;
  }
}
function releaseLock () { try { fs.unlinkSync(LOCK_FILE); } catch { /* ignore */ } }

// ---------------------------------------------------------------- git logic

/** SHA that origin/<branch> points at, or null if the branch does not exist. */
function remoteSha (repoDir) {
  const out = git(['ls-remote', 'origin', `refs/heads/${BRANCH}`], { cwd: repoDir, timeout: T.lsRemote });
  const m = out.match(/^([0-9a-f]{7,40})\t/);
  return m ? m[1] : null;
}

function localSha (repoDir) {
  try { return git(['rev-parse', 'HEAD'], { cwd: repoDir }).trim(); } catch { return null; }
}

function currentBranch (repoDir) {
  try { return git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoDir }).trim(); } catch { return null; }
}

/** Read a package's version from its package.json, or null if unreadable. */
function readPkgVersion (dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version ?? null;
  } catch { return null; }
}

/**
 * Bring one repo to origin/<branch>. Deterministic: local divergence is
 * discarded with a warning. Returns { from, to } SHAs (to === from if already
 * up to date).
 */
function updateRepo (repoDir) {
  const from = localSha(repoDir);
  const branch = currentBranch(repoDir);

  if (branch !== BRANCH) {
    // Attach to the tracked branch (switch DWIMs from origin when missing;
    // -B fallback force-creates/resets the local branch).
    try {
      git(['switch', BRANCH], { cwd: repoDir });
    } catch {
      log(`could not switch to ${BRANCH}; force-attaching local branch`, 'WARN');
      git(['checkout', '-B', BRANCH, `origin/${BRANCH}`], { cwd: repoDir });
    }
  }

  git(['fetch', 'origin', BRANCH], { cwd: repoDir });

  const before = localSha(repoDir);
  try {
    git(['pull', '--ff-only', 'origin', BRANCH], { cwd: repoDir });
  } catch (err) {
    log(`fast-forward failed for ${repoDir} (${err.message}); hard reset to origin/${BRANCH} — local changes DISCARDED`, 'WARN');
    git(['reset', '--hard', `origin/${BRANCH}`], { cwd: repoDir });
  }

  return { from, to: localSha(repoDir) };
}

/** Files changed between two SHAs in a repo (empty array if either is null). */
function changedFiles (repoDir, from, to) {
  if (!from || !to || from === to) return [];
  try {
    return git(['diff', '--name-only', from, to], { cwd: repoDir })
      .split('\n').map(s => s.trim()).filter(Boolean);
  } catch {
    return []; // e.g. shallow history; callers treat [] as "unknown -> be safe"
  }
}

// --------------------------------------------------------------- npm / pm2

function npmInstall (dir) {
  log(`npm install in ${dir} ...`);
  run('npm', ['install'], { cwd: dir, timeout: T.npmInstall });
  log('npm install finished');
}

/** Read the resolved commit for a package from package-lock.json. */
function lockedSha (serverDir, pkgName) {
  try {
    const lock = JSON.parse(fs.readFileSync(path.join(serverDir, 'package-lock.json'), 'utf8'));
    const entry = (lock.packages || {})[`node_modules/${pkgName}`];
    if (!entry) return null;
    const m = (entry.resolved || '').match(/([0-9a-f]{40})$/);
    return m ? m[1] : (entry.version && entry.version.startsWith('git') ? entry.version : null);
  } catch { return null; }
}

/**
 * Refresh the git-dependency on esper-photo-control to current branch HEAD.
 * Deterministic re-resolve: remove the lockfile entry + installed copy, then
 * npm install (which fetches the branch's current HEAD over HTTPS codeload and
 * writes a fresh resolved SHA into the lock). Verified working without SSH keys.
 */
function refreshEsperDep (serverDir, pkgName) {
  log(`refreshing ${pkgName} git dependency (lock-entry removal + reinstall) ...`);
  const lockPath = path.join(serverDir, 'package-lock.json');
  try {
    const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    let dirty = false;
    if (lock.packages && lock.packages[`node_modules/${pkgName}`]) {
      delete lock.packages[`node_modules/${pkgName}`];
      dirty = true;
    }
    if (lock.dependencies && lock.dependencies[pkgName]) {
      delete lock.dependencies[pkgName];
      dirty = true;
    }
    if (dirty) fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2) + '\n');
  } catch (err) {
    log(`could not edit lockfile for ${pkgName} refresh: ${err.message}`, 'WARN');
  }
  fs.rmSync(path.join(serverDir, 'node_modules', pkgName), { recursive: true, force: true });
  run('npm', ['install'], { cwd: serverDir, timeout: T.npmInstall });
  const locked = lockedSha(serverDir, pkgName);
  if (locked) log(`${pkgName} re-resolved to ${String(locked).slice(0, 12)} in package-lock.json`);
  else log(`could not verify resolved commit for ${pkgName} in lockfile`, 'WARN');
  return locked;
}

function pm2Restart (apps) {
  for (const app of apps) {
    log(`pm2 restart ${app} ...`);
    run('pm2', ['restart', app], { timeout: T.pm2 });
    log(`pm2 restart ${app} OK`);
  }
}

/**
 * Stamp build-info for one buildInfo-enabled app (esper-status-server).
 * Shared by the deploy-event path and the startup bootstrap so both produce
 * an identical stamp.
 *
 * SHA sources matter here:
 *  - monorepoSha: from the monorepo checkout (a real git repo).
 *  - librarySha:  from the esper-photo-control SUBMODULE checkout, NOT the
 *                 npm-installed copy under node_modules. The installed copy has
 *                 no .git of its own, so `git rev-parse HEAD` run there walks up
 *                 the directory tree and returns the MONOREPO's SHA (verified on
 *                 the dev workstation, 2027-01-01) — a subtle wrong-value bug.
 *                 The submodule dir is a real git repo, so it yields the true
 *                 library commit.
 *  - libraryVersion: from the freshly installed node_modules copy, so it tracks
 *                 the re-resolved git dep rather than a hardcoded string.
 * Returns true if a stamp was written.
 */
function stampBuildInfoForApp (app) {
  const dir = path.isAbsolute(app.dir) ? app.dir : path.join(ROOT, app.dir);
  const repos = config.repos || [];
  const monorepoDir = repos.find((r) => r.name === 'monorepo');
  const libRepoDir = app.esperPackage ? repos.find((r) => r.name === app.esperPackage) : null;
  const libInstallDir = app.esperPackage ? path.join(dir, 'node_modules', app.esperPackage) : null;
  writeBuildInfo(buildBuildInfo({
    monorepoSha: monorepoDir ? localSha(repoDirFor(monorepoDir)) : null,
    librarySha: libRepoDir ? localSha(repoDirFor(libRepoDir)) : null,
    libraryVersion: libInstallDir ? readPkgVersion(libInstallDir) : null
  }));
  return true;
}

// ------------------------------------------------------------------- cycle

function repoDirFor (entry) {
  return path.isAbsolute(entry.path) ? entry.path : path.join(ROOT, entry.path);
}

/** True if any changed file belongs to the app's sourcePath (or all, if unset). */
function appCodeChanged (app, files) {
  if (!app.sourcePath) return true; // whole repo is the app
  const prefix = `${app.sourcePath.replace(/\\/g, '/')}/`;
  return files.some(f => f.replace(/\\/g, '/').startsWith(prefix));
}

/** True if the app's own package.json / package-lock.json moved. */
function appPackageFilesChanged (app, files) {
  return files.some(f => {
    const norm = f.replace(/\\/g, '/');
    const rel = app.sourcePath ? norm.slice(`${app.sourcePath}/`.length) : norm;
    return rel === 'package.json' || rel === 'package-lock.json';
  });
}

/**
 * Pure decision for one app this cycle (exported for testing).
 * `opts` carries per-app facts that runCycle gathers with I/O:
 *   - libHead: current HEAD of the app's esperPackage repo (null if unknown)
 *   - locked:  SHA the app's package-lock.json pins for esperPackage (null if unknown)
 *   - nodeModulesMissing: true if the app dir has no node_modules
 * Returns { affected, esperUpdated, codeChanged, libDrift, action } where
 * action is one of 'refreshEsperDep' | 'npmInstall' | 'restartOnly' | 'none'.
 */
function planDeploy (app, updatedNames, repoChanges, opts = {}) {
  const { libHead = null, locked = null, nodeModulesMissing = false } = opts;
  const esperUpdated = !!(app.esperPackage && updatedNames.has(app.esperPackage));
  const srcUpdated = !!(app.sourceRepo && updatedNames.has(app.sourceRepo));
  const srcFiles = (app.sourceRepo && repoChanges[app.sourceRepo]) || [];
  const codeChanged = srcUpdated && appCodeChanged(app, srcFiles);
  // Self-heal: the locked git-dep SHA drifted from the library's current HEAD
  // (e.g. a previous agent version already pulled the repo, or a manual
  // `git pull` landed without an npm re-resolve). Forces a re-resolve so the
  // app converges to the library HEAD even when nothing "moved" this cycle.
  const libDrift = !!(app.esperPackage && libHead && locked &&
    String(locked).toLowerCase() !== String(libHead).toLowerCase());
  const affected = esperUpdated || codeChanged || libDrift;
  let action = 'none';
  if (affected) {
    if (esperUpdated || libDrift) action = 'refreshEsperDep';
    else if (nodeModulesMissing || appPackageFilesChanged(app, srcFiles)) action = 'npmInstall';
    else action = 'restartOnly';
  }
  return { affected, esperUpdated, codeChanged, libDrift, action };
}

function runCycle () {
  const state = readState();
  state.repos = state.repos || {};
  let networkOk = true;
  const updatedNames = new Set();   // repos that actually moved this cycle
  const repoChanges = {};           // repo name -> changed file list

  // 1. Update every tracked repo, remembering which moved and what changed.
  for (const entry of config.repos || []) {
    const dir = repoDirFor(entry);
    if (!fs.existsSync(path.join(dir, '.git'))) {
      log(`repo '${entry.name}' not found at ${dir} — run: git submodule update --init ${entry.path}`, 'WARN');
      networkOk = false;
      continue;
    }
    let remote;
    try {
      remote = remoteSha(dir);
    } catch (err) {
      log(`network/git error checking origin for '${entry.name}': ${err.message}`, 'ERROR');
      networkOk = false;
      continue;
    }
    if (remote === null) {
      log(`branch '${BRANCH}' does not exist on origin for '${entry.name}' — skipping`, 'WARN');
      continue;
    }
    const local = localSha(dir);
    if (local === remote) continue; // up to date

    log(`'${entry.name}' has updates: ${String(local).slice(0, 12)} -> ${remote.slice(0, 12)}`);
    try {
      const { from, to } = updateRepo(dir);
      if (to !== local) {
        updatedNames.add(entry.name);
        state.repos[entry.name] = { sha: to, deployedAt: new Date().toISOString() };
        repoChanges[entry.name] = changedFiles(dir, from, to);
        log(`'${entry.name}' updated to ${to.slice(0, 12)}`);
      }
    } catch (err) {
      log(`failed to update '${entry.name}': ${err.message}`, 'ERROR');
      networkOk = false;
    }
  }

  // 2. Deploy each affected app: reconcile dependencies, then restart its services.
  const apps = config.apps || [];
  if (apps.length === 0) {
    log('no apps configured in deploy.config.json — repos pulled but nothing deployed', 'WARN');
  }

  let anyDeployed = false;
  const dirByName = {};
  for (const e of config.repos || []) dirByName[e.name] = repoDirFor(e);
  const libHeadCache = {};
  const libHeadFor = (name) => {
    if (!(name in libHeadCache)) {
      libHeadCache[name] = dirByName[name] ? localSha(dirByName[name]) : null;
    }
    return libHeadCache[name];
  };

  for (const app of apps) {
    const dir = path.isAbsolute(app.dir) ? app.dir : path.join(ROOT, app.dir);
    if (!fs.existsSync(dir)) {
      log(`app '${app.name}' directory missing at ${dir} — skipping`, 'WARN');
      continue;
    }
    const plan = planDeploy(app, updatedNames, repoChanges, {
      libHead: app.esperPackage ? libHeadFor(app.esperPackage) : null,
      locked: app.esperPackage ? lockedSha(dir, app.esperPackage) : null,
      nodeModulesMissing: !fs.existsSync(path.join(dir, 'node_modules'))
    });
    if (!plan.affected) continue; // this app is unaffected

    const reasons = [];
    if (plan.esperUpdated) reasons.push(`library ${app.esperPackage} updated`);
    if (plan.libDrift) reasons.push('locked dep out of date vs library HEAD — re-resolving');
    if (plan.codeChanged) reasons.push('source updated');
    log(`deploying app '${app.name}': ${reasons.join(' + ')}`);

    // Dependency reconciliation.
    let depsOk = true;
    try {
      if (plan.action === 'refreshEsperDep') {
        // Re-resolve the git dep to branch HEAD; npm install also picks up any
        // other package.json/lock changes that landed with the source update.
        refreshEsperDep(dir, app.esperPackage);
      } else if (plan.action === 'npmInstall') {
        npmInstall(dir);
      } else {
        log('code-only change; no npm work needed');
      }
    } catch (err) {
      log(`dependency refresh failed for '${app.name}': ${err.message}`, 'ERROR');
      depsOk = false;
    }

    // Restart services only if dependency work succeeded.
    if (!depsOk) {
      log(`skipping restart of '${app.name}' because dependency refresh failed`, 'WARN');
      continue;
    }
    try {
      pm2Restart(app.pm2Apps || []);
      state.lastDeploy = new Date().toISOString();
      state.consecutiveFailures = 0;
      anyDeployed = true;

      // Stamp build-info for apps that expose a `/` build-info endpoint
      // (esper-status-server). Written after the restart so it reflects what is
      // actually running.
      if (app.buildInfo) {
        stampBuildInfoForApp(app);
        log(`build-info stamped for '${app.name}'`);
      }
    } catch (err) {
      log(`pm2 restart failed for '${app.name}': ${err.message} — is pm2 installed and the app registered? (npm run monit)`, 'ERROR');
    }
  }

  state.lastCycle = new Date().toISOString();
  state.networkOk = networkOk;
  writeState(state);

  if (anyDeployed) log('deploy cycle complete: services restarted');
  else if (!networkOk) log('deploy cycle finished with network/git errors; will retry next cycle', 'WARN');
}

// -------------------------------------------------------------------- main

function main () {
  fs.mkdirSync(RUNTIME_DIR, { recursive: true });

  if (ONCE) {
    if (!acquireLock()) { log('another deploy agent instance holds the lock; exiting', 'WARN'); process.exit(1); }
    try { runCycle(); } finally { releaseLock(); }
    return;
  }

  const intervalMs = Math.max(10, config.pollIntervalSeconds || 45) * 1000;
  log(`deploy agent starting (branch=${BRANCH}, poll=${intervalMs / 1000}s, root=${ROOT})`);

  // Bootstrap the build-info stamp once at startup if it is missing. The stamp
  // is otherwise written only on deploy events, so a fresh checkout (or an
  // agent upgrade that adds this feature) would otherwise leave `/` reporting
  // `available: false` until the next actual deploy. Idempotent: if the file
  // already exists we leave it alone — no unnecessary writes on quiet restarts.
  try {
    if (!fs.existsSync(BUILD_INFO_FILE)) {
      const app = (config.apps || []).find((a) => a.buildInfo);
      if (app) {
        stampBuildInfoForApp(app);
        log(`build-info bootstrapped for '${app.name}' (was missing at startup)`);
      }
    }
  } catch (err) {
    log(`could not bootstrap build-info at startup: ${err.message}`, 'WARN');
  }

  let busy = false;
  const tick = () => {
    if (busy) return; // previous cycle still running
    busy = true;
    if (!acquireLock()) {
      log('lock held by another instance; skipping cycle', 'WARN');
      busy = false;
      return;
    }
    try {
      runCycle();
    } catch (err) {
      log(`unexpected cycle error: ${err.stack || err.message}`, 'ERROR');
    } finally {
      releaseLock();
      busy = false;
    }
  };

  tick(); // first cycle immediately at startup
  const timer = setInterval(tick, intervalMs);
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => { log(`received ${sig}; shutting down`); clearInterval(timer); releaseLock(); process.exit(0); });
  }
}

// ------------------------------------------------------------- entry guard

/**
 * Pure decision: should this module start the agent as the entry point?
 * Exported for unit testing.
 *
 * True when either:
 *  - direct execution: argv[1] resolves to this module (`node deploy-agent.mjs`);
 *  - pm2 management: the `pm_id` env var is set (pm2 injects it into every
 *    app process it manages).
 *
 * Why pm2 needs the explicit check: under pm2 fork mode on Windows the child
 * is spawned as `node <pm2>/lib/ProcessContainerFork.js` — pm2's own wrapper —
 * so process.argv[1] is the wrapper, not this script (verified empirically on
 * the dev workstation, 2027-01-01). The URL comparison alone can therefore
 * never hold under pm2, and main() would silently never run: the process stays
 * "online" under pm2 while logging nothing and deploying nothing. This exact
 * failure was observed in the field on the satellites (deploy-agent daemon)
 * and earlier on esper-status-server (fixed there with the same pm_id check,
 * monorepo commit 2e49bdd). When imported as a library (unit tests), neither
 * condition holds and main() stays dormant.
 */
export function shouldStartAgent ({
  argv1 = process.argv[1],
  moduleUrl = import.meta.url,
  env = process.env
} = {}) {
  const directExecution = Boolean(argv1) && moduleUrl === pathToFileURL(argv1).href;
  const underPm2 = env.pm_id !== undefined;
  return directExecution || underPm2;
}

// Exported for unit testing the deploy decision logic without side effects.
export { appCodeChanged, appPackageFilesChanged, planDeploy };

// Only start the agent when run directly or managed by pm2 (not when
// imported by a test). See shouldStartAgent for why pm2 needs the env check.
if (shouldStartAgent()) main();