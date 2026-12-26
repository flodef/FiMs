import { DANGER_RATIO, USD_STABLES, usdStable, type SpendCard } from "../config.js";

export type RebalanceKey = "JLP" | "JupSOL";

export interface PlanPositionInput {
  key: RebalanceKey;
  vaultId: number;
  positionId: number;
  /** supply value in USD */
  collateralUsd: number;
  /** borrow amount in debt-token units (USDT) */
  debt: number;
  /** debt token price in USD */
  debtPriceUsd: number;
  target: number;
  debtMint?: string;
  debtSymbol?: string;
  debtDecimals?: number;
}

export interface PositionDelta {
  key: RebalanceKey;
  vaultId: number;
  positionId: number;
  ltvBefore: number;
  /** expected LTV after the plan executes — exactly target when acted on */
  ltvAfter: number;
  /** USDT to repay (>0) or borrow (>0); exactly one is non-zero */
  repayUsdt: number;
  borrowUsdt: number;
  /** current borrow in USDT units (repay cap) */
  debt: number;
  target: number;
  debtSymbol?: string;
  debtMint?: string;
  debtDecimals?: number;
}

export interface LendOp {
  key: RebalanceKey;
  vaultId: number;
  positionId: number;
  /** signed USDT delta: positive = borrow, negative = repay */
  deltaUsdt: number;
}

export type StagePurpose = "rebalance" | "topup" | "restore" | "switch" | "cleanup";

// ---------- restore (FiMs Diff → target token) ----------

export type RestoreTarget = "jupsol" | "eurc" | "usd" | "jlp";
export type RestoreSource = "kamino" | "lend" | "eurc";

export const RESTORE_TITLE: Record<RestoreTarget, string> = { jupsol: "JupSOL", eurc: "EURC", usd: "USD", jlp: "JLP" };

