import { v } from "convex/values";
import type { DataModel } from "./_generated/dataModel.js";
import type { GenericMutationCtx } from "convex/server";
import { mutation } from "./_generated/server.js";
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
} from "../shared.js";
import { maxArg, regenArg, spendResult } from "./validators.js";

const balanceObject = v.object({ balance: v.number() });

type MutCtx = GenericMutationCtx<DataModel>;

/**
 * Find the prior ledger row for a replayed `idempotencyKey`, scoped to this
 * exact `(subjectRef, currency)`. A key reused across different subjects or
 * currencies is independent — so a legitimate grant is never dropped.
 */
async function findIdempotent(
  ctx: MutCtx,
  subjectRef: string,
  currency: string,
  idempotencyKey: string,
) {
  return ctx.db
    .query("ledger")
    .withIndex("by_idem", (q) =>
      q
        .eq("subjectRef", subjectRef)
        .eq("currency", currency)
        .eq("idempotencyKey", idempotencyKey),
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
  const clamped = max === undefined ? after : Math.max(before, Math.min(after, max));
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
 * Validate the string identifiers shared by every value-moving mutation:
 * non-empty, at most 256 UTF-16 code units (`.length`) for refs, `currency` and
 * `idempotencyKey`, at most 1024 for `reason`. Throws `INVALID_ARGUMENT`.
 */
function assertIdentifiers(
  args: { currency: string; reason: string; idempotencyKey?: string },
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
    subjectRef: v.string(),
    currency: v.string(),
    amount: v.number(),
    reason: v.string(),
    idempotencyKey: v.optional(v.string()),
    regen: regenArg,
    max: maxArg,
  },
  returns: balanceObject,
  handler: async (ctx, args) => {
    assertIdentifiers(args, { subjectRef: args.subjectRef });
    assertPositiveAmount(args.amount);
    assertValidMax(args.max);
    const now = Date.now();
    const row = await ctx.db
      .query("balances")
      .withIndex("by_subject_currency", (q) =>
        q.eq("subjectRef", args.subjectRef).eq("currency", args.currency),
      )
      .unique();

    let balance: number;
    let delta: number;
    if (row === null) {
      // No balance row → no recorded key for it can exist, so the idempotency
      // check is unnecessary: this is always a first credit.
      balance = clampToMax(0, args.amount, args.max);
      delta = balance;
      await ctx.db.insert("balances", {
        subjectRef: args.subjectRef,
        currency: args.currency,
        amount: balance,
        lastRegenAt: now,
        lifetimeEarned: balance,
        lifetimeSpent: 0,
      });
    } else {
      if (args.idempotencyKey !== undefined) {
        const seen = await findIdempotent(
          ctx,
          args.subjectRef,
          args.currency,
          args.idempotencyKey,
        );
        if (seen !== null) {
          assertSameDirection(seen, false);
          // Replay: return the current (regen-aware) balance, no double-credit.
          return {
            balance: applyRegen(row.amount, row.lastRegenAt, now, args.regen).amount,
          };
        }
      }
      const r = applyRegen(row.amount, row.lastRegenAt, now, args.regen);
      balance = clampToMax(r.amount, args.amount, args.max);
      delta = balance - r.amount;
      await ctx.db.patch("balances", row._id, {
        amount: balance,
        lastRegenAt: r.lastRegenAt,
        lifetimeEarned: addToCounter(row.lifetimeEarned, delta),
      });
    }

    await ctx.db.insert("ledger", {
      subjectRef: args.subjectRef,
      currency: args.currency,
      delta,
      reason: args.reason,
      idempotencyKey: args.idempotencyKey,
      createdAt: now,
      noKey: args.idempotencyKey === undefined ? true : undefined,
    });
    return { balance };
  },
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
    subjectRef: v.string(),
    currency: v.string(),
    amount: v.number(),
    reason: v.string(),
    idempotencyKey: v.optional(v.string()),
    regen: regenArg,
  },
  returns: spendResult,
  handler: async (ctx, args) => {
    assertIdentifiers(args, { subjectRef: args.subjectRef });
    assertPositiveAmount(args.amount);
    const now = Date.now();
    const row = await ctx.db
      .query("balances")
      .withIndex("by_subject_currency", (q) =>
        q.eq("subjectRef", args.subjectRef).eq("currency", args.currency),
      )
      .unique();
    if (row === null) {
      return { ok: false, balance: 0, code: "INSUFFICIENT" as const };
    }
    if (args.idempotencyKey !== undefined) {
      const seen = await findIdempotent(
        ctx,
        args.subjectRef,
        args.currency,
        args.idempotencyKey,
      );
      if (seen !== null) {
        assertSameDirection(seen, true);
        // Replay: return the current (regen-aware) balance, no double-debit.
        return {
          ok: true,
          balance: applyRegen(row.amount, row.lastRegenAt, now, args.regen).amount,
        };
      }
    }
    const r = applyRegen(row.amount, row.lastRegenAt, now, args.regen);
    if (r.amount < args.amount) {
      if (r.amount !== row.amount || r.lastRegenAt !== row.lastRegenAt) {
        await ctx.db.patch("balances", row._id, {
          amount: r.amount,
          lastRegenAt: r.lastRegenAt,
        });
      }
      return { ok: false, balance: r.amount, code: "INSUFFICIENT" as const };
    }
    const balance = r.amount - args.amount;
    await ctx.db.patch("balances", row._id, {
      amount: balance,
      lastRegenAt: regenClockAfterDebit(r, now, args.regen),
      lifetimeSpent: addToCounter(row.lifetimeSpent, args.amount),
    });
    await ctx.db.insert("ledger", {
      subjectRef: args.subjectRef,
      currency: args.currency,
      delta: -args.amount,
      reason: args.reason,
      idempotencyKey: args.idempotencyKey,
      createdAt: now,
      noKey: args.idempotencyKey === undefined ? true : undefined,
    });
    return { ok: true, balance };
  },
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
    fromRef: v.string(),
    toRef: v.string(),
    currency: v.string(),
    amount: v.number(),
    reason: v.string(),
    regen: regenArg,
    max: maxArg,
  },
  returns: spendResult,
  handler: async (ctx, args) => {
    assertIdentifiers(args, { fromRef: args.fromRef, toRef: args.toRef });
    assertPositiveAmount(args.amount);
    assertValidMax(args.max);
    const now = Date.now();
    const fromRow = await ctx.db
      .query("balances")
      .withIndex("by_subject_currency", (q) =>
        q.eq("subjectRef", args.fromRef).eq("currency", args.currency),
      )
      .unique();
    if (args.fromRef === args.toRef) {
      const current =
        fromRow === null
          ? 0
          : applyRegen(fromRow.amount, fromRow.lastRegenAt, now, args.regen).amount;
      return { ok: false, balance: current, code: "SELF_TRANSFER" as const };
    }
    if (fromRow === null) {
      return { ok: false, balance: 0, code: "INSUFFICIENT" as const };
    }
    const fromR = applyRegen(fromRow.amount, fromRow.lastRegenAt, now, args.regen);
    if (fromR.amount < args.amount) {
      if (
        fromR.amount !== fromRow.amount ||
        fromR.lastRegenAt !== fromRow.lastRegenAt
      ) {
        await ctx.db.patch("balances", fromRow._id, {
          amount: fromR.amount,
          lastRegenAt: fromR.lastRegenAt,
        });
      }
      return { ok: false, balance: fromR.amount, code: "INSUFFICIENT" as const };
    }
    const fromBalance = fromR.amount - args.amount;
    await ctx.db.patch("balances", fromRow._id, {
      amount: fromBalance,
      lastRegenAt: regenClockAfterDebit(fromR, now, args.regen),
      lifetimeSpent: addToCounter(fromRow.lifetimeSpent, args.amount),
    });
    await ctx.db.insert("ledger", {
      subjectRef: args.fromRef,
      currency: args.currency,
      delta: -args.amount,
      reason: args.reason,
      createdAt: now,
      noKey: true,
    });

    const toRow = await ctx.db
      .query("balances")
      .withIndex("by_subject_currency", (q) =>
        q.eq("subjectRef", args.toRef).eq("currency", args.currency),
      )
      .unique();
    let receiverDelta: number;
    if (toRow === null) {
      const credited = clampToMax(0, args.amount, args.max);
      receiverDelta = credited;
      await ctx.db.insert("balances", {
        subjectRef: args.toRef,
        currency: args.currency,
        amount: credited,
        lastRegenAt: now,
        lifetimeEarned: credited,
        lifetimeSpent: 0,
      });
    } else {
      const toR = applyRegen(toRow.amount, toRow.lastRegenAt, now, args.regen);
      const credited = clampToMax(toR.amount, args.amount, args.max);
      receiverDelta = credited - toR.amount;
      await ctx.db.patch("balances", toRow._id, {
        amount: credited,
        lastRegenAt: toR.lastRegenAt,
        lifetimeEarned: addToCounter(toRow.lifetimeEarned, receiverDelta),
      });
    }
    await ctx.db.insert("ledger", {
      subjectRef: args.toRef,
      currency: args.currency,
      delta: receiverDelta,
      reason: args.reason,
      createdAt: now,
      noKey: true,
    });
    return { ok: true, balance: fromBalance };
  },
});
