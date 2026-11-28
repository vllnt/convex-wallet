import { convexTest } from "convex-test";
import { ConvexError } from "convex/values";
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

const base = { subjectRef: "a", currency: "coins", amount: 1, reason: "r" };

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
async function expectRejected(t: T, call: () => Promise<unknown>, name: string, limit: number) {
  const before = await snapshot(t);
  const error: unknown = await call().then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ConvexError);
  expect(error).toMatchObject({
    data: { code: "INVALID_ARGUMENT", message: `${name} must be at most ${String(limit)} characters` },
  });
  expect(await snapshot(t)).toEqual(before);
}

type Path = "earn" | "spend" | "transfer";
type Field = "subjectRef" | "fromRef" | "toRef" | "currency" | "reason" | "idempotencyKey";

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
async function run(t: T, path: Path, field: Field, value: string) {
  const subjectRef = field === "subjectRef" || field === "fromRef" ? value : "a";
  const currency = field === "currency" ? value : "coins";
  const reason = field === "reason" ? value : "r";
  const idempotencyKey = field === "idempotencyKey" ? value : undefined;
  if (path === "earn") {
    return t.mutation(api.mutations.earn, { subjectRef, currency, amount: 1, reason, idempotencyKey });
  }
  if (path === "spend") {
    return t.mutation(api.mutations.spend, { subjectRef, currency, amount: 1, reason, idempotencyKey });
  }
  const toRef = field === "toRef" ? value : "b";
  return t.mutation(api.mutations.transfer, { fromRef: subjectRef, toRef, currency, amount: 1, reason });
}

/** Seed a balance for the subject and currency `path` debits, using in-limit values only. */
async function seedFor(t: T, path: Path, field: Field, value: string) {
  if (path === "earn" || field === "toRef" || field === "reason" || field === "idempotencyKey") {
    return;
  }
  const subjectRef = field === "currency" ? "a" : value;
  const currency = field === "currency" ? value : "coins";
  await t.mutation(api.mutations.earn, { ...base, subjectRef, currency, amount: 5 });
}

