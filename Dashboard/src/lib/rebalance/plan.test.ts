import { describe, expect, test } from "bun:test";
import {
  buildPlan,
  buildSwitchPlan,
  resolveTargetPositionId,
  buildRestorePlan,
  buildTopupPlan,
  buildTopupPlanBorrow,
  buildTopupPlanLend,
  distributeRepayRaw,
  explainSimFailure,
  priorityMicroLamports,
  RESTORE_TOKENS,
  slippageBpsFor,
  switchBreakevenDays,
  switchCost,
  TOPUP_MAX_USDT,
  type PlanPositionInput,
} from "./plan";

const pos = (over: Partial<PlanPositionInput>): PlanPositionInput => ({
  key: "JLP",
  vaultId: 50,
  positionId: 161,
  collateralUsd: 150000,
  debt: 100000,
  debtPriceUsd: 1,
  target: 0.82,
  ...over,
});

const JLP_DEFICIT = pos({
  key: "JLP",
  vaultId: 50,
  positionId: 161,
  collateralUsd: 150000,
  debt: 126292.28,
  target: 0.82,
});
const JUPSOL_DEFICIT = pos({
  key: "JupSOL",
  vaultId: 52,
  positionId: 124,
  collateralUsd: 110000,
  debt: 82313.79,
  target: 0.7,
});

describe("rebalance plan", () => {
  test("both deficit: withdraw → swap ExactOut → repay both", () => {
    const plan = buildPlan([JLP_DEFICIT, JUPSOL_DEFICIT], 20000);
    expect(plan.error).toBeNull();
    expect(plan.stages.map(s => s.type)).toEqual(["kamino-withdraw", "swap", "lend"]);

    const jlp = plan.positions.find(p => p.key === "JLP")!;
    const jupsol = plan.positions.find(p => p.key === "JupSOL")!;
    const repayJlp = 126292.28 * (1 - 0.82 / (126292.28 / 150000));
    const repayJupsol = 82313.79 * (1 - 0.7 / (82313.79 / 110000));
    expect(jlp.repayUsdt).toBeCloseTo(repayJlp, 6);
    expect(jupsol.repayUsdt).toBeCloseTo(repayJupsol, 6);
    expect(jlp.ltvAfter).toBeCloseTo(0.82, 10);
    expect(jupsol.ltvAfter).toBeCloseTo(0.7, 10);

    const total = repayJlp + repayJupsol;
    const [wd, sw, lend] = plan.stages;
    expect(wd).toMatchObject({
      type: "kamino-withdraw",
      amountUsdg: expect.closeTo(total, 6) as number,
      usdtOut: expect.closeTo(total, 6) as number,
    });
    expect(sw).toMatchObject({ type: "swap", pair: "usdg-usdt", mode: "ExactIn" });
    if (sw.type === "swap") expect(sw.amount).toBeCloseTo(total, 6);
    if (lend.type === "lend") {
      expect(lend.ops).toHaveLength(2);
      expect(lend.ops.find(o => o.key === "JLP")!.deltaUsdt).toBeCloseTo(-repayJlp, 6);
      expect(lend.ops.find(o => o.key === "JupSOL")!.deltaUsdt).toBeCloseTo(-repayJupsol, 6);
    }
  });

  test("both margin: borrow → swap ExactIn → deposit", () => {
    const jlp = pos({ collateralUsd: 200000, debt: 100000, target: 0.82 }); // ltv .5 → borrow 64000
    const jupsol = pos({
      key: "JupSOL",
      vaultId: 52,
      positionId: 124,
      collateralUsd: 150000,
      debt: 80000,
      target: 0.7,
    }); // borrow 25000
    const plan = buildPlan([jlp, jupsol], 0);
    expect(plan.error).toBeNull();
    expect(plan.stages.map(s => s.type)).toEqual(["lend", "swap", "kamino-deposit"]);
    const [lend, sw, dep] = plan.stages;
    if (lend.type === "lend") {
      expect(lend.ops.find(o => o.key === "JLP")!.deltaUsdt).toBeCloseTo(64000, 6);
      expect(lend.ops.find(o => o.key === "JupSOL")!.deltaUsdt).toBeCloseTo(25000, 6);
    }
    if (sw.type === "swap") {
      expect(sw).toMatchObject({ pair: "usdt-usdg", mode: "ExactIn" });
      expect(sw.amount).toBeCloseTo(89000, 6);
    }
    expect(dep).toMatchObject({ type: "kamino-deposit", amountUsdg: expect.closeTo(89000, 6) as number });
    expect(plan.positions.every(p => Math.abs(p.ltvAfter - p.target) < 1e-9)).toBe(true);
  });

  test("mixed D>M: net lend, then withdraw+swap+repay remainder", () => {
    const jlp = pos({ collateralUsd: 150000, debt: 140000, target: 0.82 }); // ltv .9333 → repay ≈17000
    const jupsol = pos({
      key: "JupSOL",
      vaultId: 52,
      positionId: 124,
      collateralUsd: 120000,
      debt: 80000,
      target: 0.7,
    }); // borrow 4000
    const plan = buildPlan([jlp, jupsol], 20000);
    expect(plan.error).toBeNull();
    const D = plan.positions.find(p => p.key === "JLP")!.repayUsdt;
    const M = plan.positions.find(p => p.key === "JupSOL")!.borrowUsdt;
    expect(D).toBeGreaterThan(M);
    expect(plan.stages.map(s => s.type)).toEqual(["lend", "kamino-withdraw", "swap", "lend"]);
    const [l1, wd, sw, l2] = plan.stages;
    if (l1.type === "lend") {
      expect(l1.ops.find(o => o.key === "JupSOL")!.deltaUsdt).toBeCloseTo(M, 6);
      expect(l1.ops.find(o => o.key === "JLP")!.deltaUsdt).toBeCloseTo(-M, 6);
    }
    const rest = D - M;
    expect(wd).toMatchObject({
      type: "kamino-withdraw",
      amountUsdg: expect.closeTo(rest, 6) as number,
      usdtOut: expect.closeTo(rest, 6) as number,
    });
    if (sw.type === "swap")
      expect(sw).toMatchObject({ pair: "usdg-usdt", mode: "ExactIn", amount: expect.closeTo(rest, 6) as number });
    if (l2.type === "lend") expect(l2.ops[0].deltaUsdt).toBeCloseTo(-rest, 6);
  });

  test("mixed M>D: net lend, then swap ExactIn + deposit remainder", () => {
    const jlp = pos({ collateralUsd: 140000, debt: 90000, target: 0.82 }); // ltv .6429 → borrow 24800
    const jupsol = pos({
      key: "JupSOL",
      vaultId: 52,
      positionId: 124,
      collateralUsd: 110000,
      debt: 82313.79,
      target: 0.7,
    }); // repay ≈5311
    const plan = buildPlan([jlp, jupsol], 0);
    expect(plan.error).toBeNull();
    const D = plan.positions.find(p => p.key === "JupSOL")!.repayUsdt;
    const M = plan.positions.find(p => p.key === "JLP")!.borrowUsdt;
    expect(M).toBeGreaterThan(D);
    expect(plan.stages.map(s => s.type)).toEqual(["lend", "swap", "kamino-deposit"]);
    const [l1, sw, dep] = plan.stages;
    if (l1.type === "lend") {
      expect(l1.ops.find(o => o.key === "JLP")!.deltaUsdt).toBeCloseTo(M, 6);
      expect(l1.ops.find(o => o.key === "JupSOL")!.deltaUsdt).toBeCloseTo(-D, 6);
    }
    const rest = M - D;
    if (sw.type === "swap")
      expect(sw).toMatchObject({ pair: "usdt-usdg", mode: "ExactIn", amount: expect.closeTo(rest, 6) as number });
    expect(dep).toMatchObject({ type: "kamino-deposit", amountUsdg: expect.closeTo(rest, 6) as number });
  });

  test("already at target → empty plan", () => {
    const a = pos({ collateralUsd: 100000, debt: 82000, target: 0.82 }); // ltv exactly .82
    const b = pos({ key: "JupSOL", vaultId: 52, positionId: 124, collateralUsd: 110000, debt: 77000, target: 0.7 }); // ltv exactly .7
    const plan = buildPlan([a, b], 5000);
    expect(plan.stages).toHaveLength(0);
    expect(plan.error).toBeNull();
    expect(plan.positions.every(p => p.repayUsdt === 0 && p.borrowUsdt === 0)).toBe(true);
  });

  test("sub-1-USDT delta is ignored", () => {
    // ltv = 0.820005 → repay ≈ 0.5 USDT < 1
    const a = pos({ collateralUsd: 100000, debt: 82000.5, target: 0.82 });
    const b = pos({ key: "JupSOL", vaultId: 52, positionId: 124, collateralUsd: 110000, debt: 77000, target: 0.7 });
    const plan = buildPlan([a, b], 5000);
    expect(plan.stages).toHaveLength(0);
    expect(plan.positions.find(p => p.key === "JLP")!.ltvAfter).toBeCloseTo(0.820005, 6);
  });

  test("insufficient Kamino balance flags error", () => {
    const plan = buildPlan([JLP_DEFICIT, JUPSOL_DEFICIT], 100);
    expect(plan.error).toContain("Insufficient Kamino USDG");
  });
});

