# Session Handoff — 2026-12-31 (esper `/info` fixes + satellite rollout)

**This is the current handoff.** It continues `docs/HANDOFF-2026-12-31.md` (satellite setup) and
`docs/PLAN-satellite-deployment.md` (the plan). Read this one first; it supersedes the "open items"
in the older doc where noted below.

Purpose: record the bug-hunting + fix + rollout work completed this session, the verified current
state of all four satellites, and the one deferred problem (deploy-agent daemon) for the next session.

---

## TL;DR

- Found and fixed **two real bugs** in `esper-photo-control` that broke `GET /boxes/:port/info`
  (HTTP 500 on every satellite) and caused **cold-connect serial stalls**.
- Updated the **deploy agent** to watch the library + deploy `esper-status-server`, with self-heal.
- **Rolled out to all 4 satellites and verified**: all 24 boxes now return parsed `/info` (HTTP 200).
- **Deferred (top open item):** the pm2 **deploy-agent daemon is not running/cycling** on the
  satellites. The rollout was done with manual `--once` runs, which does *not* prove the daemon works.
  Seth deferred it: *"There's a bigger problem there and I'm out of time."*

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
| monorepo `PARSEC-Monorepo` | `update-2027` | `ccd7d83` | submodule pointer + deploy agent; local == origin |

All four satellites: `/status`, `/boxes`, `/boxes/:port/info` working; every box parsed.

---

## Open items / next steps  (prioritized)

1. **🔴 Deploy-agent daemon is not running/cycling on the satellites — TOP PRIORITY, deferred by Seth.**
   - Symptom observed: `.deploy-agent/deploy-agent.log` last entry ~3:30 pm while it was ~5 pm; a
     `pm2 restart deploy-agent` produced no new startup log (the agent logs `deploy agent starting`
     unconditionally on boot, so a healthy restart would leave a fresh trace). Suggests the daemon is
     crashed / not registered under the expected pm2 name / not staying up.
   - **Important:** the successful rollout used manual `--once` runs. That proves the *code* works but
     says nothing about the watch-mode *daemon*. Do not assume auto-deploy is functional.
   - Seth: *"There's a bigger problem there and I'm out of time."* (root cause not yet investigated —
     he may already know what it is.) Next session: `pm2 list` + `pm2 logs <agent-name> --lines 60`
     on a satellite to see status/restart-count and the startup crash trace.
   - Benign side-note: running the agent emits Node `DEP0190` (shell:true arg passing in `run()`);
     cosmetic, not the cause.

2. **Hardware control test** (carried from prior handoff / plan Stage 3): gated POST endpoints
   (`focus/start`, `shutter/release`, `capture`) still **not** exercised against real boxes — only read
   endpoints verified. Do when hardware is safe to fire.

3. **Commit-attribution omission (this session).** Standing rule requires every commit subject to start
   with `pi coding agent (in conjunction with Seth Berrier):`. Commits `1561ab9` + `b813354`
   (sub-module) and `ccd7d83` (monorepo) were made **without** the prefix. Not rewritten, because that
   needs a force-push that would cascade into the satellites (SHAs change under them). Flagged for
   Seth to decide (amend later, or accept). *The handoff commit itself uses the correct prefix.*

4. **Version bump** — everything stays `0.1.0` until Seth says otherwise.

5. Plan Stage 3/4 leftovers: decide whether `esper-status-server` becomes a sub-module or stays a
   tracked directory; consider merging `update-2027` toward main when satisfied.

---

## Standing rules (unchanged — see prior handoff for full text)

1. Commit subject prefix: `pi coding agent (in conjunction with Seth Berrier): <summary>`.
2. Confirm before each push (blanket approval covers the **deployment workstream** only; re-ask otherwise).
3. Scratch/temp work → `C:/PARSECTools/.workspace/`, cleaned up immediately after use.
4. Versions stay `0.1.0` until user bumps.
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

# Deploy-agent daemon (ON a satellite) — the deferred problem:
pm2 list
pm2 logs <deploy-agent-name> --lines 60 --nostream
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
