import { describe, expect, test } from "bun:test";
import { buildMigrationPlan, MIGRATION_VAULTS, type MigrationVaultInput } from "./plan";

const jlpVault: MigrationVaultInput = {
  key: "JLP",
  vaultId: 50,
  positionId: 161,
  supplyRaw: 35_000_000_000, // 35k JLP (6 dec)
  supplyDecimals: 6,
  supplyPriceUsd: 3.2,
  debtUsd: 74_000,
  targetPositionId: 2, // existing empty position in vault 8
};
const jupsolVault: MigrationVaultInput = {
  key: "JupSOL",
  vaultId: 52,
  positionId: 124,
  supplyRaw: 1_000_000_000_000, // 1000 JupSOL (9 dec)
  supplyDecimals: 9,
  supplyPriceUsd: 70,
  debtUsd: 36_000,
  targetPositionId: 0, // vault 13 — must create
};

describe("buildMigrationPlan", () => {
  test("happy path — full stage sequence, seed covers the debt", () => {
    // ARRANGE / ACT
    const plan = buildMigrationPlan([jlpVault, jupsolVault], 120_000);

    // ASSERT
    expect(plan.error).toBeNull();
    const types = plan.stages.map(s => s.type);
    expect(types).toEqual([
      "kamino-withdraw",
      "swap",
      "migrate-close",
      "migrate-open",
      "migrate-close",
      "migrate-open",
      "swap-any",
      "kamino-deposit",
    ]);
    // withdraw sized to total debt + buffer
    const withdraw = plan.stages[0];
    if (withdraw.type !== "kamino-withdraw") throw new Error("bad stage");
    expect(withdraw.usdtOut).toBeCloseTo(110_000 * 1.005, 3);
    // close stages target the USDT vaults, open the USDC ones
    const closes = plan.stages.filter(s => s.type === "migrate-close");
    const opens = plan.stages.filter(s => s.type === "migrate-open");
    expect(closes.map(c => (c.type === "migrate-close" ? c.vaultId : 0))).toEqual([50, 52]);
    expect(opens.map(o => (o.type === "migrate-open" ? o.vaultId : 0))).toEqual([8, 13]);
    // vault 8 reuses the existing position, vault 13 creates (positionId 0)
    const openJlp = opens.find(o => o.type === "migrate-open" && o.key === "JLP");
    const openJupSol = opens.find(o => o.type === "migrate-open" && o.key === "JupSOL");
    expect(openJlp?.type === "migrate-open" && openJlp.positionId).toBe(2);
    expect(openJupSol?.type === "migrate-open" && openJupSol.positionId).toBe(0);
    // borrow amounts match the repaid debt — leverage preserved
    expect(openJlp?.type === "migrate-open" && openJlp.borrowUsdc).toBeCloseTo(74_000, 6);
    expect(openJupSol?.type === "migrate-open" && openJupSol.borrowUsdc).toBeCloseTo(36_000, 6);
    // all stages carry the migrate purpose
    expect(plan.stages.every(s => s.purpose === "migrate")).toBe(true);
  });

  test("fails when the seed cannot cover the debt", () => {
    // ARRANGE / ACT
    const plan = buildMigrationPlan([jlpVault, jupsolVault], 50_000);

    // ASSERT
    expect(plan.error).toMatch(/seed/i);
    expect(plan.stages).toHaveLength(0);
  });

  test("fails with nothing to migrate", () => {
    // ARRANGE / ACT
    const plan = buildMigrationPlan([], 200_000);

    // ASSERT
    expect(plan.error).toBeTruthy();
  });

  test("skips vaults with no debt and no collateral", () => {
    // ARRANGE
    const empty = { ...jupsolVault, debtUsd: 0, supplyRaw: 0 };

    // ACT
    const plan = buildMigrationPlan([jlpVault, empty], 120_000);

    // ASSERT
    expect(plan.error).toBeNull();
    const closes = plan.stages.filter(s => s.type === "migrate-close");
    expect(closes).toHaveLength(1);
  });

  test("rejects an unexpected source vault", () => {
    // ARRANGE
    const wrong = { ...jlpVault, vaultId: 51 };

    // ACT
    const plan = buildMigrationPlan([wrong], 120_000);

    // ASSERT
    expect(plan.error).toMatch(/vault inattendu/i);
  });

  test("vault mapping matches the researched USDC targets", () => {
    // ASSERT — vaults 8/13 confirmed against the Jupiter API (same CF/LT/penalty)
    expect(MIGRATION_VAULTS.JLP).toEqual({ fromVault: 50, toVault: 8 });
    expect(MIGRATION_VAULTS.JupSOL).toEqual({ fromVault: 52, toVault: 13 });
  });
});
