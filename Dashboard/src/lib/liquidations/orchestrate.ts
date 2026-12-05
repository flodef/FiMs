/**
 * Full liquidation-scan orchestration + result shaping.
 * Runs in the background server-side; results are memory-cached only
 * (regenerateable — no Neon writes, per the memory-first doctrine).
 */
import {
  attributeLiquidations,
  groupByPosition,
  type AttributedLiquidation,
  type TickLiquidation,
} from "./engine.js";
import { scanOperates, scanTickLiquidations } from "./scan.js";
import { kvRead, kvWriteDurable } from "../storage.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Vaults the user carries debt in — scan targets. Collateral decimals + penalty bps + debt mint. */
export const SCAN_VAULTS: Record<
  number,
  { symbol: string; colDecimals: number; penaltyBps: number; debtMint: string; colMint: string }
> = {
  50: {
    symbol: "JLP",
    colDecimals: 6,
    penaltyBps: 300,
    debtMint: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
    colMint: "27G8MtK7VtTcCHkpASjSDdkWWYfoqT6ggEuKidVJidD4",
  },
  52: {
    symbol: "JupSOL",
    colDecimals: 9,
    penaltyBps: 500,
    debtMint: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
    colMint: "jupSoLaHXQiZZTSfEWMTRRgpnyFm8f6sZdosWBjx93v",
  },
};

/** Positions existed by 2026-09-28 — scanning earlier is wasted work. */
const SCAN_CUTOFF = Math.floor(new Date("2026-09-27T00:00:00Z").getTime() / 1000);

export interface LiquidationRow {
  sig: string;
  time: number;
  vaultId: number;
  symbol: string;
  colLost: number;
  debtRepaid: number;
  costUsd: number;
}
export interface PositionLiquidations {
  vaultId: number;
  nftId: number;
  symbol: string;
  /** exact — reconstruction invariant (user flows − current supply) */
  totalColLostExact: number;
  totalDebtRepaid: number;
  totalCostUsd: number;
  events: LiquidationRow[];
}
export interface LiquidationsResult {
  scannedAt: number;
  positions: PositionLiquidations[];
  totalCostUsd: number;
  note: string;
}

interface ApiPosition {
  id: number;
  vaultId: number;
  supply: string;
  borrow: string;
}

async function fetchApiPositions(wallet: string): Promise<ApiPosition[]> {
  for (let a = 0; a < 3; a++) {
    if (a) await sleep(1000 * a);
    try {
      const res = await fetch(`https://api.jup.ag/lend/v1/borrow/positions?users=${wallet}`);
      if (res.ok) return (await res.json()) as ApiPosition[];
    } catch {
      /* retry */
    }
  }
  return [];
}

/** Cluster attributed events by time proximity (2h) — cascades split across many txs. */
export function clusterEvents(events: AttributedLiquidation[], gapSeconds = 7200): AttributedLiquidation[][] {
  const sorted = [...events].sort((a, b) => a.time - b.time);
  const clusters: AttributedLiquidation[][] = [];
  for (const e of sorted) {
    const last = clusters[clusters.length - 1];
    if (last && e.time - last[last.length - 1].time < gapSeconds) last.push(e);
    else clusters.push([e]);
  }
  return clusters;
}

/** Temporal occupancy filter: keep liquidations hitting the tick the position occupied at that time. */
export function filterOccupied(
  ops: { time: number; tick: number | null }[],
  liqs: TickLiquidation[],
): TickLiquidation[] {
  const intervals: { tick: number; start: number; end: number }[] = [];
  const sorted = [...ops].sort((a, b) => a.time - b.time);
  for (let i = 0; i < sorted.length; i++) {
    if (sorted[i].tick == null) continue;
    intervals.push({ tick: sorted[i].tick as number, start: sorted[i].time, end: sorted[i + 1]?.time ?? Infinity });
  }
  return liqs.filter((l) => {
    let cur: number | null = null;
    for (const iv of intervals) if (l.time >= iv.start && l.time < iv.end) cur = iv.tick;
    return cur != null && l.hitTicks.includes(cur);
  });
}

