import { requireAuth, sendJson, type VercelRequest, type VercelResponse } from "./_lib.js";
import { liquidationsCache, refreshLiquidations } from "../src/lib/liquidations/orchestrate.js";
import { WALLET } from "../src/lib/config.js";
import { heliusUrl } from "../src/lib/rebalance/live.js";

export const config = { maxDuration: 30 };

/**
 * GET /api/liquidations — serves the memory-cached reconstruction, triggering
 * a background scan when stale/missing. The scan is minutes of Helius RPC, so
 * the first response is usually `{ scanning: true }` — the UI polls.
 * Memory-only cache: the result is regenerateable, no Neon writes.
 */
export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "GET") return sendJson(res, 405, { error: "GET only" });
  if (!requireAuth(req, res)) return;
  const { result, scanning, error } = liquidationsCache();
  if ((!result || Date.now() / 1000 - result.scannedAt > 12 * 3600) && !scanning) {
    try {
      void refreshLiquidations(WALLET, heliusUrl());
    } catch {
      /* helius key missing — reported below */
    }
  }
  if (!result) {
    return sendJson(res, 200, {
      scanning: scanning || undefined,
      error: scanning ? undefined : (error ?? "scan not started"),
    });
  }
  return sendJson(res, 200, { ...result, scanning: scanning || undefined, error: error ?? undefined });
}

/** Fire the first scan at server startup so the popup never waits cold. */
export function warmupLiquidations(): void {
  try {
    void refreshLiquidations(WALLET, heliusUrl());
  } catch {
    /* no helius key — feature stays dark */
  }
  // stale-refresh timer: daily check, unref'd so it never holds the process
  const timer = setInterval(
    () => {
      try {
        void refreshLiquidations(WALLET, heliusUrl());
      } catch {
        /* ignore */
      }
    },
    6 * 3600 * 1000,
  );
  timer.unref?.();
}
