import { Wallet } from "../../src/client/index.js";

import { components } from "./_generated/api.js";

/**
 * Host-app wrappers. The host owns auth + payment confirmation: resolve identity
 * (and verify any IAP) here, then pass an opaque `subjectRef` and `currency`
 * string into the wallet client.
 */

/**
 * Default client — `coins` is static, `energy` regenerates (1/s up to 10), and
 * `gold` is a static currency with a hard `max` ceiling of 100.
 */
export const wallet = new Wallet(components.wallet, {
  currencies: {
    energy: { regen: { amount: 1, cap: 10, intervalMs: 1000 } },
    gold: { max: 100 },
  },
});

/** A second client with no per-currency config — exercises `regenFor`'s miss branch. */
export const plainWallet = new Wallet(components.wallet);

/**
 * Regen currencies whose names are not valid Convex object field names
 * (non-ASCII, leading `$`). Currency strings are opaque, so `balances` must
 * still work for them.
 */
export const namedWallet = new Wallet(components.wallet, {
  currencies: {
    $gems: { regen: { amount: 2, cap: 9, intervalMs: 1000 } },
    énergie: { regen: { amount: 1, cap: 3, intervalMs: 1000 } },
  },
});