export async function runFullScan(wallet: string, heliusUrl: string): Promise<LiquidationsResult> {
  const operates = await scanOperates(wallet, SCAN_CUTOFF, heliusUrl);
  const flows = groupByPosition(operates);
  const apiPositions = await fetchApiPositions(wallet);
  const positions: PositionLiquidations[] = [];

  for (const [vaultIdStr, cfg] of Object.entries(SCAN_VAULTS)) {
    const vaultId = Number(vaultIdStr);
    // pick the flow matching the API position id for this vault (active position)
    const apiPos = apiPositions.find((p) => p.vaultId === vaultId && Number(p.borrow) > 0)
      ?? apiPositions.find((p) => p.vaultId === vaultId && Number(p.supply) > 0);
    if (!apiPos) continue;
    const flow = flows.get(`${vaultId}/${apiPos.id}`);
    if (!flow) continue;
    const currentSupply = Number(apiPos.supply);
    const exactTotal = Math.max(0, flow.netCol - currentSupply);

    // scan all ticks this position visited for liquidation txs
    const tickAddrs = flow.tickPath.map((t) => ({ addr: t.addr, tick: t.tick, vaultId }));
    const rawLiqs = await scanTickLiquidations(tickAddrs, cfg.debtMint, cfg.colMint, heliusUrl);
    const occupied = filterOccupied(flow.ops, rawLiqs);

    // weight events by repaid debt, normalize to exact total
    const attributed = attributeLiquidations(flow, occupied, exactTotal);
    const clusters = clusterEvents(attributed);
    const events: LiquidationRow[] = clusters.map((cluster) => {
      const colLost = cluster.reduce((s, e) => s + e.colLost, 0) / 10 ** cfg.colDecimals;
      const debtRepaid = cluster.reduce((s, e) => s + e.debtRepaid, 0) / 1e6;
      return {
        sig: cluster[0].sig,
        time: cluster[0].time,
        vaultId,
        symbol: cfg.symbol,
        colLost,
        debtRepaid,
        costUsd: debtRepaid * (cfg.penaltyBps / 10_000),
      };
    });
    const totalDebtRepaid = events.reduce((s, e) => s + e.debtRepaid, 0);
    positions.push({
      vaultId,
      nftId: apiPos.id,
      symbol: cfg.symbol,
      totalColLostExact: exactTotal / 10 ** cfg.colDecimals,
      totalDebtRepaid,
      totalCostUsd: events.reduce((s, e) => s + e.costUsd, 0),
      events: events.sort((a, b) => b.time - a.time),
    });
  }
  return {
    scannedAt: Math.floor(Date.now() / 1000),
    positions,
    totalCostUsd: positions.reduce((s, p) => s + p.totalCostUsd, 0),
    note: "totaux exacts (reconstruction on-chain) — répartition par événement estimée",
  };
}

// ---------------------------------------------------------------------------
// Memory-only cache + background scanning
// ---------------------------------------------------------------------------

const STALE_AFTER_S = 12 * 3600;
const KV_KEY = "liquidations:scan:v1";
let cached: LiquidationsResult | null = null;
let scanning = false;
let lastError: string | null = null;
let coldLoaded = false;

/** Cold-start hydration: a finished scan survives restarts/deploys — no rescan storm. */
async function hydrate(): Promise<void> {
  if (coldLoaded) return;
  coldLoaded = true;
  try {
    const v = (await kvRead(KV_KEY)) as LiquidationsResult | null;
    if (v?.positions && !cached) cached = v;
  } catch {
    /* memory-only fallback */
  }
}

export function liquidationsCache(): { result: LiquidationsResult | null; scanning: boolean; error: string | null } {
  void hydrate();
  return { result: cached, scanning, error: lastError };
}

export async function refreshLiquidations(wallet: string, heliusUrl: string, force = false): Promise<void> {
  if (scanning) return;
  if (!force && cached && Date.now() / 1000 - cached.scannedAt < STALE_AFTER_S) return;
  scanning = true;
  try {
    cached = await runFullScan(wallet, heliusUrl);
    lastError = null;
    // one durable write per scan (≤4/day) — user-requested persistence so restarts
    // never rescan history; vastly cheaper than re-running minutes of RPC.
    kvWriteDurable(KV_KEY, cached).catch(() => {});
  } catch (e) {
    lastError = e instanceof Error ? e.message : String(e);
  } finally {
    scanning = false;
  }
}
