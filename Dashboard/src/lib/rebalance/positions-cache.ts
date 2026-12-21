/** kv key for the permanent vault→position map (positions can't be closed on
 *  Jupiter Lend — a detected id is a permanent fact, safe to cache forever) */
export const LEND_POSITIONS_KV_KEY = "lend_positions";

/** Merge live detections over the cached map. Pure — the live list may be
 *  empty/partial on API failure, cached facts still hold. Callers write-through
 *  to kv when `discovered` is true. */
export function mergeLendPositions(
  cached: Record<string, number>,
  live: { vaultId: number; positionId: number }[],
): { merged: Record<string, number>; discovered: boolean } {
  const merged = { ...cached };
  let discovered = false;
  for (const p of live) {
    if (!Number.isFinite(p.vaultId) || !Number.isFinite(p.positionId) || p.positionId <= 0) continue;
    const k = String(p.vaultId);
    // first detected id wins and never gets overwritten: a wallet can hold several
    // positions on one vault and any of them proves the creation rent is sunk —
    // overwriting would flip-flop the durable write on every scan
    if (!(merged[k] > 0)) {
      merged[k] = p.positionId;
      discovered = true;
    }
  }
  return { merged, discovered };
}
