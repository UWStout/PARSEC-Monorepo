# PARSEC Deploy Agent

Satellite-side auto-deployer: polls GitHub for new commits on the tracked
branch (`update-2027`), pulls them into this mono-repo clone, refreshes npm
dependencies when code lands, and restarts pm2-managed services.

Outbound-only (git ls-remote / fetch over HTTPS), so it works through the
double-NAT satellite network without any router changes. Network failures are
logged and retried on the next cycle — the agent never crashes the box.

## Layout

```
tools/deploy-agent/
  deploy-agent.mjs     # the agent (Node >= 18, zero dependencies)
  deploy.config.json   # what to track, how often, what to restart
```

Runtime artifacts live in `<repoRoot>/.deploy-agent/` (gitignored):
`deploy-agent.log`, `state.json`, `lock`.

## What one cycle does

1. For each repo in `config.repos`: compare local HEAD with `origin/<branch>`
   (`git ls-remote`). If behind: fetch + fast-forward pull; if the local branch
   diverged, **hard reset to origin** with a warning (satellites are
   deterministic test machines — don't keep local edits here).
2. If `esper-photo-control` updated → deterministic re-resolve in the server
   dir: remove its `package-lock.json` entry + `node_modules` copy, then
   `npm install` (fetches branch HEAD over HTTPS codeload; no SSH keys needed
   on the satellite — verified). If the server repo's own package files
   changed, or `node_modules` is missing → `npm install`.
3. If code landed **and** npm work succeeded → `pm2 restart <apps>`.

## Configuration (`deploy.config.json`)

| Key | Meaning |
|---|---|
| `branch` | Branch every repo tracks (default `update-2027`) |
| `pollIntervalSeconds` | Seconds between cycles |
| `repos[]` | `name` + `path` (relative to repo root) of each tracked repo |
| `npm.dir` | Directory where npm install/update runs (the server) |
| `npm.esperPackage` | Package name refreshed when the ESPER repo moves |
| `pm2.restartApps` | pm2 app names restarted after a successful deploy |
| `timeoutsSeconds` | Per-operation timeouts (lsRemote/git/npmInstall/npmUpdate/pm2) |

## Running it

### Manual single cycle (testing)

```powershell
cd C:\PARSECTools\tools\deploy-agent
node deploy-agent.mjs --once
```

Watch `.deploy-agent/deploy-agent.log` and `git log` in each repo.

### As a service (pm2) — recommended

One-time setup on the satellite (admin PowerShell):

```powershell
npm install -g pm2
# NOTE: do NOT run `pm2 startup` — that is the Linux mechanism. On Windows,
# boot persistence uses a scheduled task; see docs/satellite-pm2-setup.md step 6.
cd C:\PARSECTools\nodejs-canon-control-server
npm install            # first time only
npm run monit          # registers + starts PARSEC-Server per ecosystem.config.cjs
```

Then register the agent itself:

```powershell
cd C:\PARSECTools\tools\deploy-agent
pm2 start deploy-agent.mjs --name deploy-agent
pm2 save               # persists both apps so `pm2 resurrect` / boot works
```

Check with `pm2 list` and `pm2 logs deploy-agent`.

## Notes & limitations

- Submodules are tracked **by branch HEAD**, not by the parent's recorded
  pointer — pushing to a submodule deploys immediately. (The parent pointer
  should still be bumped for bookkeeping, but it is not what gates deploys.)
- The lockfile records esper as `git+ssh://...#<sha>` — that is npm's canonical
  label for GitHub git-deps; actual fetching uses HTTPS tarballs and works on
  machines without SSH keys (verified with `GIT_SSH_COMMAND=false`).
- `napi-canon-cameras` changes do NOT reach the server automatically: the
  server consumes it as a checked-in `.tgz` (`node_packages/`). Rebuilding and
  committing that tarball is a manual step for now.
- `Metashape-Scripts` is not tracked (no `update-2027` branch yet).
- The agent restarts only apps listed in `pm2.restartApps`, **in order** — a
  failure on one app aborts the remaining restarts, so keep `PARSEC-Server`
  first. Add `esper-status-server` to the list only after it is registered on
  every satellite (see docs/satellite-pm2-setup.md steps 3 and 5).