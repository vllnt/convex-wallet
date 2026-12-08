import type {
  FunctionArgs,
  FunctionReference,
  FunctionReturnType,
} from "convex/server";

import { DEFAULT_HISTORY_LIMIT } from "../shared.js";

import type {
  BalanceEntry,
  CurrencyConfig,
  LedgerEntry,
  RegenConfig,
  SpendResult,
  WalletOptions,
} from "./types.js";

/** `{ idempotencyKey }` when the caller passed one, `{}` otherwise. */
function keyArgument(options: { idempotencyKey?: string }): {
  idempotencyKey?: string;
} {
  return options.idempotencyKey === undefined
    ? {}
    : { idempotencyKey: options.idempotencyKey };
}

/**
 * The wallet component's function references, as exposed on the host via
 * `components.wallet` (or the name passed to `app.use`). Pass it to
 * `new Wallet(...)`.
 */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- interface vs type alias is part of the emitted .d.ts; changing it waits for the next major
export interface WalletComponent {
  mutations: {
    earn: FunctionReference<
      "mutation",
      "internal",
      {
        amount: number;
        currency: string;
        idempotencyKey?: string;
        max?: number;
        reason: string;
        regen?: RegenConfig;
        subjectRef: string;
      },
      { balance: number }
    >;
    spend: FunctionReference<
      "mutation",
      "internal",
      {
        amount: number;
        currency: string;
        idempotencyKey?: string;
        reason: string;
        regen?: RegenConfig;
        subjectRef: string;
      },
      SpendResult
    >;
    transfer: FunctionReference<
      "mutation",
      "internal",
      {
        amount: number;
        currency: string;
        fromRef: string;
        max?: number;
        reason: string;
        regen?: RegenConfig;
        toRef: string;
      },
      SpendResult
    >;
  };
  queries: {
    balance: FunctionReference<
      "query",
      "internal",
      { currency: string; regen?: RegenConfig; subjectRef: string },
      number
    >;
    balances: FunctionReference<
      "query",
      "internal",
      {
        regen?:
          | Record<string, RegenConfig>
          | { currency: string; regen: RegenConfig }[];
        subjectRef: string;
      },
      BalanceEntry[]
    >;
    history: FunctionReference<
      "query",
      "internal",
      { currency: string; limit: number; subjectRef: string },
      LedgerEntry[]
    >;
  };
}

// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- interface vs type alias is part of the emitted .d.ts; changing it waits for the next major
interface RunQueryCtx {
  // eslint-disable-next-line @typescript-eslint/naming-convention -- type parameter name ships in dist/client/index.d.ts; this change renames nothing there
  runQuery<Q extends FunctionReference<"query", "internal">>(
    reference: Q,
    args: FunctionArgs<Q>,
  ): Promise<FunctionReturnType<Q>>;
}

// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- interface vs type alias is part of the emitted .d.ts; changing it waits for the next major
interface RunMutationCtx {
  // eslint-disable-next-line @typescript-eslint/naming-convention -- type parameter name ships in dist/client/index.d.ts; this change renames nothing there
  runMutation<M extends FunctionReference<"mutation", "internal">>(
    reference: M,
    args: FunctionArgs<M>,
  ): Promise<FunctionReturnType<M>>;
}

/**
 * Consumer-facing client for the consumable-balances wallet. The host owns auth,
 * payment confirmation, and meaning: it resolves identity, verifies any IAP /
 * Stripe purchase, then passes an opaque `subjectRef` and a `currency` string
 * in. The client injects each currency's `regen` rule and `max` ceiling per
 * call; the component reads the server clock (`Date.now()`) itself.
 *
 * @see https://oss.vllnt.com/packages/convex-wallet
 */
export class Wallet {
  private readonly currencies: Record<string, CurrencyConfig>;
  private readonly defaultHistoryLimit: number;

  /**
   * @param component - The mounted component, e.g. `components.wallet`.
   * @param options - Per-currency `regen` / `max` rules and the default
   *   `history` page size (`50`).
   */
  constructor(
    private readonly component: WalletComponent,
    options: WalletOptions = {},
  ) {
    this.currencies = options.currencies ?? {};
    this.defaultHistoryLimit =
      options.defaultHistoryLimit ?? DEFAULT_HISTORY_LIMIT;
  }

  private regenFor(currency: string): { regen?: RegenConfig } {
    const regen = this.currencies[currency]?.regen;
    return regen === undefined ? {} : { regen };
  }

  private maxFor(currency: string): { max?: number } {
    const max = this.currencies[currency]?.max;
    return max === undefined ? {} : { max };
  }

  // eslint-disable-next-line write-good-comments/write-good-comments -- this TSDoc ships in the published .d.ts, whose text this change keeps as is
  /**
   * The per-currency regen rules for the multi-currency {@link balances} read,
   * as a list: a currency is an opaque string and need not be a valid Convex
   * object field name (non-ASCII, leading `$`), so it is never used as a key.
   */
  private regenList(): { regen?: { currency: string; regen: RegenConfig }[] } {
    const out = Object.entries(this.currencies).flatMap(([currency, config]) =>
      config.regen === undefined ? [] : [{ currency, regen: config.regen }],
    );
    return out.length === 0 ? {} : { regen: out };
  }

