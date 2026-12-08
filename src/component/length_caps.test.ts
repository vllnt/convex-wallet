import { ConvexError } from "convex/values";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { api, internal } from "./_generated/api.js";
import schema from "./schema.js";

const modules = import.meta.glob("./**/*.ts");

function create() {
  return convexTest(schema, modules);
}

type T = ReturnType<typeof create>;

const REF_LIMIT = 256;
const REASON_LIMIT = 1024;
const DAY = 24 * 60 * 60 * 1000;

/** U+1F600, outside the Basic Multilingual Plane: 1 code point, 2 UTF-16 code units, 4 UTF-8 bytes. */
const EMOJI = "\u{1F600}";
/** U+00E9 (precomposed): 1 code point, 1 UTF-16 code unit, 2 UTF-8 bytes. */
const E_ACUTE = "é";

const base = { amount: 1, currency: "coins", reason: "r", subjectRef: "a" };

async function setup(): Promise<T> {
  const t = create();
  await t.mutation(api.mutations.earn, { ...base, amount: 5, reason: "seed" });
  return t;
}

async function snapshot(t: T) {
  return t.run(async (ctx) => ({
    balances: await ctx.db.query("balances").collect(),
    ledger: await ctx.db.query("ledger").collect(),
  }));
}

/** Assert the call throws `INVALID_ARGUMENT` with the cap message and writes nothing. */
async function expectRejected(
  t: T,
  call: () => Promise<unknown>,
  { limit, name }: { limit: number; name: string },
) {
  const before = await snapshot(t);
  const error: unknown = await call().then(
    () => "resolved",
    (error_: unknown) => error_,
  );
  expect(error).toBeInstanceOf(ConvexError);
  expect(error).toMatchObject({
    data: {
      code: "INVALID_ARGUMENT",
      message: `${name} must be at most ${String(limit)} characters`,
    },
  });
  expect(await snapshot(t)).toEqual(before);
}

type Path = "earn" | "spend" | "transfer";
type Field =
  "currency" | "fromRef" | "idempotencyKey" | "reason" | "subjectRef" | "toRef";

const cases: [Path, Field][] = [
  ["earn", "subjectRef"],
  ["earn", "currency"],
  ["earn", "reason"],
  ["earn", "idempotencyKey"],
  ["spend", "subjectRef"],
  ["spend", "currency"],
  ["spend", "reason"],
  ["spend", "idempotencyKey"],
  ["transfer", "fromRef"],
  ["transfer", "toRef"],
  ["transfer", "currency"],
  ["transfer", "reason"],
];

function limitOf(field: Field): number {
  return field === "reason" ? REASON_LIMIT : REF_LIMIT;
}

/**
 * Run `path` with `field` set to `value`. The debited subject and currency are
 * seeded first, so an accepted spend or transfer succeeds and writes rows.
 */
type Input = { field: Field; value: string };

async function run(t: T, path: Path, { field, value }: Input) {
  const subjectRef =
    field === "subjectRef" || field === "fromRef" ? value : "a";
  const currency = field === "currency" ? value : "coins";
  const reason = field === "reason" ? value : "r";
  const key = field === "idempotencyKey" ? { idempotencyKey: value } : {};
  if (path === "earn") {
    return t.mutation(api.mutations.earn, {
      amount: 1,
      currency,
      ...key,
      reason,
      subjectRef,
    });
  }
  if (path === "spend") {
    return t.mutation(api.mutations.spend, {
      amount: 1,
      currency,
      ...key,
      reason,
      subjectRef,
    });
  }
  const toRef = field === "toRef" ? value : "b";
  return t.mutation(api.mutations.transfer, {
    amount: 1,
    currency,
    fromRef: subjectRef,
    reason,
    toRef,
  });
}

/** Seed a balance for the subject and currency `path` debits, using in-limit values only. */
async function seedFor(t: T, path: Path, { field, value }: Input) {
  if (
    path === "earn" ||
    field === "toRef" ||
    field === "reason" ||
    field === "idempotencyKey"
  ) {
    return;
  }
  const subjectRef = field === "currency" ? "a" : value;
  const currency = field === "currency" ? value : "coins";
  await t.mutation(api.mutations.earn, {
    ...base,
    amount: 5,
    currency,
    subjectRef,
  });
}

