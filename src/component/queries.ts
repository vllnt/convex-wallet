import { ConvexError, v } from "convex/values";

import { applyRegen, type RegenConfig } from "../shared.js";

import { query } from "./_generated/server.js";
import {
  balanceEntry,
  ledgerDocument,
  regenArgument,
  regenMapArgument,
} from "./validators.js";

const MAX_HISTORY_LIMIT = 1000;

function validateHistoryLimit(limit: number): void {
  if (
    !Number.isFinite(limit) ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > MAX_HISTORY_LIMIT
  ) {
    throw new ConvexError({
      code: "INVALID_LIMIT",
      message: `limit must be an integer between 1 and ${MAX_HISTORY_LIMIT}`,
    });
  }
}

/**
 * Regen-aware single-currency read. Projects the stored balance forward to the
 * server clock under the per-currency `regen` (compute-only — queries cannot
 * write, so the regen is reflected in the result but not persisted). Missing → 0.
 */
export const balance = query({
  args: {
    currency: v.string(),
    regen: regenArgument,
    subjectRef: v.string(),
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    const row = await ctx.db
      .query("balances")
      .withIndex("by_subject_currency", (q) =>
        q.eq("subjectRef", args.subjectRef).eq("currency", args.currency),
      )
      .unique();
    if (row === null) {
      return 0;
    }
    return applyRegen(row, now, args.regen).amount;
  },
  returns: v.number(),
});

/**
 * Multi-currency overview for `subjectRef`, regen-aware. The client passes its
 * per-currency `regen` rules (a `{ currency, regen }` list, or a record) so each
 * row is projected the same way {@link balance} does — no stale divergence. A
 * currency without a rule is static.
 */
export const balances = query({
  args: { regen: regenMapArgument, subjectRef: v.string() },
  handler: async (ctx, args) => {
    const now = Date.now();
    const regen = args.regen ?? [];
    const regenMap = new Map(
      Array.isArray(regen)
        ? regen.map((entry): [string, RegenConfig] => [
            entry.currency,
            entry.regen,
          ])
        : Object.entries(regen),
    );
    const rows = await ctx.db
      .query("balances")
      .withIndex("by_subject_currency", (q) =>
        q.eq("subjectRef", args.subjectRef),
      )
      .collect();
    return rows.map((row) => ({
      amount: applyRegen(row, now, regenMap.get(row.currency)).amount,
      currency: row.currency,
    }));
  },
  returns: v.array(balanceEntry),
});

/** Newest-first ledger entries for one currency, capped at `limit`. */
export const history = query({
  args: { currency: v.string(), limit: v.number(), subjectRef: v.string() },
  handler: async (ctx, args) => {
    validateHistoryLimit(args.limit);
    const rows = await ctx.db
      .query("ledger")
      .withIndex("by_subject_currency", (q) =>
        q.eq("subjectRef", args.subjectRef).eq("currency", args.currency),
      )
      .order("desc")
      .take(args.limit);
    return rows.map((row) => ({
      createdAt: row.createdAt,
      currency: row.currency,
      delta: row.delta,
      ...(row.idempotencyKey === undefined
        ? {}
        : { idempotencyKey: row.idempotencyKey }),
      reason: row.reason,
    }));
  },
  returns: v.array(ledgerDocument),
});
