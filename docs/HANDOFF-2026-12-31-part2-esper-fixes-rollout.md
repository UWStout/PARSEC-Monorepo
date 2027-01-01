# Session Handoff — 2026-12-31 (esper `/info` fixes + satellite rollout)

**This is the current handoff.** It continues `docs/HANDOFF-2026-12-31.md` (satellite setup) and
`docs/PLAN-satellite-deployment.md` (the plan). Read this one first; it supersedes the "open items"
in the older doc where noted below.

Purpose: record the bug-hunting + fix + rollout work completed this session, the verified current
state of all four satellites, and the deploy-agent daemon problem (now RESOLVED — see the
"Resolution — deploy-agent daemon" section below).

---

## TL;DR

- Found and fixed **two real bugs** in `esper-photo-control` that broke `GET /boxes/:port/info`
  (HTTP 500 on every satellite) and caused **cold-connect serial stalls**.
- Updated the **deploy agent** to watch the library + deploy `esper-status-server`, with self-heal.
- **Rolled out to all 4 satellites and verified**: all 24 boxes now return parsed `/info` (HTTP 200).
- **RESOLVED 2027-01-01 (was the top open item):** the pm2 **deploy-agent daemon** — root cause was
  the entry guard (under pm2 fork mode `argv[1]` is pm2's ProcessContainerFork wrapper, so `main()`
  never ran). Fixed in `bbe79da`, rolled out to all 4 satellites, confirmed cycling. See the
  "Resolution — deploy-agent daemon" section below.

---

## What was completed this session

### 1. `esper-photo-control` bug fixes (sub-module, branch `update-2027`)

Two commits, both validated on real hardware before rollout:

**`1561ab9` — "Fix structured-response parsing in TriggerBox13 info getters"**
- Root cause of the `/info` 500s: `_parseStructuredResponse()` returned `labelMatch.value`, which is
  **always `undefined`** for a regex match; the named capture group lives at `labelMatch.groups.value`.
  Every structured getter (`getBoxName`, `getSequencerDelays`, …) received `undefined`, and the first
  `.split()` on it threw `Cannot read properties of undefined (reading 'split')`.
  Fixed to `return labelMatch.groups.value.trim()`.
- `getSequencerDelays` used `.map(parseInt)` — `map` passes each element's *index* as `parseInt`'s
  radix, yielding `[10, NaN, NaN, …]`. Fixed to `.split(/\s+/).filter(Boolean).map(Number)`.
- Firmware output is space-padded (`Mode:[ 0 ]`, trailing spaces in arrays); added `.trim()` +
  whitespace-tolerant splitting so mode flags and focus/shutter arrays parse correctly (no phantom
  7th element).
- Why it went unnoticed since Aug 2022: PARSEC-Server only calls control commands (never an info
  getter), and the status server's tests use `MockTriggerBox`, which bypasses this parsing. The
  `/info` endpoint meeting real hardware was the first time this code path ran for real.

**`b813354` — "Keep the event loop cycling during serial I/O to prevent cold-connect stalls"**
- On FTDI/Windows, serial traffic only progresses while the event loop is actively cycling via a
  *repeating* timer (a one-shot poll does not help; an empty repeating interval does). Without it,
  cold connects stalled (validation timed out ~27 s) and even ordinary reads crawled (~6 s/getter).
- Fix: a lightweight keep-alive interval (`SERIAL_KEEPALIVE_INTERVAL_MS = 100`) in `TriggerBoxLowLevel`
  that runs **for the life of the connection** and is cleared on `close()` or an open error (so it
  never leaks). After: cold connect fast, ~0.2 s/getter.

### 2. Deploy agent rework (monorepo, `2f69679`)

`tools/deploy-agent/` rewritten to be **app-driven** (`deploy.config.json` → `apps[]` with
`name/dir/pm2Apps/esperPackage/sourceRepo/sourcePath`):
- Watches the `esper-photo-control` library; when it moves (or on **self-heal / libDrift**: locked
  SHA ≠ library HEAD), re-resolves the git dep into each app's `node_modules` via `refreshEsperDep`
  (lock-entry removal + `npm install` over HTTPS — no SSH keys on satellites).
- Now deploys **both** `canon-control-server` (pm2 `PARSEC-Server`) **and** `esper-status-server`
  (pm2 `esper-status-server`). This closes open item #2 from the prior handoff.
