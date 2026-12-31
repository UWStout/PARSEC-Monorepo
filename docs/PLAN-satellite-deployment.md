# Plan — Satellite Auto-Deployment & ESPER Status Server

Status as of 2026-12-31. Companion doc: `docs/HANDOFF-2026-12-31.md` (session record, rules, commit list).

## Goal

Make the 4 satellite workstations (north, east, south, west) self-updating and remotely observable:

1. Push changes to `update-2027` → satellites automatically pull, reinstall deps, and restart services.
2. A standalone REST server on each satellite reports ESPER trigger-box status and — when explicitly enabled — can send **half-release (autofocus)** and **full-release (capture)** commands remotely, so hardware can be tested without RustDesk or walking to the machine.

## Stages

### Stage 1 — Local work ✅ DONE
- [x] `esper-photo-control`: dependency updates, UART-alternative evaluation, lint migration to neostandard (commit `60fd7d1`, branch `update-2027`).
- [x] `nodejs-canon-control-server`: git-dependency on `esper-photo-control@update-2027` verified to install over HTTPS without SSH keys (commit `cf0ead7`).
- [x] Build `tools/deploy-agent` (watch-mode pull + npm install + pm2 restart; `--once` for manual cycles).
- [x] Build `esper-status-server` v0.1.0: `/status`, `/boxes`, `/boxes/:port/info` read endpoints; gated `focus/start|stop`, `shutter/release`, `capture` POST endpoints (403 unless `--enable-control`); mock mode; 10 tests passing; lint clean.
- [x] pm2 entry-guard bug found & fixed (`2e49bdd`): under Windows pm2, `argv[1]` may be pm2's wrapper → `main()` never ran. Fix: also start when `process.env.pm_id` is set.

### Stage 2 — Satellite bring-up ✅ DONE (all 4 satellites)
- [x] Clone monorepo at `C:\PARSECTools` on each satellite (north first; internet-sharing had to be restarted there).
- [x] pm2 registered: `PARSEC-Server` (camera server) + `esper-status-server` (with `--enable-control`).
- [x] Deploy agent running in watch mode on all 4 (polls every 45 s).
- [x] NAS reverse proxy: `https://<sat>-status.parsec.lan` → `http://localhost:8791` (backend must be **plain http**).
- [x] North verified end-to-end: pm2 banner, port bound, `/status` returns 6 boxes. User confirmed all four working.

### Stage 3 — Verification & hardening ⏳ IN PROGRESS (paused for client-bug debugging)
- [ ] **Hardware control test**: exercise gated POST endpoints against real boxes (`POST /boxes/:port/focus/start`, `shutter/release`) when hardware is safe to fire. Only read endpoints verified so far.
- [ ] **Add `esper-status-server` to `tools/deploy-agent/deploy.config.json` → `pm2.restartApps`** (currently only `PARSEC-Server`) so status server restarts cleanly after updates. pm2 preserves registered args on restart, so `--enable-control` survives.
- [ ] Optional end-to-end deploy-agent test: push a trivial commit, confirm all 4 satellites auto-pull and restart (proposed earlier; user hadn't answered).
- [ ] Decide whether `esper-status-server` should become a proper sub-module or stay a tracked directory in the parent repo.

### Stage 4 — Release hygiene (deferred by user)
- [ ] Version bump (everything stays `0.1.0` until user says otherwise).
- [ ] Consider merging `update-2027` work toward main when satisfied.

## Constraints & decisions log

| Decision | Rationale |
|---|---|
| Control endpoints gated by launch-time CLI switch (`--enable-control`) | User choice (m00190); prevents accidental hardware actuation from monitoring traffic. |
| Half-release + full-release are the key commands | User's autofocus/capture workflow (m00190). |
| Git-deps over HTTPS (codeload tarballs), no SSH on satellites | Verified install works with SSH blocked; simpler satellite setup. |
| NAS reverse proxy backend = plain http | esper-status-server speaks HTTP only; https backend rule failed until fixed. |
| `Metashape-Scripts` untouched | User instruction (m00188). |
| pm2 entry guard checks `pm_id` in addition to argv[1] | Windows pm2 wrapper breaks path comparison; symptom was "online" process, no logs, no bind. |

## Operational quick-reference

```bash
# On a satellite (PowerShell):
cd C:\PARSECTools && git pull                 # or let the deploy agent do it
pm2 restart esper-status-server               # args (--enable-control) are preserved
pm2 logs esper-status-server --lines 10 --nostream   # expect "listening on http://0.0.0.0:8791" + "Control endpoints: ENABLED"
curl http://localhost:8791/status             # box overview

# From workstation, through NAS proxy:
https://north-status.parsec.lan/status        # (also east/south/west)

# Gated control (hardware WILL move — only when safe):
curl -X POST https://north-status.parsec.lan/boxes/<uri-encoded-port>/focus/start
```

Local dev of the status server:
```bash
cd C:/PARSECTools/esper-status-server
npm test && npm run lint
npm run start:mock        # mock boxes, no hardware needed
```