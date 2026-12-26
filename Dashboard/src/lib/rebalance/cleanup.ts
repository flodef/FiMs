/**
 * Wallet cleanup — IO layer (scan + close-tx build) over cleanup-core.ts.
 *
 * Safety model (fail-closed everywhere):
 *  - jlEURC (the Jupiter Earn position — six figures), protocol tokens
 *    (FSOL/FiMs/FLiP) and every sheet-tracked mint are never sweepable nor
 *    burnable — the server re-validates at build time, the client is untrusted.
 *  - Jupiter Lend position receipts ("jupiter vault NN" NFTs) are never
 *    burnable: torching an active position receipt means losing control of the
 *    position. Recognition needs DAS metadata — when metadata is unavailable
 *    an NFT is EXCLUDED from closeable rather than risked.
 *  - Frozen accounts are untouchable (burn/close would fail anyway).
 *  - Empty-account closes are always safe: op builders recreate ATAs
 *    idempotently. At build time accounts that gained a balance since the scan
 *    are silently skipped, and spam burns require the exact scanned balance.
 */
import {
  createBurnInstruction,
  createCloseAccountInstruction,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import {
  ComputeBudgetProgram,
  PublicKey,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import {
  ACTIVE_MINTS,
  BACKING_MINTS,
  classifyAccounts,
  isNftShaped,
  JL_EURC_MINT,
  PROTOCOL_MINTS,
  STABLE_MINTS_ALL,
  decideSweepItem,
  TRACKED_MINTS,
  type CleanupPosition,
  type CleanupScan,
  type MetaLookup,
  type WalletTokenAccount,
} from "./cleanup-core.js";
import { RESTORE_TOKENS } from "./plan.js";
import { fetchLendVaultPositions, jupQuote, rpc, WALLET_PUB } from "./live.js";

const USDC_MINT_LOCAL = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const FETCH_MS = 15_000;

async function fetchAllTokenAccounts(): Promise<WalletTokenAccount[]> {
  const connection = rpc();
  const out: WalletTokenAccount[] = [];
  for (const programId of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
    const res = await connection.getParsedTokenAccountsByOwner(WALLET_PUB, { programId }, "confirmed");
    for (const a of res.value) {
      const parsed = a.account.data as { parsed?: { info?: any } };
      const info = parsed.parsed?.info;
      if (!info) continue;
      out.push({
        account: a.pubkey.toBase58(),
        mint: info.mint,
        decimals: Number(info.tokenAmount.decimals),
        amount: Number(info.tokenAmount.uiAmount ?? 0),
        amountRaw: String(info.tokenAmount.amount),
        state: String(info.state),
        lamports: a.account.lamports,
        programId: programId.toBase58(),
        space: Number((a.account.data as { space?: number }).space ?? 165),
      });
    }
  }
  return out;
}

/** Helius DAS getAssetBatch — mint → {name, symbol}; missing entries omitted. */
async function fetchAssetNames(mints: string[]): Promise<MetaLookup> {
  const out: MetaLookup = new Map();
  if (!mints.length) return out;
  try {
    const heliusUrl = process.env.HELIUS_API_KEY
      ? `https://mainnet.helius-rpc.com/?api-key=${process.env.HELIUS_API_KEY}`
      : null;
    if (!heliusUrl) return out;
    const res = await fetch(heliusUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAssetBatch", params: { ids: mints } }),
      signal: AbortSignal.timeout(FETCH_MS),
    });
    if (!res.ok) return out;
    const data: any = await res.json();
    for (const asset of data?.result ?? []) {
      if (!asset?.id) continue;
      out.set(asset.id, {
        name: String(asset.content?.metadata?.name ?? ""),
        symbol: String(asset.content?.metadata?.symbol ?? ""),
      });
    }
  } catch {
    /* metadata is best-effort — fail-closed handling happens at classification */
  }
  return out;
}

/** tiny concurrency pool for Jupiter quotes (rate-limit friendly) */
async function pool<T, R>(items: T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let idx = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (idx < items.length) {
        const i = idx++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

export async function cleanupScan(): Promise<CleanupScan> {
  const accounts = await fetchAllTokenAccounts();

  // pass 1 — resolve metadata for every non-zero untracked mint (jv protection + display)
  const nonZero = accounts.filter(a => a.amount > 0);
  const needMeta = [...new Set(nonZero.map(a => a.mint))];
  const meta = await fetchAssetNames(needMeta);

  const pre = classifyAccounts(accounts, meta);
  const items = [...pre.items];

  // pass 2 — quote sweep candidates (full balance → USDC) with a small pool
  const quoted = await pool(pre.sweepCandidates, 3, async a => {
    try {
      const q = await jupQuote(a.mint, USDC_MINT_LOCAL, Number(a.amountRaw), "ExactIn", 50);
      return { a, usd: (q.outAmount / 1e6) as number | null };
    } catch {
      return { a, usd: null as number | null };
    }
  });

  for (const { a, usd } of quoted) {
    const item = decideSweepItem(a, usd, meta);
    if (item) items.push(item);
  }

  // stable display ordering: sweep by value desc, then empty, then spam
  const rank = { sweep: 0, empty: 1, spam: 2 } as const;
  items.sort((x, y) => rank[x.kind] - rank[y.kind] || (y.usdValue ?? 0) - (x.usdValue ?? 0));

  // rent-reduction recovery — every over-funded account is a candidate, no
  // matter the mint or contents: withdrawExcessLamports only skims lamports
  // the rent reduction made excess, the token program computes it itself.
  // Frozen accounts stay out (edge case, not worth the risk assessment)
  let rent: CleanupScan["rent"];
  try {
    const connection = rpc();
    const sizes = [...new Set(accounts.map(a => a.space))];
    const minBySize = new Map<number, number>();
    for (const size of sizes) minBySize.set(size, await connection.getMinimumBalanceForRentExemption(size));
    const RENT_MIN_EXCESS = 100_000; // ~1.5¢ — below this the tx fee share eats the gain
    const cands = accounts
      .filter(a => a.state !== "frozen")
      .map(a => ({
        account: a.account,
        programId: a.programId,
        excessLamports: a.lamports - (minBySize.get(a.space) ?? 0),
      }))
      .filter(c => c.excessLamports >= RENT_MIN_EXCESS);
    if (cands.length) rent = { accounts: cands, totalLamports: cands.reduce((sum, c) => sum + c.excessLamports, 0) };
  } catch {
    rent = undefined; // rent scan is best-effort — never breaks the cleanup scan
  }

  // deposit destinations — best-effort: positions/balances enrich the cleanup
  // with the consolidation step, but a fetch failure must not break the scan
  let positions: CleanupPosition[] | undefined;
  try {
    const vaults = await fetchLendVaultPositions();
    positions = vaults.map(v => ({
      key: v.key,
      vaultId: v.vaultId,
      positionId: v.positionId,
      debtMint: v.debtMint,
      debtSymbol: v.debtSymbol,
      debtDecimals: v.debtDecimals,
      debt: v.debt,
      collateralUsd: v.collateralUsd,
      supplyPriceUsd: v.supplyPriceUsd,
    }));
  } catch {
    positions = undefined;
  }
  const targetBalances: Record<string, number> = {};
  for (const [k, t] of Object.entries(RESTORE_TOKENS)) {
    targetBalances[k] = accounts.filter(a => a.mint === t.mint).reduce((sum, a) => sum + a.amount, 0);
  }

  return {
    items,
    skipped: { frozen: pre.frozen, protected: pre.protectedCount },
    error: null,
    positions,
    targetBalances,
    rent,
  };
}

// ---------------------------------------------------------------------------
// close-accounts build — server-side re-validation of every item
// ---------------------------------------------------------------------------

export interface CloseItemInput {
  account: string;
  mint: string;
  expectRaw: string;
  kind: "empty" | "spam";
}

const CLOSE_PROGRAMS = new Set([TOKEN_PROGRAM_ID.toBase58(), TOKEN_2022_PROGRAM_ID.toBase58()]);

/**
 * Build one burn+close transaction. Every item is re-read live:
 *  - account must exist, be wallet-owned, initialized, and match its mint
 *  - empty items close only when still empty; spam items burn+close only when
 *    the balance is EXACTLY the scanned one and the mint passes the same
 *    protection rules as the scan (tracked/stable/jlEURC/jv-receipt excluded)
 * Items that no longer qualify are skipped — the tx fails only when nothing
 * closeable remains.
 */
export async function buildCloseAccountsTx(inputs: CloseItemInput[]): Promise<{
  txB64: string;
  size: number;
  closed: number;
  rentLamports: number;
}> {
  if (!inputs.length) throw new Error("close-accounts: no items");
  if (inputs.length > 15) throw new Error("close-accounts: too many items in one tx");
  const connection = rpc();

  const pubs = inputs.map(i => new PublicKey(i.account));
  const lives = await connection.getMultipleParsedAccounts(pubs, { commitment: "confirmed" });

  // metadata re-check for every non-empty burn — fail-closed like the scan
  const burnMints = [...new Set(inputs.filter(i => i.kind === "spam").map(i => i.mint))];
  const meta = await fetchAssetNames(burnMints);

  const ixs: TransactionInstruction[] = [];
  let closed = 0;
  let rentLamports = 0;

  for (let i = 0; i < inputs.length; i++) {
    const input = inputs[i];
    const accountInfo = lives.value[i];
    if (!accountInfo) continue; // already closed
    const parsed = (accountInfo.data as { parsed?: { info?: any } }).parsed?.info;
    if (!parsed) continue;
    if (parsed.owner !== WALLET_PUB.toBase58()) continue;
    if (parsed.mint !== input.mint) continue;
    if (parsed.state !== "initialized") continue;
    const rawNow = BigInt(parsed.tokenAmount.amount);
    const mint = new PublicKey(input.mint);
    const account = pubs[i];
    // the account's owner program IS the token program (spl or token-2022)
    const programId = (accountInfo as { owner: PublicKey }).owner;
    if (!CLOSE_PROGRAMS.has(programId.toBase58())) continue;

    // operationally-active mints are never closed regardless of kind — their
    // accounts are constantly reused, closing them is pure rent churn
    if (ACTIVE_MINTS.has(input.mint)) continue;

    const hardProtected =
      input.mint === JL_EURC_MINT ||
      PROTOCOL_MINTS.has(input.mint) ||
      BACKING_MINTS.has(input.mint) ||
      TRACKED_MINTS.has(input.mint) ||
      STABLE_MINTS_ALL.has(input.mint);

    if (input.kind === "empty") {
      if (rawNow !== 0n) continue; // gained a balance since the scan — skip
      if (BigInt(input.expectRaw) !== 0n) continue;
    } else {
      // spam burn — strict validation
      if (hardProtected) continue;
      if (rawNow !== 0n) {
        if (rawNow !== BigInt(input.expectRaw)) continue; // balance changed — never burn more/less than reviewed
        const decimals = Number(parsed.tokenAmount.decimals);
        // NFT-shaped accounts are never burnable — out of cleanup scope
        // entirely (this also covers jupiter-vault position receipts, which
        // are all one-indivisible-unit NFTs)
        if (isNftShaped({ decimals, amountRaw: rawNow.toString() })) continue;
        // zero-decimals multi-unit assets still require positive metadata
        // proof they are not some position receipt — fail closed
        if (decimals === 0 && !meta.get(input.mint)) continue;
        ixs.push(createBurnInstruction(account, mint, WALLET_PUB, rawNow, [], programId));
      }
    }
    ixs.push(createCloseAccountInstruction(account, WALLET_PUB, WALLET_PUB, [], programId));
    closed++;
    rentLamports += accountInfo.lamports;
  }

  if (!closed) throw new Error("close-accounts: nothing closeable left (balances changed?)");

  const { blockhash } = await connection.getLatestBlockhash("confirmed");
  const msg = new TransactionMessage({
    payerKey: WALLET_PUB,
    recentBlockhash: blockhash,
    instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }), ...ixs],
  }).compileToV0Message([]);
  const tx = new VersionedTransaction(msg);
  const raw = tx.serialize();
  return { txB64: Buffer.from(raw).toString("base64"), size: raw.length, closed, rentLamports };
}