describe("distributeRepayRaw", () => {
  const share = (plannedRaw: number, capRaw = 1e12) => ({ plannedRaw, capRaw });

  test("exact cover: available == Σplanned repays everything", () => {
    const w = distributeRepayRaw(200, [share(120), share(80)]);
    expect(w).toEqual([120, 80]);
  });

  test("floor shares + remainder goes to the largest op — sum is exact", () => {
    // shares: floor(10×1/3)=3, floor(10×2/3)=6 → rem 1 → largest op (6→7)
    const w = distributeRepayRaw(10, [share(1), share(2)]);
    expect(w).toEqual([3, 7]);
    expect(w[0]! + w[1]!).toBe(10);
  });

  test("caps respected; capped excess flows to ops with headroom", () => {
    // op0 capped at 40, op1 takes its share + the remainder
    const w = distributeRepayRaw(100, [share(50, 40), share(50)]);
    expect(w[0]).toBe(40);
    expect(w[1]).toBe(60); // 100 − 40, under its cap
    expect(w[0]! + w[1]!).toBe(100);
  });

  test("all capped → sum below available (caller detects not wallet-limited)", () => {
    const w = distributeRepayRaw(300, [share(100, 60), share(200, 90)]);
    expect(w).toEqual([60, 90]);
    expect(w[0]! + w[1]!).toBe(150);
  });

  test("zero/negative available or empty ops → zeros", () => {
    expect(distributeRepayRaw(0, [share(100)])).toEqual([0]);
    expect(distributeRepayRaw(100, [])).toEqual([]);
    expect(distributeRepayRaw(-5, [share(100)])).toEqual([0]);
    expect(distributeRepayRaw(Number.NaN, [share(100)])).toEqual([0]);
  });
});

describe("top-up plan", () => {
  test("valid amount → withdraw → swap → spend-transfer, all purpose topup", () => {
    const plan = buildTopupPlan(50, 200_000);
    expect(plan.error).toBeNull();
    expect(plan.stages.map(s => s.type)).toEqual(["kamino-withdraw", "swap", "spend-transfer"]);
    expect(plan.stages.every(s => s.purpose === "topup")).toBe(true);
    const [wd, sw, tr] = plan.stages;
    expect(wd).toMatchObject({ type: "kamino-withdraw", usdtOut: 50, amountUsdg: 50 });
    expect(sw).toMatchObject({ type: "swap", pair: "usdg-usdt", amount: 50 });
    expect(tr).toMatchObject({ type: "spend-transfer", usdt: 50 });
    expect(tr).toMatchObject({ card: "jupiter" });
  });

  test("card selector → spend-transfer carries the chosen card", () => {
    const plan = buildTopupPlan(50, 200_000, "nexo");
    const tr = plan.stages.find(s => s.type === "spend-transfer");
    expect(tr).toMatchObject({ type: "spend-transfer", usdt: 50, card: "nexo" });
  });

  test("bounds: below 1, above 10k, NaN → error, no stages", () => {
    for (const bad of [0, 0.5, TOPUP_MAX_USDT + 1, Number.NaN, Infinity]) {
      const plan = buildTopupPlan(bad, 200_000);
      expect(plan.error).not.toBeNull();
      expect(plan.stages).toHaveLength(0);
    }
    expect(buildTopupPlan(1, 200_000).error).toBeNull();
    expect(buildTopupPlan(TOPUP_MAX_USDT, 200_000).error).toBeNull();
  });

  test("insufficient Kamino USDG → error", () => {
    const plan = buildTopupPlan(500, 100);
    expect(plan.error).toContain("Insufficient Kamino USDG");
    expect(plan.stages).toHaveLength(0);
  });

  test("liquidity crunch → plan-time error, no stages", () => {
    // reserve fully lent out (screenshot case: freely available ≈ 0)
    const drained = buildTopupPlan(100, 200_000, "jupiter", 0.04);
    expect(drained.error).toContain("fully lent out");
    expect(drained.error).toContain("safe");
    expect(drained.stages).toHaveLength(0);
    // partial liquidity: message carries the withdrawable amount
    const partial = buildTopupPlan(100, 200_000, "jupiter", 42.5);
    expect(partial.error).toContain("~42.50");
    expect(partial.error).toContain("smaller amount");
    expect(partial.stages).toHaveLength(0);
    // enough liquidity → plan proceeds
    expect(buildTopupPlan(50, 200_000, "jupiter", 1_000).error).toBeNull();
    // boundary tolerance: available within 1 unit of the ask still passes
    expect(buildTopupPlan(50, 200_000, "jupiter", 49.5).error).toBeNull();
    // no liquidity info (undefined) → guard skipped entirely
    expect(buildTopupPlan(50, 200_000).error).toBeNull();
  });
});

