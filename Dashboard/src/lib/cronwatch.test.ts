import { describe, expect, it } from "bun:test";
import { auditCronJobs, STALLED_MS, type CronJobEntry } from "./cronwatch.js";

const now = 1_800_000_000_000;
const job = (over: Partial<CronJobEntry>): CronJobEntry => ({
  jobId: 1,
  title: "job",
  enabled: true,
  lastStatus: 1,
  lastExecution: now / 1000 - 3600,
  ...over,
});

describe("auditCronJobs", () => {
  it("reports nothing for a healthy enabled job", () => {
    expect(auditCronJobs([job({})], new Set(), now)).toEqual([]);
  });

  it("flags disabled jobs unless ignored", () => {
    const j = job({ enabled: false });
    expect(auditCronJobs([j], new Set(), now).map(a => a.kind)).toEqual(["disabled"]);
    expect(auditCronJobs([j], new Set([1]), now)).toEqual([]);
  });

  it("flags failing jobs with the status label", () => {
    const a = auditCronJobs([job({ lastStatus: 4 })], new Set(), now);
    expect(a[0]?.kind).toBe("failing");
    expect(a[0]?.detail).toContain("HTTP error");
    expect(auditCronJobs([job({ lastStatus: 5 })], new Set(), now)[0]?.detail).toContain("timeout");
    expect(auditCronJobs([job({ lastStatus: 99 })], new Set(), now)[0]?.detail).toContain("status 99");
  });

  it("flags enabled jobs with no execution for over 48h as stalled", () => {
    const stalled = job({ lastExecution: (now - STALLED_MS - 1000) / 1000 });
    const fresh = job({ lastExecution: (now - STALLED_MS + 1000) / 1000 });
    expect(auditCronJobs([stalled], new Set(), now).map(a => a.kind)).toEqual(["stalled"]);
    expect(auditCronJobs([fresh], new Set(), now)).toEqual([]);
  });

  it("does not flag never-executed enabled jobs as stalled", () => {
    expect(auditCronJobs([job({ lastExecution: 0, lastStatus: 0 })], new Set(), now)).toEqual([]);
  });

  it("prioritises disabled over failing over stalled, one anomaly per job", () => {
    const both = job({ enabled: false, lastStatus: 4, lastExecution: 0 });
    const a = auditCronJobs([both], new Set(), now);
    expect(a).toHaveLength(1);
    expect(a[0]?.kind).toBe("disabled");
  });
});
