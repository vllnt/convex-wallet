import { v } from "convex/values";

import { internal } from "./_generated/api.js";
import { internalMutation, type MutationCtx } from "./_generated/server.js";

/** Hard cap on rows touched per sweep invocation — keeps each run bounded. */
const PRUNE_BATCH = 256;

/**
 * Clear `idempotencyKey` on up to `limit` rows created in `[deleteBefore,
 * expireBefore)` that may still hold one, marking each `noKey: true`. Returns
 * the number of keys cleared and of rows visited.
 */
async function expireKeys(
  ctx: MutationCtx,
  range: { deleteBefore: number; expireBefore: number; limit: number },
): Promise<{ expired: number; visited: number }> {
  const stale = await ctx.db
    .query("ledger")
    .withIndex("by_no_key_created", (q) =>
      q
        // eslint-disable-next-line unicorn/no-useless-undefined -- Convex index ranges need the value: undefined matches rows without noKey
        .eq("noKey", undefined)
        .gte("createdAt", range.deleteBefore)
        .lt("createdAt", range.expireBefore),
    )
    .order("asc")
    .take(range.limit);
  for (const row of stale) {
    await ctx.db.patch("ledger", row._id, {
      idempotencyKey: undefined,
      noKey: true,
    });
  }
  const expired = stale.filter((row) => row.idempotencyKey !== undefined);
  return { expired: expired.length, visited: stale.length };
}

/**
 * Idempotent retention + idempotency sweep, driven by the component's own cron
 * (see {@link crons}). One bounded batch of at most `PRUNE_BATCH` rows per call:
 *
 * 1. Delete `ledger` rows older than `retentionMs` (oldest-first).
 * 2. With the rest of the batch, clear `idempotencyKey` on rows older than
 *    `idempotencyTtlMs` so the key is forgotten and may be reused — the
 *    idempotency window. Only rows that may still hold a key are read
 *    (`by_no_key_created`, `noKey` absent); each is marked `noKey: true`, so it
 *    leaves that range and the next batch reaches newer rows.
 *
 * A call that fills its batch schedules an immediate continuation, so any
 * backlog drains in one sweep. At-least-once safe: deleting an already-gone
 * row and clearing an already-clear key are both no-ops, so a redelivered run
 * converges to the same state. Returns counts for observability/testing;
 * `expired` counts cleared keys only.
 */
export const pruneLedger = internalMutation({
  args: {
    idempotencyTtlMs: v.number(),
    retentionMs: v.number(),
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    const deleteBefore = now - args.retentionMs;
    const expireBefore = now - args.idempotencyTtlMs;

    const oldest = await ctx.db
      .query("ledger")
      .withIndex("by_created", (q) => q.lt("createdAt", deleteBefore))
      .order("asc")
      .take(PRUNE_BATCH);
    for (const row of oldest) {
      await ctx.db.delete("ledger", row._id);
    }

    const { expired, visited } =
      oldest.length < PRUNE_BATCH
        ? await expireKeys(ctx, {
            deleteBefore,
            expireBefore,
            limit: PRUNE_BATCH - oldest.length,
          })
        : { expired: 0, visited: 0 };

    if (oldest.length + visited === PRUNE_BATCH) {
      await ctx.scheduler.runAfter(
        0,
        internal.internal_mutations.pruneLedger,
        args,
      );
    }

    return { deleted: oldest.length, expired };
  },
  returns: v.object({ deleted: v.number(), expired: v.number() }),
});
