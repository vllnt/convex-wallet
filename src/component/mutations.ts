import type { GenericMutationCtx } from "convex/server";
import { v } from "convex/values";

import {
  applyRegen,
  assertNonEmpty,
  assertPositiveAmount,
  assertSafeBalance,
  assertValidMax,
  fail,
  IDEMPOTENCY_KEY_REUSED,
  INVALID_ARGUMENT,
  regenClockAfterDebit,
  type RegenConfig,
} from "../shared.js";

import type { DataModel, Doc } from "./_generated/dataModel.js";
import { mutation } from "./_generated/server.js";
import { maxArgument, regenArgument, spendResult } from "./validators.js";

const balanceObject = v.object({ balance: v.number() });

type MutCtx = GenericMutationCtx<DataModel>;
type BalanceRow = Doc<"balances">;
type IdempotencyScope = {
  currency: string;
  idempotencyKey: string;
  subjectRef: string;
};
type Movement = {
  amount: number;
  now: number;
  regen?: RegenConfig;
};
type Credit = Movement & {
  currency: string;
  max?: number;
  subjectRef: string;
};
type LedgerLeg = {
  currency: string;
  delta: number;
  idempotencyKey?: string;
  reason: string;
  subjectRef: string;
};

/**
 * Find the prior ledger row for a replayed `idempotencyKey`, scoped to this
 * exact `(subjectRef, currency)`. A key reused across different subjects or
 * currencies is independent — so a legitimate grant is never dropped.
 */
async function findIdempotent(ctx: MutCtx, key: IdempotencyScope) {
  return ctx.db
    .query("ledger")
    .withIndex("by_idem", (q) =>
      q
        .eq("subjectRef", key.subjectRef)
        .eq("currency", key.currency)
        .eq("idempotencyKey", key.idempotencyKey),
    )
    .first();
}

/**
 * Clamp a post-credit balance to an optional per-currency `max` ceiling. A
 * credit never lowers the balance: when `before` is already above `max` (the
 * host lowered it), the balance is left as is and the credit is a no-op.
 * Throws `BALANCE_OVERFLOW` past 2^53 - 1.
 */
function clampToMax(
  before: number,
  credit: number,
  max: number | undefined,
): number {
  const after = before + credit;
  const clamped =
    max === undefined ? after : Math.max(before, Math.min(after, max));
  assertSafeBalance(clamped);
  return clamped;
}

/**
 * Add to a lifetime counter (`lifetimeEarned`, `lifetimeSpent`), stopping at
 * 2^53 - 1. The counters are bookkeeping only: no query returns them, so they
 * must never fail a credit or debit that keeps the balance itself in range.
 */
function addToCounter(counter: number, delta: number): number {
  return Math.min(counter + delta, Number.MAX_SAFE_INTEGER);
}

const MAX_REF_LENGTH = 256;
const MAX_REASON_LENGTH = 1024;

function assertBounded(name: string, value: string, max: number): void {
  assertNonEmpty(name, value);
  if (value.length > max) {
    fail(INVALID_ARGUMENT, `${name} must be at most ${String(max)} characters`);
  }
}

/**
 * Check the string identifiers shared by every value-moving mutation:
 * non-empty, at most 256 UTF-16 code units (`.length`) for refs, `currency` and
 * `idempotencyKey`, at most 1024 for `reason`. Throws `INVALID_ARGUMENT`.
 */
function assertIdentifiers(
  args: { currency: string; idempotencyKey?: string; reason: string },
  subjects: Record<string, string>,
): void {
  for (const [name, value] of Object.entries(subjects)) {
    assertBounded(name, value, MAX_REF_LENGTH);
  }
  assertBounded("currency", args.currency, MAX_REF_LENGTH);
  assertBounded("reason", args.reason, MAX_REASON_LENGTH);
  if (args.idempotencyKey !== undefined) {
    assertBounded("idempotencyKey", args.idempotencyKey, MAX_REF_LENGTH);
  }
}

/** A recorded key may only be replayed by the same direction (credit vs debit). */
function assertSameDirection(seen: { delta: number }, debit: boolean): void {
  if (seen.delta < 0 !== debit) {
    fail(
      IDEMPOTENCY_KEY_REUSED,
      "idempotencyKey was already used by a " + (debit ? "credit" : "debit"),
    );
  }
}

/** The balance row of `subjectRef` in `currency`, or `null` when it has none. */
function balanceRow(ctx: MutCtx, subjectRef: string, currency: string) {
  return ctx.db
    .query("balances")
    .withIndex("by_subject_currency", (q) =>
      q.eq("subjectRef", subjectRef).eq("currency", currency),
    )
    .unique();
}

