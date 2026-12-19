import { describe, expect, it } from "bun:test";
import {
  attributeLiquidations,
  groupByPosition,
  parseLiquidateEvents,
  parseOperateEvents,
  totalLiquidatedCol,
  type PositionOp,
  type TickLiquidation,
} from "./engine";
import { clusterEvents, filterOccupied, tickPathActiveSince } from "./orchestrate";

/** Build a base64 `Program data:` log line for a LogOperate event (108 bytes). */
function operateLog(nftId: number, col: bigint, debt: bigint): string {
  const raw = Buffer.alloc(108);
  Buffer.from("b40851471384ad08", "hex").copy(raw, 0);
  raw.writeUInt32LE(nftId, 40);
  const enc = (v: bigint, off: number) => {
    const neg = v < 0n;
    const abs = neg ? -v : v;
    let lo = abs & 0xffffffffffffffffn;
    let hi = abs >> 64n;
    if (neg) {
      // two's complement over 128 bits
      lo = ~lo & 0xffffffffffffffffn;
      hi = ~hi & 0xffffffffffffffffn;
      lo += 1n;
      if (lo > 0xffffffffffffffffn) {
        lo = 0n;
        hi += 1n;
      }
    }
    raw.writeBigUInt64LE(lo, off);
    raw.writeBigInt64LE(BigInt.asIntN(64, hi), off + 8);
  };
  enc(col, 44);
  enc(debt, 60);
  return `Program data: ${raw.toString("base64")}`;
}

describe("parseOperateEvents", () => {
  it("decodes positive deltas", () => {
    const [ev] = parseOperateEvents([operateLog(161, 1000n, 2000n)]);
    expect(ev.nftId).toBe(161);
    expect(ev.col).toBe(1000);
    expect(ev.debt).toBe(2000);
  });
  it("decodes negative i128 deltas (repay/withdraw)", () => {
    const [ev] = parseOperateEvents([operateLog(124, -34511607808n, -140272369664n)]);
    expect(ev.col).toBe(-34511607808);
    expect(ev.debt).toBe(-140272369664);
  });
  it("ignores blobs with wrong length even if discriminator matches", () => {
    const short = Buffer.alloc(60);
    Buffer.from("b40851471384ad08", "hex").copy(short, 0);
    expect(parseOperateEvents([`Program data: ${short.toString("base64")}`])).toHaveLength(0);
  });
  it("ignores non-matching logs", () => {
    expect(parseOperateEvents(["Program log: hello", "Program data: AAAA"])).toHaveLength(0);
    expect(parseOperateEvents(null)).toHaveLength(0);
  });
});

describe("groupByPosition + totalLiquidatedCol", () => {
  const ops: PositionOp[] = [
    { sig: "a", time: 1, nftId: 161, vaultId: 50, col: 40_000_000, debt: 0, tick: 895, finalTickAddr: "T1" },
    { sig: "b", time: 2, nftId: 161, vaultId: 50, col: -4_000_000, debt: 0, tick: 908, finalTickAddr: "T2" },
    { sig: "c", time: 3, nftId: 124, vaultId: 52, col: 500_000, debt: 0, tick: 3059, finalTickAddr: "T3" },
  ];
  it("groups per vault/nft with net flows and tick path", () => {
    const flows = groupByPosition(ops);
    const f = flows.get("50/161");
    expect(f?.netCol).toBe(36_000_000);
    expect(f?.tickPath.map(t => t.tick)).toEqual([895, 908]);
    expect(flows.get("52/124")?.netCol).toBe(500_000);
  });
  it("total liquidated = net flow − current supply", () => {
    const flows = groupByPosition(ops);
    const f = flows.get("50/161");
    expect(f && totalLiquidatedCol(f, 30_000_000)).toBe(6_000_000);
  });
});

