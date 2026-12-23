import {
  IconAlertTriangle,
  IconArrowsExchange,
  IconArrowsShuffle,
  IconPencil,
  IconPlus,
  IconTrash,
} from "@tabler/icons-react";
import { useState } from "react";
import type { CollateralAlert, DashboardResult, ExtraComputation } from "../lib/compute";
import { fixtureMode } from "../lib/fixture";
import { fmtEUR, fmtNum, fmtPct, timeAgo } from "../lib/format";
import type { RestoreTarget } from "../lib/rebalance/plan";
import type { PositionRow as Row } from "../lib/types";
import { LiquidationsInfo } from "./Liquidations";
import { Card, CardTitle, LtvGauge, Tip } from "./ui";

/** prices ride a ~10 min sheet cache cycle, positions are live-fetched —
 *  older than 30 min at load means the data chain is broken or lagging. */
const STALE_MS = 30 * 60_000;

const firstWord = (t: string) => t.trim().split(/\s+/)[0] ?? t;
const lastWord = (t: string) => t.trim().split(/\s+/).pop() ?? t;
const shortAddr = (w?: string) => (w && w.length > 12 ? `${w.slice(0, 4)}…${w.slice(-4)}` : (w ?? ""));

interface Bundle<T extends Row> {
  col: T;
  debts: T[];
}

function borrowBundles<T extends Row>(rows: T[]): { bundles: Bundle<T>[]; leftover: T[] } {
  const isDebtOf = (p: Row, col: string) =>
    p.token !== col && /\s/.test(p.token.trim()) && lastWord(p.token).toLowerCase() === col.toLowerCase();
  const cols = rows.filter(p => p.ltv != null || rows.some(d => isDebtOf(d, p.token)));
  const bundles = cols.map(col => ({ col, debts: rows.filter(d => isDebtOf(d, col.token)) }));
  const inBundle = new Set<Row>(bundles.flatMap(b => [b.col, ...b.debts]));
  return { bundles, leftover: rows.filter(p => !inBundle.has(p)) };
}

function PosLine({ p }: { p: Row }) {
  return (
    <div className="flex items-baseline justify-between">
      <span className="text-sm font-medium">{p.token}</span>
      <div className="text-right">
        <div className="text-sm font-semibold tabular-nums">
          {fmtNum(p.amount)} {firstWord(p.token)}
        </div>
        <div className={`text-[11px] tabular-nums ${p.apy < 0 ? "text-danger" : "text-ok"}`}>{fmtPct(p.apy)}</div>
      </div>
    </div>
  );
}

function NarrowLine({ p }: { p: Row }) {
  return (
    <div className="flex items-baseline justify-between gap-1 px-1 py-1.5">
      <span className="whitespace-nowrap text-[11px] font-semibold tabular-nums">
        {fmtNum(p.amount)} {firstWord(p.token)}
      </span>
      <span className={`shrink-0 text-[10px] font-semibold tabular-nums ${p.apy < 0 ? "text-danger" : "text-ok"}`}>
        {fmtPct(p.apy)}
      </span>
    </div>
  );
}

function NarrowExtra({ p }: { p: ExtraComputation }) {
  const unit = p.origin === "manual" ? p.token : p.unit || "—";
  return (
    <div>
      <div className="flex items-baseline justify-between gap-1 px-1 py-1.5">
        <span className="whitespace-nowrap text-[11px] font-semibold tabular-nums">
          {fmtNum(p.amount)} {unit}
        </span>
        <span className={`shrink-0 text-[10px] font-semibold tabular-nums ${p.apy < 0 ? "text-danger" : "text-ok"}`}>
          {fmtPct(p.apy)}
        </span>
      </div>
      <div className="px-1 pb-1.5 text-[10px] text-muted tabular-nums">
        {p.noPrice ? "no price" : `${fmtEUR(p.perDay)}/day`}
      </div>
    </div>
  );
}