describe("top-up plan from Lend JLP", () => {
  const jlpVault = (over: Partial<import("./plan").RestoreVaultInput> = {}) => ({
    key: "JLP" as const,
    vaultId: 50,
    positionId: 161,
    collateralUsd: 150000,
    debt: 100000,
    debtPriceUsd: 1,
    supplyAmount: 40000,
    supplyPriceUsd: 3.5,
    liqThreshold: 0.9,
    collateralFactor: 0.85,
    target: 0.82,
    ...over,
  });

  test("JLP top-up → lend-collateral, swap-any, spend-transfer, all purpose topup", () => {
    const plan = buildTopupPlanLend({
      usdt: 50,
      jlpAmount: 14.4,
      jlp: jlpVault(),
      kaminoUsdg: 200_000,
      estOut: 50.1,
      slippageBps: 10,
      card: "nexo",
    });
    expect(plan.error).toBeNull();
    expect(plan.stages.map(s => s.type)).toEqual(["lend-collateral", "swap-any", "spend-transfer"]);
    expect(plan.stages.every(s => s.purpose === "topup")).toBe(true);
    const [wd, sw, tr] = plan.stages;
    expect(wd).toMatchObject({ type: "lend-collateral", key: "JLP", amount: -14.4 });
    expect(sw).toMatchObject({ type: "swap-any", inToken: "jlp", outToken: "usdt", amount: 14.4, slippageBps: 10 });
    expect(tr).toMatchObject({ type: "spend-transfer", usdt: 50, card: "nexo" });
    // JLP LTV delta shown: collateral drops by 14.4 × 3.5 = 50.4 USD
    expect(plan.positions).toHaveLength(1);
    expect(plan.positions[0].key).toBe("JLP");
    expect(plan.positions[0].ltvAfter).toBeCloseTo(100000 / (150000 - 50.4), 6);
  });

  test("cap: above 10k USDT → error, no stages", () => {
    const plan = buildTopupPlanLend({ usdt: TOPUP_MAX_USDT + 1, jlpAmount: 3000, jlp: jlpVault(), kaminoUsdg: 0 });
    expect(plan.error).not.toBeNull();
    expect(plan.stages).toHaveLength(0);
  });

  test("LTV guard: withdraw pushing LTV over ceiling → error", () => {
    const risky = jlpVault({ collateralUsd: 120000, debt: 100000 }); // ltv 0.833, CF 0.85 → ceiling 0.84575
    const plan = buildTopupPlanLend({ usdt: 50, jlpAmount: 2000, jlp: risky, kaminoUsdg: 0 });
    expect(plan.error).toContain("LTV");
    expect(plan.stages).toHaveLength(0);
    // withdraw exceeding collateral held → error
    const tooBig = buildTopupPlanLend({ usdt: 50, jlpAmount: 50000, jlp: jlpVault(), kaminoUsdg: 0 });
    expect(tooBig.error).not.toBeNull();
  });

  test("borrow top-up USDT vault → lend-borrow + spend-transfer, no conversion, LTV rises", () => {
    const plan = buildTopupPlanBorrow({
      usdt: 5000,
      vault: jlpVault({ debtSymbol: "USDT" }),
      kaminoUsdg: 0,
      card: "jupiter",
    });
    expect(plan.error).toBeNull();
    expect(plan.stages.map(s => s.type)).toEqual(["lend-borrow", "spend-transfer"]);
    expect(plan.stages.every(s => s.purpose === "topup")).toBe(true);
    const [bw, tr] = plan.stages;
    expect(bw).toMatchObject({
      type: "lend-borrow",
      key: "JLP",
      vaultId: 50,
      positionId: 161,
      amount: 5000,
      debtSymbol: "USDT",
    });
    expect(tr).toMatchObject({ type: "spend-transfer", usdt: 5000, token: "USDT" });
    // borrowing raises LTV: debt 100k → 105k against unchanged 150k collateral
    expect(plan.positions).toHaveLength(1);
    expect(plan.positions[0].ltvBefore).toBeCloseTo(100000 / 150000, 6);
    expect(plan.positions[0].ltvAfter).toBeCloseTo(105000 / 150000, 6);
    expect(plan.positions[0].borrowUsdt).toBe(5000);
  });

  test("borrow top-up USDC vault → direct in USDC, no conversion either", () => {
    const plan = buildTopupPlanBorrow({ usdt: 100, vault: jlpVault({ debtSymbol: "USDC" }), kaminoUsdg: 0 });
    expect(plan.error).toBeNull();
    expect(plan.stages.map(s => s.type)).toEqual(["lend-borrow", "spend-transfer"]);
    expect(plan.stages[1]).toMatchObject({ type: "spend-transfer", token: "USDC" });
  });

  test("borrow top-up other stable → borrow + swap-mint to USDC + transfer USDC", () => {
    const plan = buildTopupPlanBorrow({
      usdt: 100,
      vault: jlpVault({ debtSymbol: "USDS" }),
      kaminoUsdg: 0,
      borrowAmount: 100.5,
    });
    expect(plan.error).toBeNull();
    expect(plan.stages.map(s => s.type)).toEqual(["lend-borrow", "swap-mint", "spend-transfer"]);
    const [bw, sw, tr] = plan.stages;
    expect(bw).toMatchObject({ type: "lend-borrow", amount: 100.5, debtSymbol: "USDS" });
    expect(sw).toMatchObject({ type: "swap-mint", inSymbol: "USDS", outSymbol: "USDC", amount: 100.5 });
    expect(tr).toMatchObject({ type: "spend-transfer", token: "USDC", usdt: 100 });
    // conversion vault without sizing → clean error
    const unsized = buildTopupPlanBorrow({ usdt: 100, vault: jlpVault({ debtSymbol: "USDS" }), kaminoUsdg: 0 });
    expect(unsized.error).toContain("size");
  });

  test("borrow top-up guard: non-stable vault, missing position, LTV ceiling", () => {
    const wrong = buildTopupPlanBorrow({ usdt: 100, vault: jlpVault({ debtSymbol: "SOL" }), kaminoUsdg: 0 });
    expect(wrong.error).toContain("SOL");
    expect(wrong.stages).toHaveLength(0);
    const missing = buildTopupPlanBorrow({ usdt: 100, vault: undefined, kaminoUsdg: 0 });
    expect(missing.error).toContain("No JLP lend position");
    // debt 100k + 9k borrow vs 120k collateral → LTV 0.908, over the 0.846 ceiling
    const risky = buildTopupPlanBorrow({
      usdt: 9000,
      vault: jlpVault({ debtSymbol: "USDT", collateralUsd: 120000 }),
      kaminoUsdg: 0,
    });
    expect(risky.error).toContain("LTV");
    expect(risky.stages).toHaveLength(0);
    const capped = buildTopupPlanBorrow({
      usdt: TOPUP_MAX_USDT + 1,
      vault: jlpVault({ debtSymbol: "USDT" }),
      kaminoUsdg: 0,
    });
    expect(capped.error).not.toBeNull();
  });
});

describe("priorityMicroLamports", () => {
  test("fixed 1-lamport fee spread over the CU limit", () => {
    expect(priorityMicroLamports(100_000)).toBe(10); // 10 µL × 100k CU = 1 lamport
    expect(priorityMicroLamports(107_399)).toBe(9); // 0.97 → charged 1 lamport
    expect(priorityMicroLamports(1_400_000)).toBe(1); // min 1 µL/CU
  });

  test("huge CU limit floors to 1 µL/CU; degenerate input → 1", () => {
    expect(priorityMicroLamports(2e9)).toBe(1);
    expect(priorityMicroLamports(0)).toBe(1);
    expect(priorityMicroLamports(Number.NaN)).toBe(1);
    expect(priorityMicroLamports(-5)).toBe(1);
  });
});

