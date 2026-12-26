import { IconCreditCard, IconExternalLink } from "@tabler/icons-react";
import { useEffect, useMemo, useState } from "react";
import { explorerTxUrl } from "../lib/explorer";
import { fmtEUR } from "../lib/format";
import { Card, CardTitle } from "./ui";

interface CardTx {
  sig: string;
  time: number;
  card: "jupiter" | "nexo";
  amount: number;
  mint: string;
  kind: "topup" | "cashback";
}
interface CardsResult {
  scannedAt: number;
  txs: CardTx[];
  cards: Record<string, { label: string; last4: string; network: string }>;
  error?: string;
}

const monthKey = (t: number) => {
  const d = new Date(t * 1000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
};
const monthLabel = (key: string) => {
  const [y, m] = key.split("-").map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString("fr-FR", { month: "long", year: "numeric" });
};
const fmtDate = (t: number) => new Date(t * 1000).toLocaleDateString("fr-FR", { day: "numeric", month: "short" });
const fmtTime = (t: number) => new Date(t * 1000).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });

interface Bucket {
  key: string;
  label: string;
  jupiter: number;
  nexo: number;
}

/** Stacked bar chart (divs — no SVG dependency) with a dashed average line. */
function BarChart({ buckets, avg, fmt }: { buckets: Bucket[]; avg: number | null; fmt: (v: number) => string }) {
  const max = Math.max(...buckets.map(b => b.jupiter + b.nexo), avg ?? 0, 1);
  const plotH = 120;
  // sparse x labels: aim for ≤ 8 labels
  const step = Math.max(1, Math.ceil(buckets.length / 8));
  return (
    <div>
      <div className="relative">
        <span className="absolute -top-0.5 right-0 text-[9px] text-muted tabular-nums">{fmt(max)}</span>
        <div className="flex items-end gap-[3px]" style={{ height: plotH }}>
          {buckets.map(b => {
            const total = b.jupiter + b.nexo;
            return (
              <div
                key={b.key}
                className="flex h-full min-w-0 flex-1 flex-col justify-end"
                title={`${b.label} — ${fmt(total)}`}
              >
                {b.nexo > 0 && (
                  <div className="w-full rounded-t-sm bg-ok/80" style={{ height: `${(b.nexo / max) * 100}%` }} />
                )}
                {b.jupiter > 0 && (
                  <div
                    className={`w-full bg-accent ${b.nexo > 0 ? "" : "rounded-t-sm"}`}
                    style={{ height: `${(b.jupiter / max) * 100}%` }}
                  />
                )}
                {total === 0 && <div className="h-px w-full bg-line" />}
              </div>
            );
          })}
        </div>
        {avg != null && avg > 0 && (
          <div
            className="pointer-events-none absolute left-0 right-0 border-t border-dashed border-warn"
            style={{ bottom: `${(avg / max) * 100}%` }}
          />
        )}
      </div>
      <div className="mt-1 flex gap-[3px]">
        {buckets.map((b, i) => (
          <div key={b.key} className="min-w-0 flex-1 overflow-visible text-center text-[9px] text-muted">
            {i % step === 0 ? b.label : ""}
          </div>
        ))}
      </div>
    </div>
  );
}