- Key subtlety learned: a repo/submodule being "updated" does **not** update an app's `node_modules`
  — the `package-lock.json` pins a SHA, so only `refreshEsperDep` (or an explicit
  `npm install <pkg>@github:…#update-2027`) re-resolves it. This is why `/info` kept failing on a
  satellite whose library *repo* was already current.

### 3. Satellite rollout — DONE and VERIFIED on all 4

- Monorepo submodule pointer bumped to `b813354` (`ccd7d83`).
- Rollout method per satellite (git bash, from `C:\PARSECTools`):
  ```bash
  git pull --ff-only origin update-2027
  node tools/deploy-agent/deploy-agent.mjs --once
  ```
  EAST first (used to validate the fix end-to-end), then north / south / west.
- **Verified:** all **24 boxes** (6 per satellite) return **HTTP 200 + parsed `/info`**. The fix works
  on firmware **1.3 and 1.2** (north COM7 is 1.2). Both `PARSEC-Server` and `esper-status-server`
  were restarted onto `b813354` on each satellite.
- Sample verified payload (east COM5): `boxName`, `bulbTime`, `sequencerDelays:[0,0,0,0,0,0]` (real
  numbers), `focusOutput`/`shutterOutput` (clean 6-bool arrays), `simpleMode`/`sequencerMode`,
  `freeMemory`, link fields — all correct. Empty `boxName` / zero delays on some boxes are legitimate
  hardware state (unconfigured boxes / simple mode), not bugs.

---

## Current verified state

| Repo | Branch | HEAD (= origin) | Notes |
|---|---|---|---|
| `esper-photo-control` (sub-module) | `update-2027` | `b813354` | both fixes; local == origin |
| monorepo `PARSEC-Monorepo` | `update-2027` | `f2b5929`+ (see `git log`) | deploy-agent entry-guard fix `bbe79da`, AGENTS.md, DEP0190 cleanup `f2b5929`, this doc update; local == origin |

All four satellites: `/status`, `/boxes`, `/boxes/:port/info` working; every box parsed.

---

## Open items / next steps  (prioritized)

1. **✅ RESOLVED (2027-01-01) — deploy-agent daemon not running/cycling under pm2.**
   Root cause + fix + rollout verification: see the "Resolution — deploy-agent daemon" section below.
   (Original report kept for the record: log last entry ~3:30 pm while it was ~5 pm; `pm2 restart`
   left no new startup line; zombie process — "online" but `main()` never invoked. The manual
   `--once` rollout runs were never proof of the daemon path. The benign `DEP0190` side-note was
   also fixed same session — see below.)

2. **Hardware control test** (carried from prior handoff / plan Stage 3): gated POST endpoints
   (`focus/start`, `shutter/release`, `capture`) still **not** exercised against real boxes — only read
   endpoints verified. Do when hardware is safe to fire.

3. **Commit-attribution omission (this session).** Standing rule requires every commit subject to start
   with `pi coding agent (in conjunction with Seth Berrier):`. Commits `1561ab9` + `b813354`
   (sub-module) and `ccd7d83` (monorepo) were made **without** the prefix. Not rewritten, because that
   needs a force-push that would cascade into the satellites (SHAs change under them). Flagged for
   Seth to decide (amend later, or accept). *The handoff commit itself uses the correct prefix.*

4. **Version bump** — ~~everything stays `0.1.0` until Seth says otherwise~~ **SUPERSEDED 2027-01-01:**
   the freeze is lifted. See `docs/VERSIONING-POLICY.md` for the lightweight semver rule. Seth still
   gives final sign-off on every bump. Next proposed: `esper-photo-control` `0.1.0 → 0.2.0`.

5. Plan Stage 3/4 leftovers: decide whether `esper-status-server` becomes a sub-module or stays a
   tracked directory; consider merging `update-2027` toward main when satisfied.

---

## Resolution — deploy-agent daemon (2027-01-01 session)

Open item #1, closed. Root cause, fix, rollout, and verification are recorded here.

**Root cause.** pm2 fork mode on Windows spawns the app as
`node <pm2>/lib/ProcessContainerFork.js` — pm2's own wrapper — so `process.argv[1]` is the
wrapper, never `deploy-agent.mjs`. The old entry guard
(`import.meta.url === pathToFileURL(argv[1]).href`) could therefore never hold under pm2, and
`main()` silently never ran: the process stayed "online" under pm2 while logging nothing and
deploying nothing — the zombie daemon on all 4 satellites. Same bug class as
esper-status-server's (fixed there via the `pm_id` check, monorepo `2e49bdd`).