describe("buildRestorePlan", () => {
  const vault = (over: Partial<import("./plan").RestoreVaultInput> = {}) => ({
    key: "JLP" as const,
    vaultId: 50,
    positionId: 161,
    collateralUsd: 150000,
    debt: 100000,
    debtPriceUsd: 1,
    supplyAmount: 40000,
    supplyPriceUsd: 3.5,
    liqThreshold: 0.9,
    target: 0.82,
    ...over,
  });
  const jlp = vault();
  const jupsol = vault({
    key: "JupSOL",
    vaultId: 52,
    positionId: 124,
    supplyAmount: 1200,
    supplyPriceUsd: 95,
    target: 0.7,
  });
  const base = { jlp, jupsol, kaminoUsdg: 50000 };

  test("jupsol from kamino → withdraw, swap-any, collateral deposit", () => {
    const p = buildRestorePlan({
      ...base,
      target: "jupsol",
      source: "kamino",
      amount: 60,
      sourceAmount: 61,
      sourceUsd: 61,
    });
    expect(p.error).toBeNull();
    expect(p.stages.map(s => s.type)).toEqual(["kamino-withdraw", "swap-any", "lend-collateral"]);
    const dep = p.stages[2];
    expect(dep.type === "lend-collateral" && dep.key === "JupSOL" && dep.amount).toBe(60);
    const w = p.stages[0];
    expect(w.type === "kamino-withdraw" && w.usdgOut).toBe(61);
    expect(p.positions[0].key).toBe("JupSOL");
    expect(p.positions[0].ltvAfter).toBeLessThan(p.positions[0].ltvBefore);
  });

  test("eurc from lend → collateral withdraw, swap-any, earn deposit", () => {
    const p = buildRestorePlan({
      ...base,
      target: "eurc",
      source: "lend",
      amount: 500,
      sourceAmount: 200,
      sourceUsd: 700,
    });
    expect(p.error).toBeNull();
    expect(p.stages.map(s => s.type)).toEqual(["lend-collateral", "swap-any", "earn-deposit"]);
    const wd = p.stages[0];
    expect(wd.type === "lend-collateral" && wd.amount).toBe(-200);
    expect(p.stages[2].type === "earn-deposit" && (p.stages[2] as any).amount).toBe(500);
  });

  test("usd from lend → JLP withdraw, swap to USDG, kamino deposit", () => {
    const p = buildRestorePlan({
      ...base,
      target: "usd",
      source: "lend",
      amount: 100,
      sourceAmount: 30,
      sourceUsd: 105,
    });
    expect(p.error).toBeNull();
    expect(p.stages.map(s => s.type)).toEqual(["lend-collateral", "swap-any", "kamino-deposit"]);
    const sw = p.stages[1];
    expect(sw.type === "swap-any" && sw.inToken).toBe("jlp");
    expect(sw.type === "swap-any" && sw.outToken).toBe("usdg");
  });

  test("jlp from kamino → withdraw, swap to JLP, collateral deposit", () => {
    const p = buildRestorePlan({
      ...base,
      target: "jlp",
      source: "kamino",
      amount: 10,
      sourceAmount: 35,
      sourceUsd: 35,
    });
    expect(p.error).toBeNull();
    expect(p.stages.map(s => s.type)).toEqual(["kamino-withdraw", "swap-any", "lend-collateral"]);
    const dep = p.stages[2];
    expect(dep.type === "lend-collateral" && dep.key === "JLP" && dep.amount).toBe(10);
  });

  test("jupsol/usd/jlp from eurc → earn withdraw, swap-any, target deposit", () => {
    const p = buildRestorePlan({
      ...base,
      target: "jupsol",
      source: "eurc",
      amount: 60,
      sourceAmount: 70,
      sourceUsd: 75,
      earnEurc: 1000,
    });
    expect(p.error).toBeNull();
    expect(p.stages.map(s => s.type)).toEqual(["earn-withdraw", "swap-any", "lend-collateral"]);
    const w = p.stages[0];
    expect(w.type === "earn-withdraw" && w.amount).toBe(70);
    const sw = p.stages[1];
    expect(sw.type === "swap-any" && sw.inToken).toBe("eurc");
    expect(sw.type === "swap-any" && sw.outToken).toBe("jupsol");

    const pu = buildRestorePlan({
      ...base,
      target: "usd",
      source: "eurc",
      amount: 100,
      sourceAmount: 105,
      sourceUsd: 112,
      earnEurc: 1000,
    });
    expect(pu.error).toBeNull();
    expect(pu.stages.map(s => s.type)).toEqual(["earn-withdraw", "swap-any", "kamino-deposit"]);
    const swu = pu.stages[1];
    expect(swu.type === "swap-any" && swu.inToken).toBe("eurc");
    expect(swu.type === "swap-any" && swu.outToken).toBe("usdg");

    const pj = buildRestorePlan({
      ...base,
      target: "jlp",
      source: "eurc",
      amount: 10,
      sourceAmount: 38,
      sourceUsd: 40,
      earnEurc: 1000,
    });
    expect(pj.error).toBeNull();
    expect(pj.stages.map(s => s.type)).toEqual(["earn-withdraw", "swap-any", "lend-collateral"]);
    const dep = pj.stages[2];
    expect(dep.type === "lend-collateral" && dep.key === "JLP" && dep.amount).toBe(10);
  });

  test("eurc source — insufficient or missing Earn balance rejected, eurc target excluded", () => {
    expect(
      buildRestorePlan({
        ...base,
        target: "jupsol",
        source: "eurc",
        amount: 60,
        sourceAmount: 700,
        sourceUsd: 750,
        earnEurc: 100,
      }).error,
    ).toContain("Insufficient Jupiter Earn EURC");
    // no balance provided → treated as zero
    expect(
      buildRestorePlan({ ...base, target: "jupsol", source: "eurc", amount: 60, sourceAmount: 70, sourceUsd: 75 })
        .error,
    ).toContain("Insufficient Jupiter Earn EURC");
    // eurc cannot restore itself
    expect(
      buildRestorePlan({
        ...base,
        target: "eurc",
        source: "eurc",
        amount: 10,
        sourceAmount: 10,
        sourceUsd: 10,
        earnEurc: 1000,
      }).error,
    ).not.toBeNull();
    // sell direction never accepts the eurc source
    expect(
      buildRestorePlan({
        ...base,
        direction: "sell",
        target: "jupsol",
        source: "eurc",
        amount: 10,
        sourceAmount: 10,
        sourceUsd: 10,
        earnEurc: 1000,
      }).error,
    ).not.toBeNull();
  });

  test("invalid combos rejected", () => {
    expect(
      buildRestorePlan({ ...base, target: "usd", source: "kamino", amount: 10, sourceAmount: 10, sourceUsd: 10 }).error,
    ).not.toBeNull();
    expect(
      buildRestorePlan({ ...base, target: "jlp", source: "lend", amount: 10, sourceAmount: 10, sourceUsd: 10 }).error,
    ).not.toBeNull();
    // jupsol/eurc accept both sources
    for (const t of ["jupsol", "eurc"] as const) {
      for (const s of ["kamino", "lend"] as const) {
        const p = buildRestorePlan({ ...base, target: t, source: s, amount: 10, sourceAmount: 10, sourceUsd: 10 });
        expect(p.error).toBeNull();
      }
    }
  });

  test("20k USD cap + insufficient kamino", () => {
    expect(
      buildRestorePlan({ ...base, target: "jlp", source: "kamino", amount: 10, sourceAmount: 6000, sourceUsd: 21000 })
        .error,
    ).toContain("20,000");
    expect(
      buildRestorePlan({
        ...base,
        target: "jlp",
        source: "kamino",
        amount: 10,
        sourceAmount: 150,
        sourceUsd: 150,
        kaminoUsdg: 100,
      }).error,
    ).toContain("Insufficient Kamino USDG");
    // no per-token unit cap anymore — 15,000 USDG is fine, 25,000 USD is not
    expect(
      buildRestorePlan({
        ...base,
        target: "jlp",
        source: "kamino",
        amount: 15000,
        sourceAmount: 15000,
        sourceUsd: 15000,
      }).error,
    ).toBeNull();
    expect(
      buildRestorePlan({
        ...base,
        target: "jlp",
        source: "kamino",
        amount: 25000,
        sourceAmount: 25000,
        sourceUsd: 25000,
      }).error,
    ).toContain("20,000");
    expect(
      buildRestorePlan({
        ...base,
        direction: "sell",
        target: "jlp",
        source: "kamino",
        amount: 25000,
        sourceAmount: 25000,
        sourceUsd: 25000,
      }).error,
    ).toContain("20,000");
  });

  test("JLP withdraw danger guard", () => {
    const risky = vault({ collateralUsd: 120000, debt: 100000 }); // ltv ~0.833, liqT 0.9 → guard at 0.855
    const p = buildRestorePlan({
      ...base,
      jlp: risky,
      target: "usd",
      source: "lend",
      amount: 100,
      sourceAmount: 900, // −3,150 USD collateral → LTV ≈ 0.86 > 0.855
      sourceUsd: 3150,
    });
    expect(p.error).toContain("LTV");
  });

  test("JLP withdraw ceiling follows collateral factor over the spec guard", () => {
    // CF 0.9 → ceiling 0.8955, above the old 0.95×liqT cap of 0.855
    const highCf = vault({ collateralUsd: 120000, debt: 100000, collateralFactor: 0.9 });
    const p = buildRestorePlan({
      ...base,
      jlp: highCf,
      target: "usd",
      source: "lend",
      amount: 100,
      sourceAmount: 1445, // −5,057.5 USD collateral → LTV ≈ 0.87: over 0.855, under 0.8955
      sourceUsd: 5057.5,
    });
    expect(p.error).toBeNull();
  });

  // ---- sell direction ----

  test("sell jupsol → kamino: vault withdraw, swap to USDG, kamino deposit", () => {
    const p = buildRestorePlan({
      ...base,
      direction: "sell",
      target: "jupsol",
      source: "kamino",
      amount: 10,
      sourceAmount: 10,
      sourceUsd: 900,
      estTargetOut: 900,
    });
    expect(p.error).toBeNull();
    expect(p.stages.map(s => s.type)).toEqual(["lend-collateral", "swap-any", "kamino-deposit"]);
    const wd = p.stages[0];
    expect(wd.type === "lend-collateral" && wd.key === "JupSOL" && wd.amount).toBe(-10);
    const sw = p.stages[1];
    expect(sw.type === "swap-any" && sw.inToken === "jupsol" && sw.outToken === "usdg" && sw.amount).toBe(10);
    const dep = p.stages[2];
    expect(dep.type === "kamino-deposit" && dep.amountUsdg).toBe(900);
    // JupSOL vault LTV rises after the withdraw
    expect(p.positions[0].key).toBe("JupSOL");
    expect(p.positions[0].ltvAfter).toBeGreaterThan(p.positions[0].ltvBefore);
  });

  test("sell jupsol → lend: JupSOL withdraw, swap to JLP, JLP deposit", () => {
    const p = buildRestorePlan({
      ...base,
      direction: "sell",
      target: "jupsol",
      source: "lend",
      amount: 10,
      sourceAmount: 10,
      sourceUsd: 900,
      estTargetOut: 260,
    });
    expect(p.error).toBeNull();
    expect(p.stages.map(s => s.type)).toEqual(["lend-collateral", "swap-any", "lend-collateral"]);
    const sw = p.stages[1];
    expect(sw.type === "swap-any" && sw.outToken).toBe("jlp");
    const dep = p.stages[2];
    expect(dep.type === "lend-collateral" && dep.key === "JLP" && dep.amount).toBe(260);
    // both vaults appear: JupSOL withdraw + JLP deposit
    expect(p.positions.map(x => x.key)).toEqual(["JupSOL", "JLP"]);
  });

  test("sell eurc → earn-withdraw + balance check", () => {
    const p = buildRestorePlan({
      ...base,
      direction: "sell",
      target: "eurc",
      source: "kamino",
      amount: 5,
      sourceAmount: 5,
      sourceUsd: 5.5,
      estTargetOut: 5.5,
      earnEurc: 20,
    });
    expect(p.error).toBeNull();
    expect(p.stages.map(s => s.type)).toEqual(["earn-withdraw", "swap-any", "kamino-deposit"]);
    const p2 = buildRestorePlan({
      ...base,
      direction: "sell",
      target: "eurc",
      source: "lend",
      amount: 5,
      sourceAmount: 5,
      sourceUsd: 1.6,
      estTargetOut: 1.6,
      earnEurc: 20,
    });
    expect(p2.error).toBeNull();
    expect(p2.stages.map(s => s.type)).toEqual(["earn-withdraw", "swap-any", "lend-collateral"]);
    // insufficient Earn balance rejected
    expect(
      buildRestorePlan({
        ...base,
        direction: "sell",
        target: "eurc",
        source: "kamino",
        amount: 5,
        sourceAmount: 5,
        sourceUsd: 5.5,
        earnEurc: 2,
      }).error,
    ).toContain("Earn EURC");
  });

  test("sell usd → lend only; sell jlp → kamino only", () => {
    const p = buildRestorePlan({
      ...base,
      direction: "sell",
      target: "usd",
      source: "lend",
      amount: 100,
      sourceAmount: 100,
      sourceUsd: 330,
      estTargetOut: 30,
    });
    expect(p.error).toBeNull();
    expect(p.stages.map(s => s.type)).toEqual(["kamino-withdraw", "swap-any", "lend-collateral"]);
    const sw = p.stages[1];
    expect(sw.type === "swap-any" && sw.inToken === "usdg" && sw.outToken === "jlp").toBe(true);
    // rejected sell combos
    expect(
      buildRestorePlan({
        ...base,
        direction: "sell",
        target: "usd",
        source: "kamino",
        amount: 10,
        sourceAmount: 10,
        sourceUsd: 10,
      }).error,
    ).not.toBeNull();
    expect(
      buildRestorePlan({
        ...base,
        direction: "sell",
        target: "jlp",
        source: "lend",
        amount: 10,
        sourceAmount: 10,
        sourceUsd: 35,
      }).error,
    ).not.toBeNull();
    const pj = buildRestorePlan({
      ...base,
      direction: "sell",
      target: "jlp",
      source: "kamino",
      amount: 10,
      sourceAmount: 10,
      sourceUsd: 35,
      estTargetOut: 35,
    });
    expect(pj.error).toBeNull();
    expect(pj.stages.map(s => s.type)).toEqual(["lend-collateral", "swap-any", "kamino-deposit"]);
  });

  test("sell: JupSOL withdraw hits the same LTV guard as JLP", () => {
    const riskyJupsol = vault({
      key: "JupSOL",
      vaultId: 52,
      positionId: 124,
      collateralUsd: 100000,
      debt: 80000, // ltv 0.80 already above 0.95×liqT (0.76)
      supplyAmount: 1200,
      supplyPriceUsd: 95,
      liqThreshold: 0.8,
      target: 0.7,
    });
    const p = buildRestorePlan({
      ...base,
      jupsol: riskyJupsol,
      direction: "sell",
      target: "jupsol",
      source: "kamino",
      amount: 1,
      sourceAmount: 1,
      sourceUsd: 95,
      estTargetOut: 95,
    });
    expect(p.error).toContain("JupSOL LTV");
  });

  test("sell: kamino balance check + slippage stamped on the swap stage", () => {
    const p = buildRestorePlan({
      ...base,
      direction: "sell",
      target: "usd",
      source: "lend",
      amount: 100,
      sourceAmount: 100,
      sourceUsd: 330,
      kaminoUsdg: 50,
    });
    expect(p.error).toContain("Insufficient Kamino USDG");
    const p2 = buildRestorePlan({
      ...base,
      direction: "sell",
      target: "jupsol",
      source: "kamino",
      amount: 10,
      sourceAmount: 10,
      sourceUsd: 900,
      estTargetOut: 900,
      slippageBps: 10,
    });
    const sw = p2.stages[1];
    expect(sw.type === "swap-any" && sw.slippageBps).toBe(10);
  });

  test("sell: wallet covers part → withdraw only the remainder", () => {
    // lend surplus 0.3 + wallet 0.6 → sell 0.9, withdraw just 0.3
    const p = buildRestorePlan({
      ...base,
      direction: "sell",
      target: "jupsol",
      source: "kamino",
      amount: 0.9,
      sourceAmount: 0.9,
      sourceUsd: 80,
      estTargetOut: 80,
      walletBal: 0.6,
    });
    expect(p.error).toBeNull();
    expect(p.stages.map(s => s.type)).toEqual(["lend-collateral", "swap-any", "kamino-deposit"]);
    const wd = p.stages[0];
    expect(wd.type === "lend-collateral" && wd.amount).toBeCloseTo(-0.3, 9);
    const sw = p.stages[1];
    expect(sw.type === "swap-any" && sw.amount).toBe(0.9);
  });

  test("sell: wallet covers all → no withdraw stage", () => {
    const p = buildRestorePlan({
      ...base,
      direction: "sell",
      target: "jupsol",
      source: "lend",
      amount: 0.5,
      sourceAmount: 0.5,
      sourceUsd: 14,
      estTargetOut: 14,
      walletBal: 0.6,
    });
    expect(p.error).toBeNull();
    expect(p.stages.map(s => s.type)).toEqual(["swap-any", "lend-collateral"]);
    expect(p.positions.map(x => x.key)).toEqual(["JLP"]); // only the deposit vault delta
  });

  test("buy: wallet counts toward the diff → buy the full amount, deposit sweeps wallet", () => {
    // diff −10 with 0.6 already in the wallet: buy all 10 (not 9.4) and deposit
    // 10.6 — buying only the remainder would leave a −0.6 residual shortfall
    const p = buildRestorePlan({
      ...base,
      target: "jupsol",
      source: "kamino",
      amount: 10,
      sourceAmount: 10.5, // sized for the full amount
      sourceUsd: 10.5,
      estTargetOut: 10.4,
      walletBal: 0.6,
    });
    expect(p.error).toBeNull();
    expect(p.stages.map(s => s.type)).toEqual(["kamino-withdraw", "swap-any", "lend-collateral"]);
    const w = p.stages[0];
    expect(w.type === "kamino-withdraw" && w.usdgOut).toBe(10.5);
    const dep = p.stages[2];
    expect(dep.type === "lend-collateral" && dep.amount).toBeCloseTo(10.6, 9); // amount + wallet
  });

  test("buy: wallet covers all → still buys the diff, deposits amount + wallet", () => {
    const p = buildRestorePlan({
      ...base,
      target: "jupsol",
      source: "kamino",
      amount: 0.5,
      sourceAmount: 0.52,
      sourceUsd: 0.52,
      estTargetOut: 0.51,
      walletBal: 0.6,
    });
    expect(p.error).toBeNull();
    expect(p.stages.map(s => s.type)).toEqual(["kamino-withdraw", "swap-any", "lend-collateral"]);
    expect(p.stages[2].type === "lend-collateral" && p.stages[2].amount).toBeCloseTo(1.1, 9);
  });

  test("default direction is buy (persisted/old runs unchanged)", () => {
    const a = buildRestorePlan({
      ...base,
      target: "jupsol",
      source: "kamino",
      amount: 10,
      sourceAmount: 11,
      sourceUsd: 11,
    });
    const b = buildRestorePlan({
      ...base,
      direction: "buy",
      target: "jupsol",
      source: "kamino",
      amount: 10,
      sourceAmount: 11,
      sourceUsd: 11,
    });
    expect(JSON.stringify(a.stages)).toBe(JSON.stringify(b.stages));
  });
});

