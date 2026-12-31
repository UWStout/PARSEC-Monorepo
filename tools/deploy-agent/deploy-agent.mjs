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
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.join(__dirname, 'deploy.config.json');
const ROOT = path.resolve(__dirname, '..', '..'); // tools/deploy-agent -> repo root
const RUNTIME_DIR = path.join(ROOT, '.deploy-agent');
const LOG_FILE = path.join(RUNTIME_DIR, 'deploy-agent.log');
const STATE_FILE = path.join(RUNTIME_DIR, 'state.json');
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

/** Run an external tool. shell:true so npm.cmd/pm2.cmd resolve on Windows. */
function run (tool, args, { cwd = ROOT, timeout = T.git } = {}) {
  const res = spawnSync(tool, args, {
    cwd,
    shell: process.platform === 'win32',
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

// ------------------------------------------------------------------- cycle

function repoDirFor (entry) {
  return path.isAbsolute(entry.path) ? entry.path : path.join(ROOT, entry.path);
}

function runCycle () {
  const state = readState();
  state.repos = state.repos || {};
  let anyUpdated = false;
  let networkOk = true;
  const updatedNames = new Set();

  // 1. Update every tracked repo.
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
        anyUpdated = true;
        updatedNames.add(entry.name);
        state.repos[entry.name] = { sha: to, deployedAt: new Date().toISOString() };
        // Remember whether package files moved, for the npm decision below.
        const files = changedFiles(dir, from, to);
        if (files.some(f => f === 'package.json' || f === 'package-lock.json')) {
          state[`npmInstallNeeded:${entry.name}`] = true;
        }
        log(`'${entry.name}' updated to ${to.slice(0, 12)}`);
      }
    } catch (err) {
      log(`failed to update '${entry.name}': ${err.message}`, 'ERROR');
      networkOk = false;
    }
  }

  // 2. npm work in the server directory, if anything relevant changed.
  const serverDir = path.join(ROOT, config.npm?.dir || '.');
  const esperUpdated = updatedNames.has(config.npm?.esperPackage || 'esper-photo-control');
  const serverUpdated = updatedNames.has(config.npm?.dir || '');
  let npmOk = true;

  if (anyUpdated && fs.existsSync(serverDir)) {
    try {
      if (!fs.existsSync(path.join(serverDir, 'node_modules'))) {
        log('node_modules missing in server dir — full install');
        npmInstall(serverDir);
      } else if (esperUpdated) {
        refreshEsperDep(serverDir, config.npm.esperPackage);
      } else if (serverUpdated && state[`npmInstallNeeded:${config.npm?.dir}`]) {
        npmInstall(serverDir);
        delete state[`npmInstallNeeded:${config.npm?.dir}`];
      }
    } catch (err) {
      log(`npm work failed: ${err.message}`, 'ERROR');
      npmOk = false;
    }
  }

  // 3. Restart services only if code landed and dependencies are healthy.
  if (anyUpdated && npmOk) {
    try {
      pm2Restart(config.pm2?.restartApps || []);
      state.lastDeploy = new Date().toISOString();
      state.consecutiveFailures = 0;
    } catch (err) {
      log(`pm2 restart failed: ${err.message} — is pm2 installed and the app registered? (npm run monit)`, 'ERROR');
      npmOk = false;
    }
  } else if (anyUpdated && !npmOk) {
    log('skipping service restart because dependency refresh failed', 'WARN');
  }

  state.lastCycle = new Date().toISOString();
  state.networkOk = networkOk;
  writeState(state);

  if (anyUpdated && npmOk) log('deploy cycle complete: services restarted');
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

main();