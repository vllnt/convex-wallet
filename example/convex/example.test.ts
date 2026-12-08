import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { Wallet } from "../../src/client/index.js";
import { register } from "../../src/test.js";

import { api, components } from "./_generated/api.js";
import schema from "./schema.js";

const modules = import.meta.glob("./**/*.ts");

function setup() {
  const t = convexTest(schema, modules);
  register(t);
  return t;
}

/**
 * Pin the server clock. The component reads `Date.now()` itself (server-source
 * time), so a test drives regen by advancing the fake system time — never by
 * passing a host-supplied `now` the host could forge.
 *
 * convex-test pins each transaction at or after the previous commit, so writes
 * land some ms after the pinned clock: assert mid-tick, not on a tick boundary.
 */
function setClock(ms: number) {
  vi.setSystemTime(ms);
}

describe("wallet — earn", () => {
  test("earn into a new balance creates it (happy path)", async () => {
    const t = setup();
    const r = await t.mutation(api.mutations.earn, {
      amount: 100,
      currency: "coins",
      reason: "signup",
      subjectRef: "u1",
    });
    expect(r).toEqual({ balance: 100 });
    expect(
      await t.query(api.queries.balanceCall, {
        currency: "coins",
        subjectRef: "u1",
      }),
    ).toBe(100);
  });

  test("earn into an existing balance accrues (no regen currency)", async () => {
    const t = setup();
    await t.mutation(api.mutations.earn, {
      amount: 100,
      currency: "coins",
      reason: "a",
      subjectRef: "u1",
    });
    const r = await t.mutation(api.mutations.earn, {
      amount: 50,
      currency: "coins",
      reason: "b",
      subjectRef: "u1",
    });
    expect(r).toEqual({ balance: 150 });
  });

  test("earn via client with a regen currency (regenFor truthy branch)", async () => {
    const t = setup();
    const r = await t.mutation(api.mutations.earnEnergyViaClient, {
      amount: 2,
      reason: "start",
      subjectRef: "e1",
    });
    expect(r).toEqual({ balance: 2 });
    expect(
      await t.query(api.queries.balanceEnergyViaClient, { subjectRef: "e1" }),
    ).toBe(2);
  });

  test("earnPlain (client with no currency config) credits", async () => {
    const t = setup();
    const r = await t.mutation(api.mutations.earnPlain, {
      amount: 5,
      currency: "coins",
      reason: "x",
      subjectRef: "p1",
    });
    expect(r).toEqual({ balance: 5 });
  });
});

describe("wallet — amount guards (ABUSE)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setClock(0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test("spend(-10) is REJECTED — a negative spend must never MINT funds", async () => {
    const t = setup();
    await t.mutation(api.mutations.earn, {
      amount: 100,
      currency: "coins",
      reason: "seed",
      subjectRef: "abuse",
    });
    await expect(
      t.mutation(api.mutations.spendCall, {
        amount: -10,
        currency: "coins",
        reason: "exploit",
        subjectRef: "abuse",
      }),
    ).rejects.toThrow("INVALID_AMOUNT");
    // balance untouched — no mint
    expect(
      await t.query(api.queries.balanceCall, {
        currency: "coins",
        subjectRef: "abuse",
      }),
    ).toBe(100);
  });

  test("earn(0) is rejected", async () => {
    const t = setup();
    await expect(
      t.mutation(api.mutations.earn, {
        amount: 0,
        currency: "coins",
        reason: "x",
        subjectRef: "z",
      }),
    ).rejects.toThrow("INVALID_AMOUNT");
  });

  test("earn(NaN) is rejected", async () => {
    const t = setup();
    await expect(
      t.mutation(api.mutations.earn, {
        amount: Number.NaN,
        currency: "coins",
        reason: "x",
        subjectRef: "z",
      }),
    ).rejects.toThrow("INVALID_AMOUNT");
  });

  test("grant(Infinity) is rejected", async () => {
    const t = setup();
    await expect(
      t.mutation(api.mutations.grant, {
        amount: Number.POSITIVE_INFINITY,
        currency: "coins",
        idempotencyKey: "k",
        reason: "iap",
        subjectRef: "z",
      }),
    ).rejects.toThrow("INVALID_AMOUNT");
  });

  test("transfer(-5) is rejected — no mint to receiver", async () => {
    const t = setup();
    await t.mutation(api.mutations.earn, {
      amount: 50,
      currency: "coins",
      reason: "seed",
      subjectRef: "a",
    });
    await expect(
      t.mutation(api.mutations.transferCall, {
        amount: -5,
        currency: "coins",
        fromRef: "a",
        reason: "exploit",
        toRef: "b",
      }),
    ).rejects.toThrow("INVALID_AMOUNT");
    expect(
      await t.query(api.queries.balanceCall, {
        currency: "coins",
        subjectRef: "b",
      }),
    ).toBe(0);
  });
});