function ExtraLine({ p }: { p: ExtraComputation }) {
  const unit = p.origin === "manual" ? p.token : p.unit || "—";
  return (
    <div className="flex items-baseline justify-between gap-2 px-1 py-1.5">
      <span className="text-sm font-medium">{p.token}</span>
      <div className="text-right">
        <div className="text-sm font-semibold tabular-nums">
          {fmtNum(p.amount)} {unit}
        </div>
        <div className="text-[11px] tabular-nums">
          <span className={p.apy < 0 ? "text-danger" : "text-ok"}>{fmtPct(p.apy)}</span>
          <span className="text-muted"> · {p.noPrice ? "no price" : `${fmtEUR(p.perDay)}/day`}</span>
        </div>
      </div>
    </div>
  );
}

function BundleLine({ label, p }: { label: string; p: Row }) {
  return (
    <div className="flex items-baseline justify-between gap-2">
      <span className="w-14 shrink-0 text-[10px] font-bold uppercase tracking-wider text-muted">{label}</span>
      <span className="text-right">
        <span className="text-sm font-semibold tabular-nums">
          {fmtNum(p.amount)} {firstWord(p.token)}
        </span>{" "}
        <span className={`text-[11px] tabular-nums ${p.apy < 0 ? "text-danger" : "text-ok"}`}>({fmtPct(p.apy)})</span>
      </span>
    </div>
  );
}

function BundleView({ b, alert }: { b: Bundle<Row>; alert: CollateralAlert | undefined }) {
  const dist =
    alert?.liqPriceEur != null && alert.currentPriceEur != null ? alert.liqPriceEur / alert.currentPriceEur - 1 : null;
  const parts = [
    alert?.liqPriceEur != null ? `liq ${fmtEUR(alert.liqPriceEur)} €` : null,
    alert?.currentPriceEur != null ? `now ${fmtEUR(alert.currentPriceEur)} €` : null,
    dist != null ? `(${fmtPct(dist, 1)})` : null,
  ].filter(Boolean);
  return (
    <div className="px-1 py-2">
      <div className="text-sm font-semibold">{b.col.token}</div>
      <div className="mt-1 space-y-0.5">
        <BundleLine label="Deposit" p={b.col} />
        {b.debts.map(d => (
          <BundleLine key={d.token} label="Borrow" p={d} />
        ))}
      </div>
      {alert && (
        <div className="mt-1.5">
          <LtvGauge ltv={alert.ltv} target={alert.target} liq={alert.liqThreshold} />
        </div>
      )}
      {(alert?.repayToTarget != null || parts.length > 0) && (
        <div className="mt-1 flex flex-wrap items-baseline gap-x-3 text-[11px]">
          {alert?.repayToTarget != null && alert.repayUnit != null && (
            <span className="font-medium text-warn">
              repay {fmtNum(alert.repayToTarget)} {alert.repayUnit}
            </span>
          )}
          {parts.length > 0 && <span className="ml-auto text-right text-muted">{parts.join(" · ")}</span>}
        </div>
      )}
    </div>
  );
}

const entryTitle = (rows: ExtraComputation[]) => {
  const p = rows[0];
  if (p.label) return p.label;
  if (p.origin === "manual") return p.token;
  if (p.origin === "jupiter") return shortAddr(p.wallet) || "Jupiter wallet";
  return p.tokens || shortAddr(p.wallet) || "Kamino";
};

const entryEmpty = (rows: ExtraComputation[]) => rows.every(p => !(p.amount > 0));

const entrySummary = (rows: ExtraComputation[]) => {
  const s = rows.map(p => `${fmtNum(p.amount)} ${p.origin === "manual" ? p.token : p.unit || p.token}`).join(", ");
  return s.length > 80 ? `${s.slice(0, 77)}…` : s;
};

