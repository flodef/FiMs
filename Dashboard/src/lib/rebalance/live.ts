import { getDepositIxs, getWithdrawIxs } from "@jup-ag/lend/earn";
import { getOperateIx } from "@jup-ag/lend/borrow";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import BN from "bn.js";
import {
  ComputeBudgetProgram,
  Connection,
  PublicKey,
  Transaction,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
  type AddressLookupTableAccount,
} from "@solana/web3.js";
import bs58 from "bs58";
import { KAMINO_MARKET, SPEND_CARDS, usdStable, type SpendCard, WALLET } from "../config.js";
import { LTV_TARGETS_KV_KEY, mergeLtvTargets } from "../ltv-targets.js";
import { kvRead } from "../storage.js";
import {
  buildPlan,
  buildRestorePlan,
  buildTopupPlan,
  buildTopupPlanBorrow,
  buildTopupPlanLend,
  priorityMicroLamports,
  RESTORE_COMBOS,
  RESTORE_SELL_COMBOS,
  RESTORE_TOKENS,
  slippageBpsFor,
  type PlanPositionInput,
  type RebalancePlan,
  type RestoreSource,
  type RestoreTarget,
  type RestoreToken,
  type RestoreVaultInput,
} from "./plan.js";

export const USDT_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
export const USDG_MINT = "2u1tszSeqZ3qBWF3uNGPFc8TzMk2tdiwknnRMWGWjGWH";
export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const DECIMALS = 6;

export const WALLET_PUB = new PublicKey(WALLET);

const JUP_LEND_API = "https://api.jup.ag/lend/v1";
const JUP_SWAP_API = "https://api.jup.ag/swap/v1";
const KAMINO_KTX = "https://api.kamino.finance/ktx/klend";
const FETCH_MS = 20_000;

export function heliusUrl(): string {
  const key = process.env.HELIUS_API_KEY;
  if (!key) throw new Error("HELIUS_API_KEY missing");
  return `https://mainnet.helius-rpc.com/?api-key=${key}`;
}

export function rpc(): Connection {
  return new Connection(heliusUrl(), "confirmed");
}

const jupKey = () => {
  const k = process.env.JUPITER_API_KEY ?? "";
  if (!k) throw new Error("JUPITER_API_KEY missing");
  return k;
};

// ---------- Jupiter Lend positions ----------

/** User LTV targets: kv overrides merged over the static defaults. Memory-cached —
 *  zero Neon cost per call, fresh within a minute of a settings save. */
async function effectiveLtvTargets(): Promise<Record<string, number>> {
  const stored = await kvRead(LTV_TARGETS_KV_KEY).catch(() => null);
  return mergeLtvTargets(stored);
}

export interface LendPosition extends PlanPositionInput {
  borrowRaw: number;
  debtMint: string;
  debtSymbol: string;
  debtDecimals: number;
}

export async function fetchLendPositions(): Promise<LendPosition[]> {
  const targets = await effectiveLtvTargets();
  const res = await fetch(`${JUP_LEND_API}/borrow/positions?users=${WALLET}`, {
    headers: { "x-api-key": jupKey() },
    signal: AbortSignal.timeout(FETCH_MS),
  });
  if (!res.ok) throw new Error(`jupiter lend positions → HTTP ${res.status}`);
  const data: any = await res.json();
  const list: any[] = Array.isArray(data) ? data : (data?.positions ?? data?.data ?? []);
  const out: LendPosition[] = [];
  for (const pos of list) {
    const vault = pos.vault ?? {};
    const supply = vault.supplyToken ?? {};
    const borrow = vault.borrowToken ?? {};
    const sym = String(supply.symbol ?? "");
    if (sym !== "JLP" && sym !== "JupSOL") continue;
    const stable = usdStable(String(borrow.symbol ?? ""));
    if (!stable) continue;
    const borrowRaw = Number(pos.borrow ?? 0);
    if (!(borrowRaw > 0)) continue;
    const supplyAmount = Number(pos.supply ?? 0) / 10 ** Number(supply.decimals ?? 6);
    const collateralUsd = supplyAmount * Number(supply.price ?? 0);
    const debt = borrowRaw / 10 ** Number(borrow.decimals ?? 6);
    const vaultId = Number(pos.vaultId ?? vault.id ?? vault.vaultId);
    const positionId = Number(pos.id ?? pos.positionId);
    if (!Number.isFinite(vaultId) || !Number.isFinite(positionId)) continue;
    out.push({
      key: sym,
      vaultId,
      positionId,
      collateralUsd,
      debt,
      debtPriceUsd: Number(borrow.price ?? 1),
      target: targets[sym] ?? 0,
      borrowRaw,
      debtMint: String(borrow.address ?? stable.mint),
      debtSymbol: stable.symbol,
      debtDecimals: Number(borrow.decimals ?? stable.decimals),
    });
  }
  return out;
}

// ---------- Kamino USDG ----------

export interface KaminoUsdg {
  amount: number; // USDG units
  reserve: string;
  /** freely withdrawable liquidity in the reserve (supply − borrow, clamped ≥ 0)
   *  — a fully-utilised pool returns 0 and withdrawals fail on-chain */
  available: number;
}

export async function fetchKaminoUsdg(): Promise<KaminoUsdg> {
  const [oblRes, resRes] = await Promise.all([
    fetch(`https://api.kamino.finance/kamino-market/${KAMINO_MARKET}/users/${WALLET}/obligations`, {
      signal: AbortSignal.timeout(FETCH_MS),
    }),
    fetch(`https://api.kamino.finance/kamino-market/${KAMINO_MARKET}/reserves/metrics`, {
      signal: AbortSignal.timeout(FETCH_MS),
    }),
  ]);
  if (!oblRes.ok || !resRes.ok) throw new Error(`kamino → HTTP ${oblRes.status}/${resRes.status}`);
  const obligations: any = await oblRes.json();
  const reserves = ((await resRes.json()) ?? []) as any[];
  const byAddr: Record<string, any> = {};
  for (const r of reserves) byAddr[r.reserve] = r;

  let best: { reserve: string; raw: number } | null = null;
  const list = Array.isArray(obligations) ? obligations : [];
  for (const obl of list) {
    for (const d of obl?.state?.deposits ?? []) {
      if (!d.depositReserve || d.depositReserve.startsWith("11111111")) continue;
      const r = byAddr[d.depositReserve];
      if (!r || String(r.liquidityToken ?? "").toUpperCase() !== "USDG") continue;
      const raw = Number(d.depositedAmount || 0);
      if (raw > (best?.raw ?? 0)) best = { reserve: d.depositReserve, raw };
    }
  }
  if (!best) return { amount: 0, reserve: "", available: 0 };
  // exchange rate via metrics history (same as sources/kamino.ts)
  let rate = 1;
  try {
    const h = await fetch(
      `https://api.kamino.finance/kamino-market/${KAMINO_MARKET}/reserves/${best.reserve}/metrics/history`,
      { signal: AbortSignal.timeout(FETCH_MS) },
    );
    const hist = ((await h.json()) as any)?.history ?? [];
    const r = Number(hist[hist.length - 1]?.metrics?.exchangeRate);
    if (r > 0) rate = r;
  } catch {
    /* keep 1 */
  }
  const metrics = byAddr[best.reserve] ?? {};
  const available = Math.max(0, Number(metrics.totalSupply ?? 0) - Number(metrics.totalBorrow ?? 0));
  return { amount: best.raw / 1e6 / rate, reserve: best.reserve, available };
}

export async function getPlan(): Promise<RebalancePlan> {
  const [positions, kamino] = await Promise.all([fetchLendPositions(), fetchKaminoUsdg()]);
  const plan = buildPlan(positions, kamino.amount);
  await annotateWithQuotes(plan).catch(() => {});
  return plan;
}

export type TopupSource = "kamino" | "lend" | "borrow-jlp" | "borrow-jupsol";

