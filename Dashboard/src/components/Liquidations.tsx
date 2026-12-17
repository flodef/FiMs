import { IconInfoCircle, IconX } from "@tabler/icons-react";
import { useEffect, useState } from "react";
import { fmtNum } from "../lib/format";

interface LiquidationRow {
  sig: string;
  time: number;
  vaultId: number;
  symbol: string;
  colLost: number;
  debtRepaid: number;
  costUsd: number;
}
interface PositionLiquidations {
  vaultId: number;
  nftId: number;
  symbol: string;
  totalColLostExact: number;
  totalDebtRepaid: number;
  totalCostUsd: number;
  events: LiquidationRow[];
}
interface LiquidationsResult {
  scannedAt: number;
  positions: PositionLiquidations[];
  totalCostUsd: number;
  note: string;
  scanning?: boolean;
  error?: string;
}

const fmtUsd = (v: number) => `$${fmtNum(v, v >= 100 ? 0 : 2)}`;
const fmtDate = (t: number) => {
  const d = new Date(t * 1000);
  return d.toLocaleDateString("fr-FR", { day: "numeric", month: "short", year: "numeric" });
};
const fmtTime = (t: number) => new Date(t * 1000).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });

export function LiquidationsInfo() {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<LiquidationsResult | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!open) return;
    let stop = false;
    const load = async () => {
      setLoading(true);
      try {
        const res = await fetch("/api/liquidations");
        const json = (await res.json()) as LiquidationsResult;
        if (!stop) {
          setData(json);
          // poll while the server-side scan is running
          if (json.scanning) setTimeout(load, 8000);
        }
      } catch {
        if (!stop) setData({ scannedAt: 0, positions: [], totalCostUsd: 0, note: "", error: "fetch failed" });
      } finally {
        if (!stop) setLoading(false);
      }
    };
    void load();
    return () => {
      stop = true;
    };
  }, [open]);

  const allEvents = (data?.positions ?? []).flatMap(p => p.events).sort((a, b) => b.time - a.time);

  return (
    <>
      <button
        onClick={() => setOpen(true)}
        className="rounded p-0.5 text-muted hover:bg-card2 hover:text-accent"
        aria-label="Historique des liquidations"
        title="Historique des liquidations"
      >
        <IconInfoCircle size={15} />
      </button>
      {open && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4"
          onClick={() => setOpen(false)}
        >
          <div
            className="flex max-h-[85vh] w-full max-w-md flex-col rounded-xl border border-line bg-card p-4 shadow-xl"
            onClick={e => e.stopPropagation()}
          >
            <div className="mb-3 flex items-center justify-between">
              <h2 className="text-sm font-semibold">Liquidations</h2>
              <button
                onClick={() => setOpen(false)}
                className="rounded p-1 text-muted hover:bg-card2"
                aria-label="Fermer"
              >
                <IconX size={16} />
              </button>
            </div>

            {data?.scanning && !data.positions.length && (
              <p className="py-6 text-center text-sm text-muted">
                Reconstruction on-chain en cours…
                <br />
                <span className="text-xs">(première analyse : quelques minutes)</span>
              </p>
            )}
            {!data?.scanning && data?.error && !data.positions.length && (
              <p className="py-6 text-center text-sm text-danger">{data.error}</p>
            )}
            {data && data.positions.length > 0 && (
              <>
                <div className="mb-3 rounded-lg bg-card2 px-3 py-2.5 text-center">
                  <div className="text-xs text-muted">Coût total des liquidations</div>
                  <div className="text-xl font-bold text-danger tabular-nums">{fmtUsd(data.totalCostUsd)}</div>
                  {data.positions.map(p => (
                    <div key={p.vaultId} className="mt-1 text-xs text-muted tabular-nums">
                      {p.symbol} : {fmtNum(p.totalColLostExact, 2)} {p.symbol} saisis → {fmtUsd(p.totalCostUsd)} de
                      pénalités
                    </div>
                  ))}
                </div>
                <div className="-mx-1 flex-1 divide-y divide-line/60 overflow-y-auto px-1">
                  {allEvents.map((e, i) => (
                    <div key={`${e.sig}-${i}`} className="flex items-center justify-between gap-2 py-2">
                      <div>
                        <div className="text-sm">
                          {fmtDate(e.time)} <span className="text-xs text-muted">{fmtTime(e.time)}</span>
                        </div>
                        <div className="text-xs text-muted tabular-nums">
                          {fmtNum(e.colLost, 2)} {e.symbol} saisis · {fmtNum(e.debtRepaid, 0)} USDT remboursés
                        </div>
                      </div>
                      <div className="text-sm font-semibold text-danger tabular-nums">−{fmtUsd(e.costUsd)}</div>
                    </div>
                  ))}
                </div>
                <p className="mt-2 text-[10px] leading-snug text-muted">
                  Totaux exacts (reconstruction on-chain) — la répartition par événement est estimée. La perte
                  correspond à la pénalité du liquidateur (3% JLP, 5% JupSOL) ; le collatéral saisi rembourse la dette.
                  {data.scanning ? " Analyse en cours…" : ""}
                </p>
              </>
            )}
            {loading && !data && <p className="py-6 text-center text-sm text-muted">Chargement…</p>}
          </div>
        </div>
      )}
    </>
  );
}
