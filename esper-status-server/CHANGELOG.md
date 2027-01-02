# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Versioning policy: see `../docs/VERSIONING-POLICY.md` in the PARSEC monorepo.

## [0.2.0] - 2027-01-02

First conscious release under the new versioning policy. Bundles a bug fix and a
new feature, both validated on real hardware across all four PARSEC satellites.

### Added

- **Build-info on the `/` endpoint** (`3b8ea0d`). The root `/` route now reports a
  `build` object alongside `version`, sourced from a `.deploy-agent/build-info.json`
  stamp written by the deploy agent at deploy time (Option B, stamp-at-deploy). It
  carries the authoritative monorepo + `esper-photo-control` library git SHAs, the
  library version, and a deploy timestamp. No runtime `git` dependency or per-request
  subprocess — deliberate, because these satellites' pm2 runtime environments have
  already bitten us once with PATH assumptions. Graceful fallback: when the stamp is
  missing (e.g. a manual run that bypassed the deploy agent), `/` still reports the
  server version and marks `build.available: false` rather than failing.
- **Runtime version reading.** The server's `version` is now read from its own
  `package.json` at runtime instead of a hardcoded constant, so it can never go
  stale again and the `/` endpoint genuinely distinguishes builds.

### Fixed

- **pm2 entry guard** (`2e49bdd`). Under pm2 fork mode on Windows the child is spawned
  as pm2's own `ProcessContainerFork.js` wrapper, so `process.argv[1]` is never this
  script and a direct-execution-only guard would silently skip `main()` — the process
  stayed "online" under pm2 while binding nothing. The guard now also starts when the
  `pm_id` env var is set (pm2 injects it into every managed app).

## [0.1.0] - 2026-12-30

Pre-policy baseline ("not yet released" marker). Initial standalone ESPER trigger-box
status & control server: read-only `/`, `/status`, `/boxes`, `/boxes/:port/info` routes,
plus opt-in (`--enable-control`) focus/shutter/capture control endpoints. Deployed to the
PARSEC satellites.

[0.2.0]: https://github.com/UWStout/PARSEC-Monorepo/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/UWStout/PARSEC-Monorepo/releases/tag/v0.1.0