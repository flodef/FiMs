import { createHash, timingSafeEqual } from "node:crypto";
import { alertLevelWithHysteresis, computeDashboard, hotBorrowRates, type AlertLevel } from "../src/lib/compute.js";
import { BORROW_RATE_ALERT_APY } from "../src/lib/config.js";
import { fetchInputs } from "../src/lib/server.js";
import { getAlertState, setAlertState } from "../src/lib/storage.js";
import { sendJson, sendMail, sendPush, type PushResult, type VercelRequest, type VercelResponse } from "./_lib.js";

export const config = { maxDuration: 60 };

const DANGER_RESEND_MS = 60 * 60 * 1000;
const RATE_RESEND_MS = 24 * 60 * 60 * 1000;

interface AlertEntry {
  level: AlertLevel;
  lastSentAt: number;
}
type AlertState = Record<string, AlertEntry>;

const secretOk = (req: VercelRequest): boolean => {
  const expected = process.env.CRON_SECRET ?? "";
  if (!expected) return false;
  const auth = req.headers.authorization;
  const bearer = Array.isArray(auth) ? auth[0] : auth;
  const header = req.headers["x-cron-secret"];
  const xcron = Array.isArray(header) ? header[0] : header;
  const provided = bearer?.startsWith("Bearer ") ? bearer.slice(7) : xcron;
  if (!provided) return false;
  const a = createHash("sha256").update(provided).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
};

const pct = (v: number) => `${(v * 100).toFixed(2)}%`;
const shortAddr = (w?: string | null) => (w && w.length > 12 ? `${w.slice(0, 4)}…${w.slice(-4)}` : (w ?? ""));

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "GET" && req.method !== "POST") return sendJson(res, 405, { error: "method not allowed" });
  if (!secretOk(req)) return sendJson(res, 401, { error: "unauthorized" });

  // ?testMail=1 — send one test e-mail and return, no alert logic
  const testMail = req.query?.testMail;
  if (testMail === "1" || testMail === "true") {
    const mail = await sendMail(
      "FiMs Dashboard — test e-mail",
      "Test e-mail from the FiMs Dashboard cron endpoint.\n\nhttps://dashboard.fims.fi",
    );
    return sendJson(res, 200, { mail });
  }

  const inputs = await fetchInputs();
  const result = computeDashboard(inputs, new Date());
  const now = Date.now();

  const prev: AlertState = (await getAlertState<AlertState>()) ?? {};
  const next: AlertState = {};
  const lines: string[] = [];
  const dangerLines: string[] = [];
  const pushes: ({ title: string; body: string } & PushResult)[] = [];

  const extraMeta = new Map((inputs.extraPositions ?? []).map(e => [`${e.id}:${e.token}`, e]));

  const effectiveLevels = new Map<string, AlertLevel>();
  for (const c of result.collaterals) {
    const key = `${c.id ?? "base"}:${c.token}`;
    const p = prev[key] ?? { level: "ok" as AlertLevel, lastSentAt: 0 };
    const level = alertLevelWithHysteresis(c, p.level);
    effectiveLevels.set(key, level);
    let triggered: "danger" | "warn" | null = null;
    if (level === "danger" && (p.level !== "danger" || now - p.lastSentAt >= DANGER_RESEND_MS)) triggered = "danger";
    else if (level === "warn" && p.level === "ok") triggered = "warn";

    if (triggered) {
      const liq = c.liqThreshold != null ? pct(c.liqThreshold) : "?";
      const em = c.id != null ? extraMeta.get(`${c.id}:${c.token}`) : undefined;
      const who = em ? ` (${em.label || shortAddr(em.wallet) || "tracked"})` : "";
      const body =
        triggered === "danger"
          ? `Bail out quick before the boat sink. ${c.token}${who}: LTV ${pct(c.ltv)} / liq ${liq}`
          : `${c.token}${who}: LTV ${pct(c.ltv)} > target ${c.target != null ? pct(c.target) : "?"} (liq ${liq})`;
      const alertLine = `${triggered === "danger" ? "Loan is Under Water !" : "LTV above target"} — ${body}`;
      lines.push(alertLine);
      if (triggered === "danger") dangerLines.push(alertLine);
      next[key] = { level, lastSentAt: now };
    } else {
      next[key] = { level, lastSentAt: p.lastSentAt };
    }
  }

  // borrow-rate watch — a debt-cost spike is invisible to the LTV logic but kills
  // the carry; fires once per crossing, then re-reminds daily while the rate stays hot
  const hotRates = hotBorrowRates(inputs.positions ?? [], BORROW_RATE_ALERT_APY);
  const hotKeys = new Set(hotRates.map(h => `rate:${h.token}`));
  for (const hot of hotRates) {
    const key = `rate:${hot.token}`;
    const p = prev[key] ?? { level: "ok" as AlertLevel, lastSentAt: 0 };
    if (p.level !== "danger" || now - p.lastSentAt >= RATE_RESEND_MS) {
      lines.push(
        `Borrow rate ${pct(hot.rate)} on ${hot.token} — the carry is dead, consider switching counterparty`,
      );
      next[key] = { level: "danger", lastSentAt: now };
    } else {
      next[key] = { level: "danger", lastSentAt: p.lastSentAt };
    }
  }
  // cooled-off rows re-arm the crossing edge — a later spike alerts again immediately
  for (const key of Object.keys(prev)) {
    if (!key.startsWith("rate:") || hotKeys.has(key) || key in next) continue;
    next[key] = { level: "ok", lastSentAt: prev[key].lastSentAt };
  }

  if (lines.length) {
    const danger = lines.some(l => l.startsWith("Loan is Under Water"));
    const title = danger ? "FiMs Loans — danger" : "FiMs Loans — warning";
    const r = await sendPush(title, lines.join("\n"));
    pushes.push({ title, body: lines.join("\n"), ...r });
  }

  const wasAlerting = Object.entries(prev).some(([k, e]) => !k.startsWith("rate:") && e.level !== "ok");
  const allOk = result.collaterals.every(c => (effectiveLevels.get(`${c.id ?? "base"}:${c.token}`) ?? "ok") === "ok");
  if (wasAlerting && allOk) {
    const r = await sendPush("FiMs Loans — back to OK", "All LTV back within targets.");
    pushes.push({ title: "FiMs Loans — back to OK", body: "All LTV back within targets.", ...r });
  }

  // one danger e-mail per run — same trigger semantics as the danger push
  const mail = dangerLines.length
    ? await sendMail("FiMs Loans — DANGER", `${dangerLines.join("\n")}\n\nhttps://dashboard.fims.fi`)
    : undefined;

  await setAlertState(next);

  sendJson(res, 200, {
    status: result.status,
    collaterals: result.collaterals,
    pushes,
    mail,
    sources: inputs.sources,
  });
}
