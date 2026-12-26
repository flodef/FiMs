import { IconArrowLeft, IconChevronDown, IconChevronUp, IconCreditCard, IconExternalLink } from "@tabler/icons-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { explorerTxUrl } from "../lib/explorer";
import { fmtEUR, fmtNum } from "../lib/format";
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

/** consumption counts from 2026 on — earlier card history is noise */
const HISTORY_START = new Date(2026, 0, 1).getTime() / 1000;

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
/** current month key — computed once at load, stable for the session */
const NOW_KEY = monthKey(Math.floor(Date.now() / 1000));

/** round 1/2/5-ladder step targeting ~3 gridlines for a chart max */
const niceStep = (max: number): number => {
  const raw = max / 3;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  return (norm >= 5 ? 5 : norm >= 2 ? 2 : 1) * mag;
};

interface Bucket {
  key: string;
  label: string;
  jupiter: number;
  nexo: number;
}

/** Stacked bar chart (divs — no SVG dependency) with gridlines + dashed average. */
function BarChart({
  buckets,
  avg,
  fmt,
  onPick,
}: {
  buckets: Bucket[];
  avg: number | null;
  fmt: (v: number) => string;
  onPick?: (key: string) => void;
}) {
  const max = Math.max(...buckets.map(b => b.jupiter + b.nexo), avg ?? 0, 1);
  const plotH = 120;
  const step = niceStep(max);
  const lines: number[] = [];
  for (let v = step; v <= max; v += step) lines.push(v);
  // sparse x labels: aim for ≤ 8 labels
  const labelStep = Math.max(1, Math.ceil(buckets.length / 8));
  const labelW = 34;
  return (
    <div>
      <div className="flex">
        {/* y axis gutter — labels aligned on the gridlines */}
        <div className="relative shrink-0" style={{ width: labelW, height: plotH }}>
          {lines.map(v => (
            <span
              key={v}
              className="absolute right-1 translate-y-1/2 text-[9px] text-muted tabular-nums"
              style={{ bottom: `${(v / max) * 100}%` }}
            >
              {fmtNum(v, 0)}
            </span>
          ))}
        </div>
        <div className="relative min-w-0 flex-1" style={{ height: plotH }}>
          {/* gridlines behind the bars */}
          {lines.map(v => (
            <div
              key={v}
              className="pointer-events-none absolute left-0 right-0 border-t border-line/50"
              style={{ bottom: `${(v / max) * 100}%` }}
            />
          ))}
          <div className="absolute inset-0 flex items-end gap-[3px]">
            {buckets.map(b => {
              const total = b.jupiter + b.nexo;
              const body = (
                <>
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
                </>
              );
              return onPick ? (
                <button
                  key={b.key}
                  onClick={() => onPick(b.key)}
                  className="flex h-full min-w-0 flex-1 cursor-pointer flex-col justify-end rounded-t-sm hover:opacity-75"
                  title={`${b.label} — ${fmt(total)}`}
                  aria-label={`${b.label} — ${fmt(total)}`}
                >
                  {body}
                </button>
              ) : (
                <div
                  key={b.key}
                  className="flex h-full min-w-0 flex-1 flex-col justify-end"
                  title={`${b.label} — ${fmt(total)}`}
                >
                  {body}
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
      </div>
      <div className="mt-1 flex gap-[3px]" style={{ paddingLeft: labelW }}>
        {buckets.map((b, i) => (
          <div key={b.key} className="min-w-0 flex-1 overflow-visible text-center text-[9px] text-muted">
            {i % labelStep === 0 ? b.label : ""}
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
  const [highlightDay, setHighlightDay] = useState<number | null>(null);
  const pick = (key: string) => {
    if (month === "all") {
      setHighlightDay(null);
      setMonth(key);
    } else {
      // zoomed: a day bar scrolls the list to that day's txs and highlights them
      const day = Number(key);
      setHighlightDay(day);
      requestAnimationFrame(() => {
        listRef.current?.querySelector(`[data-day="${day}"]`)?.scrollIntoView({ behavior: "smooth", block: "center" });
      });
    }
  };
  const back = () => {
    setHighlightDay(null);
    setMonth("all");
  };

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

  const txs = useMemo(() => (data?.txs ?? []).filter(t => t.time >= HISTORY_START), [data]);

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
        key: String(i + 1),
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
    // monthly buckets — active months only, empty months are simply absent
    const out: Bucket[] = [...months].sort().map(k => {
      const [y, m] = k.split("-").map(Number);
      return {
        key: k,
        label: new Date(y, m - 1, 1).toLocaleDateString("fr-FR", { month: "short" }),
        jupiter: 0,
        nexo: 0,
      };
    });
    for (const t of txs) {
      const b = out.find(x => x.key === monthKey(t.time));
      if (b) b[t.card] += net(t);
    }
    // global monthly average over active months — exclude the current partial month
    const complete = out.filter(b => b.key !== NOW_KEY);
    const pool = complete.length ? complete : out;
    const mean = pool.reduce((sum, b) => sum + b.jupiter + b.nexo, 0) / pool.length;
    return { buckets: out.map(eurBucket), avg: toEur(mean) };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [txs, filtered, month, months, eurToUsd]);

  const monthTotal = filtered.reduce((sum, t) => sum + net(t), 0);

  // ---- scroll chevrons (same pattern as the Tradiz product/tx lists) ----
  const listRef = useRef<HTMLDivElement>(null);
  const [canUp, setCanUp] = useState(false);
  const [canDown, setCanDown] = useState(false);
  const updateScroll = useCallback(() => {
    const el = listRef.current;
    if (!el) return;
    setCanUp(el.scrollTop > 4);
    setCanDown(el.scrollTop < el.scrollHeight - el.clientHeight - 4);
  }, []);
  useEffect(() => {
    updateScroll();
  }, [filtered, data, updateScroll]);
  const scrollList = (dir: "up" | "down") => {
    const el = listRef.current;
    if (!el) return;
    const page = el.clientHeight * 0.9;
    el.scrollTo({ top: el.scrollTop + (dir === "down" ? page : -page), behavior: "smooth" });
  };

  return (
    <div className="flex h-[calc(100dvh-8.75rem)] flex-col gap-3 lg:h-[calc(100dvh-7rem)]">
      <Card className="shrink-0">
        <CardTitle
          right={
            month !== "all" ? (
              <button
                onClick={back}
                aria-label="Retour à tous les mois"
                title="Tous les mois"
                className="flex cursor-pointer items-center gap-1 rounded-lg border border-line bg-card2 px-2 py-1 text-xs font-semibold text-muted hover:border-accent hover:text-accent"
              >
                <IconArrowLeft size={13} />
                {monthLabel(month)}
              </button>
            ) : undefined
          }
        >
          Consommation mensuelle
        </CardTitle>
        {error && <p className="text-xs text-danger">{error}</p>}
        {!error && !data && <p className="text-xs text-muted">Chargement…</p>}
        {!error && data && buckets.length > 0 && (
          <>
            <BarChart buckets={buckets} avg={avg} fmt={fmtEur} onPick={pick} />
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

      <Card className="relative flex min-h-0 flex-1 flex-col">
        <CardTitle>{month === "all" ? "Transactions" : `Transactions — ${monthLabel(month)}`}</CardTitle>
        {canUp && (
          <button
            onClick={() => scrollList("up")}
            className="absolute right-3 top-9 z-10 rounded-full border border-line bg-card2/90 p-0.5 text-muted shadow hover:text-accent"
            aria-label="Scroll up"
          >
            <IconChevronUp size={15} />
          </button>
        )}
        {canDown && (
          <button
            onClick={() => scrollList("down")}
            className="absolute bottom-2 right-3 z-10 rounded-full border border-line bg-card2/90 p-0.5 text-muted shadow hover:text-accent"
            aria-label="Scroll down"
          >
            <IconChevronDown size={15} />
          </button>
        )}
        <div
          ref={listRef}
          onScroll={updateScroll}
          className="-mx-1 min-h-0 flex-1 divide-y divide-line/60 overflow-y-auto px-1"
        >
          {filtered.map(t => (
            <a
              key={`${t.sig}:${t.mint}:${t.kind}`}
              data-day={new Date(t.time * 1000).getDate()}
              href={explorerTxUrl(t.sig)}
              target="_blank"
              rel="noreferrer"
              className={`group flex items-center gap-2 rounded px-1 py-2 transition-colors ${
                month !== "all" && highlightDay === new Date(t.time * 1000).getDate() ? "bg-accent/15" : ""
              }`}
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
