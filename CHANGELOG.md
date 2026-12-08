# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- Internal: code meets @vllnt/eslint-config 2.4.0 and @vllnt/typescript with no
  loosening; no API change.

## [0.2.1] - 2026-12-02

### Changed

- Internal: the privacy check gives the same result on macOS as on Linux
  (unsupported pattern forms are refused instead of silently missing); scripts
  run on macOS bash 3.2; CI fails red on an invalid private-pattern secret line.
- Internal: the dev-only minimatch override moves to 11.0.9 (fixes
  GHSA-cf2h-pxjq-68xw in dev tooling; the published package is unchanged).

### Fixed

- A `regen.cap` above 2^53 - 1 no longer pushes a balance past it (where a
  spend stopped lowering the balance and every credit threw
  `BALANCE_OVERFLOW`); such a cap now acts as 2^53 - 1. Upgrade note: a
  balance that 0.2.0 already stored above 2^53 - 1 stays there, because no
  migration runs and regen never lowers a balance. Every credit on it throws
  `BALANCE_OVERFLOW` until spends bring it back to 2^53 - 1 or below. Above
  2^53 - 1 the result of a spend is rounded to a number the balance can hold
  (a multiple of 2 just above 2^53), so a spend of less than half that step
  does not lower it. This can only happen when a `regen.cap` above 2^53 - 1
  let the balance plus `regen.amount` times the ticks pass 2^53 - 1.
- A credit no longer throws `BALANCE_OVERFLOW` because the hidden
  `lifetimeEarned` counter would pass 2^53 - 1 while the balance itself is
  small. The lifetime counters now stop at 2^53 - 1.
- Energy spent from a full regen balance now takes one whole `intervalMs` to
  come back, instead of returning at the next tick of an old phase (as soon as
  1 ms later).

## [0.2.0] - 2026-11-28

### Added

- The npm package now ships its docs for coding agents: `docs/API.md`,
  `llms.txt` and `CHANGELOG.md` alongside `README.md`, so
  `node_modules/@vllnt/convex-wallet/` holds docs that match the installed
  version. `llms.txt` links to them with relative paths.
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
  longer values in the host before upgrading; hash `idempotencyKey` only for new
  events, or a retry of an old event is applied twice. A balance already held
  under a ref longer than 256 can be read but not changed after the upgrade, so
  move it to a shorter ref with `transfer` on 0.1.0 first.
- **Breaking:** an empty `subjectRef`, `fromRef`, `toRef`, `currency`, `reason`
  or `idempotencyKey` on `earn`, `grant`, `spend` and `transfer` throws
  `INVALID_ARGUMENT`; 0.1.0 accepted it. Pass non-empty strings.
- **Breaking:** an `idempotencyKey` recorded by a credit and reused on a debit
  (or the reverse) for the same subject and currency throws
  `IDEMPOTENCY_KEY_REUSED`; 0.1.0 treated it as a replay and silently skipped
  the second operation. Use a distinct key per operation, for example prefixed
  with the operation name.
- **Breaking:** an `amount` above 2^53 - 1 throws `INVALID_AMOUNT`, and a credit
  that would push a balance or its lifetime-earned counter past 2^53 - 1 throws
  `BALANCE_OVERFLOW`; 0.1.0 stored an imprecise balance. Credit less, or use a
  larger unit.
- **Breaking:** a `NaN` or negative `max` throws `INVALID_MAX` on `earn`,
  `grant` and `transfer`; 0.1.0 accepted it and could store a `NaN` balance. Set
  `max` to a number of 0 or more, or leave it out.
- **Breaking:** `engines.node` is `>=20` (was `>=18`). The lowest supported
  `convex` peer (1.45) already requires Node 20, so Node 18 was never supported.
  Use Node 20 or later (Node 22 or later with `convex` 1.49 and newer).
- The `convex` peer range stays `^1.45.0`, and `react >=18` stays an optional
  peer.
- Schema (additive, no migration): `ledger` rows gain an optional `noKey` field
  and a `by_no_key_created` index used by the idempotency-key sweep. New rows
  written without a key get `noKey: true`; rows written before this release have
  no `noKey`, so the sweep visits each of them at most once and marks it,
  clearing any key it still holds. Existing deployments keep working without a
  backfill. On upgrade, the first sweep clears keys aged 7 to 90 days that were
  still being honoured, and the first deploy builds the new index, which takes
  longer on a large ledger.
- The `balances` component query also accepts its per-currency `regen` rules as
  a `{ currency, regen }` list, which the `Wallet` client now sends. The record
  form is still accepted.
- Test files are no longer included in the published package.
- `homepage` points to https://oss.vllnt.com/packages/convex-wallet; the
  `package.json` description and keywords describe the package in search terms.
- Docs: the README follows the shared @vllnt section layout (when to use, quick
  start, API table, common tasks, errors and fixes, limits and gotchas,
  compatibility, testing, security, links), `llms.txt` adds when to use and a
  link to the errors table, and every public export has a TSDoc summary.
- Internal: CI, release and test tooling (pnpm 10 with a 7-day release-age gate,
  pinned actions, a canary on every push to `main`, a packed-package and docs
  test before every publish, development against `convex` 1.51); none of it
  changes runtime behaviour.

### Fixed

- `Wallet.balances` threw on every call in two cases: when the client configured
  `regen` for a currency whose name is not a valid Convex field name (for example
  `énergie` or `$gems`), because the rules were sent as an object keyed by
  currency; and, with or without `regen`, when the subject held a currency named
  like a built-in object property (for example `constructor` or `toString`),
  which threw `INVALID_REGEN`. The rules are now sent as a list and looked up by
  exact name, so any currency string works.
- Idempotency keys could stay remembered for up to 90 days instead of 7. The
  expiry sweep re-read the same oldest 256 rows aged 7 to 90 days every hour
  (cleared rows stayed in its range) and had no continuation, so with a larger
  backlog newer keys were not cleared until older rows aged out. The sweep now
  reads only rows that may still hold a key, marks each one it visits, and
  schedules an immediate continuation when its batch is full, so every key is
  cleared by the first sweep after it turns 7 days old. Rows written before this
  release are covered too (see Changed).
- The ledger retention sweep schedules an immediate continuation when a run
  fills its batch, so a backlog larger than one batch drains in one sweep
  instead of draining at most one batch per hour.
- `earn` and the receiver leg of `transfer` could lower a balance: when a
  currency's `max` was below the stored balance (for example after the host
  lowered it), the credit clamped down to `max`, debiting the subject and
  writing a negative `delta`. A credit now never lowers a balance; it is a no-op
  ledger row with `delta` 0.
- `register()` from `@vllnt/convex-wallet/test` accepts a host app's
  `convexTest(hostSchema, modules)` instance. It was typed against the
  component's own schema, so any host schema with tables of its own failed with
  TS2345. Type-only change; runtime behaviour is unchanged.
- The `/test` entry type-checks for consumers using `moduleResolution`
  `nodenext` (explicit `.js` relative imports, `vite/client` types).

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