describe("length caps — exact limit on every capped field and write path", () => {
  test.each(cases)(
    "%s accepts %s at the limit and stores it",
    async (path, field) => {
      const t = await setup();
      const value = "x".repeat(limitOf(field));
      await seedFor(t, path, { field, value });
      const { ledger: seeded } = await snapshot(t);
      const ledgerBefore = seeded.length;
      const result = await run(t, path, { field, value });
      if (path !== "earn") {
        expect(result).toMatchObject({ ok: true });
      }
      const { ledger } = await snapshot(t);
      expect(ledger.length).toBe(ledgerBefore + (path === "transfer" ? 2 : 1));
      const column =
        field === "fromRef" || field === "toRef" ? "subjectRef" : field;
      expect(ledger.some((row) => row[column] === value)).toBe(true);
    },
  );

  test.each(cases)(
    "%s rejects %s one over the limit and writes nothing",
    async (path, field) => {
      const t = await setup();
      const limit = limitOf(field);
      const value = "x".repeat(limit + 1);
      await expectRejected(t, () => run(t, path, { field, value }), {
        limit,
        name: field,
      });
    },
  );

  test("an over-limit idempotencyKey on earn leaves no key recorded", async () => {
    const t = await setup();
    const key = "k".repeat(REF_LIMIT + 1);
    await expectRejected(
      t,
      () => t.mutation(api.mutations.earn, { ...base, idempotencyKey: key }),
      { limit: REF_LIMIT, name: "idempotencyKey" },
    );
    const recorded = await t.run((ctx) =>
      ctx.db
        .query("ledger")
        .withIndex("by_idem", (q) =>
          q
            .eq("subjectRef", "a")
            .eq("currency", "coins")
            .eq("idempotencyKey", key),
        )
        .first(),
    );
    expect(recorded).toBeNull();
  });
});

describe("length caps — counted in UTF-16 code units (JavaScript .length)", () => {
  test("128 non-BMP emoji (256 code units) pass; 129 (258) are rejected", async () => {
    const t = await setup();
    const ok = EMOJI.repeat(128);
    expect(ok.length).toBe(256);
    expect(Array.from(ok)).toHaveLength(128);
    await t.mutation(api.mutations.earn, { ...base, subjectRef: ok });
    await expectRejected(
      t,
      () =>
        t.mutation(api.mutations.earn, {
          ...base,
          subjectRef: EMOJI.repeat(129),
        }),
      { limit: REF_LIMIT, name: "subjectRef" },
    );
  });

  test("512 non-BMP emoji in reason (1024 code units) pass; 513 are rejected", async () => {
    const t = await setup();
    await t.mutation(api.mutations.earn, {
      ...base,
      reason: EMOJI.repeat(512),
    });
    await expectRejected(
      t,
      () =>
        t.mutation(api.mutations.earn, { ...base, reason: EMOJI.repeat(513) }),
      { limit: REASON_LIMIT, name: "reason" },
    );
  });

  test("256 copies of é (256 code units, 512 UTF-8 bytes) pass; 257 are rejected", async () => {
    const t = await setup();
    const ok = E_ACUTE.repeat(256);
    expect(ok.length).toBe(256);
    expect(new TextEncoder().encode(ok).length).toBe(512);
    await t.mutation(api.mutations.earn, { ...base, currency: ok });
    await expectRejected(
      t,
      () =>
        t.mutation(api.mutations.earn, {
          ...base,
          currency: E_ACUTE.repeat(257),
        }),
      { limit: REF_LIMIT, name: "currency" },
    );
  });
});

