import { describe, expect, test } from "bun:test";
import { LTV_TARGETS } from "./config";
import { LTV_ABSOLUTE_MAX, mergeLtvTargets, validateLtvTargets } from "./ltv-targets";

describe("mergeLtvTargets", () => {
  test("absent/garbage stored value falls back to static defaults", () => {
    expect(mergeLtvTargets(null)).toEqual({ ...LTV_TARGETS });
    expect(mergeLtvTargets("junk")).toEqual({ ...LTV_TARGETS });
    expect(mergeLtvTargets({})).toEqual({ ...LTV_TARGETS });
  });

  test("valid overrides win, missing keys keep defaults", () => {
    const m = mergeLtvTargets({ JLP: 0.72 });
    expect(m.JLP).toBe(0.72);
    expect(m.JupSOL).toBe(LTV_TARGETS.JupSOL);
  });

  test("out-of-range stored values are ignored, not trusted", () => {
    expect(mergeLtvTargets({ JLP: 0.95 }).JLP).toBe(LTV_TARGETS.JLP);
    expect(mergeLtvTargets({ JLP: 0 }).JLP).toBe(LTV_TARGETS.JLP);
    expect(mergeLtvTargets({ JLP: -0.5 }).JLP).toBe(LTV_TARGETS.JLP);
    expect(mergeLtvTargets({ JLP: NaN }).JLP).toBe(LTV_TARGETS.JLP);
  });
});

describe("validateLtvTargets", () => {
  test("accepts editable keys within range", () => {
    const v = validateLtvTargets({ JLP: 0.7, JupSOL: 0.55 });
    expect(v).toEqual({ ok: true, data: { JLP: 0.7, JupSOL: 0.55 } });
  });

  test("accepts the absolute max boundary", () => {
    const v = validateLtvTargets({ JLP: LTV_ABSOLUTE_MAX });
    expect(v.ok).toBe(true);
  });

  test("rejects unknown collateral keys — EURC stays uneditable", () => {
    expect(validateLtvTargets({ EURC: 0.5 }).ok).toBe(false);
    expect(validateLtvTargets({ SOL: 0.5 }).ok).toBe(false);
  });

  test("rejects zero/negative/over-max/non-finite", () => {
    expect(validateLtvTargets({ JLP: 0 }).ok).toBe(false);
    expect(validateLtvTargets({ JLP: -0.1 }).ok).toBe(false);
    expect(validateLtvTargets({ JLP: LTV_ABSOLUTE_MAX + 0.001 }).ok).toBe(false);
    expect(validateLtvTargets({ JLP: NaN }).ok).toBe(false);
  });

  test("rejects empty bodies and non-objects", () => {
    expect(validateLtvTargets({}).ok).toBe(false);
    expect(validateLtvTargets(null).ok).toBe(false);
    expect(validateLtvTargets("x").ok).toBe(false);
  });
});
