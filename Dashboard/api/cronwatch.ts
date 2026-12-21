/**
 * Cron-job.org watchdog — audits every job on the account (disabled / failing /
 * stalled) and alerts via push + e-mail. Scheduled hourly from cron-job.org itself.
 *
 * Answers 200 even when anomalies are found: the alert is the notification, not the
 * HTTP status — a persistent anomaly must not auto-disable the watchdog itself.
 * What monitors the monitor: onFailure/onDisable e-mails on this job + the fact
 * that a dead dashboard also breaks the LTV crons, which this watches in turn.
 */
import {
  auditCronJobs,
  CRONWATCH_IGNORE_DEFAULT,
  type CronAnomaly,
  type CronJobEntry,
} from "../src/lib/cronwatch.js";
import { kvRead, kvWriteIfChanged } from "../src/lib/storage.js";
import { cronSecretOk, sendJson, sendMail, sendPush, type VercelRequest, type VercelResponse } from "./_lib.js";

export const config = { maxDuration: 30 };

const KV_KEY = "cronwatch:state";
const REMIND_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10_000;

interface JobState {
  kind: string;
  lastSentAt: number;
}
interface WatchState {
  jobs: Record<string, JobState>;
  fetchFailures: number;
  lastFetchAlertAt: number;
}

const emptyState = (): WatchState => ({ jobs: {}, fetchFailures: 0, lastFetchAlertAt: 0 });

async function listJobs(apiKey: string): Promise<CronJobEntry[]> {
  const res = await fetch("https://api.cron-job.org/jobs", {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`cron-job.org API ${res.status}`);
  const data = (await res.json()) as { jobs?: CronJobEntry[] };
  return data.jobs ?? [];
}

function ignoreIds(): Set<number> {
  const env = process.env.CRONWATCH_IGNORE;
  if (!env) return new Set(CRONWATCH_IGNORE_DEFAULT);
  const ids = env
    .split(",")
    .map(s => Number(s.trim()))
    .filter(n => Number.isFinite(n) && n > 0);
  return new Set(ids);
}

const fmt = (a: CronAnomaly) => `${a.title} — ${a.kind}: ${a.detail}`;

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "GET" && req.method !== "POST") return sendJson(res, 405, { error: "method not allowed" });
  if (!cronSecretOk(req)) return sendJson(res, 401, { error: "unauthorized" });

  const apiKey = process.env.CRONJOB_ORG_API_KEY;
  if (!apiKey) return sendJson(res, 500, { error: "CRONJOB_ORG_API_KEY not configured" });

  const now = Date.now();
  const state: WatchState = { ...emptyState(), ...((await kvRead(KV_KEY)) as Partial<WatchState> | null) };

  let jobs: CronJobEntry[] | null = null;
  let fetchError: string | null = null;
  try {
    jobs = await listJobs(apiKey);
  } catch (e) {
    fetchError = String((e as Error)?.message ?? e);
  }

  if (!jobs) {
    // a watchdog that cannot audit is itself an incident — but only after two
    // consecutive failures, so a transient API hiccup stays silent
    state.fetchFailures += 1;
    let alerted = false;
    if (state.fetchFailures >= 2 && now - state.lastFetchAlertAt >= REMIND_MS) {
      const body = `Cannot audit cron-job.org (${fetchError}) — jobs may be dying unwatched.`;
      await sendPush("Cron watchdog — blind", body);
      await sendMail("Cron watchdog — blind", `${body}\n\nhttps://cron-job.org`);
      state.lastFetchAlertAt = now;
      alerted = true;
    }
    await kvWriteIfChanged(KV_KEY, state);
    return sendJson(res, 200, { error: fetchError, fetchFailures: state.fetchFailures, alerted });
  }
  state.fetchFailures = 0;

  const anomalies = auditCronJobs(jobs, ignoreIds(), now);
  const nextJobs: Record<string, JobState> = {};
  const fresh: CronAnomaly[] = [];
  for (const a of anomalies) {
    const key = `${a.jobId}:${a.kind}`;
    const prev = state.jobs[key];
    const firstAlert = !prev || prev.kind !== a.kind;
    if (firstAlert || now - (prev?.lastSentAt ?? 0) >= REMIND_MS) {
      if (firstAlert) fresh.push(a);
      nextJobs[key] = { kind: a.kind, lastSentAt: now };
    } else {
      nextJobs[key] = { kind: a.kind, lastSentAt: prev.lastSentAt };
    }
  }
  const resolved = Object.keys(state.jobs).filter(k => !(k in nextJobs));

  let pushResult = null;
  let mailResult = null;
  if (fresh.length) {
    const body = fresh.map(fmt).join("\n");
    pushResult = await sendPush(`Cron watchdog — ${fresh.length} anomal${fresh.length > 1 ? "ies" : "y"}`, body);
    mailResult = await sendMail(
      `Cron watchdog — ${fresh.length} anomal${fresh.length > 1 ? "ies" : "y"}`,
      `${body}\n\nhttps://cron-job.org`,
    );
  }
  if (resolved.length && !fresh.length) {
    await sendPush("Cron watchdog — back to OK", "All watched cron jobs healthy again.");
  }

  state.jobs = nextJobs;
  await kvWriteIfChanged(KV_KEY, state);

  sendJson(res, 200, {
    jobCount: jobs.length,
    anomalies: anomalies.map(fmt),
    alerted: fresh.map(fmt),
    resolvedCount: resolved.length,
    push: pushResult,
    mail: mailResult,
  });
}
