import { v } from "convex/values";

export const spend = v.object({
  balance: v.number(),
  code: v.optional(
    v.union(v.literal("INSUFFICIENT"), v.literal("SELF_TRANSFER")),
  ),
  ok: v.boolean(),
});
export const ledgerEntry = v.object({
  createdAt: v.number(),
  currency: v.string(),
  delta: v.number(),
  idempotencyKey: v.optional(v.string()),
  reason: v.string(),
});
