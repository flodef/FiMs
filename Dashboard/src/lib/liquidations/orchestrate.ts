/**
 * Full liquidation-scan orchestration + result shaping.
 * Results are memory-cached per instance and scan artifacts are persisted in
 * Neon KV so later invocations only fetch incremental history.
 */
import {
  attributeLiquidations,
  groupByPosition,
  type AttributedLiquidation,
  type PositionFlow,
  type PositionOp,
  type TickLiquidation,
} from "./engine.js";
import { resolveTicks, scanOperates, scanTickLiquidations } from "./scan.js";
import { kvRead, kvWriteDurable } from "../storage.js";

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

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

async function fetchApiPositions(wallet: string): Promise<ApiPosition[] | null> {
  for (let a = 0; a < 3; a++) {
    if (a) await sleep(1000 * a);
    try {
      const res = await fetch(`https://api.jup.ag/lend/v1/borrow/positions?users=${wallet}`, {
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) return (await res.json()) as ApiPosition[];
    } catch {
      /* retry */
    }
  }
  return null;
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
  return liqs.filter(l => {
    let cur: number | null = null;
    for (const iv of intervals) if (l.time >= iv.start && l.time < iv.end) cur = iv.tick;
    return cur != null && l.hitTicks.includes(cur);
  });
}

/**
 * Tick accounts whose occupancy intervals overlap `since`. Incremental scans do
 * not need to query older ticks: a liquidation there can no longer affect the
 * position, and earlier occupancy was already covered by the previous scan.
 */
export function tickPathActiveSince(flow: PositionFlow, since: number): { tick: number; addr: string }[] {
  const activeTicks = new Set<number>();
  const sorted = [...flow.ops].sort((a, b) => a.time - b.time);
  for (let i = 0; i < sorted.length; i++) {
    const op = sorted[i];
    if (op.tick == null) continue;
    const end = sorted[i + 1]?.time ?? Infinity;
    if (end >= since) activeTicks.add(op.tick);
  }
  return flow.tickPath.filter(t => activeTicks.has(t.tick));
}

export interface ScanArtifacts {
  version: 2;
  scannedAt: number;
  walletWatermark: string | null;
  tickWatermarks: Record<string, string>;
  operates: PositionOp[];
  liquidations: TickLiquidation[];
}

/**
 * Incremental scan — artifacts (operates, liquidation txs, watermarks) are
 * immutable history persisted durably; a refresh only fetches signatures
 * newer than the watermarks. First scan is full, later scans are seconds.
 */
export async function runScan(
  wallet: string,
  heliusUrl: string,
  prior?: ScanArtifacts | null,
): Promise<{ result: LiquidationsResult; artifacts: ScanArtifacts }> {
  // --- wallet operates (incremental) ---
  const newOps = await scanOperates(wallet, SCAN_CUTOFF, heliusUrl, prior?.walletWatermark ?? undefined);
  const opKey = (o: PositionOp) => `${o.sig}:${o.nftId}:${o.time}`;
  const seenOps = new Set((prior?.operates ?? []).map(opKey));
  const operates = [...(prior?.operates ?? [])];
  for (const o of newOps) if (!seenOps.has(opKey(o))) operates.push(o);

  // wallet watermark: newest sig of this scan if any, else keep prior
  // (scanOperates returns ops newest-first unordered — take max time)
  let walletWatermark = prior?.walletWatermark ?? null;
  if (newOps.length) {
    const newest = newOps.reduce((a, b) => (a.time > b.time ? a : b));
    // watermark must be a signature of the WALLET (any tx, not only operates) —
    // but operates are what we scan for; using the newest operate sig means some
    // non-operate txs get re-fetched next time. Cheap and correct — keep it simple.
    if (!walletWatermark || newest.time > 0) walletWatermark = newest.sig;
  }

  // ticks in persisted artifacts may be null (resolution once failed silently);
  // re-resolving is cheap — a handful of small account reads
  const resolved = await resolveTicks(operates, heliusUrl);
  for (let i = 0; i < operates.length; i++) operates[i] = resolved[i];

  const flows = groupByPosition(operates);
  const apiPositions = await fetchApiPositions(wallet);
  if (!apiPositions) throw new Error("jupiter positions fetch failed");

  // --- tick liquidations (incremental, per-vault) ---
  const liqKey = (l: TickLiquidation) => `${l.sig}:${l.vaultId}`;
  const seenLiqs = new Set((prior?.liquidations ?? []).map(liqKey));
  const liquidations = [...(prior?.liquidations ?? [])];
  const tickWatermarks: Record<string, string> = { ...(prior?.tickWatermarks ?? {}) };

  // collect active positions first — liquidation scans then run per vault
  const active: {
    vaultId: number;
    cfg: (typeof SCAN_VAULTS)[number];
    apiPos: ApiPosition;
    flow: NonNullable<ReturnType<typeof flows.get>>;
  }[] = [];
  for (const [vaultIdStr, cfg] of Object.entries(SCAN_VAULTS)) {
    const vaultId = Number(vaultIdStr);
    const apiPos =
      apiPositions.find(p => p.vaultId === vaultId && Number(p.borrow) > 0) ??
      apiPositions.find(p => p.vaultId === vaultId && Number(p.supply) > 0);
    if (!apiPos) continue;
    const flow = flows.get(`${vaultId}/${apiPos.id}`);
    if (!flow) continue;
    active.push({ vaultId, cfg, apiPos, flow });
  }
  // Prior scans already covered historical occupancy. Query only ticks occupied
  // since then (with a one-hour overlap for scan-duration/clock slack); a later
  // liquidation in an older tick cannot affect the position anymore.
  const scanSince = Math.max(0, (prior?.scannedAt ?? 0) - 3600);
  for (const { vaultId, cfg, flow } of active) {
    const tickAddrs = tickPathActiveSince(flow, scanSince).map(t => ({ addr: t.addr, tick: t.tick, vaultId }));
    const { liquidations: newLiqs, newestSigs } = await scanTickLiquidations(
      tickAddrs,
      cfg.debtMint,
      cfg.colMint,
      heliusUrl,
      tickWatermarks,
    );
    for (const l of newLiqs) if (!seenLiqs.has(liqKey(l))) liquidations.push(l);
    for (const [addr, sig] of Object.entries(newestSigs)) tickWatermarks[addr] = sig;
  }

  // --- rebuild result from merged artifacts ---
  const positions: PositionLiquidations[] = [];
  for (const { vaultId, cfg, apiPos, flow } of active) {
    const currentSupply = Number(apiPos.supply);
    const exactTotal = Math.max(0, flow.netCol - currentSupply);
    // zero-flow entries are failed liquidator spam (scan now skips them, but
    // older artifacts may carry them) — they cannot be real absorptions
    const vaultLiqs = liquidations.filter(l => l.vaultId === vaultId && (l.totalDebt > 0 || l.totalCol > 0));
    const occupied = filterOccupied(flow.ops, vaultLiqs);
    const attributed = attributeLiquidations(flow, occupied, exactTotal);
    const clusters = clusterEvents(attributed);
    const events: LiquidationRow[] = clusters.map(cluster => {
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
    // dust events (rounding artifacts of the proportional split, or liquidations
    // that barely grazed the position) carry no information — hide them
    const visible = events.filter(e => e.costUsd >= 0.5 || e.colLost >= 0.01);
    positions.push({
      vaultId,
      nftId: apiPos.id,
      symbol: cfg.symbol,
      totalColLostExact: exactTotal / 10 ** cfg.colDecimals,
      totalDebtRepaid: visible.reduce((s, e) => s + e.debtRepaid, 0),
      totalCostUsd: visible.reduce((s, e) => s + e.costUsd, 0),
      events: visible.sort((a, b) => b.time - a.time),
    });
  }
  const scannedAt = Math.floor(Date.now() / 1000);
  return {
    result: {
      scannedAt,
      positions,
      totalCostUsd: positions.reduce((s, p) => s + p.totalCostUsd, 0),
      note: "totaux exacts (reconstruction on-chain) — répartition par événement estimée",
    },
    artifacts: { version: 2, scannedAt, walletWatermark, tickWatermarks, operates, liquidations },
  };
}

// ---------------------------------------------------------------------------
// Instance memory cache + durable incremental-scan artifacts
// ---------------------------------------------------------------------------

const STALE_AFTER_S = 12 * 3600;
const KV_KEY = "liquidations:scan:v3";
const KV_KEY_LEGACY = "liquidations:scan:v2";
interface ScanStore {
  result: LiquidationsResult;
  artifacts: ScanArtifacts;
}
let cached: LiquidationsResult | null = null;
let artifacts: ScanArtifacts | null = null;
let scanning = false;
let lastError: string | null = null;
let hydration: Promise<void> | null = null;

/** Cold-start hydration: scan artifacts + last result survive restarts/deploys. */
function hydrate(): Promise<void> {
  hydration ??= (async () => {
    try {
      const v = (await kvRead(KV_KEY)) as ScanStore | null;
      if (v?.result?.positions && !cached) cached = v.result;
      if (v?.artifacts?.operates && !artifacts) artifacts = v.artifacts;
      if (!artifacts) {
        // legacy v2 artifacts: operates/watermark are still valid history, but the
        // liquidation entries predate the enhanced-API discovery + v1-tx fix (they
        // are mostly failed liquidator spam) — salvage operates only, rescan ticks.
        const legacy = (await kvRead(KV_KEY_LEGACY)) as ScanStore | null;
        if (legacy?.artifacts?.operates) {
          artifacts = {
            version: 2,
            scannedAt: 0,
            walletWatermark: legacy.artifacts.walletWatermark ?? null,
            tickWatermarks: {},
            operates: legacy.artifacts.operates,
            liquidations: [],
          };
        }
      }
    } catch {
      /* memory-only fallback */
    }
  })();
  return hydration;
}

export async function liquidationsCache(): Promise<{
  result: LiquidationsResult | null;
  scanning: boolean;
  error: string | null;
}> {
  await hydrate();
  return { result: cached, scanning, error: lastError };
}

export async function refreshLiquidations(wallet: string, heliusUrl: string, force = false): Promise<void> {
  if (scanning) return;
  await hydrate();
  if (scanning) return;
  if (!force && cached && Date.now() / 1000 - cached.scannedAt < STALE_AFTER_S) return;
  scanning = true;
  try {
    const out = await runScan(wallet, heliusUrl, artifacts);
    cached = out.result;
    artifacts = out.artifacts;
    lastError = null;
    // one durable write per scan (≤4/day) — the artifacts make every later scan
    // incremental; history is never re-fetched. Await it: serverless instances
    // can freeze as soon as the response flushes, discarding fire-and-forget writes.
    await kvWriteDurable(KV_KEY, { result: cached, artifacts } satisfies ScanStore).catch(() => {});
  } catch (e) {
    lastError = e instanceof Error ? e.message : String(e);
  } finally {
    scanning = false;
  }
}