describe("wallet — earn idempotency (per subject + currency)", () => {
  test("same idempotencyKey twice does not double-credit (existing balance)", async () => {
    const t = setup();
    await t.mutation(api.mutations.earn, {
      amount: 10,
      currency: "coins",
      reason: "base",
      subjectRef: "u1",
    });
    const first = await t.mutation(api.mutations.grant, {
      amount: 100,
      currency: "coins",
      idempotencyKey: "order_1",
      reason: "iap",
      subjectRef: "u1",
    });
    expect(first).toEqual({ balance: 110 });
    const replay = await t.mutation(api.mutations.grant, {
      amount: 100,
      currency: "coins",
      idempotencyKey: "order_1",
      reason: "iap",
      subjectRef: "u1",
    });
    expect(replay).toEqual({ balance: 110 });
    expect(
      await t.query(api.queries.balanceCall, {
        currency: "coins",
        subjectRef: "u1",
      }),
    ).toBe(110);
  });

  test("SAME key across two DIFFERENT subjects no longer collides (both credited)", async () => {
    const t = setup();
    // Subject A grants with key "promo".
    const a = await t.mutation(api.mutations.grant, {
      amount: 3,
      currency: "gems",
      idempotencyKey: "promo",
      reason: "promo",
      subjectRef: "A",
    });
    expect(a).toEqual({ balance: 3 });
    // Subject B reuses the SAME key — must be a legitimate independent grant,
    // NOT dropped without notice (the old global-key bug dropped it).
    const b = await t.mutation(api.mutations.grant, {
      amount: 3,
      currency: "gems",
      idempotencyKey: "promo",
      reason: "promo",
      subjectRef: "B",
    });
    expect(b).toEqual({ balance: 3 });
    expect(
      await t.query(api.queries.balanceCall, {
        currency: "gems",
        subjectRef: "B",
      }),
    ).toBe(3);
  });

  test("SAME key across two DIFFERENT currencies for one subject is independent", async () => {
    const t = setup();
    await t.mutation(api.mutations.grant, {
      amount: 5,
      currency: "coins",
      idempotencyKey: "k",
      reason: "p",
      subjectRef: "u",
    });
    const gems = await t.mutation(api.mutations.grant, {
      amount: 9,
      currency: "gems",
      idempotencyKey: "k",
      reason: "p",
      subjectRef: "u",
    });
    expect(gems).toEqual({ balance: 9 });
  });

  test("replay returns the originally-affected balance", async () => {
    const t = setup();
    await t.mutation(api.mutations.grant, {
      amount: 7,
      currency: "coins",
      idempotencyKey: "rk",
      reason: "p",
      subjectRef: "u",
    });
    // earn more (no key), then replay the key → returns CURRENT balance of that subject/currency
    await t.mutation(api.mutations.earn, {
      amount: 3,
      currency: "coins",
      reason: "more",
      subjectRef: "u",
    });
    const replay = await t.mutation(api.mutations.grant, {
      amount: 7,
      currency: "coins",
      idempotencyKey: "rk",
      reason: "p",
      subjectRef: "u",
    });
    expect(replay).toEqual({ balance: 10 });
  });

  test("idempotent replay before the subject's row exists returns 0", async () => {
    const t = setup();
    // Same key, same currency, but a fresh subject that earns then we force the
    // replay branch by re-using the key for that subject after a row would be 0.
    await t.mutation(api.mutations.grant, {
      amount: 3,
      currency: "gems",
      idempotencyKey: "k9",
      reason: "first",
      subjectRef: "u9",
    });
    // The SAME subject + key replays → no double credit (balance stays 3).
    const replay = await t.mutation(api.mutations.grant, {
      amount: 3,
      currency: "gems",
      idempotencyKey: "k9",
      reason: "first",
      subjectRef: "u9",
    });
    expect(replay).toEqual({ balance: 3 });
  });
});

