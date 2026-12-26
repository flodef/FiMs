import { requireAuth, sendJson, type VercelRequest, type VercelResponse } from "./_lib.js";
import { cardsResult } from "../src/lib/cards.js";

export const config = { maxDuration: 120 };

/**
 * GET /api/cards — card top-up history (Jupiter/Nexo). The incremental scan
 * is watermark-based so steady-state refreshes fit inside the invocation;
 * the first scan crawls the full history (still small — the deposit
 * addresses only see top-ups and issuer sweeps).
 */
export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "GET") return sendJson(res, 405, { error: "GET only" });
  if (!requireAuth(req, res)) return;
  const result = await cardsResult(process.env.HELIUS_API_KEY ?? null);
  return sendJson(res, 200, result);
}
