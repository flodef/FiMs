import { describe, expect, test, beforeEach } from "bun:test";
import { frozenSince, resetPriceTracker } from "./server";

const MINT = "So11111111111111111111111111111111111111112";
const T0 = 1_800_000_000_000;
const FROZEN = 30 * 60_000;

describe("frozenSince", () => {
  beforeEach(() => resetPriceTracker());

  test("first sample is never frozen", () => {
    expect(frozenSince(MINT, 100.5, T0)).toBeNull();
  });

  test("repeating price within the window is not yet frozen", () => {
    frozenSince(MINT, 100.5, T0);
    expect(frozenSince(MINT, 100.5, T0 + FROZEN - 1)).toBeNull();
  });

  test("bit-identical price across 30+ min → frozen, returns the since timestamp", () => {
    frozenSince(MINT, 100.5, T0);
    expect(frozenSince(MINT, 100.5, T0 + FROZEN)).toBe(T0);
    expect(frozenSince(MINT, 100.5, T0 + FROZEN + 600_000)).toBe(T0);
  });

  test("a moving price re-arms the window", () => {
    frozenSince(MINT, 100.5, T0);
    frozenSince(MINT, 100.5, T0 + FROZEN - 1);
    frozenSince(MINT, 100.50000001, T0 + FROZEN - 1); // tiniest move resets
    expect(frozenSince(MINT, 100.50000001, T0 + 2 * FROZEN - 2)).toBeNull();
  });

  test("mints are tracked independently", () => {
    frozenSince(MINT, 100.5, T0);
    frozenSince("other-mint", 3.2, T0 + FROZEN);
    expect(frozenSince(MINT, 100.5, T0 + FROZEN)).toBe(T0);
    expect(frozenSince("other-mint", 3.2, T0 + FROZEN + 1)).toBeNull();
  });
});