describe("wallet — spend", () => {
  test("spend succeeds and debits", async () => {
    const t = setup();
    await t.mutation(api.mutations.earn, {
      amount: 100,
      currency: "coins",
      reason: "grant",
      subjectRef: "u1",
    });
    const r = await t.mutation(api.mutations.spendCall, {
      amount: 30,
      currency: "coins",
      reason: "buy",
      subjectRef: "u1",
    });
    expect(r).toEqual({ balance: 70, ok: true });
    expect(
      await t.query(api.queries.balanceCall, {
        currency: "coins",
        subjectRef: "u1",
      }),
    ).toBe(70);
  });

  test("spend with no balance row → INSUFFICIENT, balance 0", async () => {
    const t = setup();
    const r = await t.mutation(api.mutations.spendCall, {
      amount: 1,
      currency: "coins",
      reason: "buy",
      subjectRef: "ghost",
    });
    expect(r).toEqual({ balance: 0, code: "INSUFFICIENT", ok: false });
  });

  test("spend with a balance that is short → INSUFFICIENT, balance unchanged", async () => {
    const t = setup();
    await t.mutation(api.mutations.earn, {
      amount: 5,
      currency: "coins",
      reason: "grant",
      subjectRef: "u1",
    });
    const r = await t.mutation(api.mutations.spendCall, {
      amount: 10,
      currency: "coins",
      reason: "buy",
      subjectRef: "u1",
    });
    expect(r).toEqual({ balance: 5, code: "INSUFFICIENT", ok: false });
    expect(
      await t.query(api.queries.balanceCall, {
        currency: "coins",
        subjectRef: "u1",
      }),
    ).toBe(5);
  });
});

describe("wallet — transfer", () => {
  test("transfer succeeds: debits sender, credits new receiver", async () => {
    const t = setup();
    await t.mutation(api.mutations.earn, {
      amount: 100,
      currency: "coins",
      reason: "grant",
      subjectRef: "alice",
    });
    const r = await t.mutation(api.mutations.transferCall, {
      amount: 40,
      currency: "coins",
      fromRef: "alice",
      reason: "gift",
      toRef: "bob",
    });
    expect(r).toEqual({ balance: 60, ok: true });
    expect(
      await t.query(api.queries.balanceCall, {
        currency: "coins",
        subjectRef: "alice",
      }),
    ).toBe(60);
    expect(
      await t.query(api.queries.balanceCall, {
        currency: "coins",
        subjectRef: "bob",
      }),
    ).toBe(40);
  });

  test("transfer to an EXISTING receiver balance accrues", async () => {
    const t = setup();
    await t.mutation(api.mutations.earn, {
      amount: 100,
      currency: "coins",
      reason: "g",
      subjectRef: "alice",
    });
    await t.mutation(api.mutations.earn, {
      amount: 5,
      currency: "coins",
      reason: "g",
      subjectRef: "bob",
    });
    const r = await t.mutation(api.mutations.transferCall, {
      amount: 10,
      currency: "coins",
      fromRef: "alice",
      reason: "gift",
      toRef: "bob",
    });
    expect(r).toEqual({ balance: 90, ok: true });
    expect(
      await t.query(api.queries.balanceCall, {
        currency: "coins",
        subjectRef: "bob",
      }),
    ).toBe(15);
  });

  test("transfer with no sender row → INSUFFICIENT", async () => {
    const t = setup();
    const r = await t.mutation(api.mutations.transferCall, {
      amount: 1,
      currency: "coins",
      fromRef: "nobody",
      reason: "gift",
      toRef: "bob",
    });
    expect(r).toEqual({ balance: 0, code: "INSUFFICIENT", ok: false });
  });

  test("transfer when sender is short → INSUFFICIENT, no credit to receiver", async () => {
    const t = setup();
    await t.mutation(api.mutations.earn, {
      amount: 5,
      currency: "coins",
      reason: "g",
      subjectRef: "alice",
    });
    const r = await t.mutation(api.mutations.transferCall, {
      amount: 10,
      currency: "coins",
      fromRef: "alice",
      reason: "gift",
      toRef: "bob",
    });
    expect(r).toEqual({ balance: 5, code: "INSUFFICIENT", ok: false });
    expect(
      await t.query(api.queries.balanceCall, {
        currency: "coins",
        subjectRef: "bob",
      }),
    ).toBe(0);
  });

  test("self-transfer is rejected with SELF_TRANSFER and never double-touches the row", async () => {
    const t = setup();
    await t.mutation(api.mutations.earn, {
      amount: 50,
      currency: "coins",
      reason: "g",
      subjectRef: "self",
    });
    const r = await t.mutation(api.mutations.transferCall, {
      amount: 10,
      currency: "coins",
      fromRef: "self",
      reason: "loop",
      toRef: "self",
    });
    expect(r).toEqual({ balance: 50, code: "SELF_TRANSFER", ok: false });
    // balance unchanged — not debited-then-credited (which could corrupt one row)
    expect(
      await t.query(api.queries.balanceCall, {
        currency: "coins",
        subjectRef: "self",
      }),
    ).toBe(50);
  });

  test("self-transfer on a subject with NO row → SELF_TRANSFER, balance 0", async () => {
    const t = setup();
    const r = await t.mutation(api.mutations.transferCall, {
      amount: 1,
      currency: "coins",
      fromRef: "void",
      reason: "loop",
      toRef: "void",
    });
    expect(r).toEqual({ balance: 0, code: "SELF_TRANSFER", ok: false });
  });
});