export async function getTopupPlan(
  usdt: number,
  source: TopupSource = "kamino",
  slippageBps?: number,
  card: SpendCard = "jupiter",
): Promise<RebalancePlan> {
  if (source === "borrow-jlp" || source === "borrow-jupsol") {
    const key = source === "borrow-jlp" ? "JLP" : "JupSOL";
    const [vaults, kamino] = await Promise.all([fetchLendVaultPositions(), fetchKaminoUsdg()]);
    const vault = vaults.find(v => v.key === key);
    // cards accept USDT and USDC directly — any other borrowed stable is
    // converted to USDC, with the borrow sized so the swap output covers the
    // target even at worst-case slippage
    let borrowAmount: number | undefined;
    if (vault && vault.debtSymbol !== "USDT" && vault.debtSymbol !== "USDC" && Number.isFinite(usdt) && usdt > 0) {
      const stable = usdStable(vault.debtSymbol);
      if (stable) {
        const sized = await sizeMintSwapForTarget({
          targetMint: USDC_MINT,
          targetDecimals: 6,
          sourceMint: vault.debtMint,
          sourceDecimals: vault.debtDecimals,
          targetAmount: usdt,
          slippageBps,
        }).catch(() => null);
        borrowAmount = sized?.sourceAmount;
      }
    }
    return buildTopupPlanBorrow({ usdt, vault, kaminoUsdg: kamino.amount, borrowAmount, slippageBps, card });
  }
  if (source === "lend") {
    const [vaults, kamino] = await Promise.all([fetchLendVaultPositions(), fetchKaminoUsdg()]);
    const jlp = vaults.find(v => v.key === "JLP");
    const bps = slippageBpsFor(RESTORE_TOKENS.jlp.mint, RESTORE_TOKENS.usdt.mint, slippageBps);
    let jlpAmount = NaN;
    let estOut: number | undefined;
    if (Number.isFinite(usdt) && usdt > 0) {
      const sized = await sizeSourceForTarget("usdt", "jlp", usdt, slippageBps).catch(() => null);
      if (sized) {
        jlpAmount = sized.sourceAmount;
        estOut = sized.estTargetOut;
      }
    }
    const plan = buildTopupPlanLend({
      usdt,
      jlpAmount,
      jlp,
      kaminoUsdg: kamino.amount,
      estOut,
      slippageBps: bps,
      card,
    });
    return plan;
  }
  const kamino = await fetchKaminoUsdg();
  const plan = buildTopupPlan(usdt, kamino.amount, card, kamino.available);
  await annotateWithQuotes(plan).catch(() => {});
  return plan;
}

/** Fill display-only USDG/USDT estimates from live Jupiter quotes (validated amounts stay untouched). */
async function annotateWithQuotes(plan: RebalancePlan): Promise<void> {
  const withdraw = plan.stages.find(s => s.type === "kamino-withdraw");
  if (withdraw?.type === "kamino-withdraw") {
    const sized = await sizeUsdgForUsdt(withdraw.usdtOut);
    withdraw.amountUsdg = sized.usdg;
    for (const s of plan.stages) {
      if (s.type === "swap" && s.pair === "usdg-usdt") {
        s.estIn = sized.usdg;
        s.estOut = sized.usdg * sized.rate;
      }
    }
  }
  const toUsdg = plan.stages.find(s => s.type === "swap" && s.pair === "usdt-usdg");
  if (toUsdg?.type === "swap") {
    const q = await jupQuote(USDT_MINT, USDG_MINT, Math.round(toUsdg.amount * 1e6), "ExactIn");
    toUsdg.estIn = toUsdg.amount;
    toUsdg.estOut = q.outAmount / 1e6;
    for (const s of plan.stages) if (s.type === "kamino-deposit") s.estUsdg = toUsdg.estOut;
  }
}

// ---------- RPC token balances ----------

export async function walletTokenBalance(connection: Connection, mint: string): Promise<number> {
  const res = await connection.getParsedTokenAccountsByOwner(WALLET_PUB, { mint: new PublicKey(mint) });
  let total = 0;
  for (const { account } of res.value) {
    const amt = (account.data as any)?.parsed?.info?.tokenAmount?.uiAmount;
    if (Number.isFinite(amt)) total += Number(amt);
  }
  return total;
}

/** Exact raw token balance (smallest units) — no float drift. */
export async function walletTokenBalanceRaw(connection: Connection, mint: string): Promise<number> {
  const res = await connection.getParsedTokenAccountsByOwner(WALLET_PUB, { mint: new PublicKey(mint) });
  let total = 0;
  for (const { account } of res.value) {
    const amt = (account.data as any)?.parsed?.info?.tokenAmount?.amount;
    if (amt != null && /^\d+$/.test(String(amt))) total += Number(amt);
  }
  return total;
}

// ---------- Jupiter Lend tx ----------

export interface LendTxResult {
  txB64: string;
  size: number;
  split: boolean;
  units?: number;
  microLamports?: number;
}

export interface LendBuildOp {
  vaultId: number;
  positionId: number;
  deltaUsdt: number;
  /** exact raw delta (1e-6 USDT, signed) — takes precedence over deltaUsdt */
  deltaRawUsdt?: number;
  /** collateral delta in raw supply-token units (>0 deposit, <0 withdraw); debt is 0 when set */
  colRaw?: number;
}

const opRaw = (op: LendBuildOp) => op.deltaRawUsdt ?? Math.trunc(op.deltaUsdt * 10 ** DECIMALS);

async function lendTxForOps(
  connection: Connection,
  ops: LendBuildOp[],
): Promise<{ ixs: TransactionInstruction[]; alts: AddressLookupTableAccount[] }> {
  const ixs: TransactionInstruction[] = [];
  const altMap = new Map<string, AddressLookupTableAccount>();
  for (const op of ops) {
    const colRaw = op.colRaw ?? 0;
    const debtRaw = op.colRaw != null ? 0 : opRaw(op);
    if (colRaw === 0 && debtRaw === 0) continue;
    const res = await getOperateIx({
      vaultId: op.vaultId,
      positionId: op.positionId,
      colAmount: new BN(colRaw),
      debtAmount: new BN(debtRaw),
      connection,
      signer: WALLET_PUB,
      market: "main",
      includeATASetup: op.colRaw != null ? true : undefined,
    });
    ixs.push(...res.ixs);
    for (const a of res.addressLookupTableAccounts) altMap.set(a.key.toBase58(), a);
  }
  return { ixs, alts: [...altMap.values()] };
}

const MAX_TX_BYTES = 1232;

async function assembleTx(
  connection: Connection,
  ixs: TransactionInstruction[],
  alts: AddressLookupTableAccount[],
  units: number,
  microLamports: number,
): Promise<VersionedTransaction> {
  const { blockhash } = await connection.getLatestBlockhash("confirmed");
  const msg = new TransactionMessage({
    payerKey: WALLET_PUB,
    recentBlockhash: blockhash,
    instructions: [
      ComputeBudgetProgram.setComputeUnitLimit({ units }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports }),
      ...ixs,
    ],
  }).compileToV0Message(alts);
  return new VersionedTransaction(msg);
}

/**
 * Build → probe-simulate (generous CU limit) → rebuild with CU = units×1.15 and
 * the fixed 1-lamport priority fee (µL/CU derived from the CU limit).
 */
async function finalizeTx(
  connection: Connection,
  ixs: TransactionInstruction[],
  alts: AddressLookupTableAccount[] = [],
): Promise<LendTxResult> {
  const probe = await assembleTx(connection, ixs, alts, 1_400_000, 0);
  let units = 400_000;
  try {
    const sim = await connection.simulateTransaction(probe, { sigVerify: false, replaceRecentBlockhash: true });
    if (sim.value.unitsConsumed && sim.value.unitsConsumed > 0) {
      units = Math.ceil(sim.value.unitsConsumed * 1.15);
    }
  } catch {
    /* keep 400k */
  }
  const microLamports = priorityMicroLamports(units);
  const tx = await assembleTx(connection, ixs, alts, units, microLamports);
  const raw = tx.serialize();
  return { txB64: Buffer.from(raw).toString("base64"), size: raw.length, split: false, units, microLamports };
}