/** Token registry for restore swaps — mint + decimals per unit. */
export const RESTORE_TOKENS = {
  usdg: { mint: "2u1tszSeqZ3qBWF3uNGPFc8TzMk2tdiwknnRMWGWjGWH", decimals: 6, symbol: "USDG" },
  usdgo: { mint: "72puLt71H93Z9CzHuBRTwFpL4TG3WZUhnoCC7p8gxigu", decimals: 6, symbol: "USDGO" },
  jlp: { mint: "27G8MtK7VtTcCHkpASjSDdkWWYfoqT6ggEuKidVJidD4", decimals: 6, symbol: "JLP" },
  jupsol: { mint: "jupSoLaHXQiZZTSfEWMTRRgpnyFm8f6sZdosWBjx93v", decimals: 9, symbol: "JupSOL" },
  eurc: { mint: "HzwqbKZw8HxMN6bF2yFZNrht3c2iXXzpKcFu7uBEDKtr", decimals: 6, symbol: "EURC" },
  usdt: { mint: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", decimals: 6, symbol: "USDT" },
  usdc: { mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", decimals: 6, symbol: "USDC" },
} as const;
export type RestoreToken = keyof typeof RESTORE_TOKENS;

/** Hard cap: USD value of the restore source per run. */
export const RESTORE_MAX_USD = 20_000;

/** |diff| above which a restore is probably driven by stale sheet data rather than a
 *  real surplus: backing prices are reserve-derived so these diffs sit near zero in a
 *  consistent system. Only meaningful for the stablecoin-denominated targets — the
 *  JLP/JupSOL diffs are structurally large or follow other mechanics. */
export const RESTORE_STALE_DIFF_WARN: Partial<Record<RestoreTarget, number>> = { eurc: 500, usd: 500 };

export type PlanStage =
  | { type: "lend"; ops: LendOp[]; purpose?: StagePurpose }
  | {
      type: "kamino-withdraw";
      /** estimated USDG to withdraw (build refines via ExactOut quote) */
      amountUsdg: number;
      /** USDT the withdraw must cover — sizes the ExactOut quote at build time */
      usdtOut: number;
      /** exact USDG to withdraw — restore plans (sized directly, no usdtOut quote) */
      usdgOut?: number;
      /** target token the withdraw must ultimately cover — absent = USDT */
      outMint?: string;
      outSymbol?: string;
      outDecimals?: number;
      /** switch seed: the position whose debt the withdraw must cover */
      fromVaultId?: number;
      fromPositionId?: number;
      /** absent = rebalance */
      purpose?: StagePurpose;
    }
  | {
      type: "swap";
      pair: "usdg-usdt" | "usdt-usdg";
      mode: "ExactIn";
      amount: number;
      /** display only — live-quote estimates of the swap input/output */
      estIn?: number;
      estOut?: number;
      /** absent = rebalance */
      purpose?: StagePurpose;
    }
  | {
      type: "swap-any";
      inToken: RestoreToken;
      outToken: RestoreToken;
      /** ExactIn amount in INPUT token units */
      amount: number;
      estIn?: number;
      estOut?: number;
      /** slippage bps chosen at plan time — kept on the stage so Resume reuses it */
      slippageBps?: number;
      purpose?: StagePurpose;
    }
  | {
      type: "earn-withdraw";
      token: "EURC";
      /** EURC units to withdraw from Jupiter Earn */
      amount: number;
      purpose?: "restore";
    }
  | {
      type: "lend-collateral";
      key: RebalanceKey;
      vaultId: number;
      positionId: number;
      /** signed collateral units: >0 deposit, <0 withdraw (Jupiter Lend operate) */
      amount: number;
      purpose?: StagePurpose;
    }
  | {
      type: "lend-repay";
      key: RebalanceKey;
      vaultId: number;
      positionId: number;
      /** estimated repay amount in debt-token units — the build repays the
       *  fresh wallet balance capped by the position debt and this plan cap */
      amount: number;
      debtSymbol: string;
      debtMint: string;
      debtDecimals: number;
      purpose?: StagePurpose;
    }
  | {
      type: "lend-borrow";
      key: RebalanceKey;
      vaultId: number;
      positionId: number;
      /** amount to borrow against the position (debt increase), in debt-token units */
      amount: number;
      debtSymbol: string;
      debtMint: string;
      debtDecimals: number;
      purpose?: StagePurpose;
    }
  | {
      type: "earn-deposit";
      token: "EURC";
      /** EURC units to deposit into Jupiter Earn */
      amount: number;
      purpose?: "restore";
    }
  | {
      type: "kamino-deposit";
      amountUsdg: number;
      /** display only — quoted USDG from the swap */
      estUsdg?: number;
      /** when set: deposit = fresh wallet USDG balance − this baseline (sweep) */
      baselineRaw?: number;
      purpose?: StagePurpose;
    }
  | {
      type: "swap-mint";
      inMint: string;
      inSymbol: string;
      inDecimals: number;
      outMint: string;
      outSymbol: string;
      outDecimals: number;
      /** ExactIn amount in INPUT token units — validation cap, never trusted */
      amount: number;
      /** when set: amount = fresh wallet balance − this raw baseline (sweep) */
      baselineRaw?: number;
      slippageBps?: number;
      purpose?: StagePurpose;
    }
  | {
      type: "switch-move";
      key: RebalanceKey;
      fromVaultId: number;
      fromPositionId: number;
      toVaultId: number;
      /** 0 = create the position inside the tx */
      toPositionId: number;
      debtSymbol: string;
      newSymbol: string;
      /** display only — debt moved, in USD */
      debtUsd: number;
      /** display/validation — planned borrow on the new vault, in USD */
      borrowUsd: number;
      /** display only — LTV of the new position right after the move */
      newLtv: number;
      /** seed mode: borrow to the LTV target instead of preserving the old LTV */
      rebalance?: boolean;
      purpose?: "switch";
    }
  | {
      type: "switch-shift";
      key: RebalanceKey;
      fromVaultId: number;
      fromPositionId: number;
      toVaultId: number;
      toPositionId: number;
      debtSymbol: string;
      newSymbol: string;
      /** display/validation caps in USD */
      withdrawUsd: number;
      borrowUsd: number;
      /** final tour: borrow covers the whole remaining debt (repay-max close follows) */
      final?: boolean;
      /** post-close sweep: withdraw max + deposit, no borrow (debt already 0) */
      closeout?: boolean;
      purpose?: "switch";
    }
  | {
      type: "switch-repay";
      key: RebalanceKey;
      vaultId: number;
      positionId: number;
      inSymbol: string;
      outSymbol: string;
      /** display/validation cap in USD — the borrow being round-tripped */
      amountUsd: number;
      /** final tour: repay max-mode (closes the old debt exactly) */
      final?: boolean;
      purpose?: "switch";
    }
  | {
      type: "spend-transfer";
      /** USD-stable amount to send to the card deposit address */
      usdt: number;
      /** stable to send — cards accept USDT or USDC; absent on older saved runs (usdt) */
      token?: "USDT" | "USDC";
      /** destination card — absent on runs saved before the selector existed (jupiter) */
      card?: SpendCard;
      purpose?: StagePurpose;
    }
  | {
      type: "rent-recovery";
      /** withdrawExcessLamports batch — skims the rent-reduction surplus from
       *  over-funded token accounts. Server re-validates live; no amount is
       *  ever specified, the token program itself computes the excess */
      items: { account: string; programId: string }[];
      /** display only — number of accounts in the batch */
      count: number;
      /** display only — recoverable excess, lamports */
      rentLamports: number;
      purpose?: StagePurpose;
    }
  | {
      type: "close-accounts";
      /** burn+close batch — server re-validates every item live before building */
      items: {
        account: string;
        mint: string;
        /** exact scanned raw balance — burns never exceed/miss it */
        expectRaw: string;
        kind: "empty" | "spam";
      }[];
      /** display only — number of accounts in the batch */
      count: number;
      /** display only — recoverable rent, lamports */
      rentLamports: number;
      purpose?: StagePurpose;
    };

export interface RebalancePlan {
  positions: PositionDelta[];
  stages: PlanStage[];
  kaminoUsdg: number;
  /** set when the plan cannot proceed (e.g. insufficient Kamino balance) */
  error: string | null;
}

const MIN_DELTA_USDT = 1;

function positionDelta(p: PlanPositionInput): PositionDelta {
  const ltv = p.collateralUsd > 0 && p.debtPriceUsd > 0 ? (p.debt * p.debtPriceUsd) / p.collateralUsd : 0;
  let repayUsdt = 0;
  let borrowUsdt = 0;
  if (p.collateralUsd > 0 && p.debtPriceUsd > 0) {
    if (ltv > p.target) {
      repayUsdt = p.debt * (1 - p.target / ltv);
    } else {
      borrowUsdt = (p.collateralUsd * p.target) / p.debtPriceUsd - p.debt;
    }
  }
  const acted = repayUsdt >= MIN_DELTA_USDT || borrowUsdt >= MIN_DELTA_USDT;
  if (!acted) {
    repayUsdt = 0;
    borrowUsdt = 0;
  }
  return {
    key: p.key,
    vaultId: p.vaultId,
    positionId: p.positionId,
    ltvBefore: ltv,
    ltvAfter: acted ? p.target : ltv,
    repayUsdt,
    borrowUsdt,
    debt: p.debt,
    target: p.target,
    debtSymbol: p.debtSymbol,
    debtMint: p.debtMint,
    debtDecimals: p.debtDecimals,
  };
}

export interface RepayRawShare {
  /** |client-sent delta| in raw USDT units (1e-6 USDT) — proportional weight */
  plannedRaw: number;
  /** min(debt, freshRepay×1.001) in raw units — hard cap per position */
  capRaw: number;
}

/**
 * Distribute available raw USDT across repay ops proportionally to planned
 * amounts, in exact integer units: floor each share, give the remainder to the
 * largest op, never exceed a cap. Sum equals `availableRaw` whenever the caps
 * allow it — the caller detects "wallet-limited" by comparing the sum.
 */
export function distributeRepayRaw(availableRaw: number, ops: RepayRawShare[]): number[] {
  const avail = Math.floor(availableRaw);
  const totalPlanned = ops.reduce((s, o) => s + o.plannedRaw, 0);
  if (!Number.isFinite(avail) || avail <= 0 || totalPlanned <= 0) return ops.map(() => 0);
  const raws = ops.map(o =>
    Math.max(0, Math.min(o.capRaw, Number((BigInt(avail) * BigInt(o.plannedRaw)) / BigInt(totalPlanned)))),
  );
  const rem = avail - raws.reduce((a, b) => a + b, 0);
  if (rem > 0) {
    // remainder → the largest op that still has headroom under its cap
    let li = -1;
    raws.forEach((r, i) => {
      if (r < ops[i].capRaw && (li < 0 || r > raws[li])) li = i;
    });
    if (li >= 0) raws[li] = Math.min(ops[li].capRaw, raws[li] + rem);
  }
  return raws;
}

const lendOp = (d: PositionDelta, deltaUsdt: number): LendOp => ({
  key: d.key,
  vaultId: d.vaultId,
  positionId: d.positionId,
  deltaUsdt,
});

export function buildPlan(positions: PlanPositionInput[], kaminoUsdg: number): RebalancePlan {
  const deltas = positions.map(positionDelta);
  const acting = deltas.filter(d => d.repayUsdt > 0 || d.borrowUsdt > 0);
  const repays = acting.filter(d => d.repayUsdt > 0);
  const borrows = acting.filter(d => d.borrowUsdt > 0);

  const plan: RebalancePlan = { positions: deltas, stages: [], kaminoUsdg, error: null };
  if (acting.length === 0) return plan;

  // debt-token generalization: all acting positions must share one stable —
  // USDT keeps the legacy swap stages, anything else swaps through mint-generic legs
  const symbols = [...new Set(acting.map(d => (d.debtSymbol ?? "USDT").toUpperCase()))];
  if (symbols.length > 1) {
    plan.error = `Mixed debt tokens (${symbols.join(" + ")}) — rebalance one collateral at a time`;
    return plan;
  }
  const debtSym = symbols[0];
  const debtMeta = acting[0] ? positions.find(p => p.key === acting[0].key) : undefined;
  const debtOf = { mint: debtMeta?.debtMint ?? "", decimals: debtMeta?.debtDecimals ?? 6 };
  const USDG = { mint: USD_STABLES.USDG.mint, decimals: USD_STABLES.USDG.decimals };
  const isUsdt = debtSym === "USDT";
  const toDebt = (amount: number): PlanStage =>
    isUsdt
      ? { type: "swap", pair: "usdg-usdt", mode: "ExactIn", amount }
      : {
          type: "swap-mint",
          inMint: USDG.mint,
          inSymbol: "USDG",
          inDecimals: USDG.decimals,
          outMint: debtOf.mint,
          outSymbol: debtSym,
          outDecimals: debtOf.decimals,
          amount,
        };
  const fromDebt = (amount: number): PlanStage =>
    isUsdt
      ? { type: "swap", pair: "usdt-usdg", mode: "ExactIn", amount }
      : {
          type: "swap-mint",
          inMint: debtOf.mint,
          inSymbol: debtSym,
          inDecimals: debtOf.decimals,
          outMint: USDG.mint,
          outSymbol: "USDG",
          outDecimals: USDG.decimals,
          amount,
        };
  const withdraw = (amount: number): PlanStage => ({
    type: "kamino-withdraw",
    amountUsdg: amount,
    usdtOut: amount,
    ...(isUsdt ? {} : { outMint: debtOf.mint, outSymbol: debtSym, outDecimals: debtOf.decimals }),
  });

  const kaminoShort = (need: number) => {
    if (kaminoUsdg + 1e-9 < need) {
      plan.error = `Insufficient Kamino USDG: need ~${need.toFixed(2)}, have ${kaminoUsdg.toFixed(2)}`;
    }
  };

  if (repays.length > 0 && borrows.length === 0) {
    // Both deficit: withdraw USDG (sized by an ExactOut quote at build) → swap ALL of it ExactIn → repay both
    const total = repays.reduce((s, d) => s + d.repayUsdt, 0);
    kaminoShort(total);
    plan.stages = [withdraw(total), toDebt(total), { type: "lend", ops: repays.map(d => lendOp(d, -d.repayUsdt)) }];
    return plan;
  }

  if (borrows.length > 0 && repays.length === 0) {
    // Both margin: borrow both → swap ExactIn USDT→USDG → deposit to Kamino
    const total = borrows.reduce((s, d) => s + d.borrowUsdt, 0);
    plan.stages = [
      { type: "lend", ops: borrows.map(d => lendOp(d, d.borrowUsdt)) },
      fromDebt(total),
      { type: "kamino-deposit", amountUsdg: total },
    ];
    return plan;
  }

  // Mixed: one deficit D, one margin M (the only multi-position case in practice)
  const d = repays[0];
  const m = borrows[0];
  const D = d.repayUsdt;
  const M = m.borrowUsdt;
  const covered = Math.min(D, M);
  const firstLend: LendOp[] = [lendOp(m, M), lendOp(d, -covered)];

  if (D > M) {
    const rest = D - M;
    kaminoShort(rest);
    plan.stages = [
      { type: "lend", ops: firstLend },
      withdraw(rest),
      toDebt(rest),
      { type: "lend", ops: [lendOp(d, -rest)] },
    ];
  } else if (M > D) {
    const rest = M - D;
    plan.stages = [{ type: "lend", ops: firstLend }, fromDebt(rest), { type: "kamino-deposit", amountUsdg: rest }];
  } else {
    plan.stages = [{ type: "lend", ops: firstLend }];
  }
  return plan;
}

// ---------- top up card (Jupiter Spend) ----------

export const TOPUP_MAX_USDT = 10_000;

/**
 * Pure top-up plan: withdraw USDG from Kamino → swap all to USDT → send to the
 * Jupiter Spend address. USDG≈USDT≈USD so the requested USDT amount sizes all stages.
 */
export function buildTopupPlan(
  usdt: number,
  kaminoUsdg: number,
  card: SpendCard = "jupiter",
  kaminoAvailable?: number,
): RebalancePlan {
  const plan: RebalancePlan = { positions: [], stages: [], kaminoUsdg, error: null };
  if (!Number.isFinite(usdt) || usdt < 1 || usdt > TOPUP_MAX_USDT) {
    plan.error = `Amount must be between 1 and ${TOPUP_MAX_USDT.toLocaleString("en-US")} USDT`;
    return plan;
  }
  if (kaminoUsdg + 1e-9 < usdt) {
    plan.error = `Insufficient Kamino USDG: need ~${usdt.toFixed(2)}, have ${kaminoUsdg.toFixed(2)}`;
    return plan;
  }
  // Liquidity-crunch guard: the reserve's cash is what withdrawals actually
  // draw on — a fully lent-out pool fails on-chain no matter how large the
  // deposit is. Better to say so before any stage is built. Small tolerance:
  // the metric is approximate (interest accrues between refreshes).
  if (kaminoAvailable != null && kaminoAvailable + 1 < usdt) {
    plan.error =
      kaminoAvailable < 1
        ? "Kamino's USDG pool is fully lent out right now — withdrawals cannot execute until borrowers repay. Your deposit is safe and keeps earning yield; try again later."
        : `Kamino's USDG pool only has ~${kaminoAvailable.toFixed(2)} USDG of free liquidity right now — the rest is lent out. Try a smaller amount or again later; your deposit is safe and keeps earning yield.`;
    return plan;
  }
  plan.stages = [
    { type: "kamino-withdraw", amountUsdg: usdt, usdtOut: usdt, purpose: "topup" },
    { type: "swap", pair: "usdg-usdt", mode: "ExactIn", amount: usdt, purpose: "topup" },
    { type: "spend-transfer", usdt, card, purpose: "topup" },
  ];
  return plan;
}

/**
 * Pure top-up plan from Lend JLP: withdraw JLP collateral → swap to USDT →
 * send to the card deposit address. Same LTV guard as restore withdraws.
 */
export function buildTopupPlanLend(opts: {
  usdt: number;
  /** sized JLP collateral to withdraw */
  jlpAmount: number;
  jlp?: RestoreVaultInput;
  kaminoUsdg: number;
  /** quoted USDT the swap yields (display only) */
  estOut?: number;
  slippageBps?: number;
  card?: SpendCard;
}): RebalancePlan {
  const { usdt, jlpAmount, jlp, kaminoUsdg } = opts;
  const plan: RebalancePlan = { positions: [], stages: [], kaminoUsdg, error: null };
  if (!Number.isFinite(usdt) || usdt < 1 || usdt > TOPUP_MAX_USDT) {
    plan.error = `Amount must be between 1 and ${TOPUP_MAX_USDT.toLocaleString("en-US")} USDT`;
    return plan;
  }
  if (!Number.isFinite(jlpAmount) || jlpAmount <= 0) {
    plan.error = "Could not size the JLP amount";
    return plan;
  }
  if (!jlp) {
    plan.error = "No JLP lend position found";
    return plan;
  }
  const afterUsd = jlp.collateralUsd - jlpAmount * jlp.supplyPriceUsd;
  const ltvAfter = ltvOf(jlp, afterUsd);
  if (!(afterUsd > 0) || ltvAfter >= ltvCeiling(jlp)) {
    plan.error = `Withdrawing ${jlpAmount.toFixed(2)} JLP would push JLP LTV to ${(ltvAfter * 100).toFixed(1)}% — too close to liquidation`;
    return plan;
  }
  if (jlpAmount > jlp.supplyAmount) {
    plan.error = `Withdrawing ${jlpAmount.toFixed(2)} JLP exceeds the ${jlp.supplyAmount.toFixed(2)} held in the vault`;
    return plan;
  }
  plan.positions.push(vaultDelta(jlp, afterUsd));
  plan.stages = [
    {
      type: "lend-collateral",
      key: "JLP",
      vaultId: jlp.vaultId,
      positionId: jlp.positionId,
      amount: -jlpAmount,
      purpose: "topup",
    },
    {
      type: "swap-any",
      inToken: "jlp",
      outToken: "usdt",
      amount: jlpAmount,
      estIn: jlpAmount,
      estOut: opts.estOut,
      slippageBps: opts.slippageBps,
      purpose: "topup",
    },
    { type: "spend-transfer", usdt, card: opts.card ?? "jupiter", purpose: "topup" },
  ];
  return plan;
}

/**
 * Pure top-up plan borrowing against a lend position (JLP or JupSOL):
 * operate(borrow) → send to the card deposit address. No collateral
 * withdrawal — the position keeps its collateral and the debt grows.
 * Cards accept USDT and USDC, so vaults borrowing either need no conversion;
 * any other borrowed stable is swapped to USDC in between (exact sized input
 * so the worst-case output still covers the target). Borrowing RAISES the
 * LTV, so the same post-op ceiling guard applies.
 */
export function buildTopupPlanBorrow(opts: {
  /** target USD-stable amount the card should receive */
  usdt: number;
  vault?: RestoreVaultInput & { debtMint?: string; debtDecimals?: number };
  kaminoUsdg: number;
  /** conversion path only: debt-token units to borrow so the swap covers the target */
  borrowAmount?: number;
  slippageBps?: number;
  card?: SpendCard;
}): RebalancePlan {
  const { usdt, vault, kaminoUsdg } = opts;
  const plan: RebalancePlan = { positions: [], stages: [], kaminoUsdg, error: null };
  const key = opts.vault?.key ?? "JLP";
  if (!Number.isFinite(usdt) || usdt < 1 || usdt > TOPUP_MAX_USDT) {
    plan.error = `Amount must be between 1 and ${TOPUP_MAX_USDT.toLocaleString("en-US")} USDT`;
    return plan;
  }
  if (!vault) {
    plan.error = `No ${key} lend position found`;
    return plan;
  }
  const sym = vault.debtSymbol ?? "";
  const direct = sym === "USDT" || sym === "USDC";
  const stable = usdStable(sym);
  if (!stable) {
    plan.error = `The ${key} position borrows ${sym || "an unknown token"} — not a supported USD stable`;
    return plan;
  }
  if (!direct && !(opts.borrowAmount != null && opts.borrowAmount > 0)) {
    plan.error = "Could not size the borrow amount for the conversion";
    return plan;
  }
  const amount = direct ? usdt : opts.borrowAmount!;
  // the debt grows by `amount` debt-token units — LTV impact is priced in USD
  const debtAfter = vault.debt + amount;
  const ltvAfter =
    vault.collateralUsd > 0 && vault.debtPriceUsd > 0
      ? (debtAfter * vault.debtPriceUsd) / vault.collateralUsd
      : Infinity;
  if (ltvAfter >= ltvCeiling(vault)) {
    plan.error = `Borrowing ${amount.toFixed(2)} ${sym} would push ${key} LTV to ${(ltvAfter * 100).toFixed(1)}% — too close to liquidation`;
    return plan;
  }
  plan.positions.push({
    key: vault.key,
    vaultId: vault.vaultId,
    positionId: vault.positionId,
    ltvBefore: ltvOf(vault, vault.collateralUsd),
    ltvAfter,
    repayUsdt: 0,
    borrowUsdt: amount * vault.debtPriceUsd,
    debt: vault.debt,
    target: vault.target,
  });
  const outToken = direct ? (sym as "USDT" | "USDC") : "USDC";
  plan.stages = [
    {
      type: "lend-borrow",
      key: vault.key,
      vaultId: vault.vaultId,
      positionId: vault.positionId,
      amount,
      debtSymbol: sym,
      debtMint: vault.debtMint ?? stable.mint,
      debtDecimals: vault.debtDecimals ?? stable.decimals,
      purpose: "topup",
    },
    ...(direct
      ? []
      : ([
          {
            type: "swap-mint",
            inMint: vault.debtMint ?? stable.mint,
            inSymbol: sym,
            inDecimals: vault.debtDecimals ?? stable.decimals,
            outMint: USD_STABLES.USDC.mint,
            outSymbol: "USDC",
            outDecimals: USD_STABLES.USDC.decimals,
            amount,
            slippageBps: opts.slippageBps,
            purpose: "topup",
          },
        ] as PlanStage[])),
    { type: "spend-transfer", usdt, token: outToken, card: opts.card ?? "jupiter", purpose: "topup" },
  ];
  return plan;
}

/**
 * Fixed priority fee = 1 lamport per tx (total 0.000005001 SOL with the base fee) —
 * the user's known-good setting. Priority fee = ceil(microLamports × cuLimit / 1e6)
 * → µL/CU = floor(1e6 / cuLimit), min 1, so the charged priority is 1 lamport.
 */
export function priorityMicroLamports(cuLimit: number): number {
  if (!Number.isFinite(cuLimit) || cuLimit <= 0) return 1;
  return Math.max(1, Math.floor(1e6 / cuLimit));
}

// ---------- restore plan ----------

export interface RestoreVaultInput {
  key: RebalanceKey;
  vaultId: number;
  positionId: number;
  /** current supply value in USD */
  collateralUsd: number;
  /** borrow in USDT units */
  debt: number;
  debtPriceUsd: number;
  /** collateral units held in the position */
  supplyAmount: number;
  supplyPriceUsd: number;
  /** vault liquidation threshold, fraction */
  liqThreshold: number;
  /** vault collateral factor, fraction — hard on-chain ceiling for operate */
  collateralFactor?: number;
  /** LTV target, fraction */
  target: number;
  /** stable the vault borrows — borrow-direct top-up requires USDT */
  debtSymbol?: string;
}

export type RestoreDirection = "buy" | "sell";

export const RESTORE_COMBOS: Record<RestoreTarget, RestoreSource[]> = {
  jupsol: ["kamino", "lend", "eurc"],
  eurc: ["kamino", "lend"],
  usd: ["lend", "eurc"],
  jlp: ["kamino", "eurc"],
};

/** Sell combos: counter-asset for the swap output — kamino = USDG, lend = JLP. */
export const RESTORE_SELL_COMBOS: Record<RestoreTarget, RestoreSource[]> = {
  jupsol: ["kamino", "lend"],
  eurc: ["kamino", "lend"],
  usd: ["lend"],
  jlp: ["kamino"],
};

const ltvOf = (v: RestoreVaultInput, collateralUsd: number) =>
  collateralUsd > 0 && v.debtPriceUsd > 0 ? (v.debt * v.debtPriceUsd) / collateralUsd : 0;

/** Post-op LTV ceiling: the vault's collateral factor (Jupiter's hard on-chain
 *  limit, operate rejects above it) minus an oracle-drift margin; falls back to
 *  the spec danger rule when the vault doesn't expose a collateral factor. */
const ltvCeiling = (v: RestoreVaultInput): number => {
  if (v.collateralFactor != null && v.collateralFactor > 0) return v.collateralFactor * 0.995;
  return v.liqThreshold > 0 ? DANGER_RATIO * v.liqThreshold : Infinity;
};

const vaultDelta = (v: RestoreVaultInput, collateralUsdAfter: number): PositionDelta => ({
  key: v.key,
  vaultId: v.vaultId,
  positionId: v.positionId,
  ltvBefore: ltvOf(v, v.collateralUsd),
  ltvAfter: ltvOf(v, collateralUsdAfter),
  repayUsdt: 0,
  borrowUsdt: 0,
  debt: v.debt,
  target: v.target,
});

/**
 * Push a lend-collateral WITHDRAW stage for `units` of the vault's supply token,
 * guarding post-op LTV against the vault ceiling (any vault, JLP or JupSOL).
 */
const pushVaultWithdraw = (
  plan: RebalancePlan,
  v: RestoreVaultInput | undefined,
  units: number,
  label: string,
): string | null => {
  if (!v) return `No ${label} lend position found`;
  const afterUsd = v.collateralUsd - units * v.supplyPriceUsd;
  const ltvAfter = ltvOf(v, afterUsd);
  if (!(afterUsd > 0) || ltvAfter >= ltvCeiling(v)) {
    const maxUnits = Math.max(0, (v.collateralUsd - (v.debt * v.debtPriceUsd) / ltvCeiling(v)) / v.supplyPriceUsd);
    return `Withdrawing ${units.toFixed(2)} ${v.key} would push ${v.key} LTV to ${(ltvAfter * 100).toFixed(1)}% — too close to liquidation (max ≈ ${Math.floor(maxUnits * 100) / 100} ${v.key} now)`;
  }
  if (units > v.supplyAmount)
    return `Withdrawing ${units.toFixed(2)} ${v.key} exceeds the ${v.supplyAmount.toFixed(2)} held in the vault`;
  plan.positions.push(vaultDelta(v, afterUsd));
  plan.stages.push({
    type: "lend-collateral",
    key: v.key,
    vaultId: v.vaultId,
    positionId: v.positionId,
    amount: -units,
    purpose: "restore",
  });
  return null;
};

/**
 * Pure restore plan — buy: source-withdraw → swap-any → target-deposit;
 * sell: home-withdraw → swap-any → counter-deposit.
 * `sourceAmount` is already sized (buy: USDG units for kamino / JLP for lend;
 * sell: the sold amount itself); `sourceUsd` its USD value for the 20k cap.
 * Vault LTVs are recomputed for display.
 */
export function buildRestorePlan(opts: {
  target: RestoreTarget;
  source: RestoreSource;
  /** default "buy" — persisted runs and old clients keep buying */
  direction?: RestoreDirection;
  /** target token units — buy: to end up with; sell: to sell */
  amount: number;
  /** buy: sized source units (USDG kamino / JLP lend); sell: the sold amount */
  sourceAmount: number;
  /** USD value of the moved amount — 20k cap */
  sourceUsd: number;
  jlp?: RestoreVaultInput;
  jupsol?: RestoreVaultInput;
  kaminoUsdg: number;
  /** buy: quoted target units; sell: quoted counter-asset units (display/deposit) */
  estTargetOut?: number;
  /** user's Jupiter Earn EURC balance — required for eurc sells and eurc-source buys */
  earnEurc?: number;
  /** slippage bps stamped on the swap-any stage (volatile pairs) */
  slippageBps?: number;
  /** loose wallet balance of the row token — counts toward the diff:
   *  sells withdraw only the part the wallet doesn't cover; buys always buy
   *  the full `amount` (the wallet part is already counted in the diff, so
   *  buying less would leave a residual shortfall) and the deposit sweeps
   *  the wallet balance into the target too */
  walletBal?: number;
}): RebalancePlan {
  const { target, source, amount, sourceAmount, sourceUsd, jlp, jupsol, kaminoUsdg } = opts;
  const direction = opts.direction ?? "buy";
  const wallet = Math.max(0, opts.walletBal ?? 0);
  const plan: RebalancePlan = { positions: [], stages: [], kaminoUsdg, error: null };
  const fail = (msg: string) => {
    plan.error = msg;
    return plan;
  };

  const combos = direction === "sell" ? RESTORE_SELL_COMBOS : RESTORE_COMBOS;
  if (!combos[target]?.includes(source)) {
    const side = source === "kamino" ? "Kamino USDG" : source === "eurc" ? "Jupiter Earn EURC" : "Lend JLP";
    return fail(
      direction === "sell"
        ? `Cannot sell ${target.toUpperCase()} to ${side}`
        : `Cannot restore ${target.toUpperCase()} from ${side}`,
    );
  }
  if (!Number.isFinite(amount) || amount <= 0) return fail("Amount must be > 0");

  if (direction === "sell") {
    if (!Number.isFinite(sourceAmount) || sourceAmount <= 0) return fail("Could not size the source amount");
    if (sourceUsd > RESTORE_MAX_USD) {
      return fail(
        `Sell exceeds the ${RESTORE_MAX_USD.toLocaleString("en-US")} USD limit (~${sourceUsd.toFixed(0)} USD)`,
      );
    }
    // home-withdraw leg — only what the loose wallet balance doesn't cover
    const W = Math.max(0, amount - wallet);
    if (W > 1e-9) {
      if (target === "usd") {
        if (!Number.isFinite(kaminoUsdg) || kaminoUsdg + 1e-9 < W) {
          return fail(`Insufficient Kamino USDG: need ~${W.toFixed(2)}, have ${(kaminoUsdg || 0).toFixed(2)}`);
        }
        plan.stages.push({
          type: "kamino-withdraw",
          amountUsdg: W,
          usdtOut: 0,
          usdgOut: W,
          purpose: "restore",
        });
      } else if (target === "eurc") {
        if (!Number.isFinite(opts.earnEurc) || (opts.earnEurc ?? 0) + 1e-9 < W) {
          return fail(`Insufficient Jupiter Earn EURC: need ~${W.toFixed(2)}, have ${(opts.earnEurc || 0).toFixed(2)}`);
        }
        plan.stages.push({ type: "earn-withdraw", token: "EURC", amount: W, purpose: "restore" });
      } else {
        const v = target === "jlp" ? jlp : jupsol;
        const err = pushVaultWithdraw(plan, v, W, target.toUpperCase());
        if (err) return fail(err);
      }
    }

    // swap leg — the exact sold amount, ExactIn
    const inToken: RestoreToken = target === "usd" ? "usdg" : target;
    const outToken: RestoreToken = source === "kamino" ? "usdg" : "jlp";
    const estOut = opts.estTargetOut;
    plan.stages.push({
      type: "swap-any",
      inToken,
      outToken,
      amount,
      estIn: amount,
      estOut,
      slippageBps: opts.slippageBps,
      purpose: "restore",
    });

    // counter-deposit leg
    if (source === "kamino") {
      plan.stages.push({
        type: "kamino-deposit",
        amountUsdg: estOut ?? amount,
        estUsdg: estOut,
        purpose: "restore",
      });
    } else {
      if (!jlp) return fail("No JLP lend position found");
      const depUsd = (estOut ?? amount) * jlp.supplyPriceUsd;
      plan.positions.push(vaultDelta(jlp, jlp.collateralUsd + depUsd));
      plan.stages.push({
        type: "lend-collateral",
        key: "JLP",
        vaultId: jlp.vaultId,
        positionId: jlp.positionId,
        amount: estOut ?? amount,
        purpose: "restore",
      });
    }
    return plan;
  }

  if (sourceUsd > RESTORE_MAX_USD) {
    return fail(
      `Restore exceeds the ${RESTORE_MAX_USD.toLocaleString("en-US")} USD limit (~${sourceUsd.toFixed(0)} USD)`,
    );
  }

  const outToken: RestoreToken = target === "usd" ? "usdg" : target;
  const inToken: RestoreToken = source === "kamino" ? "usdg" : source === "eurc" ? "eurc" : "jlp";

  // buy the FULL amount — the wallet balance already counts toward the diff,
  // so sizing only the remainder would leave a residual shortfall equal to it
  const B = amount;
  const T = opts.estTargetOut ?? B;
  if (B > 1e-9) {
    if (!Number.isFinite(sourceAmount) || sourceAmount <= 0) return fail("Could not size the source amount");

    // source leg
    if (source === "kamino") {
      if (!Number.isFinite(kaminoUsdg) || kaminoUsdg + 1e-9 < sourceAmount) {
        return fail(`Insufficient Kamino USDG: need ~${sourceAmount.toFixed(2)}, have ${(kaminoUsdg || 0).toFixed(2)}`);
      }
      plan.stages.push({
        type: "kamino-withdraw",
        amountUsdg: sourceAmount,
        usdtOut: 0,
        usdgOut: sourceAmount,
        purpose: "restore",
      });
    } else if (source === "eurc") {
      if (!Number.isFinite(opts.earnEurc) || (opts.earnEurc ?? 0) + 1e-9 < sourceAmount) {
        return fail(
          `Insufficient Jupiter Earn EURC: need ~${sourceAmount.toFixed(2)}, have ${(opts.earnEurc || 0).toFixed(2)}`,
        );
      }
      plan.stages.push({ type: "earn-withdraw", token: "EURC", amount: sourceAmount, purpose: "restore" });
    } else {
      const err = pushVaultWithdraw(plan, jlp, sourceAmount, "JLP");
      if (err) return fail(err);
    }

    // swap leg — all of the source amount, ExactIn
    plan.stages.push({
      type: "swap-any",
      inToken,
      outToken,
      amount: sourceAmount,
      estIn: sourceAmount,
      estOut: T,
      slippageBps: opts.slippageBps,
      purpose: "restore",
    });
  }

  // target leg — deposit the bought amount PLUS the loose wallet balance so
  // the wallet is swept into lend/Earn/Kamino and the diff lands on 0
  const depositAmt = amount + wallet;
  if (target === "usd") {
    plan.stages.push({ type: "kamino-deposit", amountUsdg: depositAmt, estUsdg: T, purpose: "restore" });
  } else if (target === "eurc") {
    plan.stages.push({ type: "earn-deposit", token: "EURC", amount: depositAmt, purpose: "restore" });
  } else {
    const v = target === "jlp" ? jlp : jupsol;
    if (!v) return fail(`No ${target.toUpperCase()} lend position found`);
    const depUsd = depositAmt * v.supplyPriceUsd;
    plan.positions.push(vaultDelta(v, v.collateralUsd + depUsd));
    plan.stages.push({
      type: "lend-collateral",
      key: v.key,
      vaultId: v.vaultId,
      positionId: v.positionId,
      amount: depositAmt,
      purpose: "restore",
    });
  }
  return plan;
}

/** USD-stable mints keep the tight 0.01% swap slippage; volatile pairs get 0.05%. */
const STABLE_MINTS = new Set([
  RESTORE_TOKENS.usdg.mint,
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // USDT
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
]);
/** Volatile-pair slippage choices exposed in Settings (bps). */
// ---------------------------------------------------------------------------
// Counterparty switch (move a Jupiter Lend position's debt to another stable)
// ---------------------------------------------------------------------------

/**
 * Which position a switch deposits/borrows into: the planned id when the plan
 * targeted an existing position; otherwise — the plan said "create" (0) — the
 * wallet's largest existing position in that vault (it may have been created by
 * an earlier tour of this very run, or pre-exist empty); 0 only when none exists.
 */
export function resolveTargetPositionId(
  positions: { vaultId: number; positionId: number; supplyRaw: number }[],
  vaultId: number,
  planned: number,
): number {
  if (planned !== 0) return planned;
  let best: { positionId: number; supplyRaw: number } | null = null;
  for (const p of positions) {
    if (p.vaultId !== vaultId) continue;
    if (!best || p.supplyRaw > best.supplyRaw) best = p;
  }
  return best?.positionId ?? 0;
}

/** Rent+fee cost of creating a Jupiter Lend borrow position (NFT mint + metadata +
 *  position account), measured by mainnet simulation of `getInitPositionIx` on
 *  2026-12-21 — identical across vaults (fixed account sizes). Display-only estimate;
 *  a Fluid upgrade could drift it, worst case the estimate is stale by cents. */
export const POSITION_CREATION_LAMPORTS = 13_705_275;

/** Cost breakdown of moving a position's debt to another counterparty. */
export interface SwitchCost {
  /** one-time stable→stable conversion cost in USD (negative = conversion pays you) —
   *  null when no live quote was available */
  conversionUsd: number | null;
  /** position-creation cost in SOL — 0 when a position already exists on the target vault */
  creationSol: number;
  /** creationSol valued in USD — null when no SOL price was available */
  creationUsd: number | null;
  /** one-time total in USD — null when any component is unknown (missing quote),
   *  so the UI never mistakes an unavailable quote for a free switch */
  totalUsd: number | null;
}

/** Pure assembly of a SwitchCost from its measured parts. */
export function switchCost(conversionUsd: number | null, creationSol: number, solPriceUsd: number | null): SwitchCost {
  // No position to create ⇒ zero cost regardless of the SOL price; when either part
  // is unknown the total is unknown too — never render a missing quote as a free switch.
  const creationUsd = creationSol === 0 ? 0 : solPriceUsd != null ? creationSol * solPriceUsd : null;
  return {
    conversionUsd,
    creationSol,
    creationUsd,
    totalUsd: conversionUsd != null && creationUsd != null ? conversionUsd + creationUsd : null,
  };
}

/** Days until a one-time switch cost is repaid by the yearly rate saving —
 *  null when the saving doesn't cover the cost (or no saving at all). */
export function switchBreakevenDays(totalCostUsd: number, savePerYearUsd: number): number | null {
  if (savePerYearUsd <= 0) return null;
  return (totalCostUsd / savePerYearUsd) * 365;
}

/** Hardcoded risk notes for stables with structural caveats. */
/** Historical borrow-rate volatility per stable — DefiLlama supply-APY min/max/mean
 *  over the pool lifetime, measured 2026-12-21. Supply rates are the borrow rate's
 *  driver (same utilization curve); borrow spikes run higher. Static snapshot: the
 *  shapes barely move month to month, update when the landscape shifts. */
export const STABLE_RATE_STATS: Record<string, { min: number; max: number; mean: number; since?: string }> = {
  USDT: { min: 1.4, max: 6.0, mean: 3.6 },
  USDC: { min: 2.7, max: 15.0, mean: 4.5 },
  USDG: { min: 1.9, max: 27.0, mean: 5.2 },
  USDS: { min: 1.2, max: 8.0, mean: 4.4 },
  JupUSD: { min: 3.8, max: 12.2, mean: 5.5 },
  USDGO: { min: 0.2, max: 1.7, mean: 1.0, since: "since Nov 2026 only" },
};

/** Structured risk metadata per stable — inception date (the real risk differentiator:
 *  no crisis survived) and permanent delegate (regulatory-standard seizure power —
 *  USDG/USDGO both have it, so it's informational, not a differentiator). */
export const STABLE_RISK_META: Record<string, { inception?: string; delegate?: boolean; note?: string }> = {
  USDGO: {
    inception: "2026-02",
    delegate: true,
    note: "thin liquidity/swap routes; low borrow rate is subsidized market-making, expect normalization",
  },
  USDG: { delegate: true },
  JupUSD: {
    inception: "2026-01",
    note: "Ethena whitelabel (90% USDtb/BUIDL) — institutional mint/redeem only",
  },
};

export interface SwitchPositionInput {
  vaultId: number;
  positionId: number;
  debtRaw: number;
  debtMint: string;
  debtSymbol: string;
  debtDecimals: number;
  debtPriceUsd: number;
  colRaw: number;
  colDecimals: number;
  colPriceUsd: number;
  /** max LTV of the SOURCE vault as a fraction (e.g. 0.85) — caps withdrawals */
  collateralFactor: number;
}

export interface SwitchTargetInput {
  vaultId: number;
  /** 0 = create a new position in the target vault */
  positionId: number;
  borrowMint: string;
  borrowSymbol: string;
  borrowDecimals: number;
  borrowPriceUsd: number;
  /** max LTV as a fraction (e.g. 0.85) */
  collateralFactor: number;
  /** raw units */
  borrowable: number;
  /** raw units */
  minimumBorrowing: number;
  /** existing target position state (positionId ≠ 0) — defaults to empty */
  existingColRaw?: number;
  existingDebtRaw?: number;
}

export interface SwitchPlanInput {
  key: RebalanceKey;
  from: SwitchPositionInput;
  to: SwitchTargetInput;
  kaminoUsdg: number;
  /** wallet balances at plan time, raw units */
  baselines: { oldTokenRaw: number; newTokenRaw: number; usdgRaw: number };
  /** seed mode only: borrow to this LTV target on the new vault instead of
   *  preserving the old LTV — the sweeps perform the rebalance naturally */
  rebalanceTarget?: number;
}

export interface SwitchPlanResult {
  mode: "seed" | "loop";
  stages: PlanStage[];
  tours: number;
  debtUsd: number;
  colUsd: number;
  newLtv: number;
  seedNeededUsd: number;
  /** seed mode with a rebalance target actually applied — loop always false */
  rebalanceApplied: boolean;
  error: string | null;
}

const SWITCH_MAX_TOURS = 30;
/** safety headroom under the vault's collateral factor */
const SWITCH_LTV_BUFFER = 0.01;
/** seed buffer over the debt (interest accrual between build and execution) */
const SEED_BUFFER = 1.003;
/** final loop tour borrow buffer (covers interest + swap slippage for the repay-max close) */
const LOOP_FINAL_BUFFER = 1.005;

const isUsdg = (symbol: string) => symbol.toLowerCase() === "usdg";

/**
 * Pure counterparty-switch planner.
 *
 * SEED mode (Kamino USDG covers the debt): withdraw seed → swap into the old
 * debt token → ONE tx repays+withdraws the old position and deposits+borrows
 * the same LTV in the new vault → sweep the proceeds back to Kamino.
 *
 * LOOP mode (no seed): per tour, shift withdrawable collateral to the new
 * vault, borrow against it, swap back and repay the old debt — the slack is
 * constant so the debt decreases linearly; the last tour borrows enough to
 * close the old debt with a max-repay, then a closeout shift moves the
 * remaining collateral.
 */
export function buildSwitchPlan(input: SwitchPlanInput): SwitchPlanResult {
  const { key, from, to, kaminoUsdg, baselines } = input;
  const fail = (error: string): SwitchPlanResult => ({
    mode: "seed",
    stages: [],
    tours: 0,
    debtUsd: 0,
    colUsd: 0,
    newLtv: 0,
    seedNeededUsd: 0,
    rebalanceApplied: false,
    error,
  });
  if (from.vaultId === to.vaultId) return fail("source and target vaults are the same");
  if (from.debtRaw <= 0 || from.colRaw <= 0) return fail("nothing to switch — position is empty");
  if (!Number.isFinite(from.colPriceUsd) || from.colPriceUsd <= 0) return fail("missing collateral price");
  if (!Number.isFinite(to.borrowPriceUsd) || to.borrowPriceUsd <= 0) return fail("missing borrow token price");

  const debtUnits = from.debtRaw / 10 ** from.debtDecimals;
  const debtUsd = debtUnits * from.debtPriceUsd;
  const colUsd = (from.colRaw / 10 ** from.colDecimals) * from.colPriceUsd;
  const L = to.collateralFactor - SWITCH_LTV_BUFFER;
  const Lfrom = from.collateralFactor - SWITCH_LTV_BUFFER;
  if (L <= 0 || Lfrom <= 0) return fail("collateral factor too low");
  const ltv = debtUsd / colUsd;
  if (ltv >= Math.min(L, Lfrom)) {
    return fail(
      `position LTV ${(ltv * 100).toFixed(1)}% too high to switch (ceiling ${(Math.min(L, Lfrom) * 100).toFixed(0)}%)`,
    );
  }
  const borrowUnits = (u: number) => u / to.borrowPriceUsd;

  const move = {
    key,
    fromVaultId: from.vaultId,
    fromPositionId: from.positionId,
    toVaultId: to.vaultId,
    toPositionId: to.positionId,
    debtSymbol: from.debtSymbol,
    newSymbol: to.borrowSymbol,
  };

  // ---------- SEED mode ----------
  // wallet-aware seeding: debt-token already sitting in the wallet (typically
  // residue of an interrupted run) substitutes for fresh Kamino seed, capped at
  // the seed target — this makes re-planning converge from any mid-run state.
  // Only the portion NOT used as seed stays protected as the sweep baseline;
  // the rest is seed-cycle money and must flow back to USDG/Kamino.
  const seedTargetUsd = debtUsd * SEED_BUFFER;
  const walletOldUsd = (baselines.oldTokenRaw / 10 ** from.debtDecimals) * from.debtPriceUsd;
  const walletUsedUsd = Math.min(Math.max(0, walletOldUsd), seedTargetUsd);
  const seedNeededUsd = seedTargetUsd - walletUsedUsd;
  // raw-units view of the substitution — only for the sweep baseline split
  const seedTargetRaw = (seedTargetUsd / from.debtPriceUsd) * 10 ** from.debtDecimals;
  const walletUsedRaw = Math.min(Math.max(0, baselines.oldTokenRaw), seedTargetRaw);
  if (kaminoUsdg >= seedNeededUsd) {
    // default: borrow covers the repaid debt (LTV preserved); with a rebalance
    // target the whole new position (incl. an existing one) goes to target —
    // the sweeps then perform the rebalance naturally
    const existColUsd = ((to.existingColRaw ?? 0) / 10 ** from.colDecimals) * from.colPriceUsd;
    const existDebtUsd = ((to.existingDebtRaw ?? 0) / 10 ** to.borrowDecimals) * to.borrowPriceUsd;
    const rebalance = input.rebalanceTarget != null;
    let bUsd = debtUsd;
    if (rebalance) {
      const target = input.rebalanceTarget!;
      if (target > Math.min(L, Lfrom)) {
        return fail(
          `rebalance target ${(target * 100).toFixed(0)}% above the ceiling ${(Math.min(L, Lfrom) * 100).toFixed(0)}%`,
        );
      }
      bUsd = target * (colUsd + existColUsd) - existDebtUsd;
      if (!(bUsd > 0)) return fail("rebalance target below the existing target-vault debt — nothing to borrow");
    }
    const bUnits = borrowUnits(bUsd);
    const newLtv = rebalance ? (bUsd + existDebtUsd) / (colUsd + existColUsd) : bUsd / colUsd;
    if (newLtv > L) return fail(`new LTV ${(newLtv * 100).toFixed(1)}% above ceiling ${(L * 100).toFixed(0)}%`);
    if (bUnits * 10 ** to.borrowDecimals < to.minimumBorrowing) {
      return fail(`borrow ${bUnits.toFixed(2)} ${to.borrowSymbol} below the vault minimum`);
    }
    if (bUnits * 10 ** to.borrowDecimals > to.borrowable) {
      return fail(`borrow ${bUnits.toFixed(2)} ${to.borrowSymbol} above available liquidity`);
    }
    // sub-dollar seeding is pointless — the 0.3% buffer absorbs the difference
    const needSeed = seedNeededUsd >= 1;
    const stages: PlanStage[] = [];
    if (needSeed) {
      stages.push({
        type: "kamino-withdraw",
        amountUsdg: seedNeededUsd,
        usdtOut: seedNeededUsd,
        outMint: from.debtMint,
        outSymbol: from.debtSymbol,
        outDecimals: from.debtDecimals,
        fromVaultId: from.vaultId,
        fromPositionId: from.positionId,
        purpose: "switch",
      });
      if (!isUsdg(from.debtSymbol)) {
        stages.push({
          type: "swap-mint",
          inMint: USD_STABLES.USDG.mint,
          inSymbol: "USDG",
          inDecimals: 6,
          outMint: from.debtMint,
          outSymbol: from.debtSymbol,
          outDecimals: from.debtDecimals,
          amount: seedNeededUsd,
          purpose: "switch",
        });
      }
    }
    stages.push({ type: "switch-move", ...move, debtUsd, borrowUsd: bUsd, newLtv, rebalance, purpose: "switch" });
    // sweep proceeds back to USDG / Kamino
    if (!isUsdg(to.borrowSymbol)) {
      stages.push({
        type: "swap-mint",
        inMint: to.borrowMint,
        inSymbol: to.borrowSymbol,
        inDecimals: to.borrowDecimals,
        outMint: USD_STABLES.USDG.mint,
        outSymbol: "USDG",
        outDecimals: 6,
        amount: bUsd,
        baselineRaw: baselines.newTokenRaw,
        purpose: "switch",
      });
    }
    if (!isUsdg(from.debtSymbol)) {
      stages.push({
        type: "swap-mint",
        inMint: from.debtMint,
        inSymbol: from.debtSymbol,
        inDecimals: from.debtDecimals,
        outMint: USD_STABLES.USDG.mint,
        outSymbol: "USDG",
        outDecimals: 6,
        amount: debtUsd,
        baselineRaw:
          Math.max(0, baselines.oldTokenRaw - walletUsedRaw) < 1
            ? 0
            : Math.max(0, baselines.oldTokenRaw - walletUsedRaw),
        purpose: "switch",
      });
    }
    stages.push({
      type: "kamino-deposit",
      amountUsdg: Math.max(0, seedTargetUsd - debtUsd + bUsd),
      baselineRaw: baselines.usdgRaw,
      purpose: "switch",
    });
    return {
      mode: "seed",
      stages,
      tours: 1,
      debtUsd,
      colUsd,
      newLtv,
      seedNeededUsd,
      rebalanceApplied: rebalance,
      error: null,
    };
  }

  // ---------- LOOP mode ----------
  // work in USD — collateral price cancels out of every ratio
  let colLeft = colUsd;
  let debtLeft = debtUsd;
  // existing target position state (USD)
  const existColUsd = ((to.existingColRaw ?? 0) / 10 ** from.colDecimals) * from.colPriceUsd;
  const existDebtUsd = ((to.existingDebtRaw ?? 0) / 10 ** to.borrowDecimals) * to.borrowPriceUsd;
  let newColUsd = existColUsd;
  let newDebtUsd = existDebtUsd;

  const stages: PlanStage[] = [];
  let tours = 0;
  const DUST = 1; // $1
  while (debtLeft > DUST) {
    tours++;
    if (tours > SWITCH_MAX_TOURS) return fail(`loop needs more than ${SWITCH_MAX_TOURS} tours`);
    const wUsd = colLeft - debtLeft / Lfrom; // max withdrawable slack this tour (source vault cf)
    if (wUsd <= DUST) return fail("no withdrawable slack — position LTV too high to loop");
    const capacityUsd = L * (newColUsd + wUsd) - newDebtUsd;
    if (capacityUsd <= DUST) return fail("no borrow capacity on the target vault");
    const final = capacityUsd >= debtLeft * LOOP_FINAL_BUFFER && debtLeft > 0;
    const bUsd = final ? debtLeft * LOOP_FINAL_BUFFER : capacityUsd;
    const bUnits = borrowUnits(bUsd);
    if (bUnits * 10 ** to.borrowDecimals > to.borrowable) {
      return fail(`borrow ${bUnits.toFixed(2)} ${to.borrowSymbol} above available liquidity`);
    }
    if (bUnits * 10 ** to.borrowDecimals < to.minimumBorrowing) {
      return fail(`tour ${tours} borrow ${bUnits.toFixed(2)} ${to.borrowSymbol} below the vault minimum`);
    }
    stages.push({
      type: "switch-shift",
      ...move,
      withdrawUsd: wUsd,
      borrowUsd: bUsd,
      final,
      purpose: "switch",
    });
    stages.push({
      type: "switch-repay",
      key,
      vaultId: from.vaultId,
      positionId: from.positionId,
      inSymbol: to.borrowSymbol,
      outSymbol: from.debtSymbol,
      amountUsd: bUsd,
      final,
      purpose: "switch",
    });
    newColUsd += wUsd;
    newDebtUsd += bUsd;
    colLeft -= wUsd;
    if (final) {
      debtLeft = 0;
    } else {
      debtLeft -= bUsd; // swap rate ≈ 1 between stables
    }
  }
  // closeout: debt is 0 — move the remaining collateral over, no borrow
  if (colLeft > DUST) {
    stages.push({
      type: "switch-shift",
      ...move,
      withdrawUsd: colLeft,
      borrowUsd: 0,
      closeout: true,
      purpose: "switch",
    });
  }
  // sweep dust proceeds back to Kamino USDG
  if (!isUsdg(to.borrowSymbol)) {
    stages.push({
      type: "swap-mint",
      inMint: to.borrowMint,
      inSymbol: to.borrowSymbol,
      inDecimals: to.borrowDecimals,
      outMint: USD_STABLES.USDG.mint,
      outSymbol: "USDG",
      outDecimals: 6,
      amount: newDebtUsd,
      baselineRaw: baselines.newTokenRaw,
      purpose: "switch",
    });
  }
  if (!isUsdg(from.debtSymbol)) {
    stages.push({
      type: "swap-mint",
      inMint: from.debtMint,
      inSymbol: from.debtSymbol,
      inDecimals: from.debtDecimals,
      outMint: USD_STABLES.USDG.mint,
      outSymbol: "USDG",
      outDecimals: 6,
      amount: debtUsd,
      baselineRaw: baselines.oldTokenRaw,
      purpose: "switch",
    });
  }
  const kaminoStages = stages.filter(s => s.type === "kamino-deposit" || s.type === "kamino-withdraw").length;
  if (kaminoStages === 0) {
    stages.push({
      type: "kamino-deposit",
      amountUsdg: 0,
      baselineRaw: baselines.usdgRaw,
      purpose: "switch",
    });
  }
  const newLtv = newDebtUsd / Math.max(1e-9, newColUsd + colLeft);
  return { mode: "loop", stages, tours, debtUsd, colUsd, newLtv, seedNeededUsd, rebalanceApplied: false, error: null };
}

/** Volatile-pair slippage choices exposed in Settings (bps). */
export const SLIPPAGE_BPS_OPTIONS = [1, 5, 10, 30, 50] as const;

/** 1 bp for stablecoin-only pairs; for volatile pairs the requested bps when
 *  it is in the allow-list, else the 5 bp default. */
export const slippageBpsFor = (inMint: string, outMint: string, requested?: number): number => {
  if (STABLE_MINTS.has(inMint) && STABLE_MINTS.has(outMint)) return 1;
  return (SLIPPAGE_BPS_OPTIONS as readonly number[]).includes(requested ?? NaN) ? (requested as number) : 5;
};

const JUP_PROGRAM = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
const KLEND_PROGRAM = "KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD";

/** Translate a known RPC simulation failure into an actionable English message;
 *  returns null for unrecognised errors (raw output is kept as-is). */
export function explainSimFailure(err: unknown, logsTail: string[], slippageBps?: number): string | null {
  const errStr = typeof err === "string" ? err : JSON.stringify(err);
  const logs = logsTail.join("\n");
  // Jupiter aggregator: SlippageToleranceExceeded (Custom 6001 / 0x1771)
  if (
    (/"Custom"\s*:\s*6001\b/.test(errStr) || /custom program error: 0x1771/i.test(logs)) &&
    (errStr.includes(JUP_PROGRAM) || logs.includes(JUP_PROGRAM))
  ) {
    const pct = slippageBps != null ? `${slippageBps / 100}%` : "the allowed slippage";
    return `Swap price moved more than ${pct} while preparing it — nothing was sent, your funds are still in your wallet. Tap Resume to retry with a fresh quote.`;
  }
  // Kamino KLend: InsufficientLiquidity (Custom 6008 / 0x1778) — the reserve's
  // cash is fully borrowed out, withdrawals cannot execute until utilization
  // drops. Not transient-slippage: retrying immediately hits the same wall.
  if (
    (/"Custom"\s*:\s*6008\b/.test(errStr) || /custom program error: 0x1778/i.test(logs)) &&
    (errStr.includes(KLEND_PROGRAM) || logs.includes(KLEND_PROGRAM))
  ) {
    return "Kamino's pool is fully lent out right now — borrowers have taken all the available liquidity, so withdrawals cannot execute. Your deposit is safe and keeps earning yield; the high borrow rate pushes borrowers to repay, which is what frees liquidity. Try again later or with a smaller amount — nothing was sent.";
  }
  // SPL Token / Token-2022 insufficient funds; Jupiter InsufficientFunds (Custom 6024 / 0x1788)
  const jupInsufficient =
    (/"Custom"\s*:\s*6024\b/.test(errStr) || /custom program error: 0x1788/i.test(logs)) &&
    (errStr.includes(JUP_PROGRAM) || logs.includes(JUP_PROGRAM));
  if (
    jupInsufficient ||
    /insufficient funds/i.test(logs) ||
    (/"Custom"\s*:\s*1\b/.test(errStr) && /Tokenkeg|TokenzQdB/.test(logs))
  ) {
    return "Not enough balance in the wallet for this step — nothing was sent. Tap Resume to rebuild it with current balances.";
  }
  return null;
}
