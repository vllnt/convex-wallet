/** Public TypeScript surface for the wallet client. */

import type { ErrorCode, RegenConfig } from "../shared.js";

/**
 * Result of a spend/transfer that may be rejected. `code` is a stable,
 * machine-readable failure tag, present only when `ok` is false.
 */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- interface vs type alias is part of the emitted .d.ts; changing it waits for the next major
export interface SpendResult {
  /** The subject's (sender's) balance after the call. */
  balance: number;
  /** Stable failure tag when `ok` is false: `INSUFFICIENT` | `SELF_TRANSFER`. */
  code?: ErrorCode;
  /**
   * `true` when the debit (or transfer) was applied, or when `spend` replayed a
   * recorded `idempotencyKey`.
   */
  ok: boolean;
}

/** A single currency balance in the multi-currency overview. */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- interface vs type alias is part of the emitted .d.ts; changing it waits for the next major
export interface BalanceEntry {
  amount: number;
  currency: string;
}

/** A ledger row as returned by {@link Wallet.history}. */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- interface vs type alias is part of the emitted .d.ts; changing it waits for the next major
export interface LedgerEntry {
  createdAt: number;
  currency: string;
  /** Signed change: positive on earn/receive, negative on spend/send. */
  delta: number;
  idempotencyKey?: string;
  reason: string;
}

/**
 * Per-currency configuration. Omit `regen` for static (coin/gem) currencies.
 * `max` optionally caps credits for this currency; it does not cap regen
 * (keep `regen.cap` at or below `max`).
 */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- interface vs type alias is part of the emitted .d.ts; changing it waits for the next major
export interface CurrencyConfig {
  /**
   * Credits never raise the balance above `max`. Does not cap regen and never
   * lowers a balance already above it.
   */
  max?: number;
  regen?: RegenConfig;
}

/** Construction options for the {@link Wallet} client. */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- interface vs type alias is part of the emitted .d.ts; changing it waits for the next major
export interface WalletOptions {
  /** Per-currency rules, keyed by the opaque currency string. */
  currencies?: Record<string, CurrencyConfig>;
  /** Default page size for {@link Wallet.history}. Default `50`. */
  defaultHistoryLimit?: number;
}

// eslint-disable-next-line unicorn/prefer-export-from -- the re-export form ships in dist/client/types.d.ts; this change keeps it
export type { ErrorCode, RegenConfig };
