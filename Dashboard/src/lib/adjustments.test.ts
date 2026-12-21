import { describe, expect, test } from "bun:test";
import { applyAdjustmentsToRows, type PositionAdjustment } from "./adjustments";
import type { PositionRow } from "./types";

const row = (amount: number): PositionRow => ({ source: "Kamino Borrow", token: "USDG", amount, apy: 0.1 });
const match = (r: PositionRow, key: string) => key === "kamino:USDG" && r.source === "Kamino Borrow" && r.token === "USDG";
const T0 = 1_800_000_000_000;
const adj = (over: Partial<PositionAdjustment>): PositionAdjustment => ({
  key: "kamino:USDG",
  delta: -100,
  baseline: 500,
  at: T0,
  ...over,
});

describe("applyAdjustmentsToRows", () => {
  test("withdrawal delta subtracted while the API serves the pre-op value", () => {
    const r = applyAdjustmentsToRows([row(500.02)], { "kamino:USDG": adj({}) }, match, T0 + 60_000);
    expect(r.rows[0].amount).toBeCloseTo(400.02, 6);
    expect(Object.keys(r.survivors)).toHaveLength(1);
  });

  test("dropped once the API lands at the post-op level", () => {
    const r = applyAdjustmentsToRows([row(400.1)], { "kamino:USDG": adj({}) }, match, T0 + 60_000);
    expect(r.rows[0].amount).toBe(400.1); // truth served as-is
    expect(Object.keys(r.survivors)).toHaveLength(0);
  });

  test("within tolerance of the expected level counts as caught up", () => {
    // expected 400, tol = max(0.5, 5) = 5 → anything ≤ 405 is truth
    const r = applyAdjustmentsToRows([row(404.9)], { "kamino:USDG": adj({}) }, match, T0 + 60_000);
    expect(Object.keys(r.survivors)).toHaveLength(0);
  });

  test("interest-sized drift does not count as caught up", () => {
    const r = applyAdjustmentsToRows([row(490)], { "kamino:USDG": adj({}) }, match, T0 + 60_000);
    expect(r.rows[0].amount).toBeCloseTo(390, 6);
    expect(Object.keys(r.survivors)).toHaveLength(1);
  });

  test("positive delta (deposit) mirrors the logic", () => {
    const a = adj({ delta: 200, baseline: 500 });
    const lag = applyAdjustmentsToRows([row(500.01)], { "kamino:USDG": a }, match, T0 + 60_000);
    expect(lag.rows[0].amount).toBeCloseTo(700.01, 6);
    const caught = applyAdjustmentsToRows([row(699.9)], { "kamino:USDG": a }, match, T0 + 60_000);
    expect(Object.keys(caught.survivors)).toHaveLength(0);
  });

  test("expired adjustments die even when unreconciled", () => {
    const r = applyAdjustmentsToRows([row(500)], { "kamino:USDG": adj({}) }, match, T0 + 31 * 60_000);
    expect(r.rows[0].amount).toBe(500);
    expect(Object.keys(r.survivors)).toHaveLength(0);
  });

  test("missing row still survives (position may reappear indexed) without crashing", () => {
    const r = applyAdjustmentsToRows([], { "kamino:USDG": adj({}) }, match, T0 + 60_000);
    expect(r.rows).toHaveLength(0);
    expect(Object.keys(r.survivors)).toHaveLength(1);
  });

  test("rows identity preserved when nothing applies", () => {
    const input = [row(400)];
    const r = applyAdjustmentsToRows(input, {}, match, T0);
    expect(r.rows).toBe(input);
  });
});