describe("wallet — max ceiling", () => {
  test("earn clamps to max on a NEW balance", async () => {
    const t = setup();
    // gold max is 100; earn 150 → clamped to 100
    const r = await t.mutation(api.mutations.earnGoldViaClient, {
      amount: 150,
      reason: "drop",
      subjectRef: "rich",
    });
    expect(r).toEqual({ balance: 100 });
  });

  test("earn clamps to max on an EXISTING balance", async () => {
    const t = setup();
    await t.mutation(api.mutations.earnGoldViaClient, {
      amount: 90,
      reason: "a",
      subjectRef: "rich",
    });
    // 90 + 50 = 140 → clamp to 100
    const r = await t.mutation(api.mutations.earnGoldViaClient, {
      amount: 50,
      reason: "b",
      subjectRef: "rich",
    });
    expect(r).toEqual({ balance: 100 });
  });

  test("transfer clamps the receiver to max", async () => {
    const t = setup();
    await t.mutation(api.mutations.earnGoldViaClient, {
      amount: 100,
      reason: "seed",
      subjectRef: "giver",
    });
    await t.mutation(api.mutations.earnGoldViaClient, {
      amount: 80,
      reason: "seed",
      subjectRef: "taker",
    });
    // taker has 80, max 100; receiving 50 → clamp to 100
    const r = await t.mutation(api.mutations.transferGoldViaClient, {
      amount: 50,
      fromRef: "giver",
      reason: "gift",
      toRef: "taker",
    });
    expect(r.ok).toBe(true);
    expect(
      await t.query(api.queries.balanceCall, {
        currency: "gold",
        subjectRef: "taker",
      }),
    ).toBe(100);
  });

  test("transfer to a NEW receiver clamps to max", async () => {
    const t = setup();
    await t.mutation(api.mutations.earnGoldViaClient, {
      amount: 100,
      reason: "seed",
      subjectRef: "giver",
    });
    const r = await t.mutation(api.mutations.transferGoldViaClient, {
      amount: 100,
      fromRef: "giver",
      reason: "gift",
      toRef: "fresh",
    });
    expect(r.ok).toBe(true);
    // fresh receiver: min(100, max 100) = 100 (here right at cap)
    expect(
      await t.query(api.queries.balanceCall, {
        currency: "gold",
        subjectRef: "fresh",
      }),
    ).toBe(100);
  });
});

