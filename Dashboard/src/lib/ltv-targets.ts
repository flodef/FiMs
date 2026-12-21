import { LTV_TARGETS } from "./config.js";

/** Collateral tokens with an editable LTV target (EURC stays 0 — no leverage there). */
export const LTV_EDITABLE = ["JLP", "JupSOL"] as const;

/** Recommended ceilings from the tail-adjusted drawdown analysis (2026-12): the target
 *  keeps the worst-24h move ×1.5 inside the liquidation buffer. Exceeding them is the
 *  user's explicit risk — allowed, but warned. */
export const LTV_RECOMMENDED_MAX: Record<string, number> = { JLP: 0.7, JupSOL: 0.55 };

/** Hard sanity bound — JLP liquidates at 90%, nothing above makes sense as a *target*. */
export const LTV_ABSOLUTE_MAX = 0.89;

export const LTV_TARGETS_KV_KEY = "ltv_targets";

export type LtvTargets = Record<string, number>;

/** Merge stored overrides over the static defaults — absent/invalid keys fall back. */
export function mergeLtvTargets(stored: unknown): LtvTargets {
  const out: LtvTargets = { ...LTV_TARGETS };
  if (stored && typeof stored === "object") {
    for (const key of LTV_EDITABLE) {
      const v = (stored as Record<string, unknown>)[key];
      if (typeof v === "number" && Number.isFinite(v) && v > 0 && v <= LTV_ABSOLUTE_MAX) out[key] = v;
    }
  }
  return out;
}

/** Validate a PUT body: only editable keys, values in (0, LTV_ABSOLUTE_MAX]. */
export function validateLtvTargets(body: unknown): { ok: true; data: LtvTargets } | { ok: false; error: string } {
  if (!body || typeof body !== "object") return { ok: false, error: "expected an object { JLP?, JupSOL? }" };
  const out: LtvTargets = {};
  for (const [key, v] of Object.entries(body as Record<string, unknown>)) {
    if (!(LTV_EDITABLE as readonly string[]).includes(key)) return { ok: false, error: `unknown collateral ${key}` };
    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0 || v > LTV_ABSOLUTE_MAX) {
      return { ok: false, error: `${key}: target must be in (0, ${LTV_ABSOLUTE_MAX}]` };
    }
    out[key] = v;
  }
  if (Object.keys(out).length === 0) return { ok: false, error: "nothing to save" };
  return { ok: true, data: out };
}