export async function buildLendTx(ops: LendBuildOp[]): Promise<LendTxResult[]> {
  const connection = rpc();
  const { ixs, alts } = await lendTxForOps(connection, ops);
  if (!ixs.length) throw new Error("lend: no instructions");
  const combined = await finalizeTx(connection, ixs, alts);
  if (combined.size <= MAX_TX_BYTES) {
    return [{ ...combined, split: false }];
  }
  // too big — split per position
  const activeOps = ops.filter(o => opRaw(o) !== 0);
  const results: LendTxResult[] = [];
  for (const op of activeOps) {
    const one = await lendTxForOps(connection, [op]);
    results.push({ ...(await finalizeTx(connection, one.ixs, one.alts)), split: true });
  }
  return results;
}

// ---------- exact-fit repay ----------

const USDT_MINT_PUB = new PublicKey(USDT_MINT);
const USDT_ATA = getAssociatedTokenAddressSync(USDT_MINT_PUB, WALLET_PUB);

interface UsdtPostSim {
  ok: boolean;
  err: unknown;
  logs: string[];
  /** wallet USDT ATA raw balance after the simulated tx (null = account gone) */
  postRaw: number | null;
}

/** Simulate a tx and decode the wallet USDT ATA's post-execution raw balance. */
async function simulateUsdtPost(txB64: string): Promise<UsdtPostSim> {
  const connection = rpc();
  const tx = deserializeTx(txB64);
  const sim = await connection.simulateTransaction(tx, {
    sigVerify: false,
    replaceRecentBlockhash: true,
    accounts: { encoding: "base64", addresses: [USDT_ATA.toBase58()] },
  });
  let postRaw: number | null = null;
  const acc = sim.value.accounts?.[0] as any;
  // RPC returns data as [payload, encoding] tuple or a raw buffer
  let data: unknown = acc?.data;
  if (Array.isArray(data)) data = data[0];
  const buf =
    typeof data === "string" ? Buffer.from(data, "base64") : data instanceof Uint8Array ? Buffer.from(data) : null;
  if (buf && buf.length >= 72) postRaw = Number(buf.readBigUInt64LE(64)); // SPL amount @ offset 64
  return { ok: sim.value.err === null, err: sim.value.err, logs: sim.value.logs ?? [], postRaw };
}

const isInsufficientFunds = (sim: UsdtPostSim): boolean => {
  const errStr = JSON.stringify(sim.err ?? "");
  const custom1 = /"Custom":\s*1\b/.test(errStr);
  return custom1 || sim.logs.some(l => /insufficient funds/i.test(l));
};

/**
 * buildLendTx + exact-balance fitting for the repay path. Jupiter Lend rounds
 * each repay internally by ~1 raw unit, so the exact split that fits can't be
 * derived analytically — instead we let the chain decide: simulate with the
 * wallet USDT ATA post-state and nudge the largest repay op by ±raw units.
 *
 * Only runs when the distributed repay total equals `availableRaw` (wallet
 * USDT is the limiting factor); capped repays keep the plain build.
 */
export async function buildLendTxFitted(
  ops: LendBuildOp[],
  availableRaw?: number,
  debtMint: string = USDT_MINT,
): Promise<LendTxResult[]> {
  const repayIdx = ops.map((o, i) => (opRaw(o) < 0 ? i : -1)).filter(i => i >= 0);
  const repaySum = -repayIdx.reduce((s, i) => s + opRaw(ops[i]), 0);
  // the exact-fit loop reads the USDT ATA post-state — USDT-only optimization;
  // other stables (incl. Token-2022 USDGO) take the plain build, dust and all
  if (debtMint !== USDT_MINT || availableRaw == null || !repayIdx.length || repaySum !== Math.floor(availableRaw)) {
    return buildLendTx(ops);
  }

  const raws = ops.map(opRaw);
  const largestRepay = () => {
    let li = repayIdx[0];
    for (const i of repayIdx) if (Math.abs(raws[i]) > Math.abs(raws[li])) li = i;
    return li;
  };
  const opsWith = (r: number[]) => ops.map((o, i) => ({ ...o, deltaRawUsdt: r[i] }));

  let best: { results: LendTxResult[]; postRaw: number } | null = null;
  let addsLeft = 2;
  // stay well inside the 60 s function limit (each rebuild hits the Jupiter API)
  const deadline = Date.now() + 40_000;
  for (let iter = 0; iter < 12 && Date.now() < deadline; iter++) {
    const results = await buildLendTx(opsWith(raws));
    const sim = await simulateUsdtPost(results[results.length - 1].txB64);
    if (sim.ok) {
      const post = sim.postRaw ?? 0;
      if (!best || post < best.postRaw) best = { results, postRaw: post };
      if (post === 0 || addsLeft <= 0) return best.results;
      addsLeft--;
      raws[largestRepay()] -= post; // repay raw is negative → repay `post` more
      continue;
    }
    if (isInsufficientFunds(sim)) {
      const li = largestRepay();
      if (raws[li] >= 0) return results; // can't shrink further without flipping sign
      raws[li] += 1; // repay 1 raw unit less and retry
      continue;
    }
    return results; // non-funding failure — let simulateOrFail report it
  }
  if (best) return best.results;
  throw new Error("lend repay fit failed: no passing variant in time — tap Resume to retry");
}

/**
 * USDT transfer to the card deposit address: idempotent dest ATA create +
 * transferChecked from the wallet's USDT ATA. Same probe-sim → tight CU budget.
 */
export async function buildSpendTransferTx(
  amount: number,
  card: SpendCard = "jupiter",
  mint: string = USDT_MINT,
): Promise<LendTxResult> {
  const connection = rpc();
  // card stables are all 6-decimal (USDT, USDC)
  const raw = Math.round(amount * 10 ** DECIMALS);
  if (!(raw > 0)) throw new Error("spend-transfer: amount must be > 0");
  const dest = SPEND_CARDS[card] ?? SPEND_CARDS.jupiter;
  const tokenMint = new PublicKey(mint);
  const walletAta = getAssociatedTokenAddressSync(tokenMint, WALLET_PUB);
  const destPub = new PublicKey(dest.address);
  // Jupiter's spend address is off-curve (PDA) → allowOwnerOffCurve required;
  // Nexo's deposit address is a regular on-curve wallet.
  const destAta = getAssociatedTokenAddressSync(tokenMint, destPub, dest.offCurve);
  const ixs = [
    createAssociatedTokenAccountIdempotentInstruction(WALLET_PUB, destAta, destPub, tokenMint),
    createTransferCheckedInstruction(walletAta, tokenMint, destAta, WALLET_PUB, raw, DECIMALS),
  ];
  return finalizeTx(connection, ixs);
}

/** SPL balance of `mint` held by an arbitrary owner (parsed token accounts). */
// ---------- Jupiter swap ----------

export interface SwapQuote {
  inputMint: string;
  outputMint: string;
  inAmount: number; // raw
  outAmount: number; // raw
  /** verbatim API response — required by /swap (string amounts) */
  raw: Record<string, unknown>;
}

export async function jupQuote(
  inputMint: string,
  outputMint: string,
  amount: number,
  swapMode: "ExactIn" | "ExactOut",
  slippageBps = 1,
  maxAccounts?: number,
): Promise<SwapQuote> {
  const qs = new URLSearchParams({
    inputMint,
    outputMint,
    amount: String(Math.round(amount)),
    swapMode,
    slippageBps: String(slippageBps),
  });
  if (maxAccounts != null) qs.set("maxAccounts", String(maxAccounts));
  // Jupiter rate-limits bursts (restore sizing fires several quotes in a row)
  let res: Response | null = null;
  let lastErr = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise(r => setTimeout(r, 1200 * attempt));
    res = await fetch(`${JUP_SWAP_API}/quote?${qs}`, {
      headers: { "x-api-key": jupKey() },
      signal: AbortSignal.timeout(FETCH_MS),
    });
    if (res.status !== 429) break;
    lastErr = "HTTP 429";
  }
  if (!res || !res.ok) {
    const body = res ? await res.text().catch(() => "") : "";
    throw new Error(`jup quote → ${lastErr || `HTTP ${res?.status}`}: ${body.slice(0, 160)}`);
  }
  const raw = (await res.json()) as Record<string, unknown>;
  return {
    inputMint,
    outputMint,
    inAmount: Number(raw.inAmount),
    outAmount: Number(raw.outAmount),
    raw,
  };
}

