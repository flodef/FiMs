import { DANGER_RATIO, type SpendCard, WALLET } from "../config.js";
import { invalidateLastGood } from "../storage.js";
import {
  buildEarnDepositTx,
  buildEarnWithdrawTx,
  buildKaminoTx,
  buildLendCollateralTx,
  buildLendTxFitted,
  buildMigrateCloseTx,
  buildMigrateOpenTx,
  buildSpendTransferTx,
  buildSwapTx,
  deserializeTx,
  fetchEarnEurc,
  fetchKaminoUsdg,
  fetchLendVaultPositions,
  getMigrationPlan,
  getPlan,
  getRestorePlan,
  getTopupPlan,
  rpc,
  sendTxAndConfirm,
  simulateTx,
  sizeUsdgForUsdt,
  statusTxAndConfirm,
  walletTokenBalance,
  walletTokenBalanceRaw,
  USDG_MINT,
  USDT_MINT,
  type TxOutcome,
} from "./live.js";
import {
  distributeRepayRaw,
  explainSimFailure,
  MIGRATION_VAULTS,
  RESTORE_MAX_USD,
  RESTORE_TOKENS,
  slippageBpsFor,
  TOPUP_MAX_USDT,
  type LendOp,
  type PlanStage,
  type RebalancePlan,
  type RestoreSource,
  type RestoreTarget,
} from "./plan.js";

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
  source: "kamino" | "lend" = "kamino",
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

export async function migrationPlanAction(): Promise<RebalancePlan> {
  return getMigrationPlan();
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
    throw new HttpError(422, nice ? `${nice}\n${raw}` : raw);
  }
  return s;
}

/**
 * Build one stage. The client-sent stage is validated against a FRESH plan by
 * type + per-position deltas — never by stage index, so mid-run re-plans can't
 * strand funds or repeat completed work.
 */
