# Versioning Policy — PARSEC low-level libraries

**Applies to:** `esper-photo-control`, `napi-canon-cameras`, and (by extension) any package in the
PARSEC monorepo that gets deployed to the satellites.

**Status:** Adopted 2027-01-01. This replaces the old "versions stay `0.1.0` until Seth says
otherwise" rule. Seth still gives final sign-off on every version change (see *Approval* below) —
the goal is that he stays aware of what is changing, not that every bump needs a debate.

---

## Why we version at all

These libraries are consumed by our own code (the satellites install them via
`github:UWStout/<repo>#update-2027`). There is no public npm registry and no third-party
dependents. So version numbers are not for outsiders — they are for **us**: they let the deploy
agent, the `/` build-info endpoint, and humans tell "did anything meaningful change?" at a glance,
instead of diffing commit SHAs.

Because of that, we keep the strategy **lightweight**. We are deliberately NOT adopting full
release engineering (changesets, semantic-release, CI-driven tagging) — that machinery is for teams
with many contributors and automated publishing, and it would fight our workflow.

---

## The bump rule

Bump based on **what changed relative to the last release**, using the standard semver meanings but
applied loosely:

| Bump | When | Example in our repos |
|------|------|----------------------|
| **MAJOR** (`x.0.0`) | Breaking change to the public API — a removed/renamed export, changed function signature, changed return shape. | Only when we deliberately break how the library is called. Rare pre-1.0. |
| **MINOR** (`0.x.0`) | New backward-compatible functionality — new endpoint, new method, new option. | The `/info` fixes; the new `/` build-info endpoint. |
| **PATCH** (`0.0.x`) | Backward-compatible bug fixes, no new features. | The two `/info` structured-response parsing bugs. |

### Three things that make it actually work

1. **Tie the bump to the change, not the calendar.** Don't "bump every sprint." Bump when a commit
   logically belongs in a release. This keeps versions meaningful.
2. **Read the version from `package.json` at runtime — never hardcode it.** Then bumping is just
   editing `package.json`, and the `/` endpoint + deploy agent automatically reflect it. No code
   changes needed to "release."
3. **Use a `CHANGELOG.md` as the source of truth, not version arithmetic.** With a small team the
   risk isn't computing the next number wrong — it's forgetting what changed. A Keep-a-Changelog
   style `CHANGELOG.md` per library means the version number is just a label on a section you
   already wrote.

### What we deliberately do NOT do

- **No full release engineering** (changesets / semantic-release / CI tagging). Overkill here.
- **No premature MAJOR.** We are pre-1.0; everything is allowed to be unstable. Reserve MAJOR for
  when we decide the API is "stable enough to promise."

---

## Approval

Seth gives final sign-off on every version change. The agent should **propose** a bump (with the
reasoning mapped to the table above) and wait for confirmation before editing `package.json` or
writing a CHANGELOG entry. This keeps Seth aware of what is changing so nothing is surprising.

---

## Current state / history

- Baseline: all libraries were pinned at `0.1.0` (the "not yet released" marker) through the
  2026-12-31 `/info` fixes rollout.
- **Next proposed bump:** `0.2.0` for `esper-photo-control` — captures the two `/info` parsing bug
  fixes (PATCH-class) plus the new build-info work (MINOR-class), bundled as the first conscious
  "release." *Pending Seth's approval.*
- A `CHANGELOG.md` should be started for each library at that point, capturing `0.1.0 → 0.2.0`.

---

## Related

- Build-info endpoint design (the thing that makes versions remotely checkable): see the
  `/` endpoint work in `esper-status-server` — returns `version` (from package.json) plus a `build`
  object with the monorepo + submodule git SHAs and deploy timestamp.