import type { Inputs, PositionRow } from "./types.js";

/**
 * Optimistic position adjustments — bridge the indexing lag of upstream APIs.
 * After a confirmed on-chain operation (e.g. a Kamino withdrawal) the position API
 * keeps serving the pre-operation value for minutes. An adjustment subtracts/adds
 * the confirmed delta optimistically until the API catches up (reconciled by value
 * movement) or a hard TTL expires.
 */

export interface PositionAdjustment {
  /** position identity — currently "kamino:<symbol>" */
  key: string;
  /** signed delta in token units (negative = withdrawal) */
  delta: number;
  /** API value at plan/execution time — the unreconciled reference */
  baseline: number;
  at: number;
}

const LS_KEY = "fims-dash:adjustments:v1";
const LS_APPLIED = "fims-dash:adjustments-applied:v1";
/** hard cap — even unreconciled adjustments die here (interest drift, manual ops) */
const TTL_MS = 30 * 60_000;
/** dispatched after a record so observers can re-render immediately */
export const ADJUSTMENT_EVENT = "fims:adjustment";

const load = (): Record<string, PositionAdjustment> => {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, PositionAdjustment>) : {};
  } catch {
    return {};
  }
};

const save = (adjs: Record<string, PositionAdjustment>): void => {
  try {
    if (Object.keys(adjs).length === 0) localStorage.removeItem(LS_KEY);
    else localStorage.setItem(LS_KEY, JSON.stringify(adjs));
  } catch {
    /* storage blocked — adjustments simply don't persist */
  }
};

/** tx signatures already folded into an adjustment — a resumed run re-observes its
 *  confirmed stages after every reload, so dedup must survive the session */
const loadApplied = (): Record<string, number> => {
  try {
    const raw = localStorage.getItem(LS_APPLIED);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, number>) : {};
  } catch {
    return {};
  }
};

const rememberApplied = (sig: string, now: number): void => {
  try {
    const applied = loadApplied();
    applied[sig] = now;
    // prune to entries younger than any possible resumed run (7d) — a sig older
    // than that can never re-fire, its stage is long gone
    const cut = now - 7 * 24 * 3600_000;
    for (const [s, ts] of Object.entries(applied)) if (ts < cut) delete applied[s];
    localStorage.setItem(LS_APPLIED, JSON.stringify(applied));
  } catch {
    /* storage blocked — worst case a resumed run double-counts, TTL-capped */
  }
};

/** Record a confirmed on-chain delta. Same-key entries accumulate (repeated operations
 *  before the API catches up); the FIRST baseline stays the reconciliation reference.
 *  `sig` (the confirming tx) makes the record idempotent across reloads/resumed runs. */
export function recordAdjustment(sig: string, key: string, delta: number, baseline: number, now = Date.now()): void {
  if (!sig || !Number.isFinite(delta) || delta === 0 || !Number.isFinite(baseline)) return;
  if (loadApplied()[sig] != null) return;
  const adjs = load();
  const cur = adjs[key];
  adjs[key] = cur
    ? { ...cur, delta: cur.delta + delta, at: now }
    : { key, delta, baseline, at: now };
  save(adjs);
  rememberApplied(sig, now);
  if (typeof window !== "undefined") window.dispatchEvent(new Event(ADJUSTMENT_EVENT));
}

/** Pure reconciliation+application — exposed for tests. Returns the adjusted rows and
 *  the surviving adjustments; callers persist the survivors. `rows` is not mutated. */
export function applyAdjustmentsToRows(
  rows: PositionRow[],
  adjs: Record<string, PositionAdjustment>,
  match: (row: PositionRow, key: string) => boolean,
  now: number,
): { rows: PositionRow[]; survivors: Record<string, PositionAdjustment> } {
  let out = rows;
  const survivors: Record<string, PositionAdjustment> = {};
  for (const [key, adj] of Object.entries(adjs)) {
    if (now - adj.at > TTL_MS) continue; // expired — drop silently
    const i = rows.findIndex(r => match(r, key));
    if (i < 0) {
      // no row to reconcile against (upstream glitch or position not yet indexed) —
      // keep the adjustment, there is nothing to apply it to anyway
      survivors[key] = adj;
      continue;
    }
    const apiValue = rows[i].amount;
    const tol = Math.max(0.5, Math.abs(adj.delta) * 0.05);
    const expected = adj.baseline + adj.delta;
    // API caught up: the value moved to (or past) the post-operation level — indexing
    // is atomic per account, so any landing at/beyond expected means truth is served
    const caughtUp = adj.delta < 0 ? apiValue <= expected + tol : apiValue >= expected - tol;
    if (caughtUp) continue;
    survivors[key] = adj;
    if (i >= 0) {
      if (out === rows) out = rows.slice();
      out[i] = { ...out[i], amount: out[i].amount + adj.delta };
    }
  }
  return { rows: out, survivors };
}

const matchKey = (row: PositionRow, key: string): boolean => {
  const [kind, symbol] = key.split(":");
  if (kind === "kamino") return row.source === "Kamino Borrow" && row.token === symbol;
  return false;
};

/** Apply the stored adjustments to a fresh Inputs object — the original is not mutated. */
export function applyAdjustments(inputs: Inputs, now = Date.now()): Inputs {
  const adjs = load();
  if (Object.keys(adjs).length === 0) return inputs;
  const { rows, survivors } = applyAdjustmentsToRows(inputs.positions, adjs, matchKey, now);
  // persist reconciliations/expirations — best-effort, never blocks rendering
  if (Object.keys(survivors).length !== Object.keys(adjs).length) save(survivors);
  if (rows === inputs.positions) return inputs;
  return { ...inputs, positions: rows };
}