/**
 * Jupiter has no ExactOut routes for USDG↔USDT — size the Kamino withdraw with an
 * ExactIn probe instead: quote ~usdtOut USDG→USDT, derive the rate, add 0.01%.
 */
export async function sizeUsdgForUsdt(usdtOut: number): Promise<{ usdg: number; rate: number }> {
  return sizeUsdgForToken(USDT_MINT, usdtOut);
}

/** USDG input needed for `targetOut` units of any token — ExactIn probe sizing
 *  (Jupiter has no ExactOut routes for USDG pairs). Same-decimals stables only. */
export async function sizeUsdgForToken(outMint: string, targetOut: number): Promise<{ usdg: number; rate: number }> {
  const probe = await jupQuote(USDG_MINT, outMint, Math.max(1, Math.round(targetOut * 1e6)), "ExactIn");
  const rate = probe.outAmount / probe.inAmount; // target raw per USDG raw
  if (!(rate > 0)) throw new Error("jup quote: zero rate");
  const usdgRaw = Math.ceil((targetOut * 1e6 * 1.0001) / rate);
  return { usdg: usdgRaw / 1e6, rate };
}

const CB_PROGRAM = ComputeBudgetProgram.programId.toBase58();

/** Read CU limit + SetComputeUnitPrice index from a compiled tx message. */
function computeBudgetIxs(tx: VersionedTransaction) {
  const msg: any = tx.message;
  const keys = msg.staticAccountKeys ?? msg.accountKeys;
  const ixs = msg.compiledInstructions ?? msg.instructions ?? [];
  let limit = 0;
  let priceIdx = -1;
  ixs.forEach((ix: any, i: number) => {
    const prog = keys[ix.programIdIndex]?.toBase58?.() ?? keys[ix.programIdIndex];
    if (prog !== CB_PROGRAM) return;
    const d = Buffer.isBuffer(ix.data) ? ix.data : Buffer.from(ix.data ?? []);
    if (d[0] === 2) limit = d.readUInt32LE(1);
    if (d[0] === 3) priceIdx = i;
  });
  return { ixs, keys, limit, priceIdx };
}

/**
 * Jupiter builds the swap tx with whatever CU limit it wants — we can't know it
 * upfront, so request price=1, then rewrite the SetComputeUnitPrice instruction
 * in place to floor(1 lamport / cuLimit). Same ix, same byte length.
 */
async function rewriteSwapPriority(txB64: string): Promise<string> {
  const tx = deserializeTx(txB64);
  const { ixs, limit, priceIdx } = computeBudgetIxs(tx);
  if (limit > 0 && priceIdx >= 0) {
    const micro = priorityMicroLamports(limit);
    const d = Buffer.alloc(9);
    d[0] = 3; // SetComputeUnitPrice
    d.writeBigUInt64LE(BigInt(micro), 1);
    ixs[priceIdx].data = new Uint8Array(d);
    return Buffer.from(tx.serialize()).toString("base64");
  }
  // no usable budget ixs — rebuild via decompile with our own probe-sim budget
  const { instructions, alts } = await decompileTx(tx);
  const rebuilt = await finalizeTx(rpc(), instructions, alts);
  return rebuilt.txB64;
}

/** Decompile a (possibly v0+ALT) tx into instructions + lookup tables for rebuilding. */
async function decompileTx(tx: VersionedTransaction): Promise<{
  instructions: TransactionInstruction[];
  alts: AddressLookupTableAccount[];
}> {
  const connection = rpc();
  const msg: any = tx.message;
  const alts: AddressLookupTableAccount[] = [];
  for (const l of msg.addressTableLookups ?? []) {
    const addr = l.accountKey?.toBase58?.() ?? l.accountKey;
    const res = await connection.getAddressLookupTable(new PublicKey(addr));
    if (!res.value) throw new Error(`address lookup table ${addr} not found`);
    alts.push(res.value);
  }
  const decompiled = TransactionMessage.decompile(msg, { addressLookupTableAccounts: alts });
  return { instructions: decompiled.instructions, alts };
}