describe("slippageBpsFor", () => {
  const USDT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
  const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

  test("stable↔stable stays at 1 bp", () => {
    expect(slippageBpsFor(RESTORE_TOKENS.usdg.mint, USDT)).toBe(1);
    expect(slippageBpsFor(USDC, USDT)).toBe(1);
  });
  test("volatile pairs get 5 bps", () => {
    expect(slippageBpsFor(RESTORE_TOKENS.usdg.mint, RESTORE_TOKENS.jupsol.mint)).toBe(5);
    expect(slippageBpsFor(RESTORE_TOKENS.jlp.mint, USDT)).toBe(5); // volatile side wins
    expect(slippageBpsFor(RESTORE_TOKENS.jlp.mint, RESTORE_TOKENS.eurc.mint)).toBe(5);
  });
  test("requested bps honoured only within the allow-list", () => {
    const usdg = RESTORE_TOKENS.usdg.mint;
    const jupsol = RESTORE_TOKENS.jupsol.mint;
    expect(slippageBpsFor(usdg, jupsol, 10)).toBe(10);
    expect(slippageBpsFor(usdg, jupsol, 50)).toBe(50);
    expect(slippageBpsFor(usdg, jupsol, 7)).toBe(5); // not allowed → default
    expect(slippageBpsFor(usdg, jupsol, 0)).toBe(5);
    // stable pairs stay at 1 bp regardless of the request
    expect(slippageBpsFor(usdg, USDT, 50)).toBe(1);
  });
});

