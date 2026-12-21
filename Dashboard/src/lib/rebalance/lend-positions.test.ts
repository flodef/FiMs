import { describe, expect, test } from "bun:test";
import { mergeLendPositions } from "./positions-cache";

describe("mergeLendPositions", () => {
  test("live detections populate an empty cache", () => {
    const { merged, discovered } = mergeLendPositions({}, [{ vaultId: 14, positionId: 137 }]);
    expect(merged).toEqual({ "14": 137 });
    expect(discovered).toBe(true);
  });

  test("cached facts survive an empty live list (silent API failure)", () => {
    const { merged, discovered } = mergeLendPositions({ "14": 137, "8": 2 }, []);
    expect(merged).toEqual({ "14": 137, "8": 2 });
    expect(discovered).toBe(false);
  });

  test("first id wins — a second position on the same vault never overwrites", () => {
    const { merged, discovered } = mergeLendPositions({ "14": 137 }, [{ vaultId: 14, positionId: 999 }]);
    expect(merged["14"]).toBe(137);
    expect(discovered).toBe(false);
  });

  test("new vaults merge alongside cached ones in a single pass", () => {
    const { merged, discovered } = mergeLendPositions({ "14": 137 }, [
      { vaultId: 14, positionId: 137 },
      { vaultId: 106, positionId: 42 },
    ]);
    expect(merged).toEqual({ "14": 137, "106": 42 });
    expect(discovered).toBe(true);
  });

  test("invalid entries are ignored", () => {
    const { merged, discovered } = mergeLendPositions({}, [
      { vaultId: NaN, positionId: 5 },
      { vaultId: 14, positionId: 0 },
      { vaultId: 14, positionId: -3 },
    ]);
    expect(merged).toEqual({});
    expect(discovered).toBe(false);
  });
});