/**
 * Whether `idempotencyKey` was already recorded for this `(subjectRef,
 * currency)`, after checking the earlier call moved value the same way.
 */
async function isReplay(
  ctx: MutCtx,
  args: { currency: string; idempotencyKey?: string; subjectRef: string },
  debit: boolean,
): Promise<boolean> {
  if (args.idempotencyKey === undefined) {
    return false;
  }
  const seen = await findIdempotent(ctx, {
    currency: args.currency,
    idempotencyKey: args.idempotencyKey,
    subjectRef: args.subjectRef,
  });
  if (seen === null) {
    return false;
  }
  assertSameDirection(seen, debit);
  return true;
}

/**
 * Credit a subject (creating its row when `row` is `null`), clamped to `max`.
 * Returns the new balance and the delta actually credited.
 */
async function creditRow(
  ctx: MutCtx,
  row: BalanceRow | null,
  credit: Credit,
): Promise<{ balance: number; delta: number }> {
  if (row === null) {
    const balance = clampToMax(0, credit.amount, credit.max);
    await ctx.db.insert("balances", {
      amount: balance,
      currency: credit.currency,
      lastRegenAt: credit.now,
      lifetimeEarned: balance,
      lifetimeSpent: 0,
      subjectRef: credit.subjectRef,
    });
    return { balance, delta: balance };
  }
  const r = applyRegen(row, credit.now, credit.regen);
  const balance = clampToMax(r.amount, credit.amount, credit.max);
  const delta = balance - r.amount;
  await ctx.db.patch("balances", row._id, {
    amount: balance,
    lastRegenAt: r.lastRegenAt,
    lifetimeEarned: addToCounter(row.lifetimeEarned, delta),
  });
  return { balance, delta };
}

/**
 * Debit `amount` from `row` after regen. When the balance is short, store any
 * regen that accrued and return `ok: false` with the unchanged balance.
 */
async function debitRow(
  ctx: MutCtx,
  row: BalanceRow,
  debit: Movement,
): Promise<{ balance: number; ok: boolean }> {
  const r = applyRegen(row, debit.now, debit.regen);
  if (r.amount < debit.amount) {
    if (r.amount !== row.amount || r.lastRegenAt !== row.lastRegenAt) {
      await ctx.db.patch("balances", row._id, {
        amount: r.amount,
        lastRegenAt: r.lastRegenAt,
      });
    }
    return { balance: r.amount, ok: false };
  }
  const balance = r.amount - debit.amount;
  await ctx.db.patch("balances", row._id, {
    amount: balance,
    lastRegenAt: regenClockAfterDebit(r, debit.now, debit.regen),
    lifetimeSpent: addToCounter(row.lifetimeSpent, debit.amount),
  });
  return { balance, ok: true };
}

/** Record one ledger row; a row without `idempotencyKey` is flagged `noKey`. */
async function recordLedger(
  ctx: MutCtx,
  now: number,
  leg: LedgerLeg,
): Promise<void> {
  await ctx.db.insert("ledger", {
    createdAt: now,
    currency: leg.currency,
    delta: leg.delta,
    ...(leg.idempotencyKey === undefined
      ? { noKey: true }
      : { idempotencyKey: leg.idempotencyKey }),
    reason: leg.reason,
    subjectRef: leg.subjectRef,
  });
}

/** Credit the receiver of a transfer (clamped to `max`) and ledger its leg. */
async function creditReceiver(
  ctx: MutCtx,
  now: number,
  args: Omit<Credit, "now" | "subjectRef"> & { reason: string; toRef: string },
): Promise<void> {
  const toRow = await balanceRow(ctx, args.toRef, args.currency);
  const credit = { ...args, now, subjectRef: args.toRef };
  const { delta } = await creditRow(ctx, toRow, credit);
  await recordLedger(ctx, now, {
    currency: args.currency,
    delta,
    reason: args.reason,
    subjectRef: args.toRef,
  });
}

/** The `INSUFFICIENT` result of a spend or transfer, with the current balance. */
function insufficient(balance: number) {
  return { balance, code: "INSUFFICIENT" as const, ok: false };
}

/**
 * Credit `amount` of `currency` to `subjectRef`. When `idempotencyKey` is
 * supplied and already recorded for this `(subjectRef, currency)`, this is a
 * no-op replay — the current (regen-aware) balance is returned without
 * double-crediting. A credit that would exceed `max` is clamped to `max`.
 * Throws `INVALID_ARGUMENT` for an empty string, a ref, `currency` or
 * `idempotencyKey` over 256 UTF-16 code units, or a `reason` over 1024.
 */