describe("explainSimFailure", () => {
  const JUP = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
  const jupLogs = [
    `Program ${JUP} invoke [1]`,
    "Program log: Instruction: SharedAccountsRoute",
    `Program ${JUP} consumed 42000 of 200000 compute units`,
    `Program ${JUP} failed: custom program error: 0x1771`,
  ];

  test("Jupiter Custom 6001 → slippage message", () => {
    const err = { InstructionError: [1, { Custom: 6001 }] };
    const msg = explainSimFailure(err, jupLogs, 5)!;
    expect(msg).toContain("0.05%");
    expect(msg).toContain("nothing was sent");
    expect(msg).toContain("Tap Resume");
    // 1 bp → 0.01%
    expect(explainSimFailure(err, jupLogs, 1)).toContain("0.01%");
    // log-based detection (custom program error 0x1771 = 6001)
    expect(explainSimFailure("Custom 6001", jupLogs)).toContain("the allowed slippage");
  });

  test("token insufficient funds → balance message", () => {
    const logs = ["Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA failed: custom program error: 0x1"];
    expect(explainSimFailure({ InstructionError: [0, { Custom: 1 }] }, logs)).toContain("Not enough balance");
    expect(explainSimFailure("oops", ["Program log: Error: insufficient funds"])).toContain("Not enough balance");
    // Jupiter InsufficientFunds (Custom 6024 / 0x1788)
    const jupNoFunds = [`Program ${JUP} invoke [1]`, `Program ${JUP} failed: custom program error: 0x1788`];
    expect(explainSimFailure({ InstructionError: [3, { Custom: 6024 }] }, jupNoFunds)).toContain("Not enough balance");
  });

  test("Kamino Custom 6008 → liquidity-crunch message", () => {
    const KLEND = "KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD";
    const logs = [
      "Program log: Instruction: WithdrawObligationCollateralAndRedeemReserveCollateralV2",
      "Program log: Withdraw liquidity amount 106944442 cannot exceed the freely available amount 38858",
      `Program ${KLEND} failed: custom program error: 0x1778`,
    ];
    const err = { InstructionError: [5, { Custom: 6008 }] };
    const msg = explainSimFailure(err, logs)!;
    expect(msg).toContain("fully lent out");
    expect(msg).toContain("nothing was sent");
    expect(msg).toContain("safe");
    // err-only detection without the hex log line
    expect(explainSimFailure(err, [`Program ${KLEND} invoke [1]`])).toContain("fully lent out");
    // Custom 6008 without the KLend program id → not recognised
    expect(explainSimFailure(err, ["Program xyz failed"])).toBeNull();
  });

  test("unrecognised error → null (raw output kept)", () => {
    expect(explainSimFailure({ InstructionError: [0, { Custom: 9999 }] }, ["Program xyz failed"])).toBeNull();
    // Custom 6001 without the Jupiter program id → not a slippage error
    expect(explainSimFailure({ InstructionError: [0, { Custom: 6001 }] }, ["Program xyz failed"])).toBeNull();
  });
});

// ---------- counterparty switch planner ----------