function groupById(rows: ExtraComputation[]): { id: number; rows: ExtraComputation[] }[] {
  const m = new Map<number, ExtraComputation[]>();
  for (const p of rows) {
    const arr = m.get(p.id) ?? [];
    arr.push(p);
    m.set(p.id, arr);
  }
  return [...m.entries()].map(([id, rs]) => ({ id, rows: rs }));
}

function EntryHead({
  rows,
  canEdit,
  manageHint,
  onEdit,
  onRemove,
}: {
  rows: ExtraComputation[];
  canEdit: boolean;
  manageHint: string | null;
  onEdit: (entry: ExtraComputation) => void;
  onRemove: (rows: ExtraComputation[]) => void;
}) {
  const stale = rows.some(x => x.stale);
  const error = rows.find(x => x.error)?.error;
  return (
    <div className="px-1 pt-2.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-[11px] font-bold uppercase tracking-wider text-muted">{entryTitle(rows)}</span>
          {stale && (
            <span className="shrink-0 rounded bg-warn/15 px-1 text-[9px] font-bold uppercase text-warn">stale</span>
          )}
        </div>
        <div className="flex shrink-0 gap-0.5">
          <button
            onClick={() => onEdit(rows[0])}
            disabled={!canEdit}
            title={manageHint ?? "Edit position"}
            className="rounded p-1 text-muted hover:bg-card2 disabled:opacity-40"
            aria-label="Edit"
          >
            <IconPencil size={16} />
          </button>
          <button
            onClick={() => onRemove(rows)}
            disabled={!canEdit}
            title={manageHint ?? "Remove position"}
            className="rounded p-1 text-muted hover:bg-card2 hover:text-danger disabled:opacity-40"
            aria-label="Remove"
          >
            <IconTrash size={16} />
          </button>
        </div>
      </div>
      {error && <div className="mt-0.5 text-[10px] text-danger">{error}</div>}
    </div>
  );
}