export const earn = mutation({
  args: {
    amount: v.number(),
    currency: v.string(),
    idempotencyKey: v.optional(v.string()),
    max: maxArgument,
    reason: v.string(),
    regen: regenArgument,
    subjectRef: v.string(),
  },
  handler: async (ctx, args) => {
    assertIdentifiers(args, { subjectRef: args.subjectRef });
    assertPositiveAmount(args.amount);
    assertValidMax(args.max);
    const now = Date.now();
    const row = await balanceRow(ctx, args.subjectRef, args.currency);
    // No balance row → no recorded key for it can exist, so the idempotency
    // check is unnecessary: this is always a first credit.
    if (row !== null && (await isReplay(ctx, args, false))) {
      // Replay: return the current (regen-aware) balance, no double-credit.
      return { balance: applyRegen(row, now, args.regen).amount };
    }
    const { balance, delta } = await creditRow(ctx, row, { ...args, now });
    await recordLedger(ctx, now, { ...args, delta });
    return { balance };
  },
  returns: balanceObject,
});

/**
 * Debit `amount` of `currency` from `subjectRef`. Never goes negative — when
 * the (regen-aware) balance is short, returns `{ ok: false, code:
 * "INSUFFICIENT" }` while still persisting any regen that accrued.
 * Throws `INVALID_ARGUMENT` for an empty string, a ref, `currency` or
 * `idempotencyKey` over 256 UTF-16 code units, or a `reason` over 1024.
 */
export const spend = mutation({
  args: {
    amount: v.number(),
    currency: v.string(),
    idempotencyKey: v.optional(v.string()),
    reason: v.string(),
    regen: regenArgument,
    subjectRef: v.string(),
  },
  handler: async (ctx, args) => {
    assertIdentifiers(args, { subjectRef: args.subjectRef });
    assertPositiveAmount(args.amount);
    const now = Date.now();
    const row = await balanceRow(ctx, args.subjectRef, args.currency);
    if (row === null) {
      return insufficient(0);
    }
    if (await isReplay(ctx, args, true)) {
      // Replay: return the current (regen-aware) balance, no double-debit.
      return { balance: applyRegen(row, now, args.regen).amount, ok: true };
    }
    const debit = await debitRow(ctx, row, { ...args, now });
    if (!debit.ok) {
      return insufficient(debit.balance);
    }
    await recordLedger(ctx, now, { ...args, delta: -args.amount });
    return { balance: debit.balance, ok: true };
  },
  returns: spendResult,
});

/**
 * Move `amount` of `currency` from `fromRef` to `toRef` in one transaction.
 * Debits the sender (with the same insufficiency guard as {@link spend}); on
 * success credits the receiver (clamped to `max`) and ledgers both legs.
 * `fromRef === toRef` is rejected with `SELF_TRANSFER` (never double-touches one
 * row). Returns the sender's new balance.
 * Throws `INVALID_ARGUMENT` for an empty string, a ref, `currency` or
 * `idempotencyKey` over 256 UTF-16 code units, or a `reason` over 1024.
 */
export const transfer = mutation({
  args: {
    amount: v.number(),
    currency: v.string(),
    fromRef: v.string(),
    max: maxArgument,
    reason: v.string(),
    regen: regenArgument,
    toRef: v.string(),
  },
  handler: async (ctx, args) => {
    assertIdentifiers(args, { fromRef: args.fromRef, toRef: args.toRef });
    assertPositiveAmount(args.amount);
    assertValidMax(args.max);
    const now = Date.now();
    const fromRow = await balanceRow(ctx, args.fromRef, args.currency);
    if (args.fromRef === args.toRef) {
      const current =
        fromRow === null ? 0 : applyRegen(fromRow, now, args.regen).amount;
      return { balance: current, code: "SELF_TRANSFER" as const, ok: false };
    }
    if (fromRow === null) {
      return insufficient(0);
    }
    const debit = await debitRow(ctx, fromRow, { ...args, now });
    if (!debit.ok) {
      return insufficient(debit.balance);
    }
    await recordLedger(ctx, now, {
      currency: args.currency,
      delta: -args.amount,
      reason: args.reason,
      subjectRef: args.fromRef,
    });
    await creditReceiver(ctx, now, args);
    return { balance: debit.balance, ok: true };
  },
  returns: spendResult,
});
