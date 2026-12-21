/**
 * Pure audit logic for the cron-job.org watchdog (/api/cronwatch).
 * A job is anomalous when it is disabled, failing, or has not run for far
 * longer than its schedule — cron-job.org auto-disables jobs after repeated
 * failures, and before this watchdog that meant weeks of silence.
 */

export interface CronJobEntry {
  jobId: number;
  title: string;
  enabled: boolean;
  /** 0 unknown/never ran, 1 ok, 2+ failure (see cron-job.org JobStatus enum) */
  lastStatus: number;
  /** unix seconds, 0 when never executed */
  lastExecution: number;
}

export type AnomalyKind = "disabled" | "failing" | "stalled";

export interface CronAnomaly {
  jobId: number;
  title: string;
  kind: AnomalyKind;
  detail: string;
}

export const JOB_STATUS_LABELS: Record<number, string> = {
  0: "never ran",
  1: "ok",
  2: "DNS error",
  3: "connection failed",
  4: "HTTP error",
  5: "timeout",
  6: "too much response data",
  7: "invalid URL",
  8: "internal error",
};

/** Enabled jobs all run at least daily — 48 h without an execution means stalled. */
export const STALLED_MS = 48 * 60 * 60 * 1000;

/** Jobs disabled on purpose (dev environments) — everything else disabled is an anomaly. */
export const CRONWATCH_IGNORE_DEFAULT: number[] = [
  8470030, // Bill Subscriptions (dev)
  7774906, // Check late missions (dev)
  7774707, // Retry emails (dev)
  // wallet-v3 keeper/monitor jobs — deliberately paused while the DB restoration
  // is pending (Jan 2026): strategy schema missing, CUSTODIAL_KEYPAIR unconfigured.
  // Remove these when the restoration todo re-enables the crons.
  8587518, // FiMs Strategy Keeper (prod)
  8587519, // FiMs Strategy Monitor (prod)
  9120495, // FiMs Leveraged Keeper (prod)
  9120496, // FiMs Leveraged Monitor (prod)
];

export function auditCronJobs(jobs: CronJobEntry[], ignoreIds: Set<number>, now: number): CronAnomaly[] {
  const out: CronAnomaly[] = [];
  for (const j of jobs) {
    if (ignoreIds.has(j.jobId)) continue;
    if (!j.enabled) {
      out.push({ jobId: j.jobId, title: j.title, kind: "disabled", detail: "job is disabled" });
      continue;
    }
    if (j.lastStatus >= 2) {
      out.push({
        jobId: j.jobId,
        title: j.title,
        kind: "failing",
        detail: `last execution failed (${JOB_STATUS_LABELS[j.lastStatus] ?? `status ${j.lastStatus}`})`,
      });
      continue;
    }
    if (j.lastExecution > 0 && now - j.lastExecution * 1000 > STALLED_MS) {
      const hours = Math.round((now - j.lastExecution * 1000) / 3_600_000);
      out.push({ jobId: j.jobId, title: j.title, kind: "stalled", detail: `no execution for ${hours}h` });
    }
  }
  return out;
}