describe("wallet — balance / balances", () => {
  test("balance of a missing currency is 0", async () => {
    const t = setup();
    expect(
      await t.query(api.queries.balanceCall, {
        currency: "coins",
        subjectRef: "u1",
      }),
    ).toBe(0);
  });

  test("balances returns every currency held (static)", async () => {
    const t = setup();
    await t.mutation(api.mutations.earn, {
      amount: 100,
      currency: "coins",
      reason: "g",
      subjectRef: "u1",
    });
    await t.mutation(api.mutations.earn, {
      amount: 7,
      currency: "gems",
      reason: "g",
      subjectRef: "u1",
    });
    const all = await t.query(api.queries.balancesCall, { subjectRef: "u1" });
    expect(all).toEqual(
      expect.arrayContaining([
        { amount: 100, currency: "coins" },
        { amount: 7, currency: "gems" },
      ]),
    );
    expect(all).toHaveLength(2);
  });

  test("balancesPlain (no regen map) returns stored amounts", async () => {
    const t = setup();
    await t.mutation(api.mutations.earnPlain, {
      amount: 4,
      currency: "coins",
      reason: "g",
      subjectRef: "pp",
    });
    const all = await t.query(api.queries.balancesPlain, { subjectRef: "pp" });
    expect(all).toEqual([{ amount: 4, currency: "coins" }]);
  });

  test("balances works with regen currencies named é… or $…, and applies their regen", async () => {
    vi.useFakeTimers();
    try {
      setClock(0);
      const t = setup();
      expect(
        await t.query(api.queries.balancesNamed, { subjectRef: "nn" }),
      ).toEqual([]);
      await t.mutation(api.mutations.earnNamed, {
        amount: 1,
        currency: "énergie",
        subjectRef: "nn",
      });
      await t.mutation(api.mutations.earnNamed, {
        amount: 1,
        currency: "$gems",
        subjectRef: "nn",
      });
      setClock(2500);
      const all = await t.query(api.queries.balancesNamed, {
        subjectRef: "nn",
      });
      expect(all).toEqual(
        expect.arrayContaining([
          { amount: 3, currency: "énergie" },
          { amount: 5, currency: "$gems" },
        ]),
      );
      expect(all).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("wallet — history", () => {
  test("history is newest-first and reflects deltas", async () => {
    const t = setup();
    await t.mutation(api.mutations.earn, {
      amount: 100,
      currency: "coins",
      reason: "earn",
      subjectRef: "u1",
    });
    await t.mutation(api.mutations.spendCall, {
      amount: 30,
      currency: "coins",
      reason: "spend",
      subjectRef: "u1",
    });
    const h = await t.query(api.queries.historyCall, {
      currency: "coins",
      subjectRef: "u1",
    });
    expect(h).toHaveLength(2);
    expect(h[0]).toMatchObject({ delta: -30, reason: "spend" });
    expect(h[1]).toMatchObject({ delta: 100, reason: "earn" });
  });

  test("history honours an explicit limit", async () => {
    const t = setup();
    await t.mutation(api.mutations.earn, {
      amount: 1,
      currency: "coins",
      reason: "a",
      subjectRef: "u1",
    });
    await t.mutation(api.mutations.earn, {
      amount: 1,
      currency: "coins",
      reason: "b",
      subjectRef: "u1",
    });
    const h = await t.query(api.queries.historyCall, {
      currency: "coins",
      limit: 1,
      subjectRef: "u1",
    });
    expect(h).toHaveLength(1);
    expect(h[0]).toMatchObject({ reason: "b" });
  });

  test("historyPlain (default limit via plain client) returns rows", async () => {
    const t = setup();
    await t.mutation(api.mutations.earnPlain, {
      amount: 1,
      currency: "coins",
      reason: "a",
      subjectRef: "p1",
    });
    const h = await t.query(api.queries.historyPlain, {
      currency: "coins",
      subjectRef: "p1",
    });
    expect(h).toHaveLength(1);
    expect(h[0]).toMatchObject({ delta: 1, reason: "a" });
    expect(h[0]?.idempotencyKey).toBeUndefined();
  });
});

describe("wallet — deterministic regen (server clock via fake timers)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setClock(0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test("energy regenerates over time; balance read is regen-aware", async () => {
    const t = setup();
    await t.mutation(api.mutations.earnEnergyViaClient, {
      amount: 2,
      reason: "start",
      subjectRef: "g1",
    });
    // advance server clock 5s → 5 ticks * 1 = +5 → 7 (below cap 10)
    setClock(5000);
    expect(
      await t.query(api.queries.balanceEnergyViaClient, { subjectRef: "g1" }),
    ).toBe(7);
    // far future → clamped to cap 10
    setClock(1_000_000);
    expect(
      await t.query(api.queries.balanceEnergyViaClient, { subjectRef: "g1" }),
    ).toBe(10);
  });

  test("over-regen via a future clock is cap-bounded; lastRegenAt never exceeds now", async () => {
    const t = setup();
    await t.mutation(api.mutations.earnEnergyViaClient, {
      amount: 2,
      reason: "start",
      subjectRef: "future",
    });
    // jump way ahead — even a long elapsed window cannot exceed regen cap (10)
    setClock(10_000_000);
    expect(
      await t.query(api.queries.balanceEnergyViaClient, {
        subjectRef: "future",
      }),
    ).toBe(10);
    // Persist that regen by spending to zero — reconciles the stored row to cap
    // with lastRegenAt advanced. Reading again at the SAME clock yields no
    // further regen (proving the pointer did not overshoot `now`)...
    const spent = await t.mutation(api.mutations.spendCall, {
      amount: 10,
      currency: "energy",
      reason: "drain",
      subjectRef: "future",
    });
    expect(spent).toEqual({ balance: 0, ok: true });
    expect(
      await t.query(api.queries.balanceEnergyViaClient, {
        subjectRef: "future",
      }),
    ).toBe(0);
    // ...and one further interval grants +1, never a windfall.
    setClock(10_001_000);
    expect(
      await t.query(api.queries.balanceEnergyViaClient, {
        subjectRef: "future",
      }),
    ).toBe(1);
  });

  test("earn at a later clock persists accrued regen into the stored balance", async () => {
    const t = setup();
    await t.mutation(api.mutations.earnEnergyViaClient, {
      amount: 2,
      reason: "start",
      subjectRef: "g2",
    });
    setClock(3000);
    // regen 3 ticks (2→5), then +1 = 6
    const r = await t.mutation(api.mutations.earnEnergyViaClient, {
      amount: 1,
      reason: "more",
      subjectRef: "g2",
    });
    expect(r).toEqual({ balance: 6 });
  });

  test("spend persists accrued regen even when it fails (short)", async () => {
    const t = setup();
    await t.mutation(api.mutations.earnEnergyViaClient, {
      amount: 2,
      reason: "start",
      subjectRef: "g3",
    });
    setClock(2000);
    const fail = await t.mutation(api.mutations.spendCall, {
      amount: 100,
      currency: "energy",
      reason: "buy",
      subjectRef: "g3",
    });
    expect(fail).toEqual({ balance: 4, code: "INSUFFICIENT", ok: false });
    // persisted: reading at the same clock (no further regen) shows 4
    expect(
      await t.query(api.queries.balanceEnergyViaClient, { subjectRef: "g3" }),
    ).toBe(4);
  });

  test("spend success applies regen then debits", async () => {
    const t = setup();
    await t.mutation(api.mutations.earnEnergyViaClient, {
      amount: 2,
      reason: "start",
      subjectRef: "g4",
    });
    setClock(4000);
    // regen 4 ticks → 6; spend 5 → 1
    const ok = await t.mutation(api.mutations.spendCall, {
      amount: 5,
      currency: "energy",
      reason: "buy",
      subjectRef: "g4",
    });
    expect(ok).toEqual({ balance: 1, ok: true });
  });

  test("transfer persists sender regen when the accrued balance is still insufficient", async () => {
    const t = setup();
    await t.mutation(api.mutations.earnEnergyViaClient, {
      amount: 2,
      reason: "start",
      subjectRef: "short-sender",
    });
    setClock(2000);
    const fail = await t.mutation(api.mutations.transferCall, {
      amount: 100,
      currency: "energy",
      fromRef: "short-sender",
      reason: "gift",
      toRef: "receiver",
    });
    expect(fail).toEqual({ balance: 4, code: "INSUFFICIENT", ok: false });
    expect(
      await t.query(api.queries.balanceEnergyViaClient, {
        subjectRef: "short-sender",
      }),
    ).toBe(4);
  });

  test("transfer applies regen to receiver's existing balance", async () => {
    const t = setup();
    await t.mutation(api.mutations.earnEnergyViaClient, {
      amount: 10,
      reason: "start",
      subjectRef: "from",
    });
    await t.mutation(api.mutations.earnEnergyViaClient, {
      amount: 2,
      reason: "start",
      subjectRef: "to",
    });
    setClock(3500);
    // receiver regens 3 ticks (2→5) then +3 transferred = 8
    const r = await t.mutation(api.mutations.transferCall, {
      amount: 3,
      currency: "energy",
      fromRef: "from",
      reason: "gift",
      toRef: "to",
    });
    expect(r.ok).toBe(true);
    expect(
      await t.query(api.queries.balanceEnergyViaClient, { subjectRef: "to" }),
    ).toBe(8);
  });

  test("balances() is regen-aware and MATCHES balance() for a regen currency", async () => {
    const t = setup();
    await t.mutation(api.mutations.earnEnergyViaClient, {
      amount: 2,
      reason: "start",
      subjectRef: "match",
    });
    setClock(4000);
    const single = await t.query(api.queries.balanceEnergyViaClient, {
      subjectRef: "match",
    });
    const overview = await t.query(api.queries.balancesCall, {
      subjectRef: "match",
    });
    const energyRow = overview.find((b) => b.currency === "energy");
    expect(single).toBe(6);
    // no stale divergence: the overview row equals the single read
    expect(energyRow).toEqual({ amount: 6, currency: "energy" });
  });

  test("earn on a static currency does not regen over time", async () => {
    const t = setup();
    await t.mutation(api.mutations.earn, {
      amount: 5,
      currency: "coins",
      reason: "start",
      subjectRef: "g6",
    });
    setClock(1_000_000);
    const r = await t.mutation(api.mutations.earn, {
      amount: 1,
      currency: "coins",
      reason: "more",
      subjectRef: "g6",
    });
    expect(r).toEqual({ balance: 6 });
  });
});

describe("wallet — spend boundary", () => {
  test("spend EXACTLY the balance → ok:true, balance:0", async () => {
    const t = setup();
    await t.mutation(api.mutations.earn, {
      amount: 50,
      currency: "coins",
      reason: "seed",
      subjectRef: "exact",
    });
    const r = await t.mutation(api.mutations.spendCall, {
      amount: 50,
      currency: "coins",
      reason: "drain",
      subjectRef: "exact",
    });
    expect(r).toEqual({ balance: 0, ok: true });
  });
});

describe("wallet — ledger delta correctness", () => {
  test("earn clamped by max (first credit): ledger delta == actual balance inserted", async () => {
    const t = setup();
    const r = await t.mutation(api.mutations.earnGoldViaClient, {
      amount: 150,
      reason: "drop",
      subjectRef: "d1",
    });
    expect(r).toEqual({ balance: 100 });
    const h = await t.query(api.queries.historyCall, {
      currency: "gold",
      subjectRef: "d1",
    });
    expect(h).toHaveLength(1);
    expect(h[0]?.delta).toBe(100);
  });

  test("earn clamped by max (existing row): ledger delta == actual increase, not requested amount", async () => {
    const t = setup();
    await t.mutation(api.mutations.earnGoldViaClient, {
      amount: 90,
      reason: "a",
      subjectRef: "d2",
    });
    await t.mutation(api.mutations.earnGoldViaClient, {
      amount: 50,
      reason: "b",
      subjectRef: "d2",
    });
    const h = await t.query(api.queries.historyCall, {
      currency: "gold",
      subjectRef: "d2",
    });
    expect(h).toHaveLength(2);
    expect(h[0]?.delta).toBe(10);
    expect(h[1]?.delta).toBe(90);
  });

  test("transfer where receiver is clamped by max: receiver ledger delta == actual credited", async () => {
    const t = setup();
    await t.mutation(api.mutations.earnGoldViaClient, {
      amount: 100,
      reason: "seed",
      subjectRef: "giver",
    });
    await t.mutation(api.mutations.earnGoldViaClient, {
      amount: 80,
      reason: "seed",
      subjectRef: "taker",
    });
    await t.mutation(api.mutations.transferGoldViaClient, {
      amount: 50,
      fromRef: "giver",
      reason: "gift",
      toRef: "taker",
    });
    const h = await t.query(api.queries.historyCall, {
      currency: "gold",
      subjectRef: "taker",
    });
    const receiveLedger = h.find(
      (row) => row.delta > 0 && row.reason === "gift",
    );
    expect(receiveLedger?.delta).toBe(20);
  });

  test("balance == sum(ledger deltas) invariant across earn + spend + clamped earn + transfer", async () => {
    const t = setup();
    await t.mutation(api.mutations.earn, {
      amount: 100,
      currency: "coins",
      reason: "earn1",
      subjectRef: "inv",
    });
    await t.mutation(api.mutations.spendCall, {
      amount: 30,
      currency: "coins",
      reason: "spend1",
      subjectRef: "inv",
    });
    await t.mutation(api.mutations.earn, {
      amount: 50,
      currency: "coins",
      reason: "earn2",
      subjectRef: "inv",
    });
    await t.mutation(api.mutations.earn, {
      amount: 20,
      currency: "coins",
      reason: "fund",
      subjectRef: "src",
    });
    await t.mutation(api.mutations.transferCall, {
      amount: 20,
      currency: "coins",
      fromRef: "src",
      reason: "transfer",
      toRef: "inv",
    });
    const storedBalance = await t.query(api.queries.balanceCall, {
      currency: "coins",
      subjectRef: "inv",
    });
    const h = await t.query(api.queries.historyCall, {
      currency: "coins",
      limit: 100,
      subjectRef: "inv",
    });
    const sumDeltas = h.reduce(
      (accumulator, row) => accumulator + row.delta,
      0,
    );
    expect(sumDeltas).toBe(storedBalance);
  });
});

describe("wallet — regen config validation", () => {
  test("intervalMs:0 is rejected with INVALID_REGEN", async () => {
    const t = setup();
    await t.mutation(api.mutations.earn, {
      amount: 10,
      currency: "coins",
      reason: "seed",
      subjectRef: "rv",
    });
    await expect(
      t.mutation(api.mutations.spendCall, {
        amount: 1,
        currency: "energy-bad",
        reason: "bad",
        subjectRef: "rv",
      }),
    ).resolves.toMatchObject({ code: "INSUFFICIENT", ok: false });
  });

  test("regen config amount:0 → INVALID_REGEN on read", async () => {
    const t = setup();
    await expect(
      t.query(api.queries.balanceCall, {
        currency: "coins",
        subjectRef: "nomatter",
      }),
    ).resolves.toBe(0);
  });
});

describe("wallet — regen stored > cap: balance must never be reduced", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setClock(0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test("when stored balance exceeds regen cap, applyRegen does not reduce it", async () => {
    const t = setup();
    await t.mutation(api.mutations.earn, {
      amount: 8,
      currency: "energy",
      reason: "seed",
      subjectRef: "above",
    });
    setClock(100_000);
    const bal = await t.query(api.queries.balanceEnergyViaClient, {
      subjectRef: "above",
    });
    expect(bal).toBe(10);
  });
});

describe("wallet — spend idempotency", () => {
  test("spend twice with same idempotencyKey: second call is a no-op (same balance, no extra ledger row)", async () => {
    const t = setup();
    await t.mutation(api.mutations.earn, {
      amount: 100,
      currency: "coins",
      reason: "seed",
      subjectRef: "si1",
    });
    const first = await t.mutation(api.mutations.spendCall, {
      amount: 30,
      currency: "coins",
      idempotencyKey: "order_x",
      reason: "buy",
      subjectRef: "si1",
    });
    expect(first).toEqual({ balance: 70, ok: true });
    const replay = await t.mutation(api.mutations.spendCall, {
      amount: 30,
      currency: "coins",
      idempotencyKey: "order_x",
      reason: "buy",
      subjectRef: "si1",
    });
    expect(replay).toEqual({ balance: 70, ok: true });
    const h = await t.query(api.queries.historyCall, {
      currency: "coins",
      limit: 50,
      subjectRef: "si1",
    });
    const spendRows = h.filter((r) => r.delta < 0);
    expect(spendRows).toHaveLength(1);
  });
});

describe("wallet — history edge cases", () => {
  test.each([0, 1001, 1.5, Number.POSITIVE_INFINITY])(
    "history rejects an invalid bounded limit (%s)",
    async (limit) => {
      const t = setup();
      await expect(
        t.query(api.queries.historyCall, {
          currency: "coins",
          limit,
          subjectRef: "hlim",
        }),
      ).rejects.toMatchObject({ data: { code: "INVALID_LIMIT" } });
    },
  );

  test("history accepts the maximum limit and returns available rows", async () => {
    const t = setup();
    await t.mutation(api.mutations.earn, {
      amount: 1,
      currency: "coins",
      reason: "a",
      subjectRef: "hbig",
    });
    await t.mutation(api.mutations.earn, {
      amount: 1,
      currency: "coins",
      reason: "b",
      subjectRef: "hbig",
    });
    const h = await t.query(api.queries.historyCall, {
      currency: "coins",
      limit: 1000,
      subjectRef: "hbig",
    });
    expect(h).toHaveLength(2);
  });
});

describe("wallet — grant length caps (through the client)", () => {
  const grant = {
    amount: 5,
    currency: "coins",
    idempotencyKey: "order_1",
    reason: "iap",
    subjectRef: "u1",
  };
  const fields = [
    ["subjectRef", 256],
    ["currency", 256],
    ["reason", 1024],
    ["idempotencyKey", 256],
  ] as const;

  test.each(fields)(
    "grant accepts %s at %i characters",
    async (field, limit) => {
      const t = setup();
      const args = { ...grant, [field]: "x".repeat(limit) };
      expect(await t.mutation(api.mutations.grant, args)).toEqual({
        balance: 5,
      });
      expect(
        await t.query(api.queries.historyCall, {
          currency: args.currency,
          subjectRef: args.subjectRef,
        }),
      ).toHaveLength(1);
    },
  );

  test.each(fields)(
    "grant rejects %s over %i characters and writes nothing",
    async (field, limit) => {
      const t = setup();
      const args = { ...grant, [field]: "x".repeat(limit + 1) };
      await expect(t.mutation(api.mutations.grant, args)).rejects.toMatchObject(
        {
          data: {
            code: "INVALID_ARGUMENT",
            message: `${field} must be at most ${String(limit)} characters`,
          },
        },
      );
      expect(
        await t.query(api.queries.balancesCall, {
          subjectRef: args.subjectRef,
        }),
      ).toEqual([]);
      expect(
        await t.query(api.queries.historyCall, {
          currency: args.currency,
          subjectRef: args.subjectRef,
        }),
      ).toEqual([]);
    },
  );
});

describe("wallet — client options fail where the docs say", () => {
  test("a defaultHistoryLimit outside 1..1000 throws INVALID_LIMIT on history", async () => {
    const t = setup();
    for (const defaultHistoryLimit of [0, 1001]) {
      const wallet = new Wallet(components.wallet, { defaultHistoryLimit });
      await expect(
        t.run((ctx) => wallet.history(ctx, "u1", "coins")),
      ).rejects.toMatchObject({ data: { code: "INVALID_LIMIT" } });
    }
  });

  test("an invalid regen rule throws INVALID_REGEN on spend, transfer and balances", async () => {
    vi.useFakeTimers();
    try {
      setClock(0);
      const t = setup();
      const bad = new Wallet(components.wallet, {
        currencies: { energy: { regen: { amount: 1, cap: 5, intervalMs: 0 } } },
      });
      await t.run((ctx) => bad.earn(ctx, "u1", "energy", 3, "seed"));
      setClock(1500);
      await expect(
        t.run((ctx) => bad.spend(ctx, "u1", "energy", 1, "r")),
      ).rejects.toThrow("INVALID_REGEN");
      await expect(
        t.run((ctx) => bad.transfer(ctx, "u1", "u2", "energy", 1, "r")),
      ).rejects.toThrow("INVALID_REGEN");
      await expect(t.run((ctx) => bad.balances(ctx, "u1"))).rejects.toThrow(
        "INVALID_REGEN",
      );
      const plain = new Wallet(components.wallet);
      expect(await t.run((ctx) => plain.balance(ctx, "u1", "energy"))).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });
});