export async function buildAction(stage: PlanStage): Promise<BuiltTx | BuiltTx[]> {
  if (stage.purpose === "migrate" || stage.type === "migrate-close" || stage.type === "migrate-open") {
    return buildMigrateStage(stage);
  }
  if (
    stage.purpose === "topup" ||
    stage.purpose === "restore" ||
    stage.type === "spend-transfer" ||
    stage.type === "lend-collateral" ||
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
    const usdtBalRaw = await walletTokenBalanceRaw(connection, USDT_MINT);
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
    // size USDG needed via an ExactIn probe (Jupiter has no ExactOut routes for USDG↔USDT)
    const sized = await sizeUsdgForUsdt(usdtOut);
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

  if (stage.type === "spend-transfer") {
    const usdtBal = await walletTokenBalance(connection, USDT_MINT);
    const amount = Math.min(Math.min(stage.usdt, TOPUP_MAX_USDT) * TOPUP_TRANSFER_CAP, usdtBal);
    if (amount <= 0) throw new HttpError(422, "wallet USDT balance too low for transfer");
    const built = await buildSpendTransferTx(amount, stage.card === "nexo" ? "nexo" : "jupiter");
    const simulation = await simulateOrFail(built.txB64);
    return { tx: built.txB64, size: built.size, quote: { usdt: amount }, simulation };
  }

  throw new HttpError(422, "unsupported top-up stage");
}

/**
 * Restore stages (purpose "restore"): amounts re-clamped against fresh balances /
 * positions at build time; the JLP collateral-withdraw danger guard is re-checked
 * with fresh vault data. Kamino USDG is capped at 20k USD per restore.
 */
/**
 * Migration stages — built against FRESH state like restore, with an extra
 * safety rule: nothing here relies on planned amounts strictly, collateral
 * sweeps are wallet-capped, and every borrow is LTV-capped at the vault's
 * collateral factor. Every tx is simulated before reaching the user.
 */
async function buildMigrateStage(stage: PlanStage): Promise<BuiltTx> {
  const connection = rpc();

  if (stage.type === "migrate-close") {
    const vaults = await fetchLendVaultPositions();
    const v = vaults.find(x => x.key === stage.key && x.vaultId === stage.vaultId && x.positionId === stage.positionId);
    if (!v) throw new HttpError(422, `${stage.key} position (vault ${stage.vaultId}) introuvable — déjà migrée ?`);
    if (MIGRATION_VAULTS[stage.key]?.fromVault !== stage.vaultId) {
      throw new HttpError(422, `vault ${stage.vaultId} is not the USDT migration source for ${stage.key}`);
    }
    // the repay pulls USDT from the wallet — bail early if it clearly can't cover
    const usdtRaw = await walletTokenBalanceRaw(connection, USDT_MINT);
    const debtRaw = v.debt * 10 ** 6;
    if (usdtRaw < debtRaw * 0.995) {
      throw new HttpError(
        422,
        `USDT insuffisant pour rembourser ${stage.key}: ~${(debtRaw / 1e6).toFixed(0)} requis, ${(usdtRaw / 1e6).toFixed(0)} en wallet`,
      );
    }
    const built = await buildMigrateCloseTx({ vaultId: v.vaultId, positionId: v.positionId });
    const simulation = await simulateOrFail(built.txB64);
    return {
      tx: built.txB64,
      size: built.size,
      quote: { repaidUsdt: v.debt, colOut: v.supplyAmount },
      simulation,
    };
  }

  if (stage.type === "migrate-open") {
    if (MIGRATION_VAULTS[stage.key]?.toVault !== stage.vaultId) {
      throw new HttpError(422, `vault ${stage.vaultId} is not the USDC migration target for ${stage.key}`);
    }
    // sweep whatever collateral the close stage withdrew — wallet-capped
    const mint = RESTORE_TOKENS[stage.key === "JLP" ? "jlp" : "jupsol"].mint;
    const balRaw = await walletTokenBalanceRaw(connection, mint);
    if (balRaw <= 0) {
      throw new HttpError(422, `Pas de ${stage.key} en wallet — le stage migrate-close a-t-il bien été exécuté ?`);
    }
    // LTV-cap the borrow at the vault's collateral factor with headroom
    const vaults = await fetchLendVaultPositions();
    const src = vaults.find(x => x.key === stage.key);
    const price = src?.supplyPriceUsd ?? 0;
    const dec = src?.supplyDecimals ?? (stage.key === "JLP" ? 6 : 9);
    if (!(price > 0)) throw new HttpError(422, `prix ${stage.key} indisponible`);
    const cf = src?.collateralFactor ?? (stage.key === "JLP" ? 0.85 : 0.75);
    const colUsd = (balRaw / 10 ** dec) * price;
    const maxBorrow = colUsd * cf * 0.995;
    const borrowRaw = Math.round(Math.min(stage.borrowUsdc, maxBorrow) * 10 ** 6);
    if (borrowRaw <= 0) throw new HttpError(422, "borrow amount too small after LTV cap");
    if (stage.borrowUsdc > maxBorrow * 1.001) {
      throw new HttpError(
        422,
        `borrow ${stage.borrowUsdc.toFixed(0)} USDC dépasserait le collateral factor (${maxBorrow.toFixed(0)} max) — prix en défaveur, re-planifie`,
      );
    }
    const built = await buildMigrateOpenTx({
      vaultId: stage.vaultId,
      positionId: stage.positionId,
      colRaw: balRaw,
      borrowRawUsdc: borrowRaw,
    });
    const simulation = await simulateOrFail(built.txB64);
    return {
      tx: built.txB64,
      size: built.size,
      quote: { colIn: balRaw / 10 ** dec, borrowedUsdc: borrowRaw / 1e6 },
      simulation,
    };
  }

  if (stage.type === "kamino-withdraw") {
    // migration sizes run to the full debt — no restore/topup cap applies, the
    // plan itself sized usdtOut to the fresh total debt with a small buffer
    const usdtOut = stage.usdtOut;
    if (!(usdtOut > 1)) throw new HttpError(422, "migration withdraw must cover the debt");
    const kamino = await fetchKaminoUsdg();
    if (!kamino.reserve) throw new HttpError(422, "no Kamino USDG deposit found");
    const sized = await sizeUsdgForUsdt(usdtOut);
    if (sized.usdg * 1e6 > kamino.amount * 1e6) {
      throw new HttpError(
        422,
        `Kamino USDG insuffisant : ~${sized.usdg.toFixed(0)} requis, ${kamino.amount.toFixed(0)} disponibles — la seed ne couvre plus la dette`,
      );
    }
    const built = await buildKaminoTx("withdraw", sized.usdg, kamino.reserve);
    const simulation = await simulateOrFail(built.txB64);
    return {
      tx: built.txB64,
      size: built.size,
      quote: { usdgIn: sized.usdg, usdtOut, rate: sized.rate },
      simulation,
    };
  }

  if (stage.type === "swap" && stage.pair === "usdg-usdt") {
    const usdgBal = await walletTokenBalance(connection, USDG_MINT);
    const amountRaw = Math.min(Math.round(stage.amount * CAP * 1e6), Math.floor(usdgBal * 1e6));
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

  if (stage.type === "swap-any") {
    if (stage.inToken !== "usdc" || stage.outToken !== "usdg") {
      throw new HttpError(422, "migration swap must be USDC → USDG");
    }
    // sweep the borrowed USDC — wallet-capped like restore
    const balRaw = await walletTokenBalanceRaw(connection, RESTORE_TOKENS.usdc.mint);
    const amountRaw = Math.min(Math.round(stage.amount * CAP * 1e6), balRaw);
    if (amountRaw <= 0) throw new HttpError(422, "pas d'USDC en wallet — les stages migrate-open ont-ils été exécutés ?");
    const bps = slippageBpsFor(RESTORE_TOKENS.usdc.mint, USDG_MINT, stage.slippageBps);
    const built = await buildSwapTx(RESTORE_TOKENS.usdc.mint, USDG_MINT, amountRaw, "ExactIn", bps);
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
    const amount = Math.min(stage.amountUsdg * RESTORE_DEPOSIT_CAP, usdgBal);
    if (amount <= 0) throw new HttpError(422, "wallet USDG balance too low for Kamino deposit");
    const kamino = await fetchKaminoUsdg();
    if (!kamino.reserve) throw new HttpError(422, "no Kamino USDG reserve found");
    const built = await buildKaminoTx("deposit", amount, kamino.reserve);
    const simulation = await simulateOrFail(built.txB64);
    return { tx: built.txB64, size: built.size, simulation };
  }

  throw new HttpError(422, "unsupported migrate stage");
}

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

function validatedSignedTx(txB64: unknown): string {
  if (typeof txB64 !== "string" || !txB64 || txB64.length > 3000) throw new HttpError(400, "bad tx");
  const tx = deserializeTx(txB64);
  const signedBy = tx.signatures
    .map((s, i) => (s.every(b => b === 0) ? null : tx.message.staticAccountKeys[i]?.toBase58()))
    .filter(Boolean);
  if (!signedBy?.includes(WALLET)) throw new HttpError(422, "transaction not signed by expected wallet");
  return txB64;
}

export async function sendAction(txB64: unknown): Promise<TxOutcome> {
  try {
    return await sendTxAndConfirm(validatedSignedTx(txB64));
  } finally {
    // Any executed stage changes on-chain positions — the dashboard cache must
    // not keep serving the pre-run snapshot for the rest of its TTL.
    invalidateLastGood();
  }
}

/** Re-check a previously sent signed tx (rebroadcast + poll, no initial send). */
export async function statusAction(txB64: unknown): Promise<TxOutcome> {
  try {
    return await statusTxAndConfirm(validatedSignedTx(txB64));
  } finally {
    invalidateLastGood();
  }
}
