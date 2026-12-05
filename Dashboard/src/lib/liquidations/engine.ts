/**
 * Liquidation reconstruction engine — pure logic.
 *
 * Jupiter Lend (Fluid) liquidations are invisible per-position: the protocol
 * absorbs collateral pro-rata at tick level and no per-position instruction or
 * event exists. Reconstruction therefore combines two scans:
 *
 *  1. wallet scan — every `operate` the user signed emits a `LogOperate` event
 *     carrying exact collateral/debt deltas. Summed per position and compared
 *     with the current on-chain supply, the gap IS the total collateral taken
 *     by liquidations (exact — collateral does not accrue interest).
 *  2. tick scan — liquidation transactions reference the tick accounts they
 *     absorb. Scanning the (quiet) tick accounts the position has visited
 *     yields dated liquidation events with the tick range and total amounts.
 *
 * Per-event user losses are then attributed proportionally to each event's
 * absorbed collateral, normalized so the sum matches the exact total. The
 * total is exact; the per-event split is an estimate (documented in the UI).
 */

// ---------------------------------------------------------------------------
// Event decoding (Anchor/Borsh layouts extracted from @jup-ag/lend IDL)
// ---------------------------------------------------------------------------

export const VAULTS_PROGRAM = "jupr81YtYssSyPt8jbnGuiWon5f6x9TcDEFxYe3Bdzi";
export const OPERATE_IX_DISC = Buffer.from("d96ad06374972a87", "hex");
export const LIQUIDATE_IX_DISC = Buffer.from("dfb3e27d302e274a", "hex");
const EV_OPERATE = Buffer.from("b40851471384ad08", "hex");
const EV_LIQUIDATE = Buffer.from("9a80ca9341e9c349", "hex");
const EV_LIQUIDATE_INFO = Buffer.from("a9962e2ab2596253", "hex");
const EV_ABSORB = Buffer.from("b1778f89b83fc5d7", "hex");

export interface OperateEvent {
  nftId: number;
  col: number;
  debt: number;
}
export interface LiquidateEvent {
  type: "liquidate";
  col: number;
  debt: number;
}
export interface LiquidateInfoEvent {
  type: "liquidateInfo";
  vaultId: number;
  startTick: number;
  endTick: number;
}
export interface AbsorbEvent {
  type: "absorb";
  col: number;
  debt: number;
}
export type LiqEvent = LiquidateEvent | LiquidateInfoEvent | AbsorbEvent;

const i128 = (loU: bigint, hiS: bigint): number => Number(hiS) * 2 ** 64 + Number(loU);

/** Extract `Program data:` blobs matching the exact LogOperate layout (108 bytes).
 *  The length filter matters: other binary blobs share the discriminator prefix. */
export function parseOperateEvents(logs: string[] | null | undefined): OperateEvent[] {
  const out: OperateEvent[] = [];
  for (const l of logs ?? []) {
    if (!l.startsWith("Program data: ")) continue;
    const raw = Buffer.from(l.slice(14), "base64");
    if (raw.length !== 108 || !raw.subarray(0, 8).equals(EV_OPERATE)) continue;
    out.push({
      nftId: raw.readUInt32LE(40),
      col: i128(raw.readBigUInt64LE(44), raw.readBigInt64LE(52)),
      debt: i128(raw.readBigUInt64LE(60), raw.readBigInt64LE(68)),
    });
  }
  return out;
}

