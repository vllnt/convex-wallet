import { v } from "convex/values";

import { mutation } from "./_generated/server.js";
import { namedWallet, plainWallet, wallet } from "./shared.js";
import { spend } from "./validators.js";

export const earn = mutation({
  args: {
    amount: v.number(),
    currency: v.string(),
    idempotencyKey: v.optional(v.string()),
    reason: v.string(),
    subjectRef: v.string(),
  },
  handler: (ctx, a) =>
    wallet.earn(ctx, a.subjectRef, a.currency, a.amount, a.reason, a),
  returns: v.object({ balance: v.number() }),
});

export const grant = mutation({
  args: {
    amount: v.number(),
    currency: v.string(),
    idempotencyKey: v.string(),
    reason: v.string(),
    subjectRef: v.string(),
  },
  handler: (ctx, a) =>
    wallet.grant(
      ctx,
      a.subjectRef,
      a.currency,
      a.amount,
      a.reason,
      a.idempotencyKey,
    ),
  returns: v.object({ balance: v.number() }),
});

export const spendCall = mutation({
  args: {
    amount: v.number(),
    currency: v.string(),
    idempotencyKey: v.optional(v.string()),
    reason: v.string(),
    subjectRef: v.string(),
  },
  handler: (ctx, a) =>
    wallet.spend(ctx, a.subjectRef, a.currency, a.amount, a.reason, a),
  returns: spend,
});

export const transferCall = mutation({
  args: {
    amount: v.number(),
    currency: v.string(),
    fromRef: v.string(),
    reason: v.string(),
    toRef: v.string(),
  },
  handler: (ctx, a) =>
    wallet.transfer(ctx, a.fromRef, a.toRef, a.currency, a.amount, a.reason),
  returns: spend,
});

export const earnEnergyViaClient = mutation({
  args: { amount: v.number(), reason: v.string(), subjectRef: v.string() },
  handler: (ctx, a) =>
    wallet.earn(ctx, a.subjectRef, "energy", a.amount, a.reason),
  returns: v.object({ balance: v.number() }),
});

export const earnGoldViaClient = mutation({
  args: { amount: v.number(), reason: v.string(), subjectRef: v.string() },
  handler: (ctx, a) =>
    wallet.earn(ctx, a.subjectRef, "gold", a.amount, a.reason),
  returns: v.object({ balance: v.number() }),
});

export const transferGoldViaClient = mutation({
  args: {
    amount: v.number(),
    fromRef: v.string(),
    reason: v.string(),
    toRef: v.string(),
  },
  handler: (ctx, a) =>
    wallet.transfer(ctx, a.fromRef, a.toRef, "gold", a.amount, a.reason),
  returns: spend,
});

export const earnPlain = mutation({
  args: {
    amount: v.number(),
    currency: v.string(),
    reason: v.string(),
    subjectRef: v.string(),
  },
  handler: (ctx, a) =>
    plainWallet.earn(ctx, a.subjectRef, a.currency, a.amount, a.reason),
  returns: v.object({ balance: v.number() }),
});

export const earnNamed = mutation({
  args: { amount: v.number(), currency: v.string(), subjectRef: v.string() },
  handler: (ctx, a) =>
    namedWallet.earn(ctx, a.subjectRef, a.currency, a.amount, "seed"),
  returns: v.object({ balance: v.number() }),
});