describe("length caps — exact limit on every capped field and write path", () => {
  test.each(cases)("%s accepts %s at the limit and stores it", async (path, field) => {
    const t = await setup();
    const value = "x".repeat(limitOf(field));
    await seedFor(t, path, field, value);
    const ledgerBefore = (await snapshot(t)).ledger.length;
    const result = await run(t, path, field, value);
    if (path !== "earn") {
      expect(result).toMatchObject({ ok: true });
    }
    const { ledger } = await snapshot(t);
    expect(ledger.length).toBe(ledgerBefore + (path === "transfer" ? 2 : 1));
    const column = field === "fromRef" || field === "toRef" ? "subjectRef" : field;
    expect(ledger.some((row) => row[column] === value)).toBe(true);
  });

  test.each(cases)("%s rejects %s one over the limit and writes nothing", async (path, field) => {
    const t = await setup();
    const limit = limitOf(field);
    const value = "x".repeat(limit + 1);
    await expectRejected(t, () => run(t, path, field, value), field, limit);
  });

  test("an over-limit idempotencyKey on earn leaves no key recorded", async () => {
    const t = await setup();
    const key = "k".repeat(REF_LIMIT + 1);
    await expectRejected(
      t,
      () => t.mutation(api.mutations.earn, { ...base, idempotencyKey: key }),
      "idempotencyKey",
      REF_LIMIT,
    );
    const recorded = await t.run((ctx) =>
      ctx.db
        .query("ledger")
        .withIndex("by_idem", (q) => q.eq("subjectRef", "a").eq("currency", "coins").eq("idempotencyKey", key))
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
    expect([...ok].length).toBe(128);
    await t.mutation(api.mutations.earn, { ...base, subjectRef: ok });
    await expectRejected(
      t,
      () => t.mutation(api.mutations.earn, { ...base, subjectRef: EMOJI.repeat(129) }),
      "subjectRef",
      REF_LIMIT,
    );
  });

  test("512 non-BMP emoji in reason (1024 code units) pass; 513 are rejected", async () => {
    const t = await setup();
    await t.mutation(api.mutations.earn, { ...base, reason: EMOJI.repeat(512) });
    await expectRejected(
      t,
      () => t.mutation(api.mutations.earn, { ...base, reason: EMOJI.repeat(513) }),
      "reason",
      REASON_LIMIT,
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
      () => t.mutation(api.mutations.earn, { ...base, currency: E_ACUTE.repeat(257) }),
      "currency",
      REF_LIMIT,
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
        subjectRef: longRef,
        currency: longCurrency,
        amount: 50,
        lastRegenAt: 0,
        lifetimeEarned: 50,
        lifetimeSpent: 0,
      });
      await ctx.db.insert("ledger", {
        subjectRef: longRef,
        currency: longCurrency,
        delta: 50,
        reason: longReason,
        createdAt: 0,
        noKey: true,
      });
      await ctx.db.insert("ledger", {
        subjectRef: "a",
        currency: "coins",
        delta: 7,
        reason: "credit with a long key",
        idempotencyKey: longKey,
        createdAt: 0,
      });
      await ctx.db.insert("ledger", {
        subjectRef: "a",
        currency: "coins",
        delta: -2,
        reason: "debit with a long key",
        idempotencyKey: `${longKey}d`,
        createdAt: 0,
      });
    });
    return t;
  }

  test("balance, balances and history still return them", async () => {
    const t = await legacy();
    expect(await t.query(api.queries.balance, { subjectRef: longRef, currency: longCurrency })).toBe(50);
    expect(await t.query(api.queries.balances, { subjectRef: longRef })).toEqual([
      { currency: longCurrency, amount: 50 },
    ]);
    expect(await t.query(api.queries.history, { subjectRef: longRef, currency: longCurrency, limit: 10 })).toEqual([
      { currency: longCurrency, delta: 50, reason: longReason, idempotencyKey: undefined, createdAt: 0 },
    ]);
    const keyed = await t.query(api.queries.history, { subjectRef: "a", currency: "coins", limit: 10 });
    expect(keyed.map((row) => row.idempotencyKey)).toContain(longKey);
  });

  test("pruneLedger expires their keys, then deletes them", async () => {
    const t = await legacy();
    vi.setSystemTime(8 * DAY);
    expect(
      await t.mutation(internal.internal_mutations.pruneLedger, { retentionMs: 90 * DAY, idempotencyTtlMs: 7 * DAY }),
    ).toEqual({ deleted: 0, expired: 2 });
    vi.setSystemTime(91 * DAY);
    expect(
      await t.mutation(internal.internal_mutations.pruneLedger, { retentionMs: 90 * DAY, idempotencyTtlMs: 7 * DAY }),
    ).toMatchObject({ deleted: 4 });
    expect(await t.query(api.queries.history, { subjectRef: longRef, currency: longCurrency, limit: 10 })).toEqual([]);
  });

  test("earn on a stored over-limit row throws and changes nothing", async () => {
    const t = await legacy();
    await expectRejected(
      t,
      () => t.mutation(api.mutations.earn, { ...base, subjectRef: longRef, currency: longCurrency }),
      "subjectRef",
      REF_LIMIT,
    );
  });

  test("spend on a stored over-limit row throws and changes nothing", async () => {
    const t = await legacy();
    await expectRejected(
      t,
      () => t.mutation(api.mutations.spend, { ...base, subjectRef: longRef, currency: longCurrency }),
      "subjectRef",
      REF_LIMIT,
    );
  });

  test("earn with a stored over-limit currency throws and changes nothing", async () => {
    const t = await legacy();
    await expectRejected(
      t,
      () => t.mutation(api.mutations.earn, { ...base, currency: longCurrency }),
      "currency",
      REF_LIMIT,
    );
  });

  test.each([
    ["fromRef", { fromRef: longRef, toRef: "a" }],
    ["toRef", { fromRef: "a", toRef: longRef }],
  ] as const)("transfer with %s on a stored over-limit row throws and changes nothing", async (name, refs) => {
    const t = await legacy();
    await expectRejected(
      t,
      () => t.mutation(api.mutations.transfer, { ...refs, currency: "coins", amount: 1, reason: "r" }),
      name,
      REF_LIMIT,
    );
  });

  test("retrying an event first recorded with a key over 256 throws instead of replaying", async () => {
    const t = await legacy();
    await expectRejected(
      t,
      () => t.mutation(api.mutations.earn, { ...base, amount: 7, idempotencyKey: longKey }),
      "idempotencyKey",
      REF_LIMIT,
    );
    await expectRejected(
      t,
      () => t.mutation(api.mutations.spend, { ...base, amount: 2, idempotencyKey: `${longKey}d` }),
      "idempotencyKey",
      REF_LIMIT,
    );
    expect(await t.query(api.queries.balance, { subjectRef: "a", currency: "coins" })).toBe(5);
  });
});