describe("buildSwitchPlan", () => {
  const base = {
    key: "JLP" as const,
    from: {
      vaultId: 50,
      positionId: 161,
      debtRaw: 75_000e6,
      debtMint: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
      debtSymbol: "USDT",
      debtDecimals: 6,
      debtPriceUsd: 1,
      colRaw: 25_000e6,
      colDecimals: 6,
      colPriceUsd: 4.6, // colUsd = 115k → ltv ≈ 65%
      collateralFactor: 0.85,
    },
    to: {
      vaultId: 8,
      positionId: 2,
      borrowMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      borrowSymbol: "USDC",
      borrowDecimals: 6,
      borrowPriceUsd: 1,
      collateralFactor: 0.85,
      borrowable: 5_000_000e6,
      minimumBorrowing: 10e6,
    },
    baselines: { oldTokenRaw: 0, newTokenRaw: 0, usdgRaw: 0 },
  };

  test("seed mode: withdraw → swap → move → sweeps → deposit", () => {
    const r = buildSwitchPlan({ ...base, kaminoUsdg: 100_000 });
    expect(r.error).toBeNull();
    expect(r.mode).toBe("seed");
    const types = r.stages.map(s => s.type);
    expect(types).toEqual(["kamino-withdraw", "swap-mint", "switch-move", "swap-mint", "swap-mint", "kamino-deposit"]);
    const wd = r.stages[0];
    if (wd.type !== "kamino-withdraw") throw new Error("bad");
    expect(wd.usdtOut).toBeCloseTo(75_000 * 1.003, 3);
    expect(wd.outSymbol).toBe("USDT");
    expect(wd.fromVaultId).toBe(50);
    const move = r.stages[2];
    if (move.type !== "switch-move") throw new Error("bad");
    expect(move.fromPositionId).toBe(161);
    expect(move.toPositionId).toBe(2);
    expect(move.newLtv).toBeCloseTo(75_000 / 115_000, 3);
    // sweeps carry the wallet baselines
    const sweeps = r.stages.filter(s => s.type === "swap-mint" && s.baselineRaw != null);
    expect(sweeps.length).toBe(2);
    const dep = r.stages[5];
    if (dep.type !== "kamino-deposit") throw new Error("bad");
    expect(dep.baselineRaw).toBe(0);
    expect(r.seedNeededUsd).toBeCloseTo(75_000 * 1.003, 3);
  });

  test("old token USDG: no USDG→old swap leg", () => {
    const r = buildSwitchPlan({
      ...base,
      kaminoUsdg: 100_000,
      from: { ...base.from, debtSymbol: "USDG", debtMint: "2u1tszSeqZ3qBWF3uNGPFc8TzMk2tdiwknnRMWGWjGWH" },
    });
    expect(r.error).toBeNull();
    const types = r.stages.map(s => s.type);
    expect(types).toEqual(["kamino-withdraw", "switch-move", "swap-mint", "kamino-deposit"]);
  });

  test("new token USDG: no new-token sweep", () => {
    const r = buildSwitchPlan({
      ...base,
      kaminoUsdg: 100_000,
      to: { ...base.to, borrowSymbol: "USDG", borrowMint: "2u1tszSeqZ3qBWF3uNGPFc8TzMk2tdiwknnRMWGWjGWH" },
    });
    expect(r.error).toBeNull();
    const types = r.stages.map(s => s.type);
    // withdraw, swap USDG→USDT, move, sweep old token, deposit — no new-token sweep
    expect(types).toEqual(["kamino-withdraw", "swap-mint", "switch-move", "swap-mint", "kamino-deposit"]);
  });

  test("wallet residue fully covers the seed: no withdraw/swap, sweep baseline zero", () => {
    // interrupted-run resume: wallet holds the full seed target in the debt token
    const r = buildSwitchPlan({
      ...base,
      kaminoUsdg: 100_000,
      baselines: { oldTokenRaw: 75_225e6, newTokenRaw: 0, usdgRaw: 0 },
    });
    expect(r.error).toBeNull();
    expect(r.mode).toBe("seed");
    const types = r.stages.map(s => s.type);
    // straight to the move — no kamino-withdraw, no USDG→USDT swap
    expect(types).toEqual(["switch-move", "swap-mint", "swap-mint", "kamino-deposit"]);
    expect(r.seedNeededUsd).toBe(0);
    const oldSweep = r.stages.find(s => s.type === "swap-mint" && s.inSymbol === "USDT");
    if (oldSweep?.type !== "swap-mint") throw new Error("bad");
    expect(oldSweep.baselineRaw).toBe(0); // residue is seed money — everything flows back
  });

  test("wallet residue partially covers the seed: smaller withdraw, fair baseline", () => {
    const r = buildSwitchPlan({
      ...base,
      kaminoUsdg: 100_000,
      baselines: { oldTokenRaw: 25_000e6, newTokenRaw: 0, usdgRaw: 0 },
    });
    expect(r.error).toBeNull();
    expect(r.mode).toBe("seed");
    const types = r.stages.map(s => s.type);
    expect(types).toEqual(["kamino-withdraw", "swap-mint", "switch-move", "swap-mint", "swap-mint", "kamino-deposit"]);
    // seed need = 75000*1.003 - 25000 = 50225
    expect(r.seedNeededUsd).toBeCloseTo(75_000 * 1.003 - 25_000, 3);
    const wd = r.stages[0];
    if (wd.type !== "kamino-withdraw") throw new Error("bad");
    expect(wd.usdtOut).toBeCloseTo(75_000 * 1.003 - 25_000, 3);
    // partial coverage is entirely consumed as seed — baseline drops to zero
    const oldSweep = r.stages.find(s => s.type === "swap-mint" && s.inSymbol === "USDT");
    if (oldSweep?.type !== "swap-mint") throw new Error("bad");
    expect(oldSweep.baselineRaw).toBe(0);
    // kamino check uses the reduced need: seed mode even with less kamino than the full target
    const lean = buildSwitchPlan({
      ...base,
      kaminoUsdg: 51_000,
      baselines: { oldTokenRaw: 25_000e6, newTokenRaw: 0, usdgRaw: 0 },
    });
    expect(lean.mode).toBe("seed");
  });

  test("oversized wallet balance: unused portion stays protected as baseline", () => {
    // 100k USDT sitting in the wallet vs a 75k debt — only the seed target is
    // cycle money, the rest is the user's and must survive the sweep
    const r = buildSwitchPlan({
      ...base,
      kaminoUsdg: 100_000,
      baselines: { oldTokenRaw: 100_000e6, newTokenRaw: 0, usdgRaw: 0 },
    });
    expect(r.error).toBeNull();
    expect(r.seedNeededUsd).toBe(0);
    const oldSweep = r.stages.find(s => s.type === "swap-mint" && s.inSymbol === "USDT");
    if (oldSweep?.type !== "swap-mint") throw new Error("bad");
    expect(oldSweep.baselineRaw).toBeCloseTo(100_000e6 - 75_000e6 * 1.003, 0);
  });

  test("seed exactly at threshold selects seed mode", () => {
    const r = buildSwitchPlan({ ...base, kaminoUsdg: 75_000 * 1.003 });
    expect(r.mode).toBe("seed");
    expect(r.error).toBeNull();
    const below = buildSwitchPlan({ ...base, kaminoUsdg: 75_000 * 1.003 - 0.01 });
    expect(below.mode).toBe("loop");
  });

  test("loop mode: linear tour count, final tour close, closeout shift", () => {
    const r = buildSwitchPlan({ ...base, kaminoUsdg: 0 });
    expect(r.error).toBeNull();
    expect(r.mode).toBe("loop");
    // slack = 115k − 75k/0.84 ≈ 25.7k per early tour — a handful of tours, not hundreds
    expect(r.tours).toBeGreaterThanOrEqual(2);
    expect(r.tours).toBeLessThanOrEqual(30);
    const shifts = r.stages.filter(s => s.type === "switch-shift");
    const repays = r.stages.filter(s => s.type === "switch-repay");
    expect(repays.length).toBe(r.tours);
    // shift+repay pairs alternate for each tour
    expect(shifts.filter(s => !("closeout" in s && s.closeout)).length).toBe(r.tours);
    const lastRepay = repays[repays.length - 1];
    expect("final" in lastRepay && lastRepay.final).toBe(true);
    // exactly one closeout shift at the end
    const closeouts = shifts.filter(s => "closeout" in s && s.closeout);
    expect(closeouts.length).toBe(1);
    expect(r.stages[r.stages.length - 1].type).toBe("kamino-deposit");
    // types alternate shift/repay for the tours
    const types = r.stages.map(s => s.type);
    expect(types[0]).toBe("switch-shift");
    expect(types[1]).toBe("switch-repay");
  });

  test("loop: every tour borrow respects minimumBorrowing and borrowable", () => {
    const r = buildSwitchPlan({ ...base, kaminoUsdg: 0 });
    expect(r.error).toBeNull();
    for (const s of r.stages) {
      if (s.type === "switch-shift" && !s.closeout) {
        expect(s.borrowUsd).toBeGreaterThanOrEqual(10);
        expect(s.borrowUsd).toBeLessThanOrEqual(5_000_000);
      }
    }
  });

  test("loop converges: total repaid ≈ debt, slack never negative", () => {
    const r = buildSwitchPlan({ ...base, kaminoUsdg: 0 });
    expect(r.error).toBeNull();
    const repays = r.stages.filter(s => s.type === "switch-repay");
    const total = repays.reduce((s, x) => s + (x.type === "switch-repay" ? x.amountUsd : 0), 0);
    expect(total).toBeGreaterThanOrEqual(75_000);
    expect(total).toBeLessThan(75_000 * 1.2);
  });

  test("guard: minimumBorrowing violation fails the seed plan", () => {
    const r = buildSwitchPlan({
      ...base,
      kaminoUsdg: 100_000,
      to: { ...base.to, minimumBorrowing: 100_000e6 },
    });
    expect(r.error).toMatch(/minimum/);
    expect(r.stages.length).toBe(0);
  });

  test("guard: borrowable liquidity violation fails the seed plan", () => {
    const r = buildSwitchPlan({
      ...base,
      kaminoUsdg: 100_000,
      to: { ...base.to, borrowable: 1_000e6 },
    });
    expect(r.error).toMatch(/liquidity/);
  });

  test("guard: LTV at the ceiling cannot switch", () => {
    const r = buildSwitchPlan({
      ...base,
      kaminoUsdg: 100_000,
      from: { ...base.from, debtRaw: 97_000e6 }, // ltv ≈ 84.3% ≥ 84% ceiling
    });
    expect(r.error).toMatch(/LTV/);
  });

  test("guard: same vault rejected, empty position rejected", () => {
    expect(buildSwitchPlan({ ...base, kaminoUsdg: 100_000, to: { ...base.to, vaultId: 50 } }).error).toMatch(/same/);
    expect(buildSwitchPlan({ ...base, kaminoUsdg: 100_000, from: { ...base.from, debtRaw: 0 } }).error).toMatch(
      /empty/,
    );
  });

  test("rebalance target above current LTV: borrow more, newLtv = target", () => {
    // current ltv ≈ 65.2%, target 0.65 is marginally below — use 0.70 to exceed
    const r = buildSwitchPlan({ ...base, kaminoUsdg: 100_000, rebalanceTarget: 0.7 });
    expect(r.error).toBeNull();
    expect(r.rebalanceApplied).toBe(true);
    const move = r.stages.find(s => s.type === "switch-move");
    if (move?.type !== "switch-move") throw new Error("no move");
    expect(move.borrowUsd).toBeCloseTo(0.7 * 115_000, 3);
    expect(move.borrowUsd).toBeGreaterThan(75_000);
    expect(move.rebalance).toBe(true);
    expect(move.newLtv).toBeCloseTo(0.7, 6);
    expect(r.newLtv).toBeCloseTo(0.7, 6);
  });

  test("rebalance target below current LTV: borrow less", () => {
    const r = buildSwitchPlan({ ...base, kaminoUsdg: 100_000, rebalanceTarget: 0.5 });
    expect(r.error).toBeNull();
    const move = r.stages.find(s => s.type === "switch-move");
    if (move?.type !== "switch-move") throw new Error("no move");
    expect(move.borrowUsd).toBeCloseTo(0.5 * 115_000, 3);
    expect(move.borrowUsd).toBeLessThan(75_000);
    expect(move.newLtv).toBeCloseTo(0.5, 6);
  });

  test("rebalance target applies to the whole position incl. an existing target position", () => {
    const r = buildSwitchPlan({
      ...base,
      kaminoUsdg: 100_000,
      rebalanceTarget: 0.6,
      to: {
        ...base.to,
        existingColRaw: 5_000e6, // 5k units × 4.6 = $23k collateral
        existingDebtRaw: 10_000e6, // $10k debt
      },
    });
    expect(r.error).toBeNull();
    const move = r.stages.find(s => s.type === "switch-move");
    if (move?.type !== "switch-move") throw new Error("no move");
    // b = 0.6 × (115k + 23k) − 10k = 82.8k − 10k = 72.8k
    expect(move.borrowUsd).toBeCloseTo(0.6 * (115_000 + 23_000) - 10_000, 3);
    expect(move.newLtv).toBeCloseTo(0.6, 6);
  });

  test("loop mode ignores the target", () => {
    const r = buildSwitchPlan({ ...base, kaminoUsdg: 0, rebalanceTarget: 0.65 });
    expect(r.error).toBeNull();
    expect(r.mode).toBe("loop");
    expect(r.rebalanceApplied).toBe(false);
    expect(r.stages.every(s => s.type !== "switch-move")).toBe(true);
  });

  test("rebalance borrow below minimumBorrowing fails", () => {
    const r = buildSwitchPlan({
      ...base,
      kaminoUsdg: 100_000,
      rebalanceTarget: 0.3, // 0.3 × 115k = 34.5k < min 100k
      to: { ...base.to, minimumBorrowing: 100_000e6 },
    });
    expect(r.error).toMatch(/minimum/);
  });

  test("rebalance target above the ceiling fails", () => {
    const r = buildSwitchPlan({ ...base, kaminoUsdg: 100_000, rebalanceTarget: 0.9 });
    expect(r.error).toMatch(/ceiling/);
  });

  test("no target = old behaviour unchanged", () => {
    const r = buildSwitchPlan({ ...base, kaminoUsdg: 100_000 });
    expect(r.error).toBeNull();
    expect(r.rebalanceApplied).toBe(false);
    const move = r.stages.find(s => s.type === "switch-move");
    if (move?.type !== "switch-move") throw new Error("no move");
    expect(move.borrowUsd).toBeCloseTo(75_000, 3);
    expect(move.rebalance).toBe(false);
    expect(move.newLtv).toBeCloseTo(75_000 / 115_000, 6);
  });

  test("loop slack uses the SOURCE vault collateral factor, not the target's", () => {
    // source cf 75% → slack = col − debt/0.74 per tour, smaller than with 85%
    const low = buildSwitchPlan({
      ...base,
      kaminoUsdg: 0,
      from: { ...base.from, collateralFactor: 0.75 },
    });
    const high = buildSwitchPlan({
      ...base,
      kaminoUsdg: 0,
      from: { ...base.from, collateralFactor: 0.85 },
    });
    expect(low.error).toBeNull();
    expect(high.error).toBeNull();
    const firstW = (r: typeof low) => {
      const s = r.stages.find(x => x.type === "switch-shift");
      return s?.type === "switch-shift" ? s.withdrawUsd : 0;
    };
    // slack low = 115k − 75k/0.74 ≈ 13.6k ; slack high = 115k − 75k/0.84 ≈ 25.7k
    expect(firstW(low)).toBeCloseTo(115_000 - 75_000 / 0.74, 0);
    expect(firstW(high)).toBeCloseTo(115_000 - 75_000 / 0.84, 0);
  });

  test("loop mode error when slack is zero (LTV above ceiling)", () => {
    const r = buildSwitchPlan({
      ...base,
      kaminoUsdg: 0,
      from: { ...base.from, debtRaw: 97_000e6 },
    });
    expect(r.error).toBeTruthy();
  });
});