**Fix (`bbe79da`).** The guard was extracted as an exported pure function
`shouldStartAgent({ argv1, moduleUrl, env })` in `tools/deploy-agent/deploy-agent.mjs`: start when
directly executed **or** pm2-managed (`pm_id` set, including empty string); library imports (unit
tests) stay dormant. 7 unit tests in `tools/deploy-agent/deploy-agent.test.mjs`. Verified
end-to-end in a sandboxed pm2 fork-mode daemon before rollout.

**Rollout + verification (all 4 satellites).** Per satellite:
`git pull --ff-only origin update-2027` + `pm2 restart deploy-agent`.
- **EAST** (verified first, in detail): fresh `deploy agent starting` log line at
  2027-01-01T19:11:17Z; `state.json` `lastCycle` advanced 19:12:08 → 19:12:53 (~45 s cadence);
  `networkOk: true`, `consecutiveFailures: 0`; first cycle silent (all repos current — no surprise
  deploys); `/status` unaffected (6/6 green).
- **north / south / west**: completed by Seth with the same procedure.
- Post-rollout cross-check from the workstation: all 4 `/status` endpoints 6/6 reachable, all
  devices green, fresh scans (2027-01-01 ~19:21Z).

**Operational notes going forward.**
- Auto-deploy is now live on all 4 satellites: a push to `update-2027` deploys to every satellite
  within ~45 s. Pushes should be deliberate (test on EAST first when possible).
- The agent updates its own code on disk via git pull but does **not** restart itself; changes to
  `tools/deploy-agent/` take effect only after a `pm2 restart deploy-agent` on each satellite.
- `state.json` bookkeeping notes (harmless): `repos[].sha` is only written when the agent itself
  moves a repo, so a manual `git pull` outside the agent leaves it stale — the update gate is a
  live local-vs-remote compare, not that field. Stale `npmInstallNeeded:*` keys from older agent
  versions are inert (current code never reads them).

**Same-session follow-up (`f2b5929`):** cosmetic Node `DEP0190` warning in `run()` — on Windows,
passing an args array with `shell:true` is deprecated (args concatenated without escaping). Fixed
via exported `buildSpawn()`: on Windows the command is pre-joined into a single string with empty
args (byte-identical to Node's own `[file].concat(args).join(' ')` shell path — verified empirically
on Node v26.15.1); POSIX path unchanged. 4 unit tests; 28/28 total pass.

---

## Standing rules (unchanged — see prior handoff for full text)

1. Commit subject prefix: `pi coding agent (in conjunction with Seth Berrier): <summary>`.
2. Confirm before each push (blanket approval covers the **deployment workstream** only; re-ask otherwise).
3. Scratch/temp work → `C:/PARSECTools/.workspace/`, cleaned up immediately after use.
4. Versions follow `docs/VERSIONING-POLICY.md` (lightweight semver). Agent proposes a bump +
   reasoning; Seth gives final sign-off before any `package.json` edit or CHANGELOG entry.
5. Pi client message-repeat bug: if messages appear duplicated, treat the **first** occurrence as authoritative.

---

## How to resume / verify in a new session

```bash
# Repo state
cd C:/PARSECTools && git status -sb && git log --oneline -6
cd esper-photo-control && git log --oneline -3    # expect HEAD b813354

# Satellite health (from workstation, through NAS proxy; -k for the internal self-signed cert)
curl -sk https://north-status.parsec.lan/status            # also east/south/west → 6 boxes each
curl -sk https://north-status.parsec.lan/boxes/COM10/info  # expect HTTP 200 + parsed JSON

# Deploy-agent daemon (ON a satellite) — now running; verify it cycles:
pm2 list
pm2 logs <deploy-agent-name> --lines 60 --nostream   # expect "deploy agent starting" + quiet cycles
grep lastCycle C:/PARSECTools/.deploy-agent/state.json   # advances ~every 45 s
```

Manual redeploy of one app on a satellite (if ever needed without the daemon):
```bash
cd C:/PARSECTools/esper-status-server
rm -rf node_modules/esper-photo-control
npm install "esper-photo-control@github:UWStout/esper-photo-control#update-2027"
pm2 restart esper-status-server
# verify the fix is present:
grep -q "groups.value.trim()" node_modules/esper-photo-control/lib/boxes/TriggerBox13.js && echo OK || echo OLD
```
