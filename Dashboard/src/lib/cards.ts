/**
 * Card top-up history — scans the spend-card deposit addresses (Jupiter/Nexo)
 * through the Helius Enhanced Transactions API. Watermark-incremental like the
 * liquidation scan: the full history is persisted in Neon KV, refreshes only
 * fetch what is newer than the last-seen signature, so steady-state refreshes
 * fit inside an API invocation.
 *
 * Only outbound transfers from the user's own wallet count as top-ups — the
 * deposit addresses also receive cashback/rebate noise from third parties.
 */
import { SPEND_CARDS, USD_STABLES, WALLET, type SpendCard } from "./config.js";
import { scanEnhancedTxs } from "./liquidations/scan.js";
import { kvRead, kvWriteDurable } from "./storage.js";

export interface CardTx {
  sig: string;
  time: number;
  card: SpendCard;
  /** token units — top-ups are USD stables, so ≈ USD */
  amount: number;
  mint: string;
  /** topup = user money loaded on the card; cashback = USDC rebate coming back
   *  (Jupiter card rewards) — counted against consumption, not as spend */
  kind: "topup" | "cashback";
}

interface CardScanState {
  txs: CardTx[];
  watermarks: Partial<Record<SpendCard, string>>;
  scannedAt: number;
}

const KV_KEY = "card_txs";
/** Ring cap — years of top-ups at current volumes. */
const MAX_TXS = 2000;
/** Pages on the initial full scan (100 txs/page), 1 page steady-state is plenty but stay generous. */
const INITIAL_PAGES = 15;
const INCREMENTAL_PAGES = 3;

interface TokenTransfer {
  fromUserAccount?: string;
  toUserAccount?: string;
  mint?: string;
  tokenAmount?: number;
}

const USDC_MINT = USD_STABLES.USDC.mint;

/** Extract card-bound transfers from a batch of enhanced txs (pure):
 *  - topup: the user's own wallet sends anything into the deposit address
 *  - cashback: anyone else sends USDC into the deposit address — the Jupiter
 *    card pays its rewards in USDC straight back onto the card */
export function extractCardTxs(
  txs: { signature: string; timestamp: number; transactionError?: unknown; tokenTransfers?: TokenTransfer[] }[],
  card: SpendCard,
  cardAddr: string,
  sender: string,
): CardTx[] {
  const out: CardTx[] = [];
  for (const tx of txs) {
    if (tx.transactionError != null) continue;
    for (const tt of tx.tokenTransfers ?? []) {
      if (tt.toUserAccount !== cardAddr) continue;
      // sub-cent transfers are dust spam (0.001$ "cashback" noise), never real card activity
      if (!tt.tokenAmount || tt.tokenAmount < 0.01 || !tt.mint) continue;
      const kind = tt.fromUserAccount === sender ? "topup" : tt.mint === USDC_MINT ? "cashback" : null;
      if (!kind) continue;
      out.push({ sig: tx.signature, time: tx.timestamp, card, amount: tt.tokenAmount, mint: tt.mint, kind });
    }
  }
  return out;
}

const txKey = (t: CardTx) => `${t.sig}:${t.card}:${t.mint}:${t.kind}`;

/** Merge freshly scanned txs into the persisted history, newest first, capped (pure). */
export function mergeCardTxs(existing: CardTx[], fresh: CardTx[], cap = MAX_TXS): CardTx[] {
  const seen = new Set(existing.map(txKey));
  const merged = [...existing];
  for (const t of fresh) {
    if (seen.has(txKey(t))) continue;
    seen.add(txKey(t));
    merged.push(t);
  }
  merged.sort((a, b) => b.time - a.time);
  return merged.slice(0, cap);
}

async function loadState(): Promise<CardScanState> {
  const v = (await kvRead(KV_KEY)) as CardScanState | null;
  if (v && Array.isArray(v.txs)) return { txs: v.txs, watermarks: v.watermarks ?? {}, scannedAt: v.scannedAt ?? 0 };
  return { txs: [], watermarks: {}, scannedAt: 0 };
}

/**
 * Incremental refresh — scans each card address down to its watermark and
 * durably persists the merged history. Awaited by the API route (serverless
 * invocations cannot finish detached work).
 */
export async function refreshCardTxs(apiKey: string): Promise<CardScanState> {
  const state = await loadState();
  const cards = Object.keys(SPEND_CARDS) as SpendCard[];
  let dirty = false;
  for (const card of cards) {
    const addr = SPEND_CARDS[card].address;
    const wm = state.watermarks[card];
    const txs = await scanEnhancedTxs(addr, apiKey, wm ? INCREMENTAL_PAGES : INITIAL_PAGES, wm);
    if (!txs.length) continue;
    // Scan results are newest-first and stop AT the watermark (exclusive) —
    // everything returned is fresh.
    if (state.watermarks[card] !== txs[0].signature) dirty = true;
    state.watermarks[card] = txs[0].signature;
    const fresh = extractCardTxs(txs, card, addr, WALLET);
    state.txs = mergeCardTxs(state.txs, fresh);
  }
  state.scannedAt = Math.floor(Date.now() / 1000);
  // Neon compute-hours are scarce — skip the durable write when nothing moved.
  if (dirty) await kvWriteDurable(KV_KEY, state);
  return state;
}

/**
 * Parse one confirmed tx through the Helius enhanced API and merge any
 * card-bound transfer it carries into the persisted history. Called after
 * every confirmed send — a top-up lands in the list instantly instead of
 * waiting for the next incremental scan. Dedupe makes repeat calls free.
 */
export async function recordCardTxsFromSig(sig: string, apiKey: string): Promise<number> {
  let parsed: unknown;
  try {
    const res = await fetch(`https://api.helius.xyz/v0/transactions/?api-key=${apiKey}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ transactions: [sig] }),
      signal: AbortSignal.timeout(10_000),
    });
    parsed = JSON.parse(await res.text());
  } catch {
    return 0;
  }
  if (!Array.isArray(parsed) || !parsed.length) return 0;
  const state = await loadState();
  let added = 0;
  for (const card of Object.keys(SPEND_CARDS) as SpendCard[]) {
    const fresh = extractCardTxs(
      parsed as {
        signature: string;
        timestamp: number;
        transactionError?: unknown;
        tokenTransfers?: TokenTransfer[];
      }[],
      card,
      SPEND_CARDS[card].address,
      WALLET,
    );
    const merged = mergeCardTxs(state.txs, fresh);
    added += merged.length - state.txs.length;
    state.txs = merged;
  }
  if (added > 0) {
    state.scannedAt = Math.floor(Date.now() / 1000);
    await kvWriteDurable(KV_KEY, state).catch(() => {});
  }
  return added;
}

export interface CardsResult {
  scannedAt: number;
  txs: CardTx[];
  cards: Record<SpendCard, { label: string; last4: string; network: string }>;
}

export async function cardsResult(apiKey: string | null): Promise<CardsResult> {
  let state = await loadState();
  if (apiKey) {
    try {
      state = await refreshCardTxs(apiKey);
    } catch {
      /* serve the cached history — a failed refresh is not fatal */
    }
  }
  const cards = Object.fromEntries(
    (Object.keys(SPEND_CARDS) as SpendCard[]).map(k => [
      k,
      { label: SPEND_CARDS[k].label, last4: SPEND_CARDS[k].last4, network: SPEND_CARDS[k].network },
    ]),
  ) as CardsResult["cards"];
  // dust entries scanned before the extraction filter are masked at read time
  return { scannedAt: state.scannedAt, txs: state.txs.filter(t => t.amount >= 0.01), cards };
}
