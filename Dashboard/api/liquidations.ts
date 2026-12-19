import { requireAuth, sendJson, type VercelRequest, type VercelResponse } from "./_lib.js";
import { liquidationsCache, refreshLiquidations } from "../src/lib/liquidations/orchestrate.js";
import { WALLET } from "../src/lib/config.js";
import { heliusUrl } from "../src/lib/rebalance/live.js";

export const config = { maxDuration: 300 };

/**
 * GET /api/liquidations — serves the cached reconstruction after hydrating it
 * from Neon KV, awaiting an incremental scan when stale/missing. Serverless
 * invocations cannot finish fire-and-forget work after the response flushes;
 * scans are watermark-incremental, so steady-state refreshes fit in the request.
 */
export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "GET") return sendJson(res, 405, { error: "GET only" });
  if (!requireAuth(req, res)) return;
  let state = await liquidationsCache();
  let startError: string | null = null;
  if ((!state.result || Date.now() / 1000 - state.result.scannedAt > 12 * 3600) && !state.scanning) {
    try {
      await refreshLiquidations(WALLET, heliusUrl());
    } catch (e) {
      startError = e instanceof Error ? e.message : String(e);
    }
    state = await liquidationsCache();
  }
  const { result, scanning, error } = state;
  if (!result) {
    return sendJson(res, 200, {
      scanning: scanning || undefined,
      error: scanning ? undefined : (error ?? startError ?? "scan not started"),
    });
  }
  return sendJson(res, 200, { ...result, scanning: scanning || undefined, error: error ?? startError ?? undefined });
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