export function parseLiquidateEvents(logs: string[] | null | undefined): LiqEvent[] {
  const out: LiqEvent[] = [];
  for (const l of logs ?? []) {
    if (!l.startsWith("Program data: ")) continue;
    const raw = Buffer.from(l.slice(14), "base64");
    if (raw.length === 88 && raw.subarray(0, 8).equals(EV_LIQUIDATE)) {
      out.push({ type: "liquidate", col: Number(raw.readBigUInt64LE(40)), debt: Number(raw.readBigUInt64LE(48)) });
    } else if (raw.length === 18 && raw.subarray(0, 8).equals(EV_LIQUIDATE_INFO)) {
      out.push({
        type: "liquidateInfo",
        vaultId: raw.readUInt16LE(8),
        startTick: raw.readInt32LE(10),
        endTick: raw.readInt32LE(14),
      });
    } else if (raw.length === 24 && raw.subarray(0, 8).equals(EV_ABSORB)) {
      out.push({ type: "absorb", col: Number(raw.readBigUInt64LE(8)), debt: Number(raw.readBigUInt64LE(16)) });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Reconstruction
// ---------------------------------------------------------------------------

export interface PositionOp {
  sig: string;
  time: number;
  nftId: number;
  vaultId: number | undefined;
  col: number;
  debt: number;
  tick: number | null;
  finalTickAddr?: string;
}

export interface PositionFlow {
  vaultId: number;
  nftId: number;
  ops: PositionOp[];
  /** net user-initiated collateral flow, raw units */
  netCol: number;
  netDebt: number;
  /** distinct (tick,address) pairs the position visited, ordered by first appearance */
  tickPath: { tick: number; addr: string }[];
}

/** Group operate events per (vault, position) preserving chronological order. */
export function groupByPosition(ops: PositionOp[]): Map<string, PositionFlow> {
  const out = new Map<string, PositionFlow>();
  const sorted = [...ops].sort((a, b) => a.time - b.time);
  for (const o of sorted) {
    if (o.vaultId == null) continue;
    const key = `${o.vaultId}/${o.nftId}`;
    let f = out.get(key);
    if (!f) {
      f = { vaultId: o.vaultId, nftId: o.nftId, ops: [], netCol: 0, netDebt: 0, tickPath: [] };
      out.set(key, f);
    }
    f.ops.push(o);
    f.netCol += o.col;
    f.netDebt += o.debt;
    if (o.tick != null && o.finalTickAddr && !f.tickPath.some((t) => t.tick === o.tick)) {
      f.tickPath.push({ tick: o.tick, addr: o.finalTickAddr });
    }
  }
  return out;
}

/** Exact total liquidated collateral for a position = user net flow − current supply. */
export function totalLiquidatedCol(flow: PositionFlow, currentSupplyRaw: number): number {
  return flow.netCol - currentSupplyRaw;
}

// ---------------------------------------------------------------------------
// Attribution of liquidation events to positions
// ---------------------------------------------------------------------------

export interface TickLiquidation {
  sig: string;
  time: number;
  vaultId: number;
  /** ticks of this position the liquidation hit */
  hitTicks: number[];
  /** total collateral absorbed by the liquidation tx, raw units */
  totalCol: number;
  /** total debt repaid by the liquidation tx, raw units */
  totalDebt: number;
  startTick: number | null;
  endTick: number | null;
}

export interface AttributedLiquidation {
  sig: string;
  time: number;
  vaultId: number;
  nftId: number;
  /** estimated collateral the user lost in this event, raw units */
  colLost: number;
  /** estimated user debt repaid in this event, raw units */
  debtRepaid: number;
}

/**
 * Attribute liquidation events to a position, normalized so the per-event
 * collateral losses sum to the exact reconstructed total.
 *
 * Weight of an event = absorbed collateral (raw units) — liquidations absorb
 * pro-rata, so bigger absorptions generally took more from every position in
 * range. Events hitting several of the position's ticks count once.
 */
export function attributeLiquidations(
  flow: PositionFlow,
  liqs: TickLiquidation[],
  exactTotalCol: number,
): AttributedLiquidation[] {
  if (exactTotalCol <= 0 || !liqs.length) return [];
  // only events after the position's first op count
  const firstOp = flow.ops[0]?.time ?? 0;
  // size threshold: a liquidation whose TOTAL repaid debt is small cannot
  // materially involve the position (shares are pro-rata, never more than the
  // tx total). Observed separation is wide — liquidations hitting the wallet
  // repaid hundreds to thousands of dollars; other users' isolated tick
  // liquidations are cents. 50 USDT (50e6 raw) sits cleanly in between.
  const MIN_TX_DEBT_RAW = 50e6;
  const candidates = liqs.filter((l) => l.time >= firstOp && l.totalDebt >= MIN_TX_DEBT_RAW);
  if (!candidates.length) return [];
  // weight = repaid debt of the tx (falls back to absorbed col, then equal);
  // positions in a tick absorb pro-rata, so bigger absorptions took more from
  // every position in range. Normalized so collateral losses sum to the exact
  // reconstructed total — the total is exact, the split is proportional.
  const w = (l: TickLiquidation) => l.totalDebt || l.totalCol || 1;
  const weightSum = candidates.reduce((s, l) => s + w(l), 0);
  return candidates
    .map((l) => {
      const share = w(l) / weightSum;
      const colLost = exactTotalCol * share;
      // per-tx collateral/debt ratio converts the attributed collateral loss
      // into the debt it repaid — no price oracle needed, self-consistent.
      const ratio = l.totalCol > 0 ? l.totalDebt / l.totalCol : 0;
      return {
        sig: l.sig,
        time: l.time,
        vaultId: flow.vaultId,
        nftId: flow.nftId,
        colLost,
        debtRepaid: colLost * ratio,
      };
    })
    .sort((a, b) => a.time - b.time);
}

/** Liquidation cost = penalty on repaid debt (vault-dependent rate). */
export function liquidationCost(debtRepaidRaw: number, penaltyBps: number, debtDecimals = 6): number {
  return (debtRepaidRaw / 10 ** debtDecimals) * (penaltyBps / 10_000);
}