// ---------------------------------------------------------------------------
// rent-recovery build — withdrawExcessLamports, validated live per account
// ---------------------------------------------------------------------------

export interface RentRecoveryInput {
  account: string;
  programId: string;
}

/** spl-token / token-2022 WithdrawExcessLamports — single-byte discriminator
 *  0x26, keys: source (writable), destination (writable), owner (signer).
 *  No amount parameter exists: the program itself computes and releases only
 *  the excess over the current rent-exempt minimum, which makes the operation
 *  safe by construction — tokens are untouchable through it. */
const WITHDRAW_EXCESS_LAMPORTS_DISC = 0x26;

/**
 * Build one rent-recovery transaction. Every account is re-read live:
 * still exists, wallet-owned, initialized, owned by the claimed token
 * program, and still holding a meaningful excess over the CURRENT minimum
 * (an account already skimmed since the scan is silently skipped — the
 * recoverable amount shrinks, never grows).
 */
export async function buildRentRecoveryTx(inputs: RentRecoveryInput[]): Promise<{
  txB64: string;
  size: number;
  count: number;
  rentLamports: number;
}> {
  if (!inputs.length) throw new Error("rent-recovery: no items");
  if (inputs.length > 25) throw new Error("rent-recovery: too many items in one tx");
  const connection = rpc();

  const pubs = inputs.map(i => new PublicKey(i.account));
  const lives = await connection.getMultipleParsedAccounts(pubs, { commitment: "confirmed" });

  const ixs: TransactionInstruction[] = [];
  let count = 0;
  let rentLamports = 0;
  const minBySize = new Map<number, number>();
  const minRent = async (size: number) => {
    let v = minBySize.get(size);
    if (v == null) {
      v = await connection.getMinimumBalanceForRentExemption(size);
      minBySize.set(size, v);
    }
    return v;
  };

  for (let i = 0; i < inputs.length; i++) {
    const input = inputs[i];
    const accountInfo = lives.value[i];
    if (!accountInfo) continue;
    const programId = (accountInfo as { owner: PublicKey }).owner;
    if (!CLOSE_PROGRAMS.has(programId.toBase58())) continue;
    if (programId.toBase58() !== input.programId) continue;
    const parsed = (accountInfo.data as { parsed?: { info?: any } }).parsed?.info;
    if (!parsed) continue;
    if (parsed.owner !== WALLET_PUB.toBase58()) continue;
    const space = Number((accountInfo.data as { space?: number }).space ?? 165);
    const excess = accountInfo.lamports - (await minRent(space));
    if (excess < 50_000) continue; // already recovered or dust — not worth an ix
    ixs.push(
      new TransactionInstruction({
        programId,
        keys: [
          { pubkey: pubs[i], isSigner: false, isWritable: true },
          { pubkey: WALLET_PUB, isSigner: false, isWritable: true },
          { pubkey: WALLET_PUB, isSigner: true, isWritable: false },
        ],
        data: Buffer.from([WITHDRAW_EXCESS_LAMPORTS_DISC]),
      }),
    );
    count++;
    rentLamports += excess;
  }

  if (!count) throw new Error("rent-recovery: nothing recoverable left (already skimmed?)");

  const { blockhash } = await connection.getLatestBlockhash("confirmed");
  const msg = new TransactionMessage({
    payerKey: WALLET_PUB,
    recentBlockhash: blockhash,
    instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 300_000 }), ...ixs],
  }).compileToV0Message([]);
  const tx = new VersionedTransaction(msg);
  const raw = tx.serialize();
  return { txB64: Buffer.from(raw).toString("base64"), size: raw.length, count, rentLamports };
}