export function Cards({ eurToUsd }: { eurToUsd: number }) {
  /** amounts are scanned in USD stables — display converts at the live rate */
  const toEur = (usd: number) => (eurToUsd > 0 ? usd / eurToUsd : usd);
  const fmtEur = (usd: number) => `${fmtEUR(toEur(usd))} €`;
  /** cashback counts against consumption — net spend per tx, in USD */
  const net = (t: CardTx) => (t.kind === "cashback" ? -t.amount : t.amount);
  const eurBucket = (b: Bucket): Bucket => ({ ...b, jupiter: toEur(b.jupiter), nexo: toEur(b.nexo) });
  const [data, setData] = useState<CardsResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [month, setMonth] = useState<string>("all");

  useEffect(() => {
    let stop = false;
    (async () => {
      try {
        const res = await fetch("/api/cards");
        const json = (await res.json()) as CardsResult;
        if (!stop) {
          if (!res.ok) setError((json as { error?: string }).error ?? `HTTP ${res.status}`);
          else setData(json);
        }
      } catch {
        if (!stop) setError("fetch failed");
      }
    })();
    return () => {
      stop = true;
    };
  }, []);

  const txs = useMemo(() => data?.txs ?? [], [data]);

  const months = useMemo(() => {
    const keys = [...new Set(txs.map(t => monthKey(t.time)))].sort().reverse();
    return keys;
  }, [txs]);

  const filtered = useMemo(() => (month === "all" ? txs : txs.filter(t => monthKey(t.time) === month)), [txs, month]);

  const { buckets, avg } = useMemo(() => {
    if (!txs.length) return { buckets: [] as Bucket[], avg: null };
    if (month !== "all") {
      // daily buckets for the selected month
      const [y, m] = month.split("-").map(Number);
      const days = new Date(y, m, 0).getDate();
      const out: Bucket[] = Array.from({ length: days }, (_, i) => ({
        key: `${month}-${i + 1}`,
        label: String(i + 1),
        jupiter: 0,
        nexo: 0,
      }));
      for (const t of filtered) {
        const day = new Date(t.time * 1000).getDate();
        out[day - 1][t.card] += net(t);
      }
      return { buckets: out.map(eurBucket), avg: null };
    }
    // monthly buckets over the full range (incl. empty months — real zeros)
    const keys = [...months].sort();
    const nowKey = monthKey(Math.floor(Date.now() / 1000));
    const first = keys[0];
    const out: Bucket[] = [];
    const cursor = new Date(Number(first.split("-")[0]), Number(first.split("-")[1]) - 1, 1);
    for (;;) {
      const k = monthKey(Math.floor(cursor.getTime() / 1000));
      out.push({
        key: k,
        label: cursor.toLocaleDateString("fr-FR", { month: "short" }),
        jupiter: 0,
        nexo: 0,
      });
      if (k >= nowKey) break;
      cursor.setMonth(cursor.getMonth() + 1);
    }
    for (const t of txs) {
      const b = out.find(x => x.key === monthKey(t.time));
      if (b) b[t.card] += net(t);
    }
    // global monthly average — exclude the current partial month
    const complete = out.filter(b => b.key !== nowKey);
    const pool = complete.length ? complete : out;
    const mean = pool.reduce((sum, b) => sum + b.jupiter + b.nexo, 0) / pool.length;
    return { buckets: out.map(eurBucket), avg: toEur(mean) };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [txs, filtered, month, months, eurToUsd]);

  const monthTotal = filtered.reduce((sum, t) => sum + net(t), 0);

  return (
    <div className="flex h-[calc(100dvh-8.75rem)] flex-col gap-3 lg:h-[calc(100dvh-7rem)]">
      <Card className="shrink-0">
        <CardTitle
          right={
            <select
              value={month}
              onChange={e => setMonth(e.target.value)}
              aria-label="Mois"
              className="rounded-lg border border-line bg-card2 px-2 py-1 text-xs font-semibold outline-none focus:border-accent"
            >
              <option value="all">Tous</option>
              {months.map(k => (
                <option key={k} value={k}>
                  {monthLabel(k)}
                </option>
              ))}
            </select>
          }
        >
          Consommation mensuelle
        </CardTitle>
        {error && <p className="text-xs text-danger">{error}</p>}
        {!error && !data && <p className="text-xs text-muted">Chargement…</p>}
        {!error && data && buckets.length > 0 && (
          <>
            <BarChart buckets={buckets} avg={avg} fmt={fmtEur} />
            <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-muted">
              <span className="flex items-center gap-1">
                <span className="inline-block h-2 w-2 rounded-sm bg-accent" /> Jupiter
              </span>
              <span className="flex items-center gap-1">
                <span className="inline-block h-2 w-2 rounded-sm bg-ok/80" /> Nexo
              </span>
              {avg != null && avg > 0 && (
                <span className="flex items-center gap-1">
                  <span className="inline-block w-2 border-t border-dashed border-warn" /> moyenne {`${fmtEUR(avg)} €`}
                  /mois
                </span>
              )}
              {month !== "all" && <span className="ml-auto font-semibold text-ink">{fmtEur(monthTotal)}</span>}
            </div>
          </>
        )}
        {!error && data && !buckets.length && <p className="text-xs text-muted">Aucune transaction trouvée.</p>}
      </Card>

      <Card className="flex min-h-0 flex-1 flex-col">
        <CardTitle>{month === "all" ? "Transactions" : `Transactions — ${monthLabel(month)}`}</CardTitle>
        <div className="-mx-1 min-h-0 flex-1 divide-y divide-line/60 overflow-y-auto px-1">
          {filtered.map(t => (
            <a
              key={`${t.sig}:${t.mint}:${t.kind}`}
              href={explorerTxUrl(t.sig)}
              target="_blank"
              rel="noreferrer"
              className="group flex items-center gap-2 py-2"
            >
              <IconCreditCard size={15} className="shrink-0 text-muted" />
              <div className="min-w-0 flex-1">
                <div className="text-sm">
                  {data?.cards[t.card]?.label ?? t.card}
                  <span className="ml-1.5 text-[11px] text-muted">•••• {data?.cards[t.card]?.last4 ?? ""}</span>
                  {t.kind === "cashback" && (
                    <span className="ml-1.5 rounded bg-ok/15 px-1 py-px text-[10px] font-semibold text-ok">
                      cashback
                    </span>
                  )}
                </div>
                <div className="text-[11px] text-muted">
                  {fmtDate(t.time)} · {fmtTime(t.time)}
                </div>
              </div>
              <span className={`text-sm font-semibold tabular-nums ${t.kind === "cashback" ? "text-ok" : ""}`}>
                {t.kind === "cashback" ? "−" : ""}
                {fmtEur(t.amount)}
              </span>
              <IconExternalLink size={13} className="shrink-0 text-muted opacity-0 group-hover:opacity-100" />
            </a>
          ))}
          {data && !filtered.length && <p className="py-3 text-xs text-muted">Aucune transaction sur cette période.</p>}
        </div>
      </Card>
    </div>
  );
}