  /**
   * Credit `amount` of `currency` to `subjectRef`, clamped to the currency's
   * `max`. Returns the new balance. A replayed `opts.idempotencyKey` for the
   * same subject and currency returns the current balance and credits nothing.
   * Throws `INVALID_AMOUNT`, `INVALID_ARGUMENT`, `INVALID_MAX`,
   * `BALANCE_OVERFLOW`, `IDEMPOTENCY_KEY_REUSED` or `INVALID_REGEN`.
   * `INVALID_ARGUMENT` covers empty strings and values over the length limits:
   * 256 for identifiers and keys, 1024 for `reason`, in UTF-16 code units.
   */
  // eslint-disable-next-line max-params -- published positional signature; an options object waits for the next major
  earn(
    ctx: RunMutationCtx,
    subjectRef: string,
    currency: string,
    amount: number,
    reason: string,
    // eslint-disable-next-line unicorn/prevent-abbreviations -- parameter name ships in dist/client/index.d.ts; this change renames nothing there
    opts: { idempotencyKey?: string } = {},
  ): Promise<{ balance: number }> {
    return ctx.runMutation(this.component.mutations.earn, {
      amount,
      currency,
      ...keyArgument(opts),
      ...this.maxFor(currency),
      reason,
      ...this.regenFor(currency),
      subjectRef,
    });
  }

  /**
   * Idempotent grant — a replay of `idempotencyKey` for the same subject and
   * currency credits nothing while the key is recorded (at least 7 days). Use
   * after the host has verified an IAP / Stripe purchase. Returns the new
   * balance.
   * Same errors as {@link Wallet.earn}: an `idempotencyKey` over 256 UTF-16
   * code units throws `INVALID_ARGUMENT`.
   */
  // eslint-disable-next-line max-params -- published positional signature; an options object waits for the next major
  grant(
    ctx: RunMutationCtx,
    subjectRef: string,
    currency: string,
    amount: number,
    reason: string,
    idempotencyKey: string,
  ): Promise<{ balance: number }> {
    return this.earn(ctx, subjectRef, currency, amount, reason, {
      idempotencyKey,
    });
  }

  /**
   * Debit `amount` of `currency` from `subjectRef`. Never goes negative.
   * When `opts.idempotencyKey` is supplied and already recorded for this
   * `(subjectRef, currency)`, this is a no-op replay — the current
   * (regen-aware) balance is returned without a second debit or ledger row.
   * Returns `{ ok: false, code: "INSUFFICIENT" }` when the balance is short.
   * Throws `INVALID_AMOUNT`, `INVALID_ARGUMENT`, `IDEMPOTENCY_KEY_REUSED` or
   * `INVALID_REGEN`.
   * `INVALID_ARGUMENT` covers empty strings and values over the length limits:
   * 256 for identifiers and keys, 1024 for `reason`, in UTF-16 code units.
   */
  // eslint-disable-next-line max-params -- published positional signature; an options object waits for the next major
  spend(
    ctx: RunMutationCtx,
    subjectRef: string,
    currency: string,
    amount: number,
    reason: string,
    // eslint-disable-next-line unicorn/prevent-abbreviations -- parameter name ships in dist/client/index.d.ts; this change renames nothing there
    opts: { idempotencyKey?: string } = {},
  ): Promise<SpendResult> {
    return ctx.runMutation(this.component.mutations.spend, {
      amount,
      currency,
      ...keyArgument(opts),
      reason,
      ...this.regenFor(currency),
      subjectRef,
    });
  }

  /**
   * Move `amount` of `currency` from `fromRef` to `toRef` in one transaction;
   * the receiver's credit is clamped to `max`. Returns the sender's balance, or
   * `{ ok: false, code }` with `INSUFFICIENT` or `SELF_TRANSFER`. Has no
   * idempotency key. Throws `INVALID_AMOUNT`, `INVALID_ARGUMENT`, `INVALID_MAX`,
   * `BALANCE_OVERFLOW` or `INVALID_REGEN`.
   * `INVALID_ARGUMENT` covers empty strings and values over the length limits:
   * 256 for identifiers and keys, 1024 for `reason`, in UTF-16 code units.
   */
  // eslint-disable-next-line max-params -- published positional signature; an options object waits for the next major
  transfer(
    ctx: RunMutationCtx,
    fromRef: string,
    toRef: string,
    currency: string,
    amount: number,
    reason: string,
  ): Promise<SpendResult> {
    return ctx.runMutation(this.component.mutations.transfer, {
      amount,
      currency,
      fromRef,
      ...this.maxFor(currency),
      reason,
      ...this.regenFor(currency),
      toRef,
    });
  }

  /**
   * Regen-aware single-currency balance for `subjectRef`. Missing → 0. The
   * projected regen is not written until the next mutation. Throws
   * `INVALID_REGEN` when an invalid regen rule applies to an existing row.
   */
  balance(
    ctx: RunQueryCtx,
    subjectRef: string,
    currency: string,
  ): Promise<number> {
    return ctx.runQuery(this.component.queries.balance, {
      currency,
      ...this.regenFor(currency),
      subjectRef,
    });
  }

  /**
   * All currency balances held by `subjectRef`, regen-aware (matches
   * {@link balance}). Only currencies with a stored row are listed.
   */
  balances(ctx: RunQueryCtx, subjectRef: string): Promise<BalanceEntry[]> {
    return ctx.runQuery(this.component.queries.balances, {
      ...this.regenList(),
      subjectRef,
    });
  }

  /**
   * Newest-first ledger history for one currency, at most `limit` rows
   * (default `defaultHistoryLimit`). Throws `INVALID_LIMIT` unless `limit` is
   * an integer from 1 through 1000.
   */
  // eslint-disable-next-line max-params -- published positional signature; an options object waits for the next major
  history(
    ctx: RunQueryCtx,
    subjectRef: string,
    currency: string,
    limit?: number,
  ): Promise<LedgerEntry[]> {
    return ctx.runQuery(this.component.queries.history, {
      currency,
      limit: limit ?? this.defaultHistoryLimit,
      subjectRef,
    });
  }
}

export {
  type BalanceEntry,
  type ErrorCode,
  type LedgerEntry,
  type RegenConfig,
  type SpendResult,
  type WalletOptions,
} from "./types.js";
