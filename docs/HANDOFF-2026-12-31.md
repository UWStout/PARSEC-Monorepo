# Session Handoff — 2026-12-31

Purpose: resume work in a fresh session after the client-repeat debugging detour.
Companion doc: `docs/PLAN-satellite-deployment.md` (the plan we were executing).

## Who / what this repo is

- Mono-repo at `C:/PARSECTools` (GitHub: `UWStout/PARSEC-Monorepo`), working branch **`update-2027`**.
- Owner: Seth Berrier (teacher; author of `esper-photo-control`). PARSEC = high-altitude balloon payload camera system with 4 satellite workstations (**north, east, south, west**) driving Canon cameras via ESPER trigger boxes (FTDI/USB serial).
- Sub-modules: `esper-photo-control`, `nodejs-canon-control-server`, `napi-canon-cameras`, `nodejs-canon-control-client`, `Metashape-Scripts` (**leave Metashape-Scripts untouched** — user decision, m00188).
- Plain tracked directory (NOT a submodule): `esper-status-server/`, `tools/deploy-agent/`.

## Standing rules (user-imposed)

1. **Commit attribution**: every commit subject starts with `pi coding agent (in conjunction with Seth Berrier): <summary>`.
2. **Confirm before each push** — user approves pushes individually (a blanket "yes I do approve all pushes" was given for the deployment workstream only; re-ask otherwise).
3. Scratch/temp work goes in `C:/PARSECTools/.workspace/` and is cleaned up immediately after use.
4. Versions stay at `0.1.0` until user says to bump.
5. User's pi client has a message-repeat bug (suspected Billion-context related); he is debugging offline. If messages appear duplicated, treat the first occurrence as authoritative.

## What was completed this session

### 1. `esper-photo-control` (sub-module, branch `update-2027`, commit `60fd7d1`)
- Dependency updates; evaluated UART alternatives (conclusion recorded in earlier session history).
- Linting migrated to **neostandard** (`eslint ^10.17.0` + `neostandard ^0.14.2`, flat config `eslint.config.js`; scripts `lint` / `lint:fix`).
- Dependency on `serialport ^13.0.0` with `allowScripts` entry for `@serialport/bindings-cpp@13.0.0`.

### 2. `nodejs-canon-control-server` (sub-module, branch `update-2027`, commit `cf0ead7`)
- Now depends on `esper-photo-control` via **git dependency pinned to the `update-2027` branch** (verified: npm fetches GitHub git-deps over HTTPS codeload tarballs even with SSH blocked — no SSH keys needed on satellites).

### 3. `tools/deploy-agent/` (new)
- Watch-mode agent (`deploy-agent.mjs`, `--once` for a single cycle): polls `origin/update-2027` every 45 s, pulls the monorepo + sub-modules, runs `npm install` in `nodejs-canon-control-server`, restarts pm2 apps listed in `deploy.config.json` → `pm2.restartApps: ["PARSEC-Server"]`.
- Config: `tools/deploy-agent/deploy.config.json` (branch, poll interval, repo list, npm dir, timeouts).
- **Running on all 4 satellites** — this is why a manual `git pull` on north once said "already up to date" (agent had already pulled).

### 4. `esper-status-server/` (new, v0.1.0, tracked in parent repo)
Standalone REST server reporting ESPER trigger-box status; control endpoints gated behind a CLI switch (user decision m00190: half-release = autofocus, full-release = capture are the two key commands; gating = command-line switch at launch).

- Files: `src/statusServer.js` (server + routing + CLI), `src/boxManager.js`, `src/mockTriggerBox.js`, tests (10, all passing), `package.json` scripts: `start`, `start:mock`, `start:control`, `lint`, `test`.
- Routes (`src/statusServer.js` ~line 175+):
  - `GET /` — name/version/controlEnabled/endpoints list
  - `GET /status` — all boxes overview (north reported **6 boxes**)
  - `GET /boxes` — serial port list
  - `GET /boxes/:port/info` — per-box details (port must be URI-encoded)
  - `POST /boxes/:port/focus/start|stop` — half-release (autofocus), **gated**
  - `POST /boxes/:port/shutter/release` — full-release (capture), **gated**
  - `POST /boxes/:port/capture` — **gated**
  - Gated routes return 403 unless launched with `--enable-control`.
- CLI: `--enable-control`, `--mock`, `--port <n>` (default **8791**), `--host <addr>` (default `0.0.0.0`), `--timeout <ms>`, `--help`. Plain HTTP.
- Entry-guard fix (commit `2e49bdd`): under pm2 on Windows, `process.argv[1]` can be pm2's wrapper instead of the script, so the old `import.meta.url === invokedHref` check silently skipped `main()` — process stayed "online" with zero logs and nothing bound. Fix: also start when `process.env.pm_id !== undefined`. Library imports (tests) remain dormant.

### 5. Satellite deployment — DONE on all 4 satellites
- Monorepo cloned at `C:\PARSECTools` on each satellite; deploy agent running in watch mode.
- pm2 manages `PARSEC-Server` (camera server, HTTPS on port 42424 with certs from `certificate-generator/`) and `esper-status-server` (registered with `--enable-control`, script path `C:\PARSECTools\esper-status-server\src\statusServer.js`).
- NAS reverse proxy: `https://<sat>-status.parsec.lan` → `http://localhost:8791` on each satellite. **Backend must be plain http** (user initially had https configured — fixed).
- User confirmed (m00364): "all is setup and working for all four satellites." North verified end-to-end: banner in pm2 logs, port bound, `curl localhost:8791/status` → 6 boxes.

### 6. Misc
- Created `C:/Users/berriers/.pi/agent/keybindings.json`: submit = `ctrl+enter`, newLine = enter/shift+enter/ctrl+j (user was accidentally sending truncated messages).
- Docs added: `docs/satellite-pm2-setup.md`, deploy-agent README fixes for Windows.

## Key commits on `update-2027` (parent repo, newest first)

```
2e49bdd  start server under pm2 (entry-guard fix)
bdd7be9  Adding satellite deploy script to help update.   (user's own commit)
2c052aa  add satellite pm2 setup guide; fix deploy-agent README for Windows
02f2177  add esper-status-server
a6f8222  track nodejs-canon-control-server @ cf0ead7
352f71e  add satellite deploy agent
4e13eb5  create update-2027 integration branch
```

All pushed to `origin/update-2027`. Working tree clean at handoff.

## Open items / next steps (see plan doc for detail)

1. **Hardware control test**: gated POST endpoints (`focus/start`, `shutter/release`) have NOT been exercised against real boxes yet — only `/status` was verified. Do this when hardware is safe to fire.
2. **Add `esper-status-server` to `deploy.config.json` → `pm2.restartApps`** so the deploy agent restarts it after updates (currently only `PARSEC-Server`). Note: restarting via pm2 preserves registered args (`--enable-control`), so this is safe once added.
3. Version bump when user says so.
4. Client-repeat bug — user debugging offline; unrelated to repo work.

## How to resume in a new session

Read this file + `docs/PLAN-satellite-deployment.md`, then check live state:
```bash
cd C:/PARSECTools && git status -sb && git log --oneline -5
cd esper-status-server && npm test && npm run lint
```