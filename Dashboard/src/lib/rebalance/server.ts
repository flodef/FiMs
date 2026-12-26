import { DANGER_RATIO, LTV_TARGETS, usdStable, type SpendCard, WALLET } from "../config.js";
import { invalidateLastGood, kvRead, kvWriteDurable } from "../storage.js";
import { LEND_POSITIONS_KV_KEY, mergeLendPositions } from "./positions-cache.js";
import {
  buildEarnDepositTx,
  buildEarnWithdrawTx,
  buildKaminoTx,
  buildLendBorrowTx,
  buildLendCollateralTx,
  buildLendTx,
  buildLendTxFitted,
  buildSpendTransferTx,
  buildSwapTx,
  buildSwitchMoveTx,
  buildSwitchRepayTx,
  buildSwitchShiftTx,
  deserializeTx,
  fetchEarnEurc,
  fetchKaminoUsdg,
  fetchAllLendPositions,
  fetchLendVaultMeta,
  fetchLendVaultPositions,
  getPlan,
  getRestorePlan,
  getTopupPlan,
  jupQuote,
  type TopupSource,
  rpc,
  sendTxAndConfirm,
  simulateTx,
  sizeUsdgForToken,
  sizeUsdgForUsdt,
  statusTxAndConfirm,
  walletTokenBalance,
  walletTokenBalanceRaw,
  USDG_MINT,
  USDC_MINT,
  USDT_MINT,
  type TxOutcome,
} from "./live.js";
import {
  buildSwitchPlan,
  distributeRepayRaw,
  explainSimFailure,
  POSITION_CREATION_LAMPORTS,
  resolveTargetPositionId,
  STABLE_RATE_STATS,
  STABLE_RISK_META,
  RESTORE_MAX_USD,
  RESTORE_TOKENS,
  slippageBpsFor,
  switchCost,
  TOPUP_MAX_USDT,
  type LendOp,
  type SwitchCost,
  type PlanStage,
  type RebalancePlan,
  type RebalanceKey,
  type RestoreSource,
  type RestoreTarget,
} from "./plan.js";
import { buildCloseAccountsTx, buildRentRecoveryTx, cleanupScan } from "./cleanup.js";
import { recordCardTxsFromSig } from "../cards.js";

const CAP = 1.01;
const TOPUP_SWAP_CAP = 1.005;
const TOPUP_TRANSFER_CAP = 1.005;
const RESTORE_CAP = 1.005;
// deposits take the whole swap output (price moves between withdraw and swap) — 5% headroom, wallet-capped
const RESTORE_DEPOSIT_CAP = 1.05;

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function planAction(): Promise<RebalancePlan> {
  return getPlan();
}

export async function topupPlanAction(
  usdt: number,
  source: TopupSource = "kamino",
  slippageBps?: number,
  card?: SpendCard,
): Promise<RebalancePlan> {
  return getTopupPlan(usdt, source, slippageBps, card);
}

export async function restorePlanAction(
  target: RestoreTarget,
  source: RestoreSource,
  amount: number,
  direction: "buy" | "sell" = "buy",
  slippageBps?: number,
): Promise<RebalancePlan> {
  return getRestorePlan(target, source, amount, direction, slippageBps);
}

interface BuiltTx {
  tx: string;
  size: number;
  split?: boolean;
  quote?: unknown;
  simulation: { ok: boolean; err: unknown; logsTail: string[]; unitsConsumed: number | null };
}

async function simulateOrFail(tx: string, slippageBps?: number) {
  const s = await simulateTx(tx);
  if (!s.ok) {
    const raw = `simulation failed: ${JSON.stringify(s.err)}\n${s.logsTail.slice(-5).join("\n")}`;
    const nice = explainSimFailure(s.err, s.logsTail, slippageBps);
    // A recognised failure shows ONLY the actionable message — appending the
    // raw program-log dump after it buries the explanation under a wall of
    // red text on a phone screen. Unrecognised errors keep the raw output:
    // it is the only diagnostic available.
    throw new HttpError(422, nice ?? raw);
  }
  return s;
}

/**
 * Build one stage. The client-sent stage is validated against a FRESH plan by
 * type + per-position deltas — never by stage index, so mid-run re-plans can't
 * strand funds or repeat completed work.
 */
export async function buildAction(stage: PlanStage): Promise<BuiltTx | BuiltTx[] | { skip: true }> {
  if (stage.purpose === "switch" || stage.type.startsWith("switch-")) {
    return buildSwitchStage(stage);
  }
  if (stage.type === "close-accounts") {
    return buildCloseAccountsStage(stage);
  }
  if (stage.type === "rent-recovery") {
    return buildRentRecoveryStage(stage);
  }
  if (stage.type === "swap-mint") {
    return buildSwapMintStage(stage);
  }
  if (stage.type === "lend-repay") {
    return buildLendRepayStage(stage);
  }
  if (stage.type === "kamino-deposit" && stage.purpose === "cleanup") {
    return buildRestoreStage(stage);
  }
  if (
    stage.purpose === "topup" ||
    stage.purpose === "restore" ||
    stage.type === "spend-transfer" ||
    stage.type === "lend-collateral" ||
    stage.type === "lend-borrow" ||
    stage.type === "earn-deposit" ||
    stage.type === "swap-any"
  ) {
    return stage.purpose === "restore" ||
      stage.type === "lend-collateral" ||
      stage.type === "earn-deposit" ||
      stage.type === "swap-any"
      ? buildRestoreStage(stage)
      : buildTopupStage(stage);
  }
  const plan = await getPlan();
  const connection = rpc();
  const totalFreshRepay = plan.positions.reduce((s, p) => s + p.repayUsdt, 0);

  if (stage.type === "lend") {
    const firstPos = plan.positions.find(pp => stage.ops.some(o => o.key === pp.key));
    const debtMint = firstPos?.debtMint ?? USDT_MINT;
    const usdtBalRaw = await walletTokenBalanceRaw(connection, debtMint);
    // pass 1: borrows clamped to fresh borrowUsdt×1.01; repays kept as candidates
    let borrowInRaw = 0;
    const staged = stage.ops
      .map(op => {
        const pos = plan.positions.find(p => p.key === op.key);
        if (!pos || op.deltaUsdt === 0) return null;
        if (op.deltaUsdt > 0) {
          if (pos.borrowUsdt <= 0) return null; // borrow already done — skip
          const delta = Math.min(op.deltaUsdt, pos.borrowUsdt * CAP);
          borrowInRaw += Math.trunc(delta * 1e6); // exact raw the tx will request
          return { pos, delta };
        }
        if (pos.repayUsdt <= 0) return null; // position flipped — skip stale repay
        return { pos, delta: op.deltaUsdt };
      })
      .filter((s): s is { pos: RebalancePlan["positions"][number]; delta: number } => s !== null);

    // pass 2: distribute available USDT (wallet + same-tx borrows) proportionally
    // in exact raw units — sum equals the balance whenever caps allow it, so the
    // fitted builder can drive the post-tx ATA balance to 0 (no dust)
    const availableRaw = usdtBalRaw + borrowInRaw;
    const repayIdx = staged.map((s, i) => (s.delta < 0 ? i : -1)).filter(i => i >= 0);
    const wantsRaw = distributeRepayRaw(
      availableRaw,
      repayIdx.map(i => {
        const s = staged[i];
        const capUsdt = Math.max(s.pos.repayUsdt, Math.abs(s.delta)) * 1.001;
        return {
          plannedRaw: Math.max(1, Math.round(Math.abs(s.delta) * 1e6)),
          capRaw: Math.min(Math.round(s.pos.debt * 1e6), Math.floor(capUsdt * 1e6)),
        };
      }),
    );

    const ops: (LendOp & { deltaRawUsdt: number })[] = [];
    let wi = 0;
    for (const s of staged) {
      if (s.delta >= 0) {
        const deltaRawUsdt = Math.trunc(s.delta * 1e6);
        if (deltaRawUsdt === 0) continue;
        ops.push({
          key: s.pos.key,
          vaultId: s.pos.vaultId,
          positionId: s.pos.positionId,
          deltaUsdt: s.delta,
          deltaRawUsdt,
        });
      } else {
        const raw = wantsRaw[wi++];
        if (raw === 0) continue;
        ops.push({
          key: s.pos.key,
          vaultId: s.pos.vaultId,
          positionId: s.pos.positionId,
          deltaUsdt: -raw / 1e6,
          deltaRawUsdt: -raw,
        });
      }
    }
    if (ops.length === 0) throw new HttpError(422, "nothing to do — positions already at target");

    let results: Awaited<ReturnType<typeof buildLendTxFitted>>;
    try {
      results = await buildLendTxFitted(
        ops.map(o => ({
          vaultId: o.vaultId,
          positionId: o.positionId,
          deltaUsdt: o.deltaUsdt,
          deltaRawUsdt: o.deltaRawUsdt,
        })),
        availableRaw,
        debtMint,
      );
    } catch (e: any) {
      throw new HttpError(422, String(e?.message ?? e));
    }
    const out: BuiltTx[] = [];
    for (const r of results) {
      const simulation = await simulateOrFail(r.txB64);
      out.push({ tx: r.txB64, size: r.size, split: r.split, simulation });
    }
    return out.length === 1 ? out[0] : out;
  }

  if (stage.type === "kamino-withdraw") {
    // prices move between plan and build: clamp to the fresh need instead of rejecting
    const usdtOut = Math.min(stage.usdtOut, totalFreshRepay);
    if (usdtOut < 1) throw new HttpError(422, "nothing to withdraw — positions already at target");
    const kamino = await fetchKaminoUsdg();
    if (!kamino.reserve) throw new HttpError(422, "no Kamino USDG deposit found");
    // size USDG needed via an ExactIn probe (Jupiter has no ExactOut routes for USDG pairs)
    const sized = await sizeUsdgForToken(stage.outMint ?? USDT_MINT, usdtOut);
    const withdrawUnits = sized.usdg;
    const kaminoRaw = kamino.amount * 1e6;
    if (withdrawUnits * 1e6 > kaminoRaw) {
      throw new HttpError(
        422,
        `Kamino USDG insufficient: need ~${withdrawUnits.toFixed(2)}, have ${kamino.amount.toFixed(2)}`,
      );
    }
    const built = await buildKaminoTx("withdraw", withdrawUnits, kamino.reserve);
    const simulation = await simulateOrFail(built.txB64);
    return {
      tx: built.txB64,
      size: built.size,
      quote: { usdgIn: withdrawUnits, usdtOut, rate: sized.rate },
      simulation,
    };
  }

  if (stage.type === "swap") {
    const usdtBal = await walletTokenBalance(connection, USDT_MINT);
    const usdgBal = await walletTokenBalance(connection, USDG_MINT);
    let inputMint: string;
    let outputMint: string;
    let amountRaw: number;
    if (stage.pair === "usdg-usdt") {
      // repay path: withdrawn USDG ≈ plan + ~0.5% (rate + buffer) — swap ALL of it
      inputMint = USDG_MINT;
      outputMint = USDT_MINT;
      amountRaw = Math.min(Math.round(stage.amount * 1.005 * 1e6), Math.floor(usdgBal * 1e6));
    } else {
      // margin path: positions already moved — no plan cap, just don't overspend wallet
      inputMint = USDT_MINT;
      outputMint = USDG_MINT;
      amountRaw = Math.min(Math.round(stage.amount * 1.001 * 1e6), Math.floor(usdtBal * 1e6));
    }
    if (amountRaw <= 0) throw new HttpError(422, "wallet balance too low for swap");
    const bps = slippageBpsFor(inputMint, outputMint);
    const built = await buildSwapTx(inputMint, outputMint, amountRaw, "ExactIn", bps);
    const simulation = await simulateOrFail(built.txB64, bps);
    return {
      tx: built.txB64,
      size: built.size,
      quote: { inAmount: built.quote.inAmount / 1e6, outAmount: built.quote.outAmount / 1e6 },
      simulation,
    };
  }

  if (stage.type === "kamino-deposit") {
    const usdgBal = await walletTokenBalance(connection, USDG_MINT);
    const amount = Math.min(stage.amountUsdg * 1.001, usdgBal);
    if (amount <= 0) throw new HttpError(422, "wallet USDG balance is 0");
    const kamino = await fetchKaminoUsdg();
    if (!kamino.reserve) throw new HttpError(422, "no Kamino USDG reserve found");
    const built = await buildKaminoTx("deposit", amount, kamino.reserve);
    const simulation = await simulateOrFail(built.txB64);
    return { tx: built.txB64, size: built.size, simulation };
  }

  throw new HttpError(422, "unsupported stage");
}

/**
 * Top-up stages (purpose "topup" / spend-transfer): same builders as rebalance but
 * validated against the client-sent amounts + hard 10k cap — no lend-position plan.
 */
async function buildTopupStage(stage: PlanStage): Promise<BuiltTx> {
  const connection = rpc();

  if (stage.type === "kamino-withdraw") {
    const usdtOut = Math.min(stage.usdtOut, TOPUP_MAX_USDT);
    if (usdtOut < 1) throw new HttpError(422, "top-up amount must be ≥ 1 USDT");
    const kamino = await fetchKaminoUsdg();
    if (!kamino.reserve) throw new HttpError(422, "no Kamino USDG deposit found");
    const sized = await sizeUsdgForUsdt(usdtOut);
    const withdrawUnits = sized.usdg;
    if (withdrawUnits * 1e6 > kamino.amount * 1e6) {
      throw new HttpError(
        422,
        `Kamino USDG insufficient: need ~${withdrawUnits.toFixed(2)}, have ${kamino.amount.toFixed(2)}`,
      );
    }
    const built = await buildKaminoTx("withdraw", withdrawUnits, kamino.reserve);
    const simulation = await simulateOrFail(built.txB64);
    return {
      tx: built.txB64,
      size: built.size,
      quote: { usdgIn: withdrawUnits, usdtOut, rate: sized.rate },
      simulation,
    };
  }

  if (stage.type === "swap" && stage.pair === "usdg-usdt") {
    const usdgBal = await walletTokenBalance(connection, USDG_MINT);
    const amountRaw = Math.min(Math.round(stage.amount * TOPUP_SWAP_CAP * 1e6), Math.floor(usdgBal * 1e6));
    if (amountRaw <= 0) throw new HttpError(422, "wallet USDG balance too low for swap");
    const bps = slippageBpsFor(USDG_MINT, USDT_MINT);
    const built = await buildSwapTx(USDG_MINT, USDT_MINT, amountRaw, "ExactIn", bps);
    const simulation = await simulateOrFail(built.txB64, bps);
    return {
      tx: built.txB64,
      size: built.size,
      quote: { inAmount: built.quote.inAmount / 1e6, outAmount: built.quote.outAmount / 1e6 },
      simulation,
    };
  }

  if (stage.type === "lend-borrow") {
    const amount = stage.amount;
    if (!(amount > 0)) throw new HttpError(422, "borrow amount must be > 0");
    const vaults = await fetchLendVaultPositions();
    const v = vaults.find(x => x.key === stage.key);
    if (!v || v.vaultId !== stage.vaultId || v.positionId !== stage.positionId) {
      throw new HttpError(422, `${stage.key} lend position not found`);
    }
    // the vault's real debt token wins over the client-sent stage metadata
    if (v.debtSymbol !== stage.debtSymbol || v.debtMint !== stage.debtMint) {
      throw new HttpError(422, `the ${stage.key} position borrows ${v.debtSymbol}, not ${stage.debtSymbol} — re-plan`);
    }
    // a borrow top-up never exceeds the card cap in USD value
    if (amount * v.debtPriceUsd > TOPUP_MAX_USDT * TOPUP_TRANSFER_CAP) {
      throw new HttpError(422, `borrow exceeds the ${TOPUP_MAX_USDT} USD top-up limit`);
    }
    // re-check the post-borrow LTV against fresh position data — borrowing
    // raises LTV, so the operate ceiling guard mirrors the withdraw side
    const debtAfter = v.debt + amount;
    const ltvAfter =
      v.collateralUsd > 0 && v.debtPriceUsd > 0 ? (debtAfter * v.debtPriceUsd) / v.collateralUsd : Infinity;
    const cap =
      v.collateralFactor != null && v.collateralFactor > 0
        ? v.collateralFactor * 0.995
        : v.liqThreshold > 0
          ? DANGER_RATIO * v.liqThreshold
          : Infinity;
    if (!(ltvAfter < cap)) {
      throw new HttpError(
        422,
        `Borrowing ${amount.toFixed(2)} ${v.debtSymbol} would push ${stage.key} LTV to ${(ltvAfter * 100).toFixed(1)}% — too close to liquidation`,
      );
    }
    const built = await buildLendBorrowTx({
      vaultId: v.vaultId,
      positionId: v.positionId,
      debtRaw: Math.round(amount * 10 ** v.debtDecimals),
      debtMint: v.debtMint,
    });
    const simulation = await simulateOrFail(built.txB64);
    return { tx: built.txB64, size: built.size, quote: { amount, symbol: v.debtSymbol }, simulation };
  }

  if (stage.type === "spend-transfer") {
    const mint = stage.token === "USDC" ? USDC_MINT : USDT_MINT;
    const symbol = stage.token === "USDC" ? "USDC" : "USDT";
    const bal = await walletTokenBalance(connection, mint);
    const amount = Math.min(Math.min(stage.usdt, TOPUP_MAX_USDT) * TOPUP_TRANSFER_CAP, bal);
    if (amount <= 0) throw new HttpError(422, `wallet ${symbol} balance too low for transfer`);
    const built = await buildSpendTransferTx(amount, stage.card === "nexo" ? "nexo" : "jupiter", mint);
    const simulation = await simulateOrFail(built.txB64);
    return { tx: built.txB64, size: built.size, quote: { amount, symbol }, simulation };
  }

  throw new HttpError(422, "unsupported top-up stage");
}

/**
 * Restore stages (purpose "restore"): amounts re-clamped against fresh balances /
 * positions at build time; the JLP collateral-withdraw danger guard is re-checked
 * with fresh vault data. Kamino USDG is capped at 20k USD per restore.
 */
async function buildRestoreStage(stage: PlanStage): Promise<BuiltTx> {
  const connection = rpc();

  if (stage.type === "kamino-withdraw") {
    const usdg = Math.min(stage.usdgOut ?? stage.amountUsdg, RESTORE_MAX_USD);
    if (!(usdg > 0)) throw new HttpError(422, "restore amount must be > 0");
    const kamino = await fetchKaminoUsdg();
    if (!kamino.reserve) throw new HttpError(422, "no Kamino USDG deposit found");
    const units = Math.min(usdg, kamino.amount);
    if (units <= 0) throw new HttpError(422, "Kamino USDG balance is 0");
    const built = await buildKaminoTx("withdraw", units, kamino.reserve);
    const simulation = await simulateOrFail(built.txB64);
    return { tx: built.txB64, size: built.size, quote: { usdgIn: units }, simulation };
  }

  if (stage.type === "swap-any") {
    const tin = RESTORE_TOKENS[stage.inToken];
    const tout = RESTORE_TOKENS[stage.outToken];
    const balRaw = await walletTokenBalanceRaw(connection, tin.mint);
    const amountRaw = Math.min(Math.round(stage.amount * RESTORE_CAP * 10 ** tin.decimals), balRaw);
    if (amountRaw <= 0) throw new HttpError(422, `wallet ${tin.symbol} balance too low for swap`);
    const bps = slippageBpsFor(tin.mint, tout.mint, stage.slippageBps);
    const built = await buildSwapTx(tin.mint, tout.mint, amountRaw, "ExactIn", bps);
    const simulation = await simulateOrFail(built.txB64, bps);
    return {
      tx: built.txB64,
      size: built.size,
      quote: {
        inAmount: built.quote.inAmount / 10 ** tin.decimals,
        outAmount: built.quote.outAmount / 10 ** tout.decimals,
      },
      simulation,
    };
  }

  if (stage.type === "lend-collateral") {
    const vaults = await fetchLendVaultPositions();
    const v = vaults.find(x => x.key === stage.key);
    if (!v || v.vaultId !== stage.vaultId || v.positionId !== stage.positionId) {
      throw new HttpError(422, `${stage.key} lend position not found`);
    }
    const dec = v.supplyDecimals;
    if (stage.amount < 0) {
      // withdraw — exact planned amount, clamped to what the position holds
      const wRaw = Math.min(Math.round(Math.abs(stage.amount) * 10 ** dec), v.supplyRaw);
      if (wRaw <= 0) throw new HttpError(422, "nothing to withdraw");
      if ((wRaw / 10 ** dec) * v.supplyPriceUsd > RESTORE_MAX_USD * RESTORE_CAP) {
        throw new HttpError(422, `restore exceeds the ${RESTORE_MAX_USD} USD limit`);
      }
      const afterUsd = v.collateralUsd - (wRaw / 10 ** dec) * v.supplyPriceUsd;
      const ltvAfter = afterUsd > 0 ? (v.debt * v.debtPriceUsd) / afterUsd : Infinity;
      const cap =
        v.collateralFactor != null && v.collateralFactor > 0
          ? v.collateralFactor * 0.995
          : v.liqThreshold > 0
            ? DANGER_RATIO * v.liqThreshold
            : Infinity;
      if (!(afterUsd > 0) || ltvAfter >= cap) {
        throw new HttpError(
          422,
          `Withdrawing ${stage.key} collateral would push LTV to ${(ltvAfter * 100).toFixed(1)}% — too close to liquidation`,
        );
      }
      const built = await buildLendCollateralTx({ vaultId: v.vaultId, positionId: v.positionId, colRaw: -wRaw });
      const simulation = await simulateOrFail(built.txB64);
      return { tx: built.txB64, size: built.size, quote: { colRaw: -wRaw }, simulation };
    }
    // deposit — planned amount +0.5%, capped by the wallet balance of that mint
    const mint = RESTORE_TOKENS[stage.key === "JLP" ? "jlp" : "jupsol"].mint;
    const balRaw = await walletTokenBalanceRaw(connection, mint);
    const dRaw = Math.min(Math.round(stage.amount * RESTORE_DEPOSIT_CAP * 10 ** dec), balRaw);
    if (dRaw <= 0) throw new HttpError(422, `wallet ${stage.key} balance too low for deposit`);
    const built = await buildLendCollateralTx({ vaultId: v.vaultId, positionId: v.positionId, colRaw: dRaw });
    const simulation = await simulateOrFail(built.txB64);
    return { tx: built.txB64, size: built.size, quote: { colRaw: dRaw }, simulation };
  }

  if (stage.type === "earn-withdraw") {
    const earnBal = await fetchEarnEurc();
    const amountRaw = Math.round(stage.amount * 10 ** RESTORE_TOKENS.eurc.decimals);
    if (amountRaw <= 0 || amountRaw > Math.floor(earnBal * 10 ** RESTORE_TOKENS.eurc.decimals)) {
      throw new HttpError(422, "Jupiter Earn EURC balance too low for withdraw");
    }
    const built = await buildEarnWithdrawTx(amountRaw);
    const simulation = await simulateOrFail(built.txB64);
    return {
      tx: built.txB64,
      size: built.size,
      quote: { eurc: amountRaw / 10 ** RESTORE_TOKENS.eurc.decimals },
      simulation,
    };
  }

  if (stage.type === "earn-deposit") {
    const balRaw = await walletTokenBalanceRaw(connection, RESTORE_TOKENS.eurc.mint);
    const amountRaw = Math.min(
      Math.round(stage.amount * RESTORE_DEPOSIT_CAP * 10 ** RESTORE_TOKENS.eurc.decimals),
      balRaw,
    );
    if (amountRaw <= 0) throw new HttpError(422, "wallet EURC balance too low for Earn deposit");
    const built = await buildEarnDepositTx(amountRaw);
    const simulation = await simulateOrFail(built.txB64);
    return {
      tx: built.txB64,
      size: built.size,
      quote: { eurc: amountRaw / 10 ** RESTORE_TOKENS.eurc.decimals },
      simulation,
    };
  }

  if (stage.type === "kamino-deposit") {
    const usdgBal = await walletTokenBalance(connection, USDG_MINT);
    const amount = Math.min(stage.amountUsdg * RESTORE_DEPOSIT_CAP, usdgBal);
    if (amount <= 0) throw new HttpError(422, "wallet USDG balance too low for Kamino deposit");
    const kamino = await fetchKaminoUsdg();
    if (!kamino.reserve) throw new HttpError(422, "no Kamino USDG reserve found");
    const built = await buildKaminoTx("deposit", amount, kamino.reserve);
    const simulation = await simulateOrFail(built.txB64);
    return { tx: built.txB64, size: built.size, simulation };
  }

  throw new HttpError(422, "unsupported restore stage");
}

// ---------------------------------------------------------------------------
// Counterparty switch
// ---------------------------------------------------------------------------

const USDG_DEC = 6;

/** Generic mint swap for rebalance debt-token legs (non-switch): ExactIn of the
 *  planned amount capped by the fresh wallet balance — same semantics as the
 *  legacy USDT swap stages. */
export async function cleanupScanAction() {
  return cleanupScan();
}

/** Direct debt repayment with the wallet's debt-token balance — no swap leg.
 *  Cleanup consolidation path: USDGO dust repays the position the user picked.
 *  The build re-validates everything live: position identity, debt-token match,
 *  and the repay amount is the fresh wallet balance capped by plan +5% and the
 *  position debt +1% (interest accrual headroom). */
async function buildLendRepayStage(stage: PlanStage): Promise<BuiltTx | BuiltTx[] | { skip: true }> {
  if (stage.type !== "lend-repay") throw new HttpError(422, "unsupported stage");
  const connection = rpc();
  const vaults = await fetchLendVaultPositions();
  const v = vaults.find(x => x.key === stage.key);
  if (!v || v.vaultId !== stage.vaultId || v.positionId !== stage.positionId) {
    throw new HttpError(422, `${stage.key} lend position not found`);
  }
  // the live debt token must match the plan's — repaying with the wrong
  // stable is impossible, and a stale position (post-switch) must fail loudly
  if (v.debtMint !== stage.debtMint) {
    throw new HttpError(422, `position debt is ${v.debtSymbol}, not ${stage.debtSymbol}`);
  }
  if (!(v.debt > 0)) return { skip: true }; // debt already gone
  const balRaw = await walletTokenBalanceRaw(connection, stage.debtMint);
  const capRaw = Math.round(stage.amount * RESTORE_DEPOSIT_CAP * 10 ** stage.debtDecimals);
  const debtCapRaw = Math.round(v.debt * 1.01 * 10 ** stage.debtDecimals);
  const repayRaw = Math.min(balRaw, capRaw, debtCapRaw);
  if (repayRaw <= 0) throw new HttpError(422, `wallet ${stage.debtSymbol} balance too low for repay`);
  const results = await buildLendTx([
    { vaultId: v.vaultId, positionId: v.positionId, deltaUsdt: 0, deltaRawUsdt: -repayRaw },
  ]);
  const out: BuiltTx[] = [];
  for (const r of results) {
    const simulation = await simulateOrFail(r.txB64);
    out.push({ tx: r.txB64, size: r.size, split: r.split, simulation });
  }
  return out.length === 1 ? out[0] : out;
}

async function buildCloseAccountsStage(stage: PlanStage): Promise<BuiltTx> {
  if (stage.type !== "close-accounts") throw new HttpError(422, "unsupported stage");
  const built = await buildCloseAccountsTx(stage.items);
  const simulation = await simulateOrFail(built.txB64);
  return {
    tx: built.txB64,
    size: built.size,
    simulation,
  };
}

async function buildRentRecoveryStage(stage: PlanStage): Promise<BuiltTx> {
  if (stage.type !== "rent-recovery") throw new HttpError(422, "unsupported stage");
  const built = await buildRentRecoveryTx(stage.items);
  const simulation = await simulateOrFail(built.txB64);
  return {
    tx: built.txB64,
    size: built.size,
    simulation,
  };
}

async function buildSwapMintStage(stage: PlanStage): Promise<BuiltTx> {
  if (stage.type !== "swap-mint") throw new HttpError(422, "unsupported stage");
  const connection = rpc();
  const inBalRaw = await walletTokenBalanceRaw(connection, stage.inMint);
  const cap = stage.amount * (stage.inSymbol.toUpperCase() === "USDG" ? 1.005 : 1.001);
  const amountRaw = Math.min(Math.round(cap * 10 ** stage.inDecimals), inBalRaw);
  if (amountRaw <= 0) throw new HttpError(422, `wallet ${stage.inSymbol} balance too low for swap`);
  const bps = slippageBpsFor(stage.inMint, stage.outMint, stage.slippageBps);
  const built = await buildSwapTx(stage.inMint, stage.outMint, amountRaw, "ExactIn", bps);
  const simulation = await simulateOrFail(built.txB64, bps);
  return {
    tx: built.txB64,
    size: built.size,
    quote: {
      inAmount: built.quote.inAmount / 10 ** stage.inDecimals,
      outAmount: built.quote.outAmount / 10 ** stage.outDecimals,
    },
    simulation,
  };
}

export interface SwitchOption {
  vaultId: number;
  borrowSymbol: string;
  borrowMint: string;
  borrowRateBps: number;
  collateralFactor: number;
  borrowable: number;
  minimumBorrowing: number;
  existingPositionId: number;
  /** historical rate volatility — DefiLlama supply-apy snapshot (plan.ts) */
  rateStats?: { min: number; max: number; mean: number; since?: string };
  /** structured risk metadata — inception / delegate / notes */
  riskMeta?: { inception?: string; delegate?: boolean; note?: string };
  /** one-time cost of switching the current debt onto this vault — null until measured */
  cost?: SwitchCost | null;
}

export interface SwitchOptions {
  key: RebalanceKey;
  current: {
    vaultId: number;
    positionId: number;
    borrowSymbol: string;
    borrowRateBps: number;
    debtUsd: number;
    ltv: number;
    collateralUsd: number;
  } | null;
  options: SwitchOption[];
  error: string | null;
}

const WSOL_MINT = "So11111111111111111111111111111111111111112";
const COST_CACHE_MS = 5 * 60_000;
const CONVERSION_PROBE_USD = 25_000;

/** Short-lived cache for conversion-cost ratios / SOL price — the two parallel
 *  switch-options calls (JLP + JupSOL) share the same pairs, halving the quote burst. */
const costCache = new Map<string, { at: number; value: number | null }>();
const cached = <T extends number | null>(key: string): { hit: boolean; value: T | null } => {
  const hit = costCache.get(key);
  if (hit && Date.now() - hit.at < COST_CACHE_MS) return { hit: true, value: hit.value as T | null };
  return { hit: false, value: null };
};
const storeCache = (key: string, value: number | null) => costCache.set(key, { at: Date.now(), value });

/** Stable→stable conversion-cost ratio measured with a live ExactIn probe quote at a
 *  fixed reference size: (in − out) / in. Linear scaling in size is an approximation —
 *  measured impact stays flat across the sizes these positions carry (10k–50k). Negative
 *  ratio = the route nets more out than in (favorable arbitrage direction). */
async function conversionCostRatio(inMint: string, outMint: string): Promise<number | null> {
  if (inMint === outMint) return 0;
  const key = `conv:${inMint}:${outMint}`;
  const hit = cached<number>(key);
  if (hit.hit) return hit.value;
  let ratio: number | null;
  try {
    const probe = Math.round(CONVERSION_PROBE_USD * 1e6);
    const q = await jupQuote(inMint, outMint, probe, "ExactIn", 1);
    ratio = (q.inAmount - q.outAmount) / q.inAmount;
  } catch (e) {
    // Failures are NOT cached — a transient Jupiter error must not poison 5 minutes of responses.
    console.warn(
      `conversion quote ${inMint.slice(0, 8)}→${outMint.slice(0, 8)} failed:`,
      e instanceof Error ? e.message : e,
    );
    ratio = null;
  }
  if (ratio != null) storeCache(key, ratio);
  return ratio;
}

/** Live SOL price in USD via a 1-SOL WSOL→USDC probe quote. */
async function solPriceUsd(): Promise<number | null> {
  const key = "solpx";
  const hit = cached<number>(key);
  if (hit.hit) return hit.value;
  let px: number | null;
  try {
    const q = await jupQuote(WSOL_MINT, USDC_MINT, 1e9, "ExactIn", 1);
    px = q.outAmount / 1e6;
  } catch (e) {
    console.warn("sol price quote failed:", e instanceof Error ? e.message : e);
    px = null;
  }
  if (px != null) storeCache(key, px);
  return px;
}

/** Vaults the position of `key` could switch to — same collateral, allowlisted stable. */
export async function switchOptionsAction(key: RebalanceKey): Promise<SwitchOptions> {
  const [vaults, positions, allPos, posCached] = await Promise.all([
    fetchLendVaultMeta(),
    fetchLendVaultPositions().catch(() => []),
    fetchAllLendPositions().catch(() => []),
    kvRead(LEND_POSITIONS_KV_KEY).catch(() => null),
  ]);
  const { merged: knownPositions, discovered } = mergeLendPositions(
    (posCached ?? {}) as Record<string, number>,
    allPos,
  );
  if (discovered) void kvWriteDurable(LEND_POSITIONS_KV_KEY, knownPositions).catch(() => {});
  const mine = positions.filter(p => p.key === key && p.debt > 0);
  mine.sort((a, b) => b.debt - a.debt);
  const cur = mine[0] ?? null;
  const curMeta = cur ? vaults.find(v => v.id === cur.vaultId) : undefined;
  const options: SwitchOption[] = vaults
    .filter(v => v.supplyToken.symbol === key && usdStable(v.borrowToken.symbol) != null)
    .map(v => {
      const existing = knownPositions[String(v.id)];
      const stable = usdStable(v.borrowToken.symbol)!;
      return {
        vaultId: v.id,
        borrowSymbol: stable.symbol,
        borrowMint: v.borrowToken.address || stable.mint,
        borrowRateBps: v.borrowRate,
        collateralFactor: v.collateralFactor / 1000,
        borrowable: v.borrowable,
        minimumBorrowing: v.minimumBorrowing,
        existingPositionId: existing ?? 0,
        rateStats: STABLE_RATE_STATS[stable.symbol],
        riskMeta: STABLE_RISK_META[stable.symbol],
      };
    })
    .sort((a, b) => a.borrowRateBps - b.borrowRateBps);
  const current = cur
    ? {
        vaultId: cur.vaultId,
        positionId: cur.positionId,
        borrowSymbol: cur.debtSymbol,
        borrowRateBps: curMeta?.borrowRate ?? 0,
        debtUsd: cur.debt * cur.debtPriceUsd,
        ltv: cur.collateralUsd > 0 ? (cur.debt * cur.debtPriceUsd) / cur.collateralUsd : 0,
        collateralUsd: cur.collateralUsd,
      }
    : null;
  // One-time switch cost per option: stable→stable conversion of the whole debt
  // (the borrowed target stable must be converted back into the old one to repay)
  // + the fixed position-creation rent when no position exists on the target yet.
  if (current) {
    const curMint = usdStable(current.borrowSymbol)?.mint;
    const solPx = await solPriceUsd();
    const creationSol = POSITION_CREATION_LAMPORTS / 1e9;
    await Promise.all(
      options.map(async o => {
        if (o.vaultId === current.vaultId || !curMint) {
          o.cost = null;
          return;
        }
        const ratio = await conversionCostRatio(o.borrowMint, curMint);
        const conversionUsd = ratio != null ? current.debtUsd * ratio : null;
        o.cost = switchCost(conversionUsd, o.existingPositionId ? 0 : creationSol, solPx);
      }),
    );
  }
  return {
    key,
    current,
    options,
    error: cur ? null : `no ${key} borrow position found`,
  };
}

export interface SwitchPlanResponse {
  mode: "seed" | "loop";
  stages: PlanStage[];
  tours: number;
  positions: RebalancePlan["positions"];
  kaminoUsdg: number;
  debtUsd: number;
  colUsd: number;
  newLtv: number;
  seedNeededUsd: number;
  targetLtv: number | null;
  rebalanceApplied: boolean;
  error: string | null;
}

/** Fresh planner input → pure buildSwitchPlan. Amounts are re-derived at every
 *  stage build; the plan is display + structure only. */
export async function switchPlanAction(
  key: RebalanceKey,
  toVaultId: number,
  rebalance = true,
): Promise<SwitchPlanResponse> {
  const [vaults, positions, allPos, kamino] = await Promise.all([
    fetchLendVaultMeta(),
    fetchLendVaultPositions(),
    fetchAllLendPositions(),
    fetchKaminoUsdg(),
  ]);
  const mine = positions.filter(pp => pp.key === key && pp.debt > 0);
  mine.sort((a, b) => b.debt - a.debt);
  const fromPos = mine[0];
  if (!fromPos) throw new HttpError(422, `no ${key} borrow position found`);
  const fromMeta = vaults.find(v => v.id === fromPos.vaultId);
  const toMeta = vaults.find(v => v.id === toVaultId);
  if (!fromMeta || !toMeta) throw new HttpError(422, "unknown vault");
  if (toMeta.supplyToken.symbol !== fromMeta.supplyToken.symbol) {
    throw new HttpError(422, "target vault holds a different collateral");
  }
  const toStable = usdStable(toMeta.borrowToken.symbol);
  if (!toStable) throw new HttpError(422, "target vault borrow token is not an allowed USD stable");
  const existing = allPos.find(pp => pp.vaultId === toVaultId);
  const connection = rpc();
  const [oldTokenRaw, newTokenRaw, usdgRaw] = await Promise.all([
    walletTokenBalanceRaw(connection, fromPos.debtMint),
    walletTokenBalanceRaw(connection, toMeta.borrowToken.address || toStable.mint),
    walletTokenBalanceRaw(connection, USDG_MINT),
  ]);
  const result = buildSwitchPlan({
    key,
    from: {
      vaultId: fromPos.vaultId,
      positionId: fromPos.positionId,
      debtRaw: Math.round(fromPos.debt * 10 ** fromPos.debtDecimals),
      debtMint: fromPos.debtMint,
      debtSymbol: fromPos.debtSymbol,
      debtDecimals: fromPos.debtDecimals,
      debtPriceUsd: fromPos.debtPriceUsd,
      colRaw: Math.round(fromPos.supplyRaw),
      colDecimals: fromPos.supplyDecimals,
      colPriceUsd: fromPos.supplyPriceUsd,
      collateralFactor: fromMeta.collateralFactor / 1000,
    },
    to: {
      vaultId: toVaultId,
      positionId: existing?.positionId ?? 0,
      borrowMint: toMeta.borrowToken.address || toStable.mint,
      borrowSymbol: toStable.symbol,
      borrowDecimals: toMeta.borrowToken.decimals,
      borrowPriceUsd: toMeta.borrowToken.price || 1,
      collateralFactor: toMeta.collateralFactor / 1000,
      borrowable: toMeta.borrowable,
      minimumBorrowing: toMeta.minimumBorrowing,
      existingColRaw: existing?.supplyRaw ?? 0,
      existingDebtRaw: existing?.borrowRaw ?? 0,
    },
    kaminoUsdg: kamino.amount,
    baselines: { oldTokenRaw, newTokenRaw, usdgRaw },
    // the target is server-owned config — never trust a client-sent value
    rebalanceTarget: rebalance ? (LTV_TARGETS[key] ?? undefined) : undefined,
  });
  return {
    mode: result.mode,
    stages: result.stages,
    tours: result.tours,
    positions: [],
    kaminoUsdg: kamino.amount,
    debtUsd: result.debtUsd,
    colUsd: result.colUsd,
    newLtv: result.newLtv,
    seedNeededUsd: result.seedNeededUsd,
    targetLtv: LTV_TARGETS[key] ?? null,
    rebalanceApplied: result.rebalanceApplied,
    error: result.error,
  };
}

/** Fresh on-chain state for one vault position + its meta — the validation base
 *  of every switch stage (client amounts are never trusted). */
async function freshSwitchState(vaultId: number, positionId: number) {
  const [allPos, vaults] = await Promise.all([fetchAllLendPositions(), fetchLendVaultMeta()]);
  const pos = allPos.find(pp => pp.vaultId === vaultId && pp.positionId === positionId) ?? null;
  const meta = vaults.find(v => v.id === vaultId) ?? null;
  return { pos, meta };
}

async function buildSwitchStage(stage: PlanStage): Promise<BuiltTx | BuiltTx[] | { skip: true }> {
  const connection = rpc();

  // ---- seed withdraw: sized against the FRESH debt of the position being switched ----
  if (stage.type === "kamino-withdraw") {
    const outMint = stage.outMint ?? USDT_MINT;
    const outDec = stage.outDecimals ?? 6;
    let needUnits = stage.usdtOut;
    if (stage.fromVaultId != null && stage.fromPositionId != null) {
      const { pos, meta } = await freshSwitchState(stage.fromVaultId, stage.fromPositionId);
      if (!pos || !meta) throw new HttpError(422, "switch source position not found");
      if (!(pos.borrowRaw > 0)) return { skip: true }; // debt already moved
      const freshDebtUnits = pos.borrowRaw / 10 ** meta.borrowToken.decimals;
      needUnits = freshDebtUnits * 1.003;
      // sanity: never stray far from the client-planned amount
      if (needUnits > stage.usdtOut * 1.2) needUnits = stage.usdtOut * 1.2;
    }
    const kamino = await fetchKaminoUsdg();
    if (!kamino.reserve) throw new HttpError(422, "no Kamino USDG deposit found");
    const sized = await sizeUsdgForToken(outMint, needUnits);
    if (sized.usdg * 1e6 > kamino.amount * 1e6) {
      throw new HttpError(
        422,
        `Kamino USDG insufficient: need ~${sized.usdg.toFixed(2)}, have ${kamino.amount.toFixed(2)}`,
      );
    }
    const built = await buildKaminoTx("withdraw", sized.usdg, kamino.reserve);
    const simulation = await simulateOrFail(built.txB64);
    return {
      tx: built.txB64,
      size: built.size,
      quote: { usdgIn: sized.usdg, out: needUnits, outDecimals: outDec, rate: sized.rate },
      simulation,
    };
  }

  // ---- generic swaps: exact (seed leg) or baseline-delta (sweeps) ----
  if (stage.type === "swap-mint") {
    const balRaw = await walletTokenBalanceRaw(connection, stage.inMint);
    let amountRaw: number;
    if (stage.baselineRaw != null) {
      amountRaw = balRaw - stage.baselineRaw;
      if (amountRaw < 1) return { skip: true }; // nothing to sweep
    } else {
      amountRaw = Math.min(Math.round(stage.amount * 1.005 * 10 ** stage.inDecimals), balRaw);
    }
    amountRaw = Math.min(amountRaw, balRaw);
    if (amountRaw <= 0) return { skip: true };
    const bps = slippageBpsFor(stage.inMint, stage.outMint, stage.slippageBps);
    const built = await buildSwapTx(stage.inMint, stage.outMint, amountRaw, "ExactIn", bps);
    const simulation = await simulateOrFail(built.txB64, bps);
    return {
      tx: built.txB64,
      size: built.size,
      quote: {
        inAmount: built.quote.inAmount / 10 ** stage.inDecimals,
        outAmount: built.quote.outAmount / 10 ** stage.outDecimals,
      },
      simulation,
    };
  }

  // ---- seed return: deposit the USDG delta back to Kamino ----
  if (stage.type === "kamino-deposit") {
    const balRaw = await walletTokenBalanceRaw(connection, USDG_MINT);
    const amountRaw =
      stage.baselineRaw != null
        ? balRaw - stage.baselineRaw
        : Math.min(Math.round(stage.amountUsdg * 1.001 * 1e6), balRaw);
    if (amountRaw < 1) return { skip: true };
    const kamino = await fetchKaminoUsdg();
    if (!kamino.reserve) throw new HttpError(422, "no Kamino USDG reserve found");
    const built = await buildKaminoTx("deposit", amountRaw / 10 ** USDG_DEC, kamino.reserve);
    const simulation = await simulateOrFail(built.txB64);
    return { tx: built.txB64, size: built.size, simulation };
  }

  // ---- seed move: close the old position, open the new one — ONE tx ----
  if (stage.type === "switch-move") {
    const allPos = await fetchAllLendPositions();
    // positionId 0 in the plan means "create" — but a retry after a partial run
    // must reuse the position the first attempt created, not spawn another
    const toPositionId = resolveTargetPositionId(allPos, stage.toVaultId, stage.toPositionId);
    const [{ pos: fromPos, meta: fromMeta }, { meta: toMeta }, targetPos] = await Promise.all([
      freshSwitchState(stage.fromVaultId, stage.fromPositionId),
      freshSwitchState(stage.toVaultId, 0),
      toPositionId ? freshSwitchState(stage.toVaultId, toPositionId) : Promise.resolve({ pos: null, meta: null }),
    ]);
    if (!fromPos || !fromMeta || !toMeta) throw new HttpError(422, "switch position or vault not found");
    if (!(fromPos.borrowRaw > 0) && !(fromPos.supplyRaw > 0)) return { skip: true }; // already moved
    const colRaw = fromPos.supplyRaw;
    const debtUnits = fromPos.borrowRaw / 10 ** fromMeta.borrowToken.decimals;
    const debtUsd = debtUnits * (fromMeta.borrowToken.price || 1);
    const newPrice = toMeta.borrowToken.price || 1;
    // adjust for existing target debt: total LTV after the move must stay under the ceiling
    const existDebtRaw = targetPos?.pos?.borrowRaw ?? 0;
    const existColRaw = targetPos?.pos?.supplyRaw ?? 0;
    const colUsd = ((colRaw + existColRaw) / 10 ** fromMeta.supplyToken.decimals) * fromMeta.supplyToken.price;
    const existDebtUsd = (existDebtRaw / 10 ** toMeta.borrowToken.decimals) * newPrice;
    // rebalance: the whole new position goes to the server-owned LTV target (fresh prices);
    // otherwise the borrow covers the repaid debt (LTV preserved)
    const target = stage.rebalance ? LTV_TARGETS[stage.key] : undefined;
    const borrowUsd = target != null ? target * colUsd - existDebtUsd : debtUsd * 1.0002;
    if (!(borrowUsd > 0)) throw new HttpError(422, "rebalance target below the existing target-vault debt");
    if (stage.borrowUsd > 0 && Math.abs(borrowUsd - stage.borrowUsd) > stage.borrowUsd * 0.2) {
      throw new HttpError(422, "borrow moved more than 20% from the plan — re-plan");
    }
    const borrowRaw = Math.ceil((borrowUsd / newPrice) * 10 ** toMeta.borrowToken.decimals);
    const totalDebtUsd = ((borrowRaw + existDebtRaw) / 10 ** toMeta.borrowToken.decimals) * newPrice;
    const L = toMeta.collateralFactor / 1000 - 0.01;
    const newLtv = colUsd > 0 ? totalDebtUsd / colUsd : 1;
    if (newLtv > L) {
      throw new HttpError(422, `new LTV ${(newLtv * 100).toFixed(1)}% above ceiling ${(L * 100).toFixed(0)}%`);
    }
    if (borrowRaw < toMeta.minimumBorrowing) throw new HttpError(422, "borrow below the vault minimum");
    if (borrowRaw > toMeta.borrowable) throw new HttpError(422, "borrow above available liquidity");
    if (debtUsd > stage.debtUsd * 1.2) throw new HttpError(422, "debt moved far beyond the plan — re-plan");
    const built = await buildSwitchMoveTx({
      fromVaultId: stage.fromVaultId,
      fromPositionId: stage.fromPositionId,
      toVaultId: stage.toVaultId,
      toPositionId,
      colRaw,
      borrowRaw,
    });
    const simulation = await simulateOrFail(built.txB64);
    return { tx: built.txB64, size: built.size, simulation };
  }

  // ---- loop shift: withdraw slack collateral, deposit + borrow on the new vault ----
  if (stage.type === "switch-shift") {
    const allPos = await fetchAllLendPositions();
    // crucial in loop mode: tour 1 creates the target position (planned id 0) —
    // later tours MUST reuse it, and its deposits must count toward capacity
    const toPositionId = resolveTargetPositionId(allPos, stage.toVaultId, stage.toPositionId);
    const [{ pos: fromPos, meta: fromMeta }, { pos: toPos, meta: toMeta }] = await Promise.all([
      freshSwitchState(stage.fromVaultId, stage.fromPositionId),
      freshSwitchState(stage.toVaultId, toPositionId),
    ]);
    if (!fromPos || !fromMeta || !toMeta) throw new HttpError(422, "switch position or vault not found");
    const price = fromMeta.supplyToken.price;
    const dec = fromMeta.supplyToken.decimals;
    if (stage.closeout) {
      if (fromPos.borrowRaw > 10) throw new HttpError(422, "closeout before the debt is fully repaid");
      if (!(fromPos.supplyRaw > 0)) return { skip: true };
      const built = await buildSwitchShiftTx({
        fromVaultId: stage.fromVaultId,
        fromPositionId: stage.fromPositionId,
        toVaultId: stage.toVaultId,
        toPositionId,
        withdrawColRaw: fromPos.supplyRaw,
        borrowRaw: 0,
        closeout: true,
      });
      const simulation = await simulateOrFail(built.txB64);
      return { tx: built.txB64, size: built.size, simulation };
    }
    const L = toMeta.collateralFactor / 1000 - 0.01;
    const Lfrom = fromMeta.collateralFactor / 1000 - 0.01;
    const colUnits = fromPos.supplyRaw / 10 ** dec;
    const debtUsd = (fromPos.borrowRaw / 10 ** fromMeta.borrowToken.decimals) * (fromMeta.borrowToken.price || 1);
    const colUsd = colUnits * price;
    const slackUsd = colUsd - debtUsd / Lfrom;
    if (!(slackUsd > 1)) {
      if (!(fromPos.supplyRaw > 0)) return { skip: true };
      throw new HttpError(422, "no withdrawable slack — position LTV too high");
    }
    // clamp the withdrawal to the fresh slack, capped near the plan
    const wUsd = Math.min(slackUsd, stage.withdrawUsd * 1.05);
    const withdrawColRaw = Math.floor((wUsd / price) * 10 ** dec);
    if (withdrawColRaw <= 0) throw new HttpError(422, "nothing to withdraw");
    // borrow: final tours cover the whole remaining debt; normal tours take the capacity
    const newPrice = toMeta.borrowToken.price || 1;
    const existColUsd = ((toPos?.supplyRaw ?? 0) / 10 ** dec) * price;
    const existDebtUsd = ((toPos?.borrowRaw ?? 0) / 10 ** toMeta.borrowToken.decimals) * newPrice;
    const capacityUsd = L * (existColUsd + wUsd) - existDebtUsd;
    const bUsd = stage.final ? debtUsd * 1.005 : Math.min(capacityUsd, stage.borrowUsd * 1.05);
    if (!(bUsd > 0)) throw new HttpError(422, "no borrow capacity on the target vault");
    const borrowRaw = Math.floor((bUsd / newPrice) * 10 ** toMeta.borrowToken.decimals);
    if (borrowRaw < toMeta.minimumBorrowing) throw new HttpError(422, "borrow below the vault minimum");
    if (borrowRaw > toMeta.borrowable) throw new HttpError(422, "borrow above available liquidity");
    const built = await buildSwitchShiftTx({
      fromVaultId: stage.fromVaultId,
      fromPositionId: stage.fromPositionId,
      toVaultId: stage.toVaultId,
      toPositionId,
      withdrawColRaw,
      borrowRaw,
    });
    const simulation = await simulateOrFail(built.txB64);
    return { tx: built.txB64, size: built.size, simulation };
  }

  // ---- loop repay: swap the borrowed token back + repay the old debt ----
  if (stage.type === "switch-repay") {
    const [{ pos, meta }] = await Promise.all([freshSwitchState(stage.vaultId, stage.positionId)]);
    if (!pos || !meta) throw new HttpError(422, "switch source position not found");
    if (!(pos.borrowRaw > 0)) return { skip: true }; // debt already gone
    const inStable = usdStable(stage.inSymbol);
    if (!inStable) throw new HttpError(422, "bad repay input token");
    const balRaw = await walletTokenBalanceRaw(connection, inStable.mint);
    if (!(balRaw > 0)) throw new HttpError(422, `no ${stage.inSymbol} in the wallet — shift not done?`);
    // swap input: the whole borrowed balance, capped near the plan
    const capRaw = Math.round(stage.amountUsd * 1.05 * 10 ** inStable.decimals);
    const inAmountRaw = Math.min(balRaw, capRaw);
    const outStable = usdStable(stage.outSymbol);
    if (!outStable) throw new HttpError(422, "bad repay output token");
    const bps = slippageBpsFor(inStable.mint, outStable.mint, undefined) || 10;
    const built = await buildSwitchRepayTx({
      vaultId: stage.vaultId,
      positionId: stage.positionId,
      inMint: inStable.mint,
      outMint: meta.borrowToken.address || outStable.mint,
      inAmountRaw,
      slippageBps: bps,
      final: stage.final,
    });
    const out: BuiltTx[] = [];
    for (const r of built) {
      const simulation = await simulateOrFail(r.txB64, bps);
      out.push({ tx: r.txB64, size: r.size, split: r.split, simulation });
    }
    return out.length === 1 ? out[0] : out;
  }

  throw new HttpError(422, "unsupported switch stage");
}

function validatedSignedTx(txB64: unknown): string {
  if (typeof txB64 !== "string" || !txB64 || txB64.length > 3000) throw new HttpError(400, "bad tx");
  const tx = deserializeTx(txB64);
  const signedBy = tx.signatures
    .map((s, i) => (s.every(b => b === 0) ? null : tx.message.staticAccountKeys[i]?.toBase58()))
    .filter(Boolean);
  if (!signedBy?.includes(WALLET)) throw new HttpError(422, "transaction not signed by expected wallet");
  return txB64;
}

/** A confirmed tx may carry a card top-up — parse & record it so the Carte
 *  tab reflects it instantly (dedupe makes repeat calls free). Never blocks
 *  the send outcome: a parse hiccup just falls back to the next scan. */
async function recordCardTxs(outcome: TxOutcome): Promise<void> {
  if (outcome.status !== "confirmed" && outcome.status !== "finalized") return;
  const key = process.env.HELIUS_API_KEY;
  if (!key) return;
  try {
    await recordCardTxsFromSig(outcome.signature, key);
  } catch {
    /* best-effort — the watermark scan reconciles later */
  }
}

export async function sendAction(txB64: unknown): Promise<TxOutcome> {
  try {
    const outcome = await sendTxAndConfirm(validatedSignedTx(txB64));
    await recordCardTxs(outcome);
    return outcome;
  } finally {
    // Any executed stage changes on-chain positions — the dashboard cache must
    // not keep serving the pre-run snapshot for the rest of its TTL.
    await invalidateLastGood();
  }
}

/** Re-check a previously sent signed tx (rebroadcast + poll, no initial send). */
export async function statusAction(txB64: unknown): Promise<TxOutcome> {
  try {
    const outcome = await statusTxAndConfirm(validatedSignedTx(txB64));
    await recordCardTxs(outcome);
    return outcome;
  } finally {
    await invalidateLastGood();
  }
}
