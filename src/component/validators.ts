import { v } from "convex/values";

/**
 * Optional per-call time-regen rule, injected by the client from its
 * per-currency config. The component itself is config-less.
 */
export const regenArgument = v.optional(
  v.object({
    amount: v.number(),
    cap: v.number(),
    intervalMs: v.number(),
  }),
);

/**
 * Optional per-currency credit cap. A credit that would carry the balance above
 * `max` is clamped to `max`; an `earn`/`grant`/receive leg already at or above
 * `max` adds nothing. Does not cap regen and never lowers a balance.
 */
export const maxArgument = v.optional(v.number());

const regenObject = v.object({
  amount: v.number(),
  cap: v.number(),
  intervalMs: v.number(),
});

/**
 * Per-currency regen rules for the multi-currency {@link queries.balances} read.
 * The client sends a list of `{ currency, regen }`, because a currency is an
 * opaque string and need not be a valid Convex field name (`é`, a leading `$`).
 * The record form is still accepted from direct callers.
 */
export const regenMapArgument = v.optional(
  v.union(
    v.array(v.object({ currency: v.string(), regen: regenObject })),
    v.record(v.string(), regenObject),
  ),
);

/** Stable, code-tagged failure reasons. `reason` (free text) is the ledger note. */
export const errorCode = v.union(
  v.literal("INSUFFICIENT"),
  v.literal("SELF_TRANSFER"),
);

/**
 * Result of a spend/transfer that may be rejected. `code` carries a stable
 * machine-readable tag when `ok` is false; absent on success.
 */
export const spendResult = v.object({
  balance: v.number(),
  code: v.optional(errorCode),
  ok: v.boolean(),
});

/** A single currency balance in the multi-currency overview. */
export const balanceEntry = v.object({
  amount: v.number(),
  currency: v.string(),
});

/** A ledger row projected for history reads (sandbox fields omitted). */
export const ledgerDocument = v.object({
  createdAt: v.number(),
  currency: v.string(),
  delta: v.number(),
  idempotencyKey: v.optional(v.string()),
  reason: v.string(),
});