export async function buildSwapTx(
  inputMint: string,
  outputMint: string,
  amountRaw: number,
  swapMode: "ExactIn" | "ExactOut" = "ExactIn",
  slippageBps = 1,
): Promise<{ txB64: string; size: number; quote: SwapQuote }> {
  const quote = await jupQuote(inputMint, outputMint, amountRaw, swapMode, slippageBps);
  const post = (feeField: Record<string, unknown>) =>
    fetch(`${JUP_SWAP_API}/swap`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": jupKey() },
      body: JSON.stringify({
        quoteResponse: quote.raw,
        userPublicKey: WALLET,
        dynamicComputeUnitLimit: true,
        ...feeField,
      }),
      signal: AbortSignal.timeout(FETCH_MS),
    });
  // price=1 placeholder — rewritten to the fixed 1-lamport fee after build
  let res = await post({ computeUnitPriceMicroLamports: 1 });
  let b64: string | undefined;
  if (res.ok) {
    b64 = ((await res.json()) as any)?.swapTransaction;
  }
  if (!b64) {
    // fallback: Jupiter's capped medium priority level
    res = await post({
      prioritizationFeeLamports: { priorityLevelWithMaxLamports: { priorityLevel: "medium", maxLamports: 1 } },
    });
    if (!res.ok) throw new Error(`jup swap → HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    b64 = ((await res.json()) as any)?.swapTransaction;
    if (!b64) throw new Error("jup swap: no swapTransaction");
    return { txB64: b64, size: Buffer.from(b64, "base64").length, quote };
  }
  const txB64 = await rewriteSwapPriority(b64);
  return { txB64, size: Buffer.from(txB64, "base64").length, quote };
}

// ---------- Kamino KTX ----------

export async function buildKaminoTx(
  action: "deposit" | "withdraw",
  amount: number,
  reserve: string,
): Promise<{ txB64: string; size: number }> {
  const res = await fetch(`${KAMINO_KTX}/${action}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      wallet: WALLET,
      market: KAMINO_MARKET,
      reserve,
      amount: amount.toFixed(DECIMALS),
    }),
    signal: AbortSignal.timeout(FETCH_MS),
  });
  if (!res.ok) throw new Error(`kamino ${action} → HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const body: any = await res.json();
  const b64 = body.transaction ?? body.tx ?? body.swapTransaction;
  if (!b64) throw new Error(`kamino ${action}: no transaction in response (${JSON.stringify(Object.keys(body))})`);

  // KTX txs carry SetComputeUnitLimit 1M and NO price → zero priority fee, never
  // lands. Decompile, strip ComputeBudget ixs, rebuild with our probe-sim budget.
  const connection = rpc();
  const tx = deserializeTx(b64);
  const { instructions, alts } = await decompileTx(tx);
  const ixs = instructions.filter(ix => ix.programId.toBase58() !== CB_PROGRAM);
  if (!ixs.length) throw new Error(`kamino ${action}: no instructions after stripping compute budget`);
  const built = await finalizeTx(connection, ixs, alts);
  if (built.size > MAX_TX_BYTES) throw new Error(`kamino ${action}: tx too large (${built.size} B)`);
  return { txB64: built.txB64, size: built.size };
}

// ---------- simulate / send ----------

export function deserializeTx(b64: string): VersionedTransaction {
  const raw = Buffer.from(b64, "base64");
  try {
    return VersionedTransaction.deserialize(raw);
  } catch {
    // jup/kamino may return legacy txs — rewrap as v0
    const legacy = Transaction.from(raw);
    return new VersionedTransaction(legacy.compileMessage());
  }
}

export async function simulateTx(txB64: string) {
  const connection = rpc();
  const tx = deserializeTx(txB64);
  const sim = await connection.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true });
  return {
    ok: sim.value.err === null,
    err: sim.value.err,
    logsTail: (sim.value.logs ?? []).slice(-12),
    unitsConsumed: sim.value.unitsConsumed ?? null,
  };
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

export interface TxOutcome {
  signature: string;
  status: string;
  /** network fee paid in lamports — present once the tx is known to have landed (incl. failed txs) */
  feeLamports?: number;
}

/** Fee of a landed tx via getTransaction; a couple of retries while it indexes. Never throws. */
export async function fetchTxFee(connection: Connection, signature: string): Promise<number | undefined> {
  for (let i = 0; i < 3; i++) {
    try {
      const tx = await connection.getTransaction(signature, {
        commitment: "confirmed",
        maxSupportedTransactionVersion: 0,
      });
      const fee = tx?.meta?.fee;
      if (typeof fee === "number" && Number.isFinite(fee)) return fee;
    } catch {
      /* not indexed yet or RPC hiccup — retry */
    }
    if (i < 2) await sleep(1000);
  }
  return undefined;
}

/**
 * Poll a signature for up to ~40 s, rebroadcasting the raw tx each round and
 * checking blockhash expiry. Never throws on timeout — returns "pending"/"expired".
 */
async function confirmLoop(connection: Connection, signature: string, recentBlockhash: string): Promise<TxOutcome> {
  // a landed tx (confirmed/finalized/failed) always pays a fee — look it up,
  // but never let a missing tx record fail the send
  const landed = async (status: string): Promise<TxOutcome> => {
    const feeLamports = await fetchTxFee(connection, signature);
    return feeLamports == null ? { signature, status } : { signature, status, feeLamports };
  };
  const deadline = Date.now() + 40_000;
  while (Date.now() < deadline) {
    const st = await connection.getSignatureStatuses([signature], { searchTransactionHistory: false });
    const s = st.value[0];
    if (s?.confirmationStatus === "confirmed" || s?.confirmationStatus === "finalized") {
      return landed(s.err ? `failed: ${JSON.stringify(s.err)}` : s.confirmationStatus);
    }
    if (s?.err) return landed(`failed: ${JSON.stringify(s.err)}`);
    try {
      const valid = await connection.isBlockhashValid(recentBlockhash, { commitment: "processed" });
      if (valid.value === false) {
        // one last status check before declaring expiry
        const st2 = await connection.getSignatureStatuses([signature], { searchTransactionHistory: false });
        const s2 = st2.value[0];
        if (s2?.confirmationStatus === "confirmed" || s2?.confirmationStatus === "finalized") {
          return landed(s2.err ? `failed: ${JSON.stringify(s2.err)}` : s2.confirmationStatus);
        }
        if (s2?.err) return landed(`failed: ${JSON.stringify(s2.err)}`);
        // processed but not yet confirmed — it may still confirm, keep polling
        if (!s2) return { signature, status: "expired" };
      }
    } catch {
      /* RPC hiccup — keep polling */
    }
    await sleep(2000);
  }
  return { signature, status: "pending" };
}

export async function sendTxAndConfirm(txB64: string): Promise<TxOutcome> {
  const connection = rpc();
  const tx = deserializeTx(txB64);
  const raw = tx.serialize();
  const signature = txSignature(txB64);
  // sent once; the app never resends — the RPC node forwards it until it lands or expires
  await connection.sendRawTransaction(raw, { skipPreflight: true });
  return confirmLoop(connection, signature, tx.message.recentBlockhash);
}

/** Signature of a signed tx without sending (first signature = txid). */
export function txSignature(txB64: string): string {
  const tx = deserializeTx(txB64);
  const sig = tx.signatures[0];
  if (!sig || sig.every(b => b === 0)) throw new Error("tx has no signature");
  return bs58.encode(sig);
}

/**
 * Re-check a previously sent signed tx (no resend): poll until terminal.
 * Used by the client when `send` returned "pending" or on Resume.
 */
export async function statusTxAndConfirm(txB64: string): Promise<TxOutcome> {
  const connection = rpc();
  const tx = deserializeTx(txB64);
  const signature = txSignature(txB64);
  return confirmLoop(connection, signature, tx.message.recentBlockhash);
}

// ---------- restore ----------

export interface LendVaultPosition extends RestoreVaultInput {
  /** collateral held, raw supply-token units */
  supplyRaw: number;
  supplyDecimals: number;
  debtMint: string;
  debtSymbol: string;
  debtDecimals: number;
}

/** Like fetchLendPositions but keeps positions with any collateral (debt may be 0)
 *  and exposes supply price/decimals + liquidation threshold for restore guards. */
export async function fetchLendVaultPositions(): Promise<LendVaultPosition[]> {
  const targets = await effectiveLtvTargets();
  let res: Response | null = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise(r => setTimeout(r, 1200 * attempt));
    res = await fetch(`${JUP_LEND_API}/borrow/positions?users=${WALLET}`, {
      headers: { "x-api-key": jupKey() },
      signal: AbortSignal.timeout(FETCH_MS),
    });
    if (res.status !== 429) break;
  }
  if (!res || !res.ok) throw new Error(`jupiter lend positions → HTTP ${res?.status}`);
  const data: any = await res.json();
  const list: any[] = Array.isArray(data) ? data : (data?.positions ?? data?.data ?? []);
  const out: LendVaultPosition[] = [];
  for (const pos of list) {
    const vault = pos.vault ?? {};
    const supply = vault.supplyToken ?? {};
    const borrow = vault.borrowToken ?? {};
    const sym = String(supply.symbol ?? "");
    if (sym !== "JLP" && sym !== "JupSOL") continue;
    const stable = usdStable(String(borrow.symbol ?? ""));
    if (!stable) continue;
    const supplyRaw = Number(pos.supply ?? 0);
    if (!(supplyRaw > 0)) continue;
    const supplyDecimals = Number(supply.decimals ?? 6);
    const supplyAmount = supplyRaw / 10 ** supplyDecimals;
    const borrowDecimals = Number(borrow.decimals ?? 6);
    const vaultId = Number(pos.vaultId ?? vault.id ?? vault.vaultId);
    const positionId = Number(pos.id ?? pos.positionId);
    if (!Number.isFinite(vaultId) || !Number.isFinite(positionId)) continue;
    out.push({
      key: sym,
      vaultId,
      positionId,
      collateralUsd: supplyAmount * Number(supply.price ?? 0),
      debt: Number(pos.borrow ?? 0) / 10 ** borrowDecimals,
      debtPriceUsd: Number(borrow.price ?? 1),
      supplyAmount,
      supplyPriceUsd: Number(supply.price ?? 0),
      supplyRaw,
      supplyDecimals,
      liqThreshold: Number(vault.liquidationThreshold ?? 0) / 1000,
      collateralFactor: Number(vault.collateralFactor ?? 0) / 1000 || undefined,
      target: targets[sym] ?? 0,
      debtMint: String(borrow.address ?? stable.mint),
      debtSymbol: stable.symbol,
      debtDecimals: Number(borrow.decimals ?? stable.decimals),
    });
  }
  return out;
}

/**
 * Size the source amount for a desired target amount: ExactIn quote target→source
 * of T gives an approximate input S0, then source→target of S0 gives the rate;
 * required input = ceil(T / rate × (1 + slippageBps/10_000)) raw — the swap still
 * yields ≥ target at worst-case slippage (stable pairs: 0.01%, volatile: 0.05%).
 */
export async function sizeSourceForTarget(
  targetToken: RestoreToken,
  sourceToken: RestoreToken,
  targetAmount: number,
  slippageBps?: number,
): Promise<{ sourceAmount: number; estTargetOut: number }> {
  const t = RESTORE_TOKENS[targetToken];
  const s = RESTORE_TOKENS[sourceToken];
  const T_raw = Math.round(targetAmount * 10 ** t.decimals);
  const q1 = await jupQuote(t.mint, s.mint, T_raw, "ExactIn");
  const S0 = q1.outAmount;
  if (!(S0 > 0)) throw new Error("restore quote: zero source output");
  const q2 = await jupQuote(s.mint, t.mint, S0, "ExactIn");
  const T0 = q2.outAmount;
  if (!(T0 > 0)) throw new Error("restore quote: zero target output");
  const rate = T0 / S0; // target raw per source raw
  const buffer = 1 + slippageBpsFor(s.mint, t.mint, slippageBps) / 10_000;
  const sourceRaw = Math.ceil((T_raw / rate) * buffer);
  return { sourceAmount: sourceRaw / 10 ** s.decimals, estTargetOut: T0 / 10 ** t.decimals };
}

/**
 * Mint-based generalization of sizeSourceForTarget — the borrow-conversion path
 * deals with arbitrary vault debt tokens that are not in RESTORE_TOKENS.
 */
export async function sizeMintSwapForTarget(opts: {
  targetMint: string;
  targetDecimals: number;
  sourceMint: string;
  sourceDecimals: number;
  targetAmount: number;
  slippageBps?: number;
}): Promise<{ sourceAmount: number; estTargetOut: number }> {
  const T_raw = Math.round(opts.targetAmount * 10 ** opts.targetDecimals);
  const q1 = await jupQuote(opts.targetMint, opts.sourceMint, T_raw, "ExactIn");
  const S0 = q1.outAmount;
  if (!(S0 > 0)) throw new Error("quote: zero source output");
  const q2 = await jupQuote(opts.sourceMint, opts.targetMint, S0, "ExactIn");
  const T0 = q2.outAmount;
  if (!(T0 > 0)) throw new Error("quote: zero target output");
  const rate = T0 / S0;
  const buffer = 1 + slippageBpsFor(opts.sourceMint, opts.targetMint, opts.slippageBps) / 10_000;
  const sourceRaw = Math.ceil((T_raw / rate) * buffer);
  return { sourceAmount: sourceRaw / 10 ** opts.sourceDecimals, estTargetOut: T0 / 10 ** opts.targetDecimals };
}

/** User's Jupiter Earn EURC balance (units) — 0 when no position is found. */
export async function fetchEarnEurc(): Promise<number> {
  const res = await fetch(`${JUP_LEND_API}/earn/positions?users=${WALLET}`, {
    headers: { "x-api-key": jupKey() },
    signal: AbortSignal.timeout(FETCH_MS),
  });
  if (!res.ok) throw new Error(`jupiter earn positions → HTTP ${res.status}`);
  const data: any = await res.json();
  const list: any[] = Array.isArray(data) ? data : (data?.positions ?? data?.data ?? []);
  for (const pos of list) {
    const token = pos.token ?? {};
    const symbol = String(token.asset?.symbol ?? token.symbol ?? "");
    if (symbol !== "EURC") continue;
    return Number(pos.underlyingAssets ?? 0) / 10 ** Number(token.decimals ?? 6);
  }
  return 0;
}

export async function getRestorePlan(
  target: RestoreTarget,
  source: RestoreSource,
  amount: number,
  direction: "buy" | "sell" = "buy",
  slippageBps?: number,
): Promise<RebalancePlan> {
  const [vaults, kamino] = await Promise.all([fetchLendVaultPositions(), fetchKaminoUsdg()]);
  const empty = (error: string): RebalancePlan => ({ positions: [], stages: [], kaminoUsdg: kamino.amount, error });
  const combos = direction === "sell" ? RESTORE_SELL_COMBOS : RESTORE_COMBOS;
  if (!combos[target]?.includes(source)) {
    const side = source === "kamino" ? "Kamino USDG" : source === "eurc" ? "Jupiter Earn EURC" : "Lend JLP";
    return empty(
      direction === "sell"
        ? `Cannot sell ${target.toUpperCase()} to ${side}`
        : `Cannot restore ${target.toUpperCase()} from ${side}`,
    );
  }
  if (!Number.isFinite(amount) || amount <= 0) return empty("Amount must be > 0");
  const jlp = vaults.find(v => v.key === "JLP");
  const jupsol = vaults.find(v => v.key === "JupSOL");

  // the row token's loose wallet balance counts toward the diff — the server
  // re-reads it, the client's number is never trusted
  const rowMint = RESTORE_TOKENS[target === "usd" ? "usdg" : target].mint;
  const walletBal = await walletTokenBalance(rpc(), rowMint).catch(() => 0);

  if (direction === "sell") {
    const inToken: RestoreToken = target === "usd" ? "usdg" : target;
    const outToken: RestoreToken = source === "kamino" ? "usdg" : "jlp";
    const tin = RESTORE_TOKENS[inToken];
    const tout = RESTORE_TOKENS[outToken];
    const q = await jupQuote(tin.mint, tout.mint, Math.round(amount * 10 ** tin.decimals), "ExactIn").catch(() => null);
    if (!q || !(q.outAmount > 0)) return empty("No swap route for this pair");
    const estOut = q.outAmount / 10 ** tout.decimals;
    const sourceUsd = outToken === "usdg" ? estOut : estOut * (jlp?.supplyPriceUsd ?? 0);
    const earnEurc = target === "eurc" ? await fetchEarnEurc().catch(() => 0) : undefined;
    return buildRestorePlan({
      target,
      source,
      direction,
      amount,
      sourceAmount: amount,
      sourceUsd,
      jlp,
      jupsol,
      kaminoUsdg: kamino.amount,
      estTargetOut: estOut,
      earnEurc,
      slippageBps: slippageBpsFor(tin.mint, tout.mint, slippageBps),
      walletBal,
    });
  }

  const targetToken: RestoreToken = target === "usd" ? "usdg" : target;
  const sourceToken: RestoreToken = source === "kamino" ? "usdg" : source === "eurc" ? "eurc" : "jlp";
  // buy the FULL diff — the wallet balance is already counted in the diff, so
  // sizing only the remainder would leave a residual shortfall; the deposit
  // stage sweeps the wallet balance into the target as well
  const sized = await sizeSourceForTarget(targetToken, sourceToken, amount, slippageBps).catch(() => null);
  if (!sized) return empty("No swap route for this pair");
  // eurc source: USD value for the 20k cap comes from a probe quote into USDG
  // (no price oracle server-side — quotes are the house conversion source)
  let eurcUsd: number | null = null;
  if (source === "eurc") {
    const probe = await jupQuote(
      RESTORE_TOKENS.eurc.mint,
      RESTORE_TOKENS.usdg.mint,
      Math.max(1, Math.round(sized.sourceAmount * 10 ** RESTORE_TOKENS.eurc.decimals)),
      "ExactIn",
    ).catch(() => null);
    if (!probe || !(probe.outAmount > 0)) return empty("No swap route for this pair");
    eurcUsd = probe.outAmount / 10 ** RESTORE_TOKENS.usdg.decimals;
  }
  const sourceUsd =
    source === "kamino"
      ? sized.sourceAmount
      : source === "eurc"
        ? (eurcUsd ?? 0)
        : sized.sourceAmount * (jlp?.supplyPriceUsd ?? 0);
  const earnEurc = source === "eurc" ? await fetchEarnEurc().catch(() => 0) : undefined;
  return buildRestorePlan({
    target,
    source,
    amount,
    sourceAmount: sized.sourceAmount,
    sourceUsd,
    jlp,
    jupsol,
    kaminoUsdg: kamino.amount,
    estTargetOut: sized.estTargetOut,
    earnEurc,
    slippageBps: slippageBpsFor(RESTORE_TOKENS[sourceToken].mint, RESTORE_TOKENS[targetToken].mint, slippageBps),
    walletBal,
  });
}

/** Lend collateral deposit (colRaw > 0) / withdraw (colRaw < 0) — same finalize path as debt ops. */
export async function buildLendCollateralTx(op: {
  vaultId: number;
  positionId: number;
  colRaw: number;
}): Promise<LendTxResult> {
  const connection = rpc();
  const { ixs, alts } = await lendTxForOps(connection, [
    { vaultId: op.vaultId, positionId: op.positionId, deltaUsdt: 0, colRaw: op.colRaw },
  ]);
  if (!ixs.length) throw new Error("lend collateral: no instructions");
  const tx = await finalizeTx(connection, ixs, alts);
  if (tx.size > MAX_TX_BYTES) throw new Error(`lend collateral tx too large (${tx.size} B)`);
  return tx;
}

/**
 * Borrow `debtRaw` raw debt-token units against a lend position — operate with
 * a positive debt delta and zero collateral movement. The borrowed tokens land
 * in the wallet's ATA of the debt mint, created idempotently first (the SDK's
 * ATA setup only covers collateral moves).
 */
export async function buildLendBorrowTx(op: {
  vaultId: number;
  positionId: number;
  debtRaw: number;
  debtMint: string;
}): Promise<LendTxResult> {
  const connection = rpc();
  const { ixs, alts } = await lendTxForOps(connection, [
    { vaultId: op.vaultId, positionId: op.positionId, deltaUsdt: 0, deltaRawUsdt: op.debtRaw },
  ]);
  if (!ixs.length) throw new Error("lend borrow: no instructions");
  const mint = new PublicKey(op.debtMint);
  const ataIx = createAssociatedTokenAccountIdempotentInstruction(
    WALLET_PUB,
    getAssociatedTokenAddressSync(mint, WALLET_PUB),
    WALLET_PUB,
    mint,
  );
  const tx = await finalizeTx(connection, [ataIx, ...ixs], alts);
  if (tx.size > MAX_TX_BYTES) throw new Error(`lend borrow tx too large (${tx.size} B)`);
  return tx;
}

/** Jupiter Earn deposit of `amountRaw` raw EURC units. */
export async function buildEarnDepositTx(amountRaw: number): Promise<LendTxResult> {
  const connection = rpc();
  const eurcMint = new PublicKey(RESTORE_TOKENS.eurc.mint);
  const { ixs } = await getDepositIxs({
    amount: new BN(Math.round(amountRaw)),
    asset: eurcMint,
    signer: WALLET_PUB,
    connection,
    market: "main",
    includeATASetup: true,
  });
  const ataIx = createAssociatedTokenAccountIdempotentInstruction(
    WALLET_PUB,
    getAssociatedTokenAddressSync(eurcMint, WALLET_PUB),
    WALLET_PUB,
    eurcMint,
  );
  const tx = await finalizeTx(connection, [ataIx, ...ixs]);
  if (tx.size > MAX_TX_BYTES) throw new Error(`earn deposit tx too large (${tx.size} B)`);
  return tx;
}

/** Jupiter Earn withdraw of `amountRaw` raw EURC units back to the wallet ATA. */
export async function buildEarnWithdrawTx(amountRaw: number): Promise<LendTxResult> {
  const connection = rpc();
  const eurcMint = new PublicKey(RESTORE_TOKENS.eurc.mint);
  const { ixs } = await getWithdrawIxs({
    amount: new BN(Math.round(amountRaw)),
    asset: eurcMint,
    signer: WALLET_PUB,
    connection,
    market: "main",
    includeATASetup: true,
  });
  const tx = await finalizeTx(connection, ixs);
  if (tx.size > MAX_TX_BYTES) throw new Error(`earn withdraw tx too large (${tx.size} B)`);
  return tx;
}

/** Every position the wallet holds in any Jupiter Lend vault (raw API rows). */
export async function fetchAllLendPositions(): Promise<
  {
    vaultId: number;
    positionId: number;
    supplyRaw: number;
    borrowRaw: number;
    supplySymbol: string;
    borrowSymbol: string;
  }[]
> {
  let res: Response | null = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise(r => setTimeout(r, 1200 * attempt));
    try {
      res = await fetch(`${JUP_LEND_API}/borrow/positions?users=${WALLET}`, {
        headers: { "x-api-key": jupKey() },
        signal: AbortSignal.timeout(FETCH_MS),
      });
      if (res.ok) break;
    } catch {
      /* retried */
    }
  }
  if (!res?.ok) throw new Error(`jupiter lend positions → HTTP ${res?.status ?? "fetch failed"}`);
  const data: any = await res.json();
  const list: any[] = Array.isArray(data) ? data : (data?.positions ?? data?.data ?? []);
  return list.map(pos => ({
    vaultId: Number(pos.vaultId ?? pos.vault?.id ?? pos.vault?.vaultId),
    positionId: Number(pos.id ?? pos.positionId),
    supplyRaw: Number(pos.supply ?? 0),
    borrowRaw: Number(pos.borrow ?? 0),
    supplySymbol: String(pos.vault?.supplyToken?.symbol ?? ""),
    borrowSymbol: String(pos.vault?.borrowToken?.symbol ?? ""),
  }));
}

// ---------------------------------------------------------------------------
// Counterparty switch — shared helpers
// ---------------------------------------------------------------------------

interface JupIxJson {
  programId: string;
  accounts: { pubkey: string; isSigner: boolean; isWritable: boolean }[];
  data: string;
}

const ixFromJson = (ix: JupIxJson): TransactionInstruction =>
  new TransactionInstruction({
    programId: new PublicKey(ix.programId),
    keys: ix.accounts.map(a => ({ pubkey: new PublicKey(a.pubkey), isSigner: a.isSigner, isWritable: a.isWritable })),
    data: Buffer.from(ix.data, "base64"),
  });

/** POST /swap-instructions — raw instructions + ALT addresses, minus Jupiter's compute-budget ixs. */
// ---------- counterparty switch tx builders ----------

export interface SwitchMoveInput {
  fromVaultId: number;
  fromPositionId: number;
  toVaultId: number;
  /** 0 = create the position inside the tx */
  toPositionId: number;
  /** full collateral of the old position, raw supply-token units */
  colRaw: number;
  /** borrow B in the new vault, raw borrow-token units */
  borrowRaw: number;
}

/**
 * Seed-mode move — ONE tx: old vault repay max + withdraw max, then new vault
 * deposit the full collateral + borrow B (LTV preserved). Composition validated
 * by the flashloan spike: the same operate pair executes within account/size caps.
 */
/** Fluid max-withdraw delivers a few raw units LESS than the position's displayed
 *  supply — share↔underlying truncation rounds the read up and the withdrawal down.
 *  An exact deposit of the scanned amount then fails mid-tx with a spurious
 *  "insufficient funds" (observed: exactly 1 unit short on 1e12). 1000 units is
 *  ~300× the worst rounding and still invisible dust (≪ 1¢ at any realistic price). */
const MAX_WITHDRAW_ROUNDING_MARGIN = 1_000;

export async function buildSwitchMoveTx(op: SwitchMoveInput): Promise<LendTxResult> {
  const connection = rpc();
  const close = await getOperateIx({
    vaultId: op.fromVaultId,
    positionId: op.fromPositionId,
    colAmount: new BN(0),
    debtAmount: new BN(0),
    colAmountMode: "max",
    debtAmountMode: "max",
    connection,
    signer: WALLET_PUB,
    market: "main",
    includeATASetup: true,
  });
  const open = await getOperateIx({
    vaultId: op.toVaultId,
    positionId: op.toPositionId,
    colAmount: new BN(Math.max(0, Math.round(op.colRaw) - MAX_WITHDRAW_ROUNDING_MARGIN)),
    debtAmount: new BN(Math.round(op.borrowRaw)),
    connection,
    signer: WALLET_PUB,
    market: "main",
    includeATASetup: true,
  });
  const altMap = new Map<string, AddressLookupTableAccount>();
  for (const a of [...close.addressLookupTableAccounts, ...open.addressLookupTableAccounts]) {
    altMap.set(a.key.toBase58(), a);
  }
  const result = await finalizeTx(connection, [...close.ixs, ...open.ixs], [...altMap.values()]);
  if (result.size > MAX_TX_BYTES) throw new Error(`switch-move tx too big: ${result.size} bytes`);
  return result;
}

export interface SwitchShiftInput {
  fromVaultId: number;
  fromPositionId: number;
  toVaultId: number;
  toPositionId: number;
  /** collateral to move this tour, raw supply-token units */
  withdrawColRaw: number;
  /** borrow on the new vault, raw borrow-token units — 0 for the closeout shift */
  borrowRaw: number;
  /** closeout: withdraw everything (max mode), no borrow */
  closeout?: boolean;
}

/** Loop-mode shift — ONE tx: withdraw collateral from the old vault, deposit it
 *  in the new vault and borrow against it (nothing repaid yet). */
export async function buildSwitchShiftTx(op: SwitchShiftInput): Promise<LendTxResult> {
  const connection = rpc();
  const withdraw = await getOperateIx({
    vaultId: op.fromVaultId,
    positionId: op.fromPositionId,
    colAmount: op.closeout ? new BN(0) : new BN(-Math.round(op.withdrawColRaw)),
    debtAmount: new BN(0),
    colAmountMode: op.closeout ? "max" : undefined,
    connection,
    signer: WALLET_PUB,
    market: "main",
    includeATASetup: true,
  });
  const depositColRaw = op.closeout
    ? Math.max(0, Math.round(op.withdrawColRaw) - MAX_WITHDRAW_ROUNDING_MARGIN)
    : Math.round(op.withdrawColRaw);
  const deposit = await getOperateIx({
    vaultId: op.toVaultId,
    positionId: op.toPositionId,
    colAmount: new BN(depositColRaw),
    debtAmount: new BN(Math.round(op.borrowRaw)),
    connection,
    signer: WALLET_PUB,
    market: "main",
    includeATASetup: true,
  });
  const altMap = new Map<string, AddressLookupTableAccount>();
  for (const a of [...withdraw.addressLookupTableAccounts, ...deposit.addressLookupTableAccounts]) {
    altMap.set(a.key.toBase58(), a);
  }
  const result = await finalizeTx(connection, [...withdraw.ixs, ...deposit.ixs], [...altMap.values()]);
  if (result.size > MAX_TX_BYTES) throw new Error(`switch-shift tx too big: ${result.size} bytes`);
  return result;
}

export interface SwitchRepayInput {
  vaultId: number;
  positionId: number;
  inMint: string;
  outMint: string;
  /** ExactIn swap input, raw in-token units (the borrowed amount round-trip) */
  inAmountRaw: number;
  slippageBps?: number;
  /** exact repay in raw out-token units — the swap's otherAmountThreshold (non-final) */
  repayRaw?: number;
  /** final tour: repay max-mode, closes the old debt exactly */
  final?: boolean;
}

/**
 * Loop-mode repay — Jupiter swap new→old ExactIn + old-vault repay of the
 * guaranteed output in ONE tx when it fits; split into [swap, repay] otherwise
 * (the repay then covers the exact same threshold, present in the wallet).
 */
export async function buildSwitchRepayTx(op: SwitchRepayInput): Promise<LendTxResult[]> {
  const connection = rpc();
  const bps = op.slippageBps ?? 10;
  // thin books (USDGO) route only through multi-leg venues incompatible with a
  // tight maxAccounts cap — 20 keeps the tx lean, 40 still fits the lock budget
  // alongside the repay operate, uncapped is the last resort (auto-split below)
  let quote: SwapQuote | null = null;
  for (const cap of [20, 40, undefined] as (number | undefined)[]) {
    try {
      quote = await jupQuote(op.inMint, op.outMint, Math.round(op.inAmountRaw), "ExactIn", bps, cap);
      break;
    } catch (e) {
      if (!/NO_ROUTES_FOUND|No routes/i.test(String((e as any)?.message ?? e))) throw e;
    }
  }
  if (!quote) throw new Error("switch-repay: no swap route");
  const swap = await jupSwapInstructions(quote);
  const minOutRaw = Number((quote.raw as any)?.otherAmountThreshold ?? quote.outAmount);

  const repayParams = {
    vaultId: op.vaultId,
    positionId: op.positionId,
    connection,
    signer: WALLET_PUB,
    market: "main" as const,
    includeATASetup: true,
  };
  const repayIx = async () =>
    op.final
      ? getOperateIx({
          ...repayParams,
          colAmount: new BN(0),
          debtAmount: new BN(0),
          debtAmountMode: "max",
        })
      : getOperateIx({
          ...repayParams,
          colAmount: new BN(0),
          debtAmount: new BN(-Math.round(op.repayRaw ?? minOutRaw)),
        });

  const repay = await repayIx();
  const altMap = new Map<string, AddressLookupTableAccount>();
  for (const a of repay.addressLookupTableAccounts) altMap.set(a.key.toBase58(), a);
  for (const addr of swap.altAddresses) {
    if (altMap.has(addr)) continue;
    const acc = await connection.getAddressLookupTable(new PublicKey(addr)).catch(() => null);
    if (acc?.value) altMap.set(addr, acc.value);
  }
  const alts = [...altMap.values()];
  const combined = await finalizeTx(connection, [...swap.instructions, ...repay.ixs], alts);
  if (combined.size <= MAX_TX_BYTES) {
    // bytes fitting isn't enough — the runtime lock budget (64 accounts) can
    // still blow up on multi-leg routes: probe-sim and split when it does
    let lockFail = false;
    try {
      const probe = deserializeTx(combined.txB64);
      const res = await connection.simulateTransaction(probe, { sigVerify: false, replaceRecentBlockhash: true });
      lockFail = JSON.stringify(res.value.err ?? "").includes("TooManyAccountLocks");
    } catch {
      /* keep the combined tx — simulateOrFail reports anything real */
    }
    if (!lockFail) return [{ ...combined, split: false }];
  }

  // too big — split: swap alone, then the repay of the exact threshold
  const swapOnly = await finalizeTx(connection, swap.instructions, alts);
  if (swapOnly.size > MAX_TX_BYTES) throw new Error(`switch-repay swap tx too big: ${swapOnly.size} bytes`);
  const repayOnly = await finalizeTx(connection, repay.ixs, repay.addressLookupTableAccounts);
  if (repayOnly.size > MAX_TX_BYTES) throw new Error(`switch-repay repay tx too big: ${repayOnly.size} bytes`);
  return [
    { ...swapOnly, split: true },
    { ...repayOnly, split: true },
  ];
}

export async function jupSwapInstructions(quote: SwapQuote): Promise<{
  instructions: TransactionInstruction[];
  altAddresses: string[];
}> {
  const res = await fetch(`${JUP_SWAP_API}/swap-instructions`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": jupKey() },
    body: JSON.stringify({
      quoteResponse: quote.raw,
      userPublicKey: WALLET,
      dynamicComputeUnitLimit: true,
    }),
    signal: AbortSignal.timeout(FETCH_MS),
  });
  if (!res.ok) throw new Error(`jup swap-instructions → HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const body: any = await res.json();
  if (!body.swapInstruction) throw new Error("jup swap-instructions: no swapInstruction in response");
  const instructions: TransactionInstruction[] = [];
  for (const ix of body.setupInstructions ?? []) instructions.push(ixFromJson(ix));
  for (const ix of body.otherInstructions ?? []) instructions.push(ixFromJson(ix));
  instructions.push(ixFromJson(body.swapInstruction));
  if (body.cleanupInstruction) instructions.push(ixFromJson(body.cleanupInstruction));
  return { instructions, altAddresses: body.addressLookupTableAddresses ?? [] };
}

