import type {
  FunctionArgs,
  FunctionReference,
  FunctionReturnType,
} from "convex/server";
import type {
  BalanceEntry,
  CurrencyConfig,
  ErrorCode,
  LedgerEntry,
  RegenConfig,
  SpendResult,
  WalletOptions,
} from "./types.js";
import { DEFAULT_HISTORY_LIMIT } from "../shared.js";

/**
 * The wallet component's function references, as exposed on the host via
 * `components.wallet` (or the name passed to `app.use`). Pass it to
 * `new Wallet(...)`.
 */
export interface WalletComponent {
  mutations: {
    earn: FunctionReference<
      "mutation",
      "internal",
      {
        subjectRef: string;
        currency: string;
        amount: number;
        reason: string;
        idempotencyKey?: string;
        regen?: RegenConfig;
        max?: number;
      },
      { balance: number }
    >;
    spend: FunctionReference<
      "mutation",
      "internal",
      {
        subjectRef: string;
        currency: string;
        amount: number;
        reason: string;
        idempotencyKey?: string;
        regen?: RegenConfig;
      },
      SpendResult
    >;
    transfer: FunctionReference<
      "mutation",
      "internal",
      {
        fromRef: string;
        toRef: string;
        currency: string;
        amount: number;
        reason: string;
        regen?: RegenConfig;
        max?: number;
      },
      SpendResult
    >;
  };
  queries: {
    balance: FunctionReference<
      "query",
      "internal",
      { subjectRef: string; currency: string; regen?: RegenConfig },
      number
    >;
    balances: FunctionReference<
      "query",
      "internal",
      {
        subjectRef: string;
        regen?:
          | { currency: string; regen: RegenConfig }[]
          | Record<string, RegenConfig>;
      },
      BalanceEntry[]
    >;
    history: FunctionReference<
      "query",
      "internal",
      { subjectRef: string; currency: string; limit: number },
      LedgerEntry[]
    >;
  };
}

interface RunQueryCtx {
  runQuery<Q extends FunctionReference<"query", "internal">>(
    reference: Q,
    args: FunctionArgs<Q>,
  ): Promise<FunctionReturnType<Q>>;
}

interface RunMutationCtx {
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
    this.defaultHistoryLimit = options.defaultHistoryLimit ?? DEFAULT_HISTORY_LIMIT;
  }

  private regenFor(currency: string): RegenConfig | undefined {
    return this.currencies[currency]?.regen;
  }

  private maxFor(currency: string): number | undefined {
    return this.currencies[currency]?.max;
  }

  /**
   * The per-currency regen rules for the multi-currency {@link balances} read,
   * as a list: a currency is an opaque string and need not be a valid Convex
   * object field name (non-ASCII, leading `$`), so it is never used as a key.
   */
  private regenList(): { currency: string; regen: RegenConfig }[] | undefined {
    const out: { currency: string; regen: RegenConfig }[] = [];
    for (const [currency, config] of Object.entries(this.currencies)) {
      if (config.regen !== undefined) {
        out.push({ currency, regen: config.regen });
      }
    }
    return out.length === 0 ? undefined : out;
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
  earn(
    ctx: RunMutationCtx,
    subjectRef: string,
    currency: string,
    amount: number,
    reason: string,
    opts: { idempotencyKey?: string } = {},
  ): Promise<{ balance: number }> {
    return ctx.runMutation(this.component.mutations.earn, {
      subjectRef,
      currency,
      amount,
      reason,
      idempotencyKey: opts.idempotencyKey,
      regen: this.regenFor(currency),
      max: this.maxFor(currency),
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
  grant(
    ctx: RunMutationCtx,
    subjectRef: string,
    currency: string,
    amount: number,
    reason: string,
    idempotencyKey: string,
  ): Promise<{ balance: number }> {
    return this.earn(ctx, subjectRef, currency, amount, reason, { idempotencyKey });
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
  spend(
    ctx: RunMutationCtx,
    subjectRef: string,
    currency: string,
    amount: number,
    reason: string,
    opts: { idempotencyKey?: string } = {},
  ): Promise<SpendResult> {
    return ctx.runMutation(this.component.mutations.spend, {
      subjectRef,
      currency,
      amount,
      reason,
      idempotencyKey: opts.idempotencyKey,
      regen: this.regenFor(currency),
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
  transfer(
    ctx: RunMutationCtx,
    fromRef: string,
    toRef: string,
    currency: string,
    amount: number,
    reason: string,
  ): Promise<SpendResult> {
    return ctx.runMutation(this.component.mutations.transfer, {
      fromRef,
      toRef,
      currency,
      amount,
      reason,
      regen: this.regenFor(currency),
      max: this.maxFor(currency),
    });
  }

  /**
   * Regen-aware single-currency balance for `subjectRef`. Missing → 0. The
   * projected regen is not written until the next mutation. Throws
   * `INVALID_REGEN` when an invalid regen rule applies to an existing row.
   */
  balance(ctx: RunQueryCtx, subjectRef: string, currency: string): Promise<number> {
    return ctx.runQuery(this.component.queries.balance, {
      subjectRef,
      currency,
      regen: this.regenFor(currency),
    });
  }

  /**
   * All currency balances held by `subjectRef`, regen-aware (matches
   * {@link balance}). Only currencies with a stored row are listed.
   */
  balances(ctx: RunQueryCtx, subjectRef: string): Promise<BalanceEntry[]> {
    return ctx.runQuery(this.component.queries.balances, {
      subjectRef,
      regen: this.regenList(),
    });
  }

  /**
   * Newest-first ledger history for one currency, at most `limit` rows
   * (default `defaultHistoryLimit`). Throws `INVALID_LIMIT` unless `limit` is
   * an integer from 1 through 1000.
   */
  history(
    ctx: RunQueryCtx,
    subjectRef: string,
    currency: string,
    limit?: number,
  ): Promise<LedgerEntry[]> {
    return ctx.runQuery(this.component.queries.history, {
      subjectRef,
      currency,
      limit: limit ?? this.defaultHistoryLimit,
    });
  }
}

export type {
  BalanceEntry,
  ErrorCode,
  LedgerEntry,
  RegenConfig,
  SpendResult,
  WalletOptions,
};
