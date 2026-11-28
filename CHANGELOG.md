# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.0] - Unreleased

### Fixed

- Idempotency keys could stay remembered for up to 90 days instead of 7. The
  expiry sweep re-read the same oldest 256 rows aged 7 to 90 days every hour
  (cleared rows stayed in its range) and had no continuation, so with a larger
  backlog newer keys were not cleared until older rows aged out. The sweep now
  reads only rows that may still hold a key, marks each one it visits, and
  schedules an immediate continuation when its batch is full, so every key is
  cleared by the first sweep after it turns 7 days old. Rows written before this
  release are covered too (see Changed).
- `register()` from `@vllnt/convex-wallet/test` accepts a host app's
  `convexTest(hostSchema, modules)` instance. It was typed against the
  component's own schema, so any host schema with tables of its own failed with
  TS2345. Type-only change; runtime behaviour is unchanged.
- The ledger retention sweep schedules an immediate continuation when a run
  fills its batch, so a backlog larger than one batch drains in one sweep
  instead of draining at most one batch per hour.
- `earn` and the receiver leg of `transfer` could lower a balance: when a
  currency's `max` was below the stored balance (for example after the host
  lowered it), the credit clamped down to `max`, debiting the subject and
  writing a negative `delta`. A credit now never lowers a balance; it is a no-op
  ledger row with `delta` 0.
- **Breaking:** an `idempotencyKey` recorded by a credit and reused on a debit
  (or the reverse) for the same subject and currency was treated as a replay,
  silently skipping the second operation. It now throws
  `IDEMPOTENCY_KEY_REUSED`; 0.1.0 returned success.
- **Breaking:** credits that would push a balance or `lifetimeEarned` past
  2^53 - 1 (where numbers lose precision) throw `BALANCE_OVERFLOW`; amounts
  above 2^53 - 1 throw `INVALID_AMOUNT`. 0.1.0 accepted them and stored an
  imprecise balance.
- **Breaking:** a `NaN` or negative `max` throws `INVALID_MAX`. 0.1.0 accepted
  it and could store a `NaN` balance.
- **Breaking:** empty `subjectRef`, `fromRef`, `toRef`, `currency`, `reason` or
  `idempotencyKey` on `earn`, `grant`, `spend` and `transfer` throw
  `INVALID_ARGUMENT`. 0.1.0 accepted them, so callers passing an empty string
  now get an error instead of success.
- The `/test` entry type-checks for consumers using `moduleResolution`
  `nodenext` (explicit `.js` relative imports, `vite/client` types).

### Added

- The npm package now ships its docs for coding agents: `docs/*.md`, `llms.txt`
  and `CHANGELOG.md` alongside `README.md`, so
  `node_modules/@vllnt/convex-wallet/` holds docs that match the installed
  version. `llms.txt` links to them with relative paths. A test fails CI if a
  required file is missing from the tarball or a contributor-only file is added.
- `docs/API.md` lists every entry point (`./react`, `./test`, `./convex.config`,
  `./_generated/component`) and the exported types.

### Changed

- **Breaking:** `earn`, `grant`, `spend` and `transfer` reject `subjectRef`,
  `fromRef`, `toRef`, `currency` and `idempotencyKey` longer than 256, and
  `reason` longer than 1024, with `INVALID_ARGUMENT`
  (`<name> must be at most N characters`). Length is JavaScript `.length`
  (UTF-16 code units: an emoji outside the Basic Multilingual Plane counts as 2,
  `é` as 1). This bounds stored row and index-key size. Rows stored earlier with
  longer values stay readable by `balance`, `balances` and `history`, and the
  sweep still prunes them; a write that names such a value now throws
  `INVALID_ARGUMENT` and changes nothing, and a retry of an event first recorded
  with a key over 256 throws instead of returning the replay. Shorten or hash
  longer values in the host before upgrading; hash `idempotencyKey` only for
  new events, or a retry of an old event is applied twice. A balance already
  held under a ref longer than 256 can be read but not changed after the
  upgrade, so move it to a shorter ref with `transfer` on 0.1.0 first.
- Schema (additive, no migration): `ledger` rows gain an optional `noKey` field
  and a `by_no_key_created` index used by the idempotency-key sweep. New rows
  written without a key get `noKey: true`; rows written before this release have
  no `noKey`, so the sweep visits each of them at most once and marks it,
  clearing any key it still holds. Existing deployments keep working without a
  backfill. On upgrade, the first sweep clears keys aged 7 to 90 days that were
  still being honoured, and the first deploy builds the new index, which takes
  longer on a large ledger.
- **Breaking:** `engines.node` is `>=20` (was `>=18`). The lowest supported
  `convex` peer (1.45) already requires Node 20, so Node 18 was never supported.
- Removed `llms-full.txt` from the repository; `llms.txt` is the single index.
  It was never part of the npm package.
- `typecheck:ci` (run by CI and publish) also type-checks the component, the
  `/test` entry, the example host app and every test file. The example app's
  relative imports now carry explicit `.js` extensions.
- The package-contents checker also rejects packed `.spec.mts` and `.spec.cts`
  files, and its own test suite (`scripts/test-check-package-contents.sh`) now
  runs in CI and in the publish quality gate.
- Test files are no longer included in the published package.
- `homepage` points to https://oss.vllnt.com/packages/convex-wallet; more
  `keywords`.