describe("filterOccupied + clusterEvents", () => {
  const ops = [
    { time: 100, tick: 900 },
    { time: 200, tick: 800 },
  ];
  const liq = (time: number, hitTicks: number[]): TickLiquidation => ({
    sig: `s${time}`,
    time,
    vaultId: 50,
    hitTicks,
    totalCol: 1000,
    totalDebt: 700,
    startTick: null,
    endTick: null,
  });
  it("keeps only liquidations hitting the tick occupied at that time", () => {
    const out = filterOccupied(ops, [liq(150, [900]), liq(150, [800]), liq(250, [800]), liq(50, [900])]);
    expect(out.map(l => l.time)).toEqual([150, 250]);
    expect(out).toHaveLength(2);
    expect(out[0].hitTicks).toEqual([900]);
  });
  it("limits incremental scans to ticks whose occupancy overlaps the scan watermark", () => {
    const flowOps: PositionOp[] = [
      { sig: "a", time: 100, nftId: 1, vaultId: 50, col: 1, debt: 0, tick: 900, finalTickAddr: "T1" },
      { sig: "b", time: 200, nftId: 1, vaultId: 50, col: 0, debt: 0, tick: 800, finalTickAddr: "T2" },
    ];
    const flow = groupByPosition(flowOps).get("50/1");
    expect(tickPathActiveSince(flow!, 0).map(t => t.addr)).toEqual(["T1", "T2"]);
    expect(tickPathActiveSince(flow!, 150).map(t => t.addr)).toEqual(["T1", "T2"]);
    expect(tickPathActiveSince(flow!, 250).map(t => t.addr)).toEqual(["T2"]);
  });
  it("clusters events within the gap window", () => {
    const evs = [
      { sig: "a", time: 1000, vaultId: 50, nftId: 1, colLost: 1, debtRepaid: 1 },
      { sig: "b", time: 2000, vaultId: 50, nftId: 1, colLost: 1, debtRepaid: 1 },
      { sig: "c", time: 20000, vaultId: 50, nftId: 1, colLost: 1, debtRepaid: 1 },
    ];
    expect(clusterEvents(evs).map(c => c.length)).toEqual([2, 1]);
  });
});

describe("attributeLiquidations", () => {
  const ops: PositionOp[] = [{ sig: "a", time: 1, nftId: 161, vaultId: 50, col: 40_000_000, debt: 0, tick: 895 }];
  const flow = groupByPosition(ops).get("50/161");
  const liqs: TickLiquidation[] = [
    {
      sig: "l1",
      time: 100,
      vaultId: 50,
      hitTicks: [895],
      totalCol: 3000e6,
      totalDebt: 1500e6,
      startTick: null,
      endTick: null,
    },
    {
      sig: "l2",
      time: 200,
      vaultId: 50,
      hitTicks: [895],
      totalCol: 1000e6,
      totalDebt: 1000e6,
      startTick: null,
      endTick: null,
    },
  ];
  it("normalizes collateral losses to the exact total", () => {
    const out = attributeLiquidations(flow!, liqs, 6_000_000);
    expect(out.reduce((s, e) => s + e.colLost, 0)).toBeCloseTo(6_000_000, 6);
  });
  it("weights by repaid debt", () => {
    const out = attributeLiquidations(flow!, liqs, 6_000_000);
    // weights 1500e6 vs 1000e6 → 60/40 split
    expect(out[0].colLost / 6_000_000).toBeCloseTo(0.6, 6);
    expect(out[1].colLost / 6_000_000).toBeCloseTo(0.4, 6);
  });
  it("converts collateral loss to repaid debt via per-tx ratio", () => {
    const out = attributeLiquidations(flow!, liqs, 6_000_000);
    // l1 ratio 1500/3000 = 0.5 → debtRepaid = colLost × 0.5
    expect(out[0].debtRepaid).toBeCloseTo(out[0].colLost * 0.5, 6);
  });
  it("drops events before the position existed", () => {
    const early = [{ ...liqs[0], time: 0 }];
    expect(attributeLiquidations(flow!, early, 6_000_000)).toHaveLength(0);
  });
});

describe("parseLiquidateEvents", () => {
  it("decodes liquidateInfo", () => {
    const raw = Buffer.alloc(18);
    Buffer.from("a9962e2ab2596253", "hex").copy(raw, 0);
    raw.writeUInt16LE(52, 8);
    raw.writeInt32LE(2700, 10);
    raw.writeInt32LE(2650, 14);
    const [ev] = parseLiquidateEvents([`Program data: ${raw.toString("base64")}`]);
    expect(ev).toMatchObject({ type: "liquidateInfo", vaultId: 52, startTick: 2700, endTick: 2650 });
  });
});
