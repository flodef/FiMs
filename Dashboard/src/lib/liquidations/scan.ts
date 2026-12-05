/**
 * Server-side scanning orchestration for liquidation reconstruction.
 * Heavy read-only RPC work — results are cached (memory + durable KV) and
 * refreshed in the background; the API never scans synchronously.
 */
import { PublicKey } from "@solana/web3.js";
import BN from "bn.js";
import bs58 from "bs58";
import {
  groupByPosition,
  LIQUIDATE_IX_DISC,
  OPERATE_IX_DISC,
  parseLiquidateEvents,
  parseOperateEvents,
  VAULTS_PROGRAM,
  type PositionOp,
  type TickLiquidation,
} from "./engine.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface RpcResponse<T = unknown> {
  result?: T;
  error?: unknown;
}

/** Batch RPC with backoff — small batches, tolerant of Helius rate limits. */
export async function rpcBatch(calls: [string, unknown[]][], url: string, retries = 5): Promise<RpcResponse[]> {
  for (let a = 0; a < retries; a++) {
    if (a) await sleep(1000 * a);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(calls.map(([method, params], i) => ({ jsonrpc: "2.0", id: i, method, params }))),
      });
      const parsed = JSON.parse(await res.text());
      if (Array.isArray(parsed) && parsed.length === calls.length) return parsed as RpcResponse[];
    } catch {
      /* retry */
    }
  }
  return calls.map(() => ({ error: "failed" }));
}

async function rpc1<T>(method: string, params: unknown[], url: string): Promise<T | null> {
  const [r] = await rpcBatch([[method, params]], url);
  return (r?.result as T) ?? null;
}

