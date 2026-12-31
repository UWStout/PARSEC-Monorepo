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
  deploy-agent.mjs       # the agent (Node >= 18, zero dependencies)
  deploy.config.json     # what to track, how often, which apps to deploy
  deploy-agent.test.mjs  # unit tests for the deploy decision logic (node --test)
```

Runtime artifacts live in `<repoRoot>/.deploy-agent/` (gitignored):
`deploy-agent.log`, `state.json`, `lock`.

## What one cycle does

1. For each repo in `config.repos`: compare local HEAD with `origin/<branch>`
   (`git ls-remote`). If behind: fetch + fast-forward pull; if the local branch
   diverged, **hard reset to origin** with a warning (satellites are
   deterministic test machines — don't keep local edits here).
2. For each app in `config.apps`, decide whether it is affected:
   - its `esperPackage` (esper-photo-control) repo moved, or
   - its `sourceRepo` moved with changes under its `sourcePath` (if set).
3. For each affected app, reconcile dependencies then restart its services:
   - library moved → deterministic re-resolve in the app dir: remove its
     `package-lock.json` entry + `node_modules` copy of the package, then
     `npm install` (fetches branch HEAD over HTTPS codeload; no SSH keys
     needed on the satellite — verified). This also installs any other
     package.json/lock changes that landed with the source update.
   - only the app's own package files moved → `npm install`.
   - code-only change → no npm work.
   Then `pm2 restart <app.pm2Apps>`, but only if that app's dependency work
   succeeded. Apps are independent: a failure on one does not block the others.

## Configuration (`deploy.config.json`)

| Key | Meaning |
|---|---|
| `branch` | Branch every repo tracks (default `update-2027`) |
| `pollIntervalSeconds` | Seconds between cycles |
| `repos[]` | `name` + `path` (relative to repo root) of each tracked repo |
| `apps[]` | Deployable services — see below |
| `timeoutsSeconds` | Per-operation timeouts (lsRemote/git/npmInstall/npmUpdate/pm2) |

### `apps[]` entries

| Key | Meaning |
|---|---|
| `name` | Label used in logs |
| `dir` | Working directory (relative to repo root) for npm work |
| `pm2Apps` | pm2 process names restarted when this app is redeployed |
| `esperPackage` | Git dep re-resolved when that library's repo moves (e.g. `esper-photo-control`) |
| `sourceRepo` | Tracked repo whose changes indicate an app code change |
| `sourcePath` | Optional path prefix within `sourceRepo`; only changes under it count (for services that live inside the mono-repo, e.g. `esper-status-server`) |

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
- Each app's services are restarted independently; a failure restarting one
  app is logged and does not block the others. Within an app, `pm2Apps` are
  restarted in order.
- `esper-status-server` is deployed as an app whose code lives **inside the
  mono-repo** (it is not its own submodule), so it is tracked via
  `sourceRepo: "monorepo"` + `sourcePath: "esper-status-server"`.
- **Rollout:** the running agent loads its code + config once at startup. After
  this change lands, do a one-time `pm2 restart deploy-agent` on each satellite
  so it picks up the new app-driven logic (until then the old agent keeps
  deploying only `PARSEC-Server`). See docs/satellite-pm2-setup.md step 5.