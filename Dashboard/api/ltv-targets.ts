import { dbReady, kvRead, kvWriteDurable } from "../src/lib/storage.js";
import { LTV_TARGETS_KV_KEY, mergeLtvTargets, validateLtvTargets } from "../src/lib/ltv-targets.js";
import { readBody, requireAuth, sendJson, type VercelRequest, type VercelResponse } from "./_lib.js";

export const config = { maxDuration: 10 };

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "PUT") return sendJson(res, 405, { error: "method not allowed" });
  if (!requireAuth(req, res)) return;
  if (!dbReady()) return sendJson(res, 503, { error: "storage not configured" });

  const v = validateLtvTargets(readBody(req));
  if (!v.ok) return sendJson(res, 400, { error: v.error });
  try {
    const cur = (await kvRead(LTV_TARGETS_KV_KEY)) as Record<string, number> | null;
    const merged = { ...(cur ?? {}), ...v.data };
    await kvWriteDurable(LTV_TARGETS_KV_KEY, merged);
    return sendJson(res, 200, { ok: true, ltvTargets: mergeLtvTargets(merged) });
  } catch {
    return sendJson(res, 500, { error: "save failed" });
  }
}
