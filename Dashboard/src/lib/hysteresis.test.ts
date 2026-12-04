import { describe, expect, it } from "bun:test";
import { alertLevelWithHysteresis } from "./compute.js";
import { ALERT_LTV_BUFFER } from "./config.js";

const T = 0.82;
const col = (level: "ok" | "warn" | "danger", ltv: number, target: number | null = T) => ({ level, ltv, target });

describe("alertLevelWithHysteresis", () => {
  it("enters warn only above target + buffer", () => {
    expect(alertLevelWithHysteresis(col("warn", T + ALERT_LTV_BUFFER + 0.001), "ok")).toBe("warn");
    expect(alertLevelWithHysteresis(col("warn", T + ALERT_LTV_BUFFER - 0.001), "ok")).toBe("ok");
  });

  it("stays silent between target and target+buffer when coming from ok", () => {
    expect(alertLevelWithHysteresis(col("warn", T + 0.005), "ok")).toBe("ok");
  });

  it("sticks in warn inside the buffer zone when already alerting", () => {
    expect(alertLevelWithHysteresis(col("warn", T + 0.005), "warn")).toBe("warn");
    expect(alertLevelWithHysteresis(col("warn", T + 0.005), "danger")).toBe("warn");
  });

  it("exits warn only at or below target", () => {
    expect(alertLevelWithHysteresis(col("ok", T), "warn")).toBe("ok");
    expect(alertLevelWithHysteresis(col("ok", T - 0.05), "warn")).toBe("ok");
  });

  it("passes danger through unchanged regardless of buffer", () => {
    expect(alertLevelWithHysteresis(col("danger", 0.95), "ok")).toBe("danger");
    expect(alertLevelWithHysteresis(col("danger", 0.95), "warn")).toBe("danger");
  });

  it("never warns without a positive target", () => {
    expect(alertLevelWithHysteresis(col("warn", 0.5, null), "ok")).toBe("ok");
    expect(alertLevelWithHysteresis(col("warn", 0.5, 0), "warn")).toBe("ok");
  });
});