describe("length caps — rows stored before the cap", () => {
  const longRef = "s".repeat(300);
  const longCurrency = "c".repeat(300);
  const longReason = "r".repeat(2000);
  const longKey = "k".repeat(300);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Insert rows an older version could store: over-limit ref, currency, reason and key. */
  async function legacy(): Promise<T> {
    const t = await setup();
    await t.run(async (ctx) => {
      await ctx.db.insert("balances", {
        amount: 50,
        currency: longCurrency,
        lastRegenAt: 0,
        lifetimeEarned: 50,
        lifetimeSpent: 0,
        subjectRef: longRef,
      });
      await ctx.db.insert("ledger", {
        createdAt: 0,
        currency: longCurrency,
        delta: 50,
        noKey: true,
        reason: longReason,
        subjectRef: longRef,
      });
      await ctx.db.insert("ledger", {
        createdAt: 0,
        currency: "coins",
        delta: 7,
        idempotencyKey: longKey,
        reason: "credit with a long key",
        subjectRef: "a",
      });
      await ctx.db.insert("ledger", {
        createdAt: 0,
        currency: "coins",
        delta: -2,
        idempotencyKey: `${longKey}d`,
        reason: "debit with a long key",
        subjectRef: "a",
      });
    });
    return t;
  }

  test("balance, balances and history still return them", async () => {
    const t = await legacy();
    expect(
      await t.query(api.queries.balance, {
        currency: longCurrency,
        subjectRef: longRef,
      }),
    ).toBe(50);
    expect(
      await t.query(api.queries.balances, { subjectRef: longRef }),
    ).toEqual([{ amount: 50, currency: longCurrency }]);
    expect(
      await t.query(api.queries.history, {
        currency: longCurrency,
        limit: 10,
        subjectRef: longRef,
      }),
    ).toEqual([
      {
        createdAt: 0,
        currency: longCurrency,
        delta: 50,
        idempotencyKey: undefined,
        reason: longReason,
      },
    ]);
    const keyed = await t.query(api.queries.history, {
      currency: "coins",
      limit: 10,
      subjectRef: "a",
    });
    expect(keyed.map((row) => row.idempotencyKey)).toContain(longKey);
  });

  test("pruneLedger expires their keys, then deletes them", async () => {
    const t = await legacy();
    vi.setSystemTime(8 * DAY);
    expect(
      await t.mutation(internal.internal_mutations.pruneLedger, {
        idempotencyTtlMs: 7 * DAY,
        retentionMs: 90 * DAY,
      }),
    ).toEqual({ deleted: 0, expired: 2 });
    vi.setSystemTime(91 * DAY);
    expect(
      await t.mutation(internal.internal_mutations.pruneLedger, {
        idempotencyTtlMs: 7 * DAY,
        retentionMs: 90 * DAY,
      }),
    ).toMatchObject({ deleted: 4 });
    expect(
      await t.query(api.queries.history, {
        currency: longCurrency,
        limit: 10,
        subjectRef: longRef,
      }),
    ).toEqual([]);
  });

  test("earn on a stored over-limit row throws and changes nothing", async () => {
    const t = await legacy();
    await expectRejected(
      t,
      () =>
        t.mutation(api.mutations.earn, {
          ...base,
          currency: longCurrency,
          subjectRef: longRef,
        }),
      { limit: REF_LIMIT, name: "subjectRef" },
    );
  });

  test("spend on a stored over-limit row throws and changes nothing", async () => {
    const t = await legacy();
    await expectRejected(
      t,
      () =>
        t.mutation(api.mutations.spend, {
          ...base,
          currency: longCurrency,
          subjectRef: longRef,
        }),
      { limit: REF_LIMIT, name: "subjectRef" },
    );
  });

  test("earn with a stored over-limit currency throws and changes nothing", async () => {
    const t = await legacy();
    await expectRejected(
      t,
      () => t.mutation(api.mutations.earn, { ...base, currency: longCurrency }),
      { limit: REF_LIMIT, name: "currency" },
    );
  });

  test.each([
    ["fromRef", { fromRef: longRef, toRef: "a" }],
    ["toRef", { fromRef: "a", toRef: longRef }],
  ] as const)(
    "transfer with %s on a stored over-limit row throws and changes nothing",
    async (name, references) => {
      const t = await legacy();
      await expectRejected(
        t,
        () =>
          t.mutation(api.mutations.transfer, {
            ...references,
            amount: 1,
            currency: "coins",
            reason: "r",
          }),
        { limit: REF_LIMIT, name },
      );
    },
  );

  test("retrying an event first recorded with a key over 256 throws instead of replaying", async () => {
    const t = await legacy();
    await expectRejected(
      t,
      () =>
        t.mutation(api.mutations.earn, {
          ...base,
          amount: 7,
          idempotencyKey: longKey,
        }),
      { limit: REF_LIMIT, name: "idempotencyKey" },
    );
    await expectRejected(
      t,
      () =>
        t.mutation(api.mutations.spend, {
          ...base,
          amount: 2,
          idempotencyKey: `${longKey}d`,
        }),
      { limit: REF_LIMIT, name: "idempotencyKey" },
    );
    expect(
      await t.query(api.queries.balance, {
        currency: "coins",
        subjectRef: "a",
      }),
    ).toBe(5);
  });
});