describe("resolveTargetPositionId", () => {
  const pos = (vaultId: number, positionId: number, supplyRaw: number) => ({ vaultId, positionId, supplyRaw });
  test("planned id ≠ 0 is kept as-is", () => {
    expect(resolveTargetPositionId([pos(8, 2, 100)], 8, 5)).toBe(5);
    expect(resolveTargetPositionId([], 8, 7)).toBe(7);
  });
  test("planned 0 picks the wallet's existing position in that vault", () => {
    expect(resolveTargetPositionId([pos(8, 2, 100)], 8, 0)).toBe(2);
  });
  test("planned 0 picks the largest supply when several exist", () => {
    expect(resolveTargetPositionId([pos(8, 2, 100), pos(8, 9, 5000), pos(8, 4, 300)], 8, 0)).toBe(9);
  });
  test("positions in other vaults are ignored; none → 0 (create)", () => {
    expect(resolveTargetPositionId([pos(50, 161, 9999)], 8, 0)).toBe(0);
    expect(resolveTargetPositionId([], 8, 0)).toBe(0);
  });
});

describe("switchCost", () => {
  test("assembles conversion + creation into the total", () => {
    const c = switchCost(30, 0.0137, 140);
    expect(c.conversionUsd).toBe(30);
    expect(c.creationUsd).toBeCloseTo(1.918, 2);
    expect(c.totalUsd).toBeCloseTo(31.918, 2);
  });
  test("existing position zeroes the creation leg", () => {
    const c = switchCost(30, 0, 140);
    expect(c.totalUsd).toBe(30);
  });
  test("negative conversion (favorable direction) lowers the total", () => {
    const c = switchCost(-55, 0.0137, 140);
    expect(c.totalUsd).toBeCloseTo(-53.082, 2);
  });
  test("a missing conversion quote makes the total unknown — never a fake zero", () => {
    const c = switchCost(null, 0.0137, 140);
    expect(c.conversionUsd).toBeNull();
    expect(c.totalUsd).toBeNull();
  });
  test("a missing SOL price makes the total unknown when creation costs rent", () => {
    const c = switchCost(30, 0.0137, null);
    expect(c.creationUsd).toBeNull();
    expect(c.totalUsd).toBeNull();
  });
  test("no creation needed ⇒ SOL price irrelevant, total stays exact", () => {
    const c = switchCost(30, 0, null);
    expect(c.creationUsd).toBe(0);
    expect(c.totalUsd).toBe(30);
  });
});

describe("switchBreakevenDays", () => {
  test("cost recovered in proportion of the yearly saving", () => {
    expect(switchBreakevenDays(36.5, 365)).toBeCloseTo(36.5, 1);
    expect(switchBreakevenDays(10, 1000)).toBeCloseTo(3.65, 1);
  });
  test("no saving or worse rate → null", () => {
    expect(switchBreakevenDays(30, 0)).toBeNull();
    expect(switchBreakevenDays(30, -100)).toBeNull();
  });
});
