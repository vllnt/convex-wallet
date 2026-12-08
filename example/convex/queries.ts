import { v } from "convex/values";

import { query } from "./_generated/server.js";
import { namedWallet, plainWallet, wallet } from "./shared.js";
import { ledgerEntry } from "./validators.js";

export const balanceCall = query({
  args: { currency: v.string(), subjectRef: v.string() },
  handler: (ctx, a) => wallet.balance(ctx, a.subjectRef, a.currency),
  returns: v.number(),
});

export const balancesCall = query({
  args: { subjectRef: v.string() },
  handler: (ctx, a) => wallet.balances(ctx, a.subjectRef),
  returns: v.array(v.object({ amount: v.number(), currency: v.string() })),
});

export const historyCall = query({
  args: {
    currency: v.string(),
    limit: v.optional(v.number()),
    subjectRef: v.string(),
  },
  handler: (ctx, a) => wallet.history(ctx, a.subjectRef, a.currency, a.limit),
  returns: v.array(ledgerEntry),
});

/**
 * Uses the default `wallet` client with the `energy` currency, which HAS a regen
 * config — exercises the truthy branch of `regenFor`'s optional chaining.
 */

export const balanceEnergyViaClient = query({
  args: { subjectRef: v.string() },
  handler: (ctx, a) => wallet.balance(ctx, a.subjectRef, "energy"),
  returns: v.number(),
});

/** Earn into the `gold` currency, which carries a hard `max` of 100. */

/** Transfer `gold` — exercises the receiver-side `max` clamp on transfer. */

export const historyPlain = query({
  args: { currency: v.string(), subjectRef: v.string() },
  handler: (ctx, a) => plainWallet.history(ctx, a.subjectRef, a.currency),
  returns: v.array(ledgerEntry),
});

/** Multi-currency overview via the plain client (no regen map). */

export const balancesPlain = query({
  args: { subjectRef: v.string() },
  handler: (ctx, a) => plainWallet.balances(ctx, a.subjectRef),
  returns: v.array(v.object({ amount: v.number(), currency: v.string() })),
});

/** Multi-currency overview via a client whose regen currency names are not field names. */

export const balancesNamed = query({
  args: { subjectRef: v.string() },
  handler: (ctx, a) => namedWallet.balances(ctx, a.subjectRef),
  returns: v.array(v.object({ amount: v.number(), currency: v.string() })),
});
