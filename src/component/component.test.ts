import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { api, internal } from "./_generated/api.js";
import schema from "./schema.js";

const modules = import.meta.glob("./**/*.ts");

function setup() {
  return convexTest(schema, modules);
}

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const RETENTION_MS = 90 * DAY;
const IDEMPOTENCY_TTL_MS = 7 * DAY;

function setClock(ms: number) {
  vi.setSystemTime(new Date(ms));
}

async function earn(
  t: ReturnType<typeof setup>,
  reason: string,
  idempotencyKey?: string,
) {
  return await t.mutation(api.mutations.earn, {
    amount: 1,
    currency: "coins",
    ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    reason,
    subjectRef: "u",
  });
}

async function prune(
  t: ReturnType<typeof setup>,
  retentionMs: number,
  idempotencyTtlMs: number,
) {
  return await t.mutation(internal.internal_mutations.pruneLedger, {
    idempotencyTtlMs,
    retentionMs,
  });
}

describe("wallet component — retention and idempotency sweep", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setClock(0);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("prunes old ledger rows and leaves fresh ones", async () => {
    const t = setup();
    await earn(t, "old");
    setClock(10_000);
    await earn(t, "new");
    expect(await prune(t, 5000, 1_000_000)).toEqual({
      deleted: 1,
      expired: 0,
    });
    const history = await t.query(api.queries.history, {
      currency: "coins",
      limit: 100,
      subjectRef: "u",
    });
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ reason: "new" });
  });

  test("expires an idempotency key so it can be reused", async () => {
    const t = setup();
    await earn(t, "iap", "receipt");
    setClock(10_000);
    expect(await prune(t, 1_000_000, 5000)).toEqual({
      deleted: 0,
      expired: 1,
    });
    expect(await earn(t, "iap", "receipt")).toEqual({ balance: 2 });
  });

  test("is idempotent and converges to a no-op", async () => {
    const t = setup();
    await earn(t, "old");
    await earn(t, "iap", "k");
    setClock(10_000);
    const swept = await prune(t, 1_000_000, 5000);
    expect(swept.expired).toBe(1);
    expect(await prune(t, 1_000_000, 5000)).toEqual({
      deleted: 0,
      expired: 0,
    });
  });

  test("does nothing when no rows are stale", async () => {
    const t = setup();
    await earn(t, "iap", "k");
    expect(await prune(t, 1_000_000, 1_000_000)).toEqual({
      deleted: 0,
      expired: 0,
    });
  });

  test("caps a full prune batch and skips idempotency expiry", async () => {
    const t = setup();
    for (const index of Array.from({ length: 256 }).keys()) {
      await earn(t, `old-${index}`);
    }
    setClock(10_000);
    expect(await prune(t, 5000, 1)).toEqual({
      deleted: 256,
      expired: 0,
    });
  });

  test("a full delete batch schedules one continuation that drains the backlog", async () => {
    const t = setup();
    for (const index of Array.from({ length: 300 }).keys()) {
      await earn(t, `old-${index}`);
    }
    setClock(10_000);
    expect(await prune(t, 5000, 1)).toEqual({ deleted: 256, expired: 0 });
    const scheduled = await t.run((ctx) =>
      ctx.db.system.query("_scheduled_functions").collect(),
    );
    expect(scheduled).toHaveLength(1);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await t.run((ctx) => ctx.db.query("ledger").collect())).toHaveLength(
      0,
    );
    const after = await t.run((ctx) =>
      ctx.db.system.query("_scheduled_functions").collect(),
    );
    expect(after).toHaveLength(1);
  });

  test("clears every key older than the idempotency window, however large the backlog", async () => {
    const t = setup();
    for (const index of Array.from({ length: 300 }).keys()) {
      await earn(t, "iap", `old-${index}`);
    }
    setClock(3 * DAY - HOUR);
    await earn(t, "iap", "late");
    setClock(9 * DAY);
    await earn(t, "iap", "fresh");
    setClock(10 * DAY);

    expect(await prune(t, RETENTION_MS, IDEMPOTENCY_TTL_MS)).toEqual({
      deleted: 0,
      expired: 256,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const rows = await t.run((ctx) => ctx.db.query("ledger").collect());
    const keyed = rows.filter((row) => row.idempotencyKey !== undefined);
    expect(keyed.map((row) => row.idempotencyKey)).toEqual(["fresh"]);
    expect(await earn(t, "iap", "late")).toEqual({ balance: 303 });
    expect(await earn(t, "iap", "fresh")).toEqual({ balance: 303 });
  });

  test("clears keys on rows written before the noKey marker existed", async () => {
    const t = setup();
    await t.run(async (ctx) => {
      for (const index of Array.from({ length: 300 }).keys()) {
        await ctx.db.insert("ledger", {
          createdAt: index,
          currency: "coins",
          delta: 1,
          ...(index % 2 === 0 ? { idempotencyKey: `legacy-${index}` } : {}),
          reason: "legacy",
          subjectRef: "u",
        });
      }
    });
    setClock(10 * DAY);

    expect(await prune(t, RETENTION_MS, IDEMPOTENCY_TTL_MS)).toEqual({
      deleted: 0,
      expired: 128,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const rows = await t.run((ctx) => ctx.db.query("ledger").collect());
    expect(rows.filter((row) => row.idempotencyKey !== undefined)).toHaveLength(
      0,
    );
    expect(rows.every((row) => row.noKey === true)).toBe(true);
    expect(await prune(t, RETENTION_MS, IDEMPOTENCY_TTL_MS)).toEqual({
      deleted: 0,
      expired: 0,
    });
  });

  test("never revisits rows written without a key", async () => {
    const t = setup();
    for (const index of Array.from({ length: 300 }).keys()) {
      await earn(t, `plain-${index}`);
    }
    await t.mutation(api.mutations.transfer, {
      amount: 1,
      currency: "coins",
      fromRef: "u",
      reason: "gift",
      toRef: "v",
    });
    const rows = await t.run((ctx) => ctx.db.query("ledger").collect());
    expect(rows.every((row) => row.noKey === true)).toBe(true);
    setClock(10 * DAY);
    expect(await prune(t, RETENTION_MS, IDEMPOTENCY_TTL_MS)).toEqual({
      deleted: 0,
      expired: 0,
    });
    expect(
      await t.run((ctx) =>
        ctx.db.system.query("_scheduled_functions").collect(),
      ),
    ).toHaveLength(0);
  });

  test("a partial batch schedules no continuation", async () => {
    const t = setup();
    await earn(t, "old");
    setClock(10_000);
    expect(await prune(t, 5000, 1)).toEqual({ deleted: 1, expired: 0 });
    expect(
      await t.run((ctx) =>
        ctx.db.system.query("_scheduled_functions").collect(),
      ),
    ).toHaveLength(0);
  });
});

async function seed(
  t: ReturnType<typeof setup>,
  currency: string,
): Promise<void> {
  await t.mutation(api.mutations.earn, {
    amount: 1,
    currency,
    reason: "seed",
    subjectRef: "u",
  });
}
async function expectCode(promise: Promise<unknown>, code: string) {
  await expect(promise).rejects.toMatchObject({ data: { code } });
}

async function ledgerSum(t: ReturnType<typeof setup>, subjectRef: string) {
  const rows = await t.run((ctx) => ctx.db.query("ledger").collect());
  return rows
    .filter((row) => row.subjectRef === subjectRef)
    .reduce((sum, row) => sum + row.delta, 0);
}

const base = { amount: 1, currency: "coins", reason: "r", subjectRef: "u" };

describe("wallet component - money safety", () => {
  test("earn above a lowered max never debits the balance", async () => {
    const t = setup();
    await t.mutation(api.mutations.earn, { ...base, amount: 100 });
    // Host lowered `max` below the stored balance: the credit is a no-op.
    expect(await t.mutation(api.mutations.earn, { ...base, max: 40 })).toEqual({
      balance: 100,
    });
    const rows = await t.run((ctx) => ctx.db.query("ledger").collect());
    expect(rows.map((row) => row.delta)).toEqual([100, 0]);
    const [balanceRow] = await t.run((ctx) =>
      ctx.db.query("balances").collect(),
    );
    expect(balanceRow).toMatchObject({ amount: 100, lifetimeEarned: 100 });
  });

  test("transfer into a receiver above a lowered max never debits the receiver", async () => {
    const t = setup();
    await t.mutation(api.mutations.earn, {
      ...base,
      amount: 10,
      subjectRef: "a",
    });
    await t.mutation(api.mutations.earn, {
      ...base,
      amount: 100,
      subjectRef: "b",
    });
    await t.mutation(api.mutations.transfer, {
      amount: 5,
      currency: "coins",
      fromRef: "a",
      max: 40,
      reason: "r",
      toRef: "b",
    });
    expect(
      await t.query(api.queries.balance, {
        currency: "coins",
        subjectRef: "b",
      }),
    ).toBe(100);
    expect(await ledgerSum(t, "b")).toBe(100);
  });

  test.each([
    ["NaN", Number.NaN],
    ["negative", -1],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["above 2^53 - 1", Number.MAX_SAFE_INTEGER + 2],
  ])("rejects a %s amount without touching state", async (_name, amount) => {
    const t = setup();
    await t.mutation(api.mutations.earn, base);
    for (const fn of [api.mutations.earn, api.mutations.spend]) {
      await expect(t.mutation(fn, { ...base, amount })).rejects.toThrow(
        "INVALID_AMOUNT",
      );
    }
    await expect(
      t.mutation(api.mutations.transfer, {
        amount,
        currency: "coins",
        fromRef: "u",
        reason: "r",
        toRef: "v",
      }),
    ).rejects.toThrow("INVALID_AMOUNT");
    expect(await ledgerSum(t, "u")).toBe(1);
  });

  test.each([Number.NaN, -1])("rejects max %s", async (max) => {
    const t = setup();
    await expectCode(
      t.mutation(api.mutations.earn, { ...base, max }),
      "INVALID_MAX",
    );
    await expectCode(
      t.mutation(api.mutations.transfer, {
        amount: 1,
        currency: "coins",
        fromRef: "u",
        max,
        reason: "r",
        toRef: "v",
      }),
      "INVALID_MAX",
    );
    expect(await ledgerSum(t, "u")).toBe(0);
  });

  test("earn that would pass 2^53 - 1 is rejected and leaves the balance intact", async () => {
    const t = setup();
    await t.mutation(api.mutations.earn, {
      ...base,
      amount: Number.MAX_SAFE_INTEGER,
    });
    await expectCode(t.mutation(api.mutations.earn, base), "BALANCE_OVERFLOW");
    await t.mutation(api.mutations.earn, {
      ...base,
      amount: 1,
      subjectRef: "v",
    });
    await expectCode(
      t.mutation(api.mutations.transfer, {
        amount: 1,
        currency: "coins",
        fromRef: "v",
        reason: "r",
        toRef: "u",
      }),
      "BALANCE_OVERFLOW",
    );
    expect(
      await t.query(api.queries.balance, {
        currency: "coins",
        subjectRef: "u",
      }),
    ).toBe(Number.MAX_SAFE_INTEGER);
    // The failed transfer rolled back the sender's debit too.
    expect(
      await t.query(api.queries.balance, {
        currency: "coins",
        subjectRef: "v",
      }),
    ).toBe(1);
  });

  test("past turnover above 2^53 - 1 never blocks a credit; lifetime counters saturate", async () => {
    const t = setup();
    const big = Number.MAX_SAFE_INTEGER - 10;
    await t.mutation(api.mutations.earn, { ...base, amount: big });
    await t.mutation(api.mutations.spend, { ...base, amount: big });
    expect(
      await t.query(api.queries.balance, {
        currency: "coins",
        subjectRef: "u",
      }),
    ).toBe(0);
    expect(
      await t.mutation(api.mutations.earn, { ...base, amount: 100 }),
    ).toEqual({ balance: 100 });
    await t.mutation(api.mutations.earn, {
      amount: big,
      currency: "coins",
      reason: "r",
      subjectRef: "v",
    });
    await t.mutation(api.mutations.spend, {
      amount: big,
      currency: "coins",
      reason: "r",
      subjectRef: "v",
    });
    const sent = await t.mutation(api.mutations.transfer, {
      amount: 100,
      currency: "coins",
      fromRef: "u",
      reason: "r",
      toRef: "v",
    });
    expect(sent).toEqual({ balance: 0, ok: true });
    const rows = await t.run((ctx) => ctx.db.query("balances").collect());
    for (const row of rows) {
      expect(row.lifetimeEarned).toBeLessThanOrEqual(Number.MAX_SAFE_INTEGER);
    }
  });

  test("rejects empty identifiers and reasons", async () => {
    const t = setup();
    for (const patch of [
      { subjectRef: "" },
      { currency: "" },
      { reason: "" },
      { idempotencyKey: "" },
    ]) {
      await expectCode(
        t.mutation(api.mutations.earn, { ...base, ...patch }),
        "INVALID_ARGUMENT",
      );
      await expectCode(
        t.mutation(api.mutations.spend, { ...base, ...patch }),
        "INVALID_ARGUMENT",
      );
    }
    await expectCode(
      t.mutation(api.mutations.transfer, {
        amount: 1,
        currency: "coins",
        fromRef: "",
        reason: "r",
        toRef: "v",
      }),
      "INVALID_ARGUMENT",
    );
    expect(await ledgerSum(t, "u")).toBe(0);
  });
});

describe("wallet component - idempotency", () => {
  test("a key recorded by earn cannot silently swallow a spend", async () => {
    const t = setup();
    await t.mutation(api.mutations.earn, {
      ...base,
      amount: 10,
      idempotencyKey: "k",
    });
    await expectCode(
      t.mutation(api.mutations.spend, {
        ...base,
        amount: 4,
        idempotencyKey: "k",
      }),
      "IDEMPOTENCY_KEY_REUSED",
    );
    expect(await ledgerSum(t, "u")).toBe(10);
  });

  test("a key recorded by spend cannot silently swallow an earn", async () => {
    const t = setup();
    await t.mutation(api.mutations.earn, { ...base, amount: 10 });
    await t.mutation(api.mutations.spend, {
      ...base,
      amount: 4,
      idempotencyKey: "k",
    });
    await expectCode(
      t.mutation(api.mutations.earn, {
        ...base,
        amount: 4,
        idempotencyKey: "k",
      }),
      "IDEMPOTENCY_KEY_REUSED",
    );
    expect(await ledgerSum(t, "u")).toBe(6);
  });

  test("concurrent retries of one keyed earn and spend apply once", async () => {
    const t = setup();
    await Promise.all(
      Array.from({ length: 8 }, () =>
        t.mutation(api.mutations.earn, {
          ...base,
          amount: 10,
          idempotencyKey: "e",
        }),
      ),
    );
    await Promise.all(
      Array.from({ length: 8 }, () =>
        t.mutation(api.mutations.spend, {
          ...base,
          amount: 3,
          idempotencyKey: "s",
        }),
      ),
    );
    expect(
      await t.query(api.queries.balance, {
        currency: "coins",
        subjectRef: "u",
      }),
    ).toBe(7);
    expect(await ledgerSum(t, "u")).toBe(7);
  });
});

describe("wallet component - ledger reconciles with balances", () => {
  test("after mixed earn, spend, transfer and clamped credits", async () => {
    const t = setup();
    const references = ["a", "b", "c"] as const;
    for (const index of Array.from({ length: 60 }).keys()) {
      const subjectRef = references[index % 3] as string;
      const other = references[(index + 1) % 3] as string;
      const amount = (index % 7) + 1;
      if (index % 3 === 0) {
        await t.mutation(api.mutations.earn, {
          ...base,
          amount,
          max: 25,
          subjectRef,
        });
      } else if (index % 3 === 1) {
        await t.mutation(api.mutations.spend, { ...base, amount, subjectRef });
      } else {
        await t.mutation(api.mutations.transfer, {
          amount,
          currency: "coins",
          fromRef: subjectRef,
          max: 25,
          reason: "r",
          toRef: other,
        });
      }
    }
    for (const subjectRef of references) {
      const balance = await t.query(api.queries.balance, {
        currency: "coins",
        subjectRef,
      });
      expect(balance).toBeGreaterThanOrEqual(0);
      expect(await ledgerSum(t, subjectRef)).toBe(balance);
    }
  });
});

describe("wallet component - balances regen rules", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setClock(0);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const rule = { amount: 1, cap: 9, intervalMs: 1000 };

  test("a { currency, regen } list applies to any currency string", async () => {
    const t = setup();
    for (const currency of ["énergie", "$gems", "coins"]) {
      await seed(t, currency);
    }
    setClock(2500);
    const all = await t.query(api.queries.balances, {
      regen: [
        { currency: "énergie", regen: rule },
        { currency: "$gems", regen: rule },
      ],
      subjectRef: "u",
    });
    expect(all).toEqual(
      expect.arrayContaining([
        { amount: 3, currency: "énergie" },
        { amount: 3, currency: "$gems" },
        { amount: 1, currency: "coins" },
      ]),
    );
    expect(all).toHaveLength(3);
  });

  test("the record form from direct callers is still accepted", async () => {
    const t = setup();
    await seed(t, "energy");
    await seed(t, "coins");
    setClock(2500);
    const all = await t.query(api.queries.balances, {
      regen: { energy: rule },
      subjectRef: "u",
    });
    expect(all).toEqual(
      expect.arrayContaining([
        { amount: 3, currency: "energy" },
        { amount: 1, currency: "coins" },
      ]),
    );
    expect(all).toHaveLength(2);
  });

  test("balances ignores built-in object names such as constructor or toString", async () => {
    const t = setup();
    for (const currency of ["constructor", "toString"]) {
      await seed(t, currency);
    }
    setClock(2500);
    for (const regen of [
      undefined,
      { energy: rule },
      [{ currency: "energy", regen: rule }],
    ]) {
      const all = await t.query(api.queries.balances, {
        ...(regen === undefined ? {} : { regen }),
        subjectRef: "u",
      });
      expect(all).toHaveLength(2);
      expect(all).toEqual(
        expect.arrayContaining([
          { amount: 1, currency: "constructor" },
          { amount: 1, currency: "toString" },
        ]),
      );
    }
  });
});

describe("wallet component - regen stays within bounds and timing", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setClock(1_000_000);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("regen with a cap above 2^53 - 1 never stores a balance past it", async () => {
    const t = setup();
    const regen = { amount: 2 ** 60, cap: 2 ** 60, intervalMs: 1000 };
    const ref = { currency: "energy", reason: "r", regen, subjectRef: "u" };
    await t.mutation(api.mutations.earn, { ...ref, amount: 1 });
    setClock(1_001_000);
    const spent = await t.mutation(api.mutations.spend, { ...ref, amount: 1 });
    expect(spent).toEqual({ balance: Number.MAX_SAFE_INTEGER - 1, ok: true });
    expect(
      await t.query(api.queries.balance, {
        currency: "energy",
        regen,
        subjectRef: "u",
      }),
    ).toBe(Number.MAX_SAFE_INTEGER - 1);
  });

  test("energy spent from full takes a full interval to come back", async () => {
    const t = setup();
    const regen = { amount: 1, cap: 5, intervalMs: 60_000 };
    const ref = { currency: "energy", reason: "r", regen, subjectRef: "u" };
    const balance = () =>
      t.query(api.queries.balance, {
        currency: "energy",
        regen,
        subjectRef: "u",
      });
    await t.mutation(api.mutations.earn, { ...ref, amount: 5 }); // full
    setClock(1_059_000);
    expect(
      await t.mutation(api.mutations.spend, { ...ref, amount: 1 }),
    ).toEqual({
      balance: 4,
      ok: true,
    });
    setClock(1_060_000);
    expect(await balance()).toBe(4);
    setClock(1_119_000);
    expect(await balance()).toBe(5);
  });

  test("a transfer sender spending from full also waits a full interval", async () => {
    const t = setup();
    const regen = { amount: 1, cap: 5, intervalMs: 60_000 };
    await t.mutation(api.mutations.earn, {
      amount: 5,
      currency: "energy",
      reason: "r",
      regen,
      subjectRef: "u",
    });
    setClock(1_059_000);
    await t.mutation(api.mutations.transfer, {
      amount: 1,
      currency: "energy",
      fromRef: "u",
      reason: "r",
      regen,
      toRef: "v",
    });
    setClock(1_060_000);
    expect(
      await t.query(api.queries.balance, {
        currency: "energy",
        regen,
        subjectRef: "u",
      }),
    ).toBe(4);
  });

  test("a spend from below cap keeps the partial interval already elapsed", async () => {
    const t = setup();
    const regen = { amount: 1, cap: 5, intervalMs: 60_000 };
    const ref = { currency: "energy", reason: "r", regen, subjectRef: "u" };
    await t.mutation(api.mutations.earn, { ...ref, amount: 3 });
    setClock(1_059_000);
    await t.mutation(api.mutations.spend, { ...ref, amount: 1 });
    setClock(1_060_000);
    expect(
      await t.query(api.queries.balance, {
        currency: "energy",
        regen,
        subjectRef: "u",
      }),
    ).toBe(3);
  });
});