export function Positions({
  r,
  positions,
  canEdit,
  manageHint,
  onChanged,
  onEdit,
  onRestore,
  onAdd,
  onSwitch,
}: {
  r: DashboardResult;
  positions: Row[];
  canEdit: boolean;
  manageHint: string | null;
  onChanged: () => void;
  onEdit: (entry: ExtraComputation) => void;
  onRestore?: (target: RestoreTarget) => void;
  onAdd?: () => void;
  onSwitch?: () => void;
}) {
  const [confirm, setConfirm] = useState<{ id: number; title: string; summary: string } | null>(null);

  const extras = r.extras.rows;
  const earnBase = positions.filter(p => p.source === "Jupiter Earn");
  const kaminoBase = positions.filter(p => p.source === "Kamino Borrow");
  const borrowBase = positions.filter(p => p.source === "Jupiter Borrow");
  const earnEntries = groupById(extras.filter(p => p.source === "Jupiter Earn"));
  const kaminoEntries = groupById(extras.filter(p => p.source === "Kamino Borrow"));
  const borrowEntries = groupById(extras.filter(p => p.source === "Jupiter Borrow"));

  const manualPlatforms = (() => {
    const m = new Map<string, { id: number; rows: ExtraComputation[] }[]>();
    for (const { id, rows } of groupById(extras.filter(p => p.origin === "manual"))) {
      const plat = rows[0].platform || "";
      const arr = m.get(plat) ?? [];
      arr.push({ id, rows });
      m.set(plat, arr);
    }
    return [...m.entries()].map(([platform, entries]) => ({ platform, entries }));
  })();

  const alertFor = (token: string, id: number | undefined) => r.collaterals.find(c => c.token === token && c.id === id);

  const doRemove = async (id: number) => {
    setConfirm(null);
    if (fixtureMode()) return;
    await fetch(`/api/positions?id=${id}`, { method: "DELETE" }).catch(() => {});
    onChanged();
  };

  const requestRemove = (rows: ExtraComputation[]) => {
    const head = rows[0];
    if (entryEmpty(rows)) {
      void doRemove(head.id);
      return;
    }
    setConfirm({ id: head.id, title: entryTitle(rows), summary: entrySummary(rows) });
  };

  const entryProps = {
    canEdit,
    manageHint,
    onEdit,
    onRemove: requestRemove,
  };

  const baseBundles = borrowBundles(borrowBase);

  return (
    <div className="space-y-3">
      {!canEdit && manageHint && (
        <div className="rounded-lg bg-card2 px-3 py-2 text-[11px] text-muted">{manageHint}</div>
      )}

      {(() => {
        const showEarn = earnBase.length > 0 || earnEntries.length > 0;
        const showKamino = kaminoBase.length > 0 || kaminoEntries.length > 0;
        if (!showEarn && !showKamino) return null;
        const lone = showEarn !== showKamino ? "col-span-2" : "";
        return (
          <div className="grid grid-cols-2 gap-3">
            {showEarn && (
              <Card className={lone}>
                <CardTitle>Jupiter Earn</CardTitle>
                <div className="-mx-1 divide-y divide-line/60">
                  {earnBase.map((p, i) => (
                    <NarrowLine key={`${p.token}-${i}`} p={p} />
                  ))}
                  {earnEntries.map(({ rows }) => (
                    <div key={rows[0].id} className="divide-y divide-line/60">
                      <EntryHead rows={rows} {...entryProps} />
                      {rows.map(p => (
                        <NarrowExtra key={`${p.id}-${p.token}`} p={p} />
                      ))}
                    </div>
                  ))}
                </div>
              </Card>
            )}
            {showKamino && (
              <Card className={lone}>
                <CardTitle>Kamino</CardTitle>
                <div className="-mx-1 divide-y divide-line/60">
                  {kaminoBase.map((p, i) => (
                    <NarrowLine key={`${p.token}-${i}`} p={p} />
                  ))}
                  {kaminoEntries.map(({ rows }) => (
                    <div key={rows[0].id} className="divide-y divide-line/60">
                      <EntryHead rows={rows} {...entryProps} />
                      {rows.map(p => (
                        <NarrowExtra key={`${p.id}-${p.token}`} p={p} />
                      ))}
                    </div>
                  ))}
                </div>
              </Card>
            )}
          </div>
        );
      })()}

      {(borrowBase.length > 0 || borrowEntries.length > 0) && (
        <Card>
          <CardTitle
            right={
              <span className="flex items-center gap-1">
                {onAdd && (
                  <button
                    onClick={onAdd}
                    disabled={!canEdit}
                    title={manageHint ?? "Add position"}
                    aria-label="Add position"
                    className="rounded-lg p-1 text-muted hover:bg-card2 disabled:opacity-40"
                  >
                    <IconPlus size={18} />
                  </button>
                )}
                {onSwitch && (
                  <button
                    onClick={onSwitch}
                    disabled={!canEdit}
                    title={manageHint ?? "Switch counterparty"}
                    aria-label="Switch counterparty"
                    className="rounded-lg p-1 text-muted hover:bg-card2 disabled:opacity-40"
                  >
                    <IconArrowsShuffle size={18} />
                  </button>
                )}
                <LiquidationsInfo />
              </span>
            }
          >
            Jupiter Borrow
          </CardTitle>
          <div className="-mx-1 divide-y divide-line/60">
            {baseBundles.bundles.map(b => (
              <BundleView key={b.col.token} b={b} alert={alertFor(b.col.token, undefined)} />
            ))}
            {baseBundles.leftover.map((p, i) => (
              <div key={`${p.token}-${i}`} className="px-1 py-2">
                <PosLine p={p} />
              </div>
            ))}
            {borrowEntries.map(({ id, rows }) => {
              const { bundles, leftover } = borrowBundles(rows);
              return (
                <div key={id}>
                  <EntryHead rows={rows} {...entryProps} />
                  {bundles.map(b => (
                    <BundleView key={b.col.token} b={b} alert={alertFor(b.col.token, id)} />
                  ))}
                  {leftover.map(p => (
                    <ExtraLine key={`${p.id}-${p.token}`} p={p} />
                  ))}
                </div>
              );
            })}
          </div>
        </Card>
      )}

      {manualPlatforms.map(({ platform, entries }) => (
        <Card key={platform || "manual"}>
          <CardTitle>{platform || "Manual"}</CardTitle>
          <div className="-mx-1 divide-y divide-line/60">
            {entries.map(({ rows }) => (
              <div key={rows[0].id}>
                <EntryHead rows={rows} {...entryProps} />
                {rows.map(p => (
                  <ExtraLine key={`${p.id}-${p.token}`} p={p} />
                ))}
              </div>
            ))}
          </div>
        </Card>
      ))}

      {(() => {
        const stale =
          r.fetchedAt - (r.priceUpdatedAt ?? 0) > STALE_MS || r.fetchedAt - (r.positionsUpdatedAt ?? 0) > STALE_MS;
        // zero-by-construction: a balanced row carries no information — hide it;
        // |v| < 0.005 matches what fmtNum(v, 2) rounds down to "0.00"
        const rows = (
          [
            ["JupSOL", r.fims.diff.jupsol, "jupsol"],
            ["EURC", r.fims.diff.eurc, "eurc"],
            ["USD", r.fims.diff.usd, "usd"],
            ...(r.fims.diff.jlp != null ? ([["JLP", r.fims.diff.jlp, "jlp"]] as const) : []),
          ] as const
        ).filter(([, v]) => Math.abs(v) >= 0.005);
        if (rows.length === 0 && !stale) return null;
        return (
          <Card>
            <CardTitle>
              <span className="inline-flex items-center gap-1">
                FiMs Diff
                {stale && (
                  <Tip
                    tone="warn"
                    label={`stale data — prices updated ${timeAgo(r.priceUpdatedAt, r.fetchedAt)}, positions updated ${timeAgo(r.positionsUpdatedAt, r.fetchedAt)} (at load time). Large diffs are probably sheet import lag, not real moves.`}
                  >
                    <IconAlertTriangle size={13} />
                  </Tip>
                )}
              </span>
            </CardTitle>
            <div className="-mx-1 divide-y divide-line/60">
              {rows.map(([label, v, target]) => (
                <div key={label} className="flex items-center justify-between gap-2 px-1 py-2">
                  <span className="text-sm">{label}</span>
                  <span className="flex items-baseline gap-2">
                    <span
                      className={`text-sm font-semibold tabular-nums ${v < 0 ? "text-danger" : v > 0 ? "text-ok" : ""}`}
                    >
                      {fmtNum(v, 2)}
                    </span>
                    {onRestore && (
                      <button
                        onClick={() => onRestore(target)}
                        disabled={Math.abs(v) < 1e-6}
                        className="rounded p-0.5 text-muted hover:bg-card2 hover:text-accent disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-muted"
                        aria-label={`Restore ${label}`}
                        title={`Restore ${label}`}
                      >
                        <IconArrowsExchange size={18} />
                      </button>
                    )}
                  </span>
                </div>
              ))}
            </div>
          </Card>
        );
      })()}

      {confirm && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4"
          onClick={() => setConfirm(null)}
        >
          <div
            className="w-full max-w-xs rounded-2xl border border-line bg-card p-4"
            onClick={e => e.stopPropagation()}
          >
            <h3 className="text-sm font-bold">Remove {confirm.title}?</h3>
            <p className="mt-1 text-xs text-muted">It still holds {confirm.summary}.</p>
            <div className="mt-4 grid grid-cols-2 gap-2">
              <button
                onClick={() => setConfirm(null)}
                className="rounded-lg border border-line py-2 text-xs font-semibold"
              >
                Cancel
              </button>
              <button
                onClick={() => void doRemove(confirm.id)}
                className="rounded-lg bg-danger py-2 text-xs font-semibold text-white"
              >
                Remove
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