- Docs for coding agents: the README follows the shared @vllnt section layout
  (when to use, quick start, API table, common tasks, errors and fixes, limits
  and gotchas, compatibility, testing, security, links); `docs/API.md` has one
  heading per public export; `llms.txt` adds when to use, a link to the errors
  table and the ecosystem links; every public export has a TSDoc summary. The
  `package.json` description and keywords describe the package in search terms.
  `pnpm test:package` (run in CI) packs the package, checks the docs contract in
  `scripts/check-documentation.mjs`, and type-checks and runs every README
  example against the installed tarball. Comments only in `src/`; runtime
  behaviour is unchanged.
- Every push to `main` publishes a canary, without a repository-variable gate.
  Canaries still use the `canary` dist-tag only.
- Tooling: pnpm 10 with a release-age gate, tag-only stable releases with npm
  provenance, pinned CI actions, patched transitive dependencies.
- Release safety: the publish workflow runs `pnpm test:package` before every
  canary and stable publish. The 7-day release-age gate (`@vllnt/*` exempt)
  moved from the `package.json` `pnpm` field, which pnpm 10 ignores, to
  `pnpm-workspace.yaml`. Dependency updates are a manual pass under the same
  7-day rule; there is no update bot. The package-contents test suite also
  covers packed `.test.mts` and `.test.cts` files.
- `pnpm test:package` installs its consumer project under the same 7-day
  release-age gate (`@vllnt/*` exempt) and the same pnpm version as the
  repository.
- The component is now built and tested against `convex` 1.51 and `convex-test`
  0.0.73 (was 1.50 and 0.0.71). The `convex` peer range stays `^1.45.0`, and the
  published JavaScript and type declarations are unchanged.
- Development tooling: eslint 10, vitest 5.1.1, jsdom 31, pnpm 10.34.9 and
  `@vllnt/typescript` 3 (with its new strict flags except
  `exactOptionalPropertyTypes`, which stays off for now).
- Internal: CI and publish set up pnpm through Corepack, so every action in
  `ci.yml` and `publish.yml` is GitHub's own and pinned to a commit; the Privacy
  Guard's `checkout` and `setup-node` are pinned to commits too. CI cancels
  superseded pull-request runs only, never runs on `main`.

## [0.1.0] - 2026-09-01

### Changed

- Treat Convex `_generated` output as CLI-owned, exclude it from formatting, and
  expose a dedicated codegen script.
- Refresh all direct dependencies to their latest compatible releases for canary
  validation.
- Require `convex@^1.45.0` and update `convex-test` to `^0.0.56`.
- Bound ledger history reads to integer limits from 1 through 1000.

### Breaking (relative to the 0.1.0 canaries)

- `history` now throws `INVALID_LIMIT` for limits outside 1 through 1000 or for
  non-finite/non-integer values. Clamp explicit limits and `defaultHistoryLimit`
  to this range before upgrading.

### Fixed

- Skip redundant balance patches when a failed spend or transfer did not advance
  regeneration.

- **Ledger delta correctness** — `earn` and the receiver leg of `transfer` now
  record the actual balance change in `delta`, not the requested amount. When a
  credit is clamped by `max`, `delta` equals the real increase only.
- **Regen config validation** — `applyRegen` now throws `INVALID_REGEN` when
  `intervalMs`, `amount`, or `cap` is non-finite or non-positive, preventing
  `0 * Infinity = NaN` from corrupting `lastRegenAt`.
- **Regen below-stored guard** — `applyRegen` now ensures the projected balance
  is never reduced below `stored` (fixes the case where `stored > regen.cap`
  previously silently destroyed funds).

### Added

- **Idempotent spend** — `spend` now accepts an optional `idempotencyKey`. A
  replay of an already-recorded key returns the current balance without a second
  debit or ledger row, preventing double-charges on host retries.

- First release of `@vllnt/convex-wallet`.
- Per-currency `max` ceiling — credits clamp to it on `earn`, `grant`, and the
  receiver leg of `transfer`.
- Internal hourly `pruneLedger` cron (idempotent / at-least-once) that deletes
  ledger rows past the retention window and expires idempotency keys past the
  idempotency window; configurable windows on direct call.

### Security / Fixed

- **Amount guards (abuse)** — `earn` / `grant` / `spend` / `transfer` now reject
  non-finite or non-positive amounts with `INVALID_AMOUNT`. Closes a mint
  exploit where a negative `spend` credited funds, and balance corruption from
  `NaN` / `Infinity`.
- **Server-sourced time** — the host no longer supplies `now`; every mutation
  and query reads `Date.now()` server-side, so a forged/stale clock cannot drive
  extra regen. Removed the `*At` example wrappers.
- **Monotonic regen** — `applyRegen` never advances the regen pointer past `now`
  and treats a backwards/equal clock as a no-op (no over-regen, no rewind).
- **Per-`(subject, currency)` idempotency** — the `by_idem` index is re-keyed to
  `(subjectRef, currency, idempotencyKey)` so a key reused across subjects or
  currencies is independent and no longer silently drops a legitimate grant.
- **Self-transfer guard** — `transfer` with `fromRef === toRef` returns
  `SELF_TRANSFER` instead of debiting-then-crediting one row.
- **Regen-aware `balances()`** — the multi-currency overview now applies each
  currency's regen (via a client-passed map), matching `balance()` (no stale
  divergence).

### Changed

- Failure results carry a typed `code` (`INSUFFICIENT` | `SELF_TRANSFER`)
  instead of a free-text `reason`; `reason` remains the human ledger note.