/** Run async work over items with a small concurrency pool. */
async function pooled<T, R>(items: T[], size: number, fn: (item: T, idx: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(size, items.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

export interface SigInfo {
  signature: string;
  blockTime: number;
}

/** All signatures for an account, newest first, down to `cutoffTime` (unix seconds). */
export async function scanSignatures(addr: string, cutoffTime: number, url: string): Promise<SigInfo[]> {
  const out: SigInfo[] = [];
  let before: string | undefined;
  for (let page = 0; page < 15; page++) {
    const sigs = await rpc1<SigInfo[]>(
      "getSignaturesForAddress",
      [addr, { limit: 1000, ...(before ? { before } : {}) }],
      url,
    );
    if (!sigs?.length) break;
    out.push(...sigs.filter((s) => s.blockTime >= cutoffTime));
    const oldest = sigs[sigs.length - 1];
    if (oldest.blockTime < cutoffTime) break;
    before = oldest.signature;
    await sleep(150);
  }
  return out;
}

const vaultStatePdaCache = new Map<number, string>();
export function vaultStatePda(vaultId: number): string {
  let pda = vaultStatePdaCache.get(vaultId);
  if (!pda) {
    pda = PublicKey.findProgramAddressSync(
      [Buffer.from("vault_state"), new BN(vaultId).toArrayLike(Buffer, "le", 2)],
      new PublicKey(VAULTS_PROGRAM),
    )[0].toBase58();
    vaultStatePdaCache.set(vaultId, pda);
  }
  return pda;
}

interface TxMeta {
  blockTime: number;
  meta?: {
    logMessages?: string[];
    loadedAddresses?: { writable?: string[]; readonly?: string[] };
    preTokenBalances?: { accountIndex: number; mint: string; uiTokenAmount: { amount: string } }[];
    postTokenBalances?: { accountIndex: number; mint: string; uiTokenAmount: { amount: string } }[];
  };
  transaction: {
    message: {
      accountKeys: ({ pubkey: string } | string)[];
      instructions: { programId?: string; programIdIndex?: number; data?: string; accounts?: number[] }[];
    };
  };
}

function txAccounts(tx: TxMeta): { keys: string[]; all: string[] } {
  const keys = tx.transaction.message.accountKeys.map((k) => (typeof k === "string" ? k : k.pubkey));
  const la = tx.meta?.loadedAddresses ?? {};
  return { keys, all: [...keys, ...(la.writable ?? []), ...(la.readonly ?? [])] };
}

function ixProgram(ix: TxMeta["transaction"]["message"]["instructions"][number], keys: string[], all: string[]): string | undefined {
  return ix.programId ?? (ix.programIdIndex != null ? (all[ix.programIdIndex] ?? keys[ix.programIdIndex]) : undefined);
}

function isIx(ix: TxMeta["transaction"]["message"]["instructions"][number], keys: string[], all: string[], disc: Buffer): boolean {
  if (ixProgram(ix, keys, all) !== VAULTS_PROGRAM || !ix.data) return false;
  return Buffer.from(bs58.decode(ix.data)).subarray(0, 8).equals(disc);
}

/** Per-mint positive/negative token-flow sums within a tx (raw units).
 *  Net-per-mint is always ~zero (conservation), so flows are split by sign:
 *  the vault-side deltas dominate each direction in a liquidation tx. */
export function tokenFlows(tx: TxMeta): Map<string, { pos: number; neg: number }> {
  const flows = new Map<string, { pos: number; neg: number }>();
  const pre = tx.meta?.preTokenBalances ?? [];
  const post = tx.meta?.postTokenBalances ?? [];
  const byIdx = new Map<number, { mint: string; pre: number; post: number }>();
  for (const b of pre) byIdx.set(b.accountIndex, { mint: b.mint, pre: Number(b.uiTokenAmount.amount), post: 0 });
  for (const b of post) {
    const e = byIdx.get(b.accountIndex) ?? { mint: b.mint, pre: 0, post: 0 };
    e.post = Number(b.uiTokenAmount.amount);
    byIdx.set(b.accountIndex, e);
  }
  for (const { mint, pre: p, post: q } of byIdx.values()) {
    const e = flows.get(mint) ?? { pos: 0, neg: 0 };
    const d = q - p;
    if (d > 0) e.pos += d;
    else e.neg += d;
    flows.set(mint, e);
  }
  return flows;
}

/** Scan the wallet for operate events since `cutoffTime`. */
export async function scanOperates(wallet: string, cutoffTime: number, url: string): Promise<PositionOp[]> {
  const sigs = await scanSignatures(wallet, cutoffTime, url);
  const vaultByState = new Map<string, number>();
  for (let v = 0; v < 130; v++) vaultByState.set(vaultStatePda(v), v);
  const operates: (Omit<PositionOp, "tick"> & { finalTickAddr?: string })[] = [];
  const chunks: SigInfo[][] = [];
  for (let start = 0; start < sigs.length; start += 20) chunks.push(sigs.slice(start, start + 20));
  const processTxs = (chunk: SigInfo[], results: RpcResponse[]) => {
    const missing: SigInfo[] = [];
    for (let i = 0; i < results.length; i++) {
      const tx = results[i]?.result as TxMeta | undefined;
      if (!tx) {
        missing.push(chunk[i]);
        continue;
      }
      const { keys, all } = txAccounts(tx);
      const opIxs = tx.transaction.message.instructions.filter((ix) => isIx(ix, keys, all, OPERATE_IX_DISC));
      if (!opIxs.length) continue;
      const events = parseOperateEvents(tx.meta?.logMessages ?? []);
      for (let k = 0; k < opIxs.length; k++) {
        const ev = events[k];
        if (!ev) continue;
        const accAt = (n: number): string | undefined => {
          const ai = opIxs[k].accounts?.[n];
          return ai != null ? (all[ai] ?? keys[ai]) : undefined;
        };
        operates.push({
          sig: chunk[i].signature,
          time: tx.blockTime,
          nftId: ev.nftId,
          col: ev.col,
          debt: ev.debt,
          vaultId: accAt(7) ? vaultByState.get(accAt(7) as string) : undefined,
          finalTickAddr: accAt(14),
        });
      }
    }
    return missing;
  };
  // parallel pass, then a patient serial catch-up pass for rate-limited txs
  let missing: SigInfo[] = [];
  await pooled(chunks, 3, async (chunk) => {
    const results = await rpcBatch(
      chunk.map((s) => ["getTransaction", [s.signature, { encoding: "json", maxSupportedTransactionVersion: 0 }]]),
      url,
    );
    missing.push(...processTxs(chunk, results));
  });
  for (let round = 0; round < 3 && missing.length; round++) {
    const retry = missing;
    missing = [];
    for (let start = 0; start < retry.length; start += 5) {
      const chunk = retry.slice(start, start + 5);
      const results = await rpcBatch(
        chunk.map((s) => ["getTransaction", [s.signature, { encoding: "json", maxSupportedTransactionVersion: 0 }]]),
        url,
      );
      missing.push(...processTxs(chunk, results));
      await sleep(400);
    }
  }
  // resolve tick numbers from finalTick accounts
  const tickAddrs = [...new Set(operates.map((o) => o.finalTickAddr).filter(Boolean))] as string[];
  const tickOf = new Map<string, number>();
  const tickChunks: string[][] = [];
  for (let start = 0; start < tickAddrs.length; start += 20) tickChunks.push(tickAddrs.slice(start, start + 20));
  await pooled(tickChunks, 4, async (chunk) => {
    const results = await rpcBatch(chunk.map((a) => ["getAccountInfo", [a, { encoding: "base64" }]]), url);
    for (let i = 0; i < results.length; i++) {
      const acc = (results[i]?.result as { value?: { data?: [string, string] } })?.value;
      if (!acc?.data?.[0]) continue;
      tickOf.set(chunk[i], Buffer.from(acc.data[0], "base64").readInt32LE(10));
    }
  });
  return operates.map((o) => ({ ...o, tick: o.finalTickAddr ? (tickOf.get(o.finalTickAddr) ?? null) : null }));
}

/** Scan tick accounts for liquidation transactions; weight each by repaid debt (token flow). */
export async function scanTickLiquidations(
  tickAddrs: { addr: string; tick: number; vaultId: number }[],
  debtMint: string,
  colMint: string,
  url: string,
): Promise<TickLiquidation[]> {
  // gather sigs per tick
  const sigTicks = new Map<string, { tick: number; vaultId: number; addr: string }[]>();
  await pooled(tickAddrs, 5, async (t) => {
    const sigs = await rpc1<SigInfo[]>("getSignaturesForAddress", [t.addr, { limit: 100 }], url);
    for (const s of sigs ?? []) {
      const lst = sigTicks.get(s.signature) ?? [];
      if (!lst.some((x) => x.addr === t.addr)) lst.push({ tick: t.tick, vaultId: t.vaultId, addr: t.addr });
      sigTicks.set(s.signature, lst);
    }
  });
  const sigList = [...sigTicks.keys()];
  const out: TickLiquidation[] = [];
  const liqChunks: string[][] = [];
  for (let start = 0; start < sigList.length; start += 10) liqChunks.push(sigList.slice(start, start + 10));
  await pooled(liqChunks, 4, async (chunk) => {
    const results = await rpcBatch(
      chunk.map((s) => ["getTransaction", [s, { encoding: "json", maxSupportedTransactionVersion: 0 }]]),
      url,
    );
    for (let i = 0; i < results.length; i++) {
      const tx = results[i]?.result as TxMeta | undefined;
      if (!tx) continue;
      const { keys, all } = txAccounts(tx);
      if (!tx.transaction.message.instructions.some((ix) => isIx(ix, keys, all, LIQUIDATE_IX_DISC))) continue;
      const evs = parseLiquidateEvents(tx.meta?.logMessages ?? []);
      const info = evs.find((e) => e.type === "liquidateInfo");
      const flows = tokenFlows(tx);
      const repaid = flows.get(debtMint)?.pos ?? 0;
      const colOut = -(flows.get(colMint)?.neg ?? 0);
      const hits = sigTicks.get(chunk[i]) ?? [];
      // one entry per vault hit
      const byVault = new Map<number, number[]>();
      for (const h of hits) {
        const lst = byVault.get(h.vaultId) ?? [];
        if (!lst.includes(h.tick)) lst.push(h.tick);
        byVault.set(h.vaultId, lst);
      }
      for (const [vaultId, hitTicks] of byVault) {
        out.push({
          sig: chunk[i],
          time: tx.blockTime,
          vaultId,
          hitTicks,
          totalCol: colOut,
          totalDebt: repaid,
          startTick: info && "startTick" in info ? info.startTick : null,
          endTick: info && "endTick" in info ? info.endTick : null,
        });
      }
    }
  });
  return out.sort((a, b) => a.time - b.time);
}

export { groupByPosition };