interface LendVaultMeta {
  id: number;
  supplyToken: { address: string; symbol: string; decimals: number; price: number };
  borrowToken: { address: string; symbol: string; decimals: number; price: number };
  collateralFactor: number; // per-mille
  minimumBorrowing: number; // raw
  borrowable: number; // raw
  borrowRate: number; // bps
}

export async function fetchLendVaultMeta(): Promise<LendVaultMeta[]> {
  const res = await fetch(`${JUP_LEND_API}/borrow/vaults`, { signal: AbortSignal.timeout(FETCH_MS) });
  if (!res.ok) throw new Error(`jupiter lend vaults → HTTP ${res.status}`);
  const data: any = await res.json();
  const list: any[] = Array.isArray(data) ? data : (data?.vaults ?? data?.data ?? []);
  return list.map(v => ({
    id: Number(v.id),
    supplyToken: {
      address: String(v.supplyToken?.address ?? ""),
      symbol: String(v.supplyToken?.symbol ?? ""),
      decimals: Number(v.supplyToken?.decimals ?? 6),
      price: Number(v.supplyToken?.price ?? 0),
    },
    borrowToken: {
      address: String(v.borrowToken?.address ?? ""),
      symbol: String(v.borrowToken?.symbol ?? ""),
      decimals: Number(v.borrowToken?.decimals ?? 6),
      price: Number(v.borrowToken?.price ?? 1),
    },
    collateralFactor: Number(v.collateralFactor ?? 0),
    minimumBorrowing: Number(v.minimumBorrowing ?? 0),
    borrowable: Number(v.borrowable ?? 0),
    borrowRate: Number(v.borrowRate ?? 0),
  }));
}
