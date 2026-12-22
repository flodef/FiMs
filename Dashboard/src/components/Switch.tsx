import {
  IconAlertTriangle,
  IconArrowLeft,
  IconCheck,
  IconChevronRight,
  IconInfoCircle,
  IconRefresh,
} from "@tabler/icons-react";
import { useEffect, useRef, useState } from "react";
import { fmtNum, fmtPct } from "../lib/format";
import { switchBreakevenDays, type SwitchCost } from "../lib/rebalance/plan";
import type { PlanStage } from "../lib/rebalance/plan";
import { Card, CardTitle, Tip } from "./ui";
import { PlanInfo, RunActions, StageList } from "./plan-ui";
import { api } from "./wallet/shared";
import { WalletShell } from "./wallet/WalletShell";
import { useStageRunner } from "./wallet/useStageRunner";

const LS_KEY = "fims-switch";
const WIZARD_LS = "fims-switch-wizard";

type Key = "JLP" | "JupSOL";

interface WizardState {
  key: Key;
  vaultId: number;
  rebalance: boolean;
}

/** Synchronous restore — the stage runner checks the saved run against runCtx
 *  once at mount and discards it on mismatch, so the wizard selection (which
 *  determines the ctx) must be correct from the very first render. */
function readWizard(): WizardState | null {
  try {
    const raw = localStorage.getItem(WIZARD_LS);
    if (!raw) return null;
    const w = JSON.parse(raw) as WizardState;
    if ((w.key === "JLP" || w.key === "JupSOL") && typeof w.vaultId === "number" && w.vaultId > 0) {
      return { key: w.key, vaultId: w.vaultId, rebalance: w.rebalance !== false };
    }
  } catch {
    /* corrupted — ignore */
  }
  return null;
}

interface SwitchOption {
  vaultId: number;
  borrowSymbol: string;
  borrowMint: string;
  borrowRateBps: number;
  collateralFactor: number;
  borrowable: number;
  minimumBorrowing: number;
  existingPositionId: number;
  rateStats?: { min: number; max: number; mean: number; since?: string };
  riskMeta?: { inception?: string; delegate?: boolean; note?: string };
  cost?: SwitchCost | null;
}
interface SwitchOptions {
  key: Key;
  current: {
    vaultId: number;
    positionId: number;
    borrowSymbol: string;
    borrowRateBps: number;
    debtUsd: number;
    ltv: number;
    collateralUsd: number;
  } | null;
  options: SwitchOption[];
  error: string | null;
}
interface SwitchPlanResponse {
  mode: "seed" | "loop";
  targetLtv: number | null;
  rebalanceApplied: boolean;
  stages: PlanStage[];
  tours: number;
  positions: never[];
  kaminoUsdg: number;
  debtUsd: number;
  colUsd: number;
  newLtv: number;
  seedNeededUsd: number;
  error: string | null;
}

const apy = (bps: number) => bps / 10_000; // bps → fraction for fmtPct

const stageDetail = (s: PlanStage) => {
  if (s.type === "kamino-withdraw") return `≈ ${s.amountUsdg.toFixed(2)} USDG from Kamino`;
  if (s.type === "kamino-deposit") return `sweep USDG → Kamino`;
  if (s.type === "swap-mint") {
    const what = s.baselineRaw != null ? `sweep ${s.inSymbol}` : `≈ ${s.amount.toFixed(2)} ${s.inSymbol}`;
    return `${what} → ${s.outSymbol}`;
  }
  if (s.type === "switch-move")
    return `${s.debtSymbol} → ${s.newSymbol} · borrow ≈ $${fmtNum(s.borrowUsd ?? s.debtUsd, 0)}`;
  if (s.type === "switch-shift") {
    if (s.closeout) return "move remaining collateral";
    return `≈ $${fmtNum(s.withdrawUsd, 0)} collateral + borrow ≈ $${fmtNum(s.borrowUsd, 0)}`;
  }
  if (s.type === "switch-repay") return `swap ${s.inSymbol} → ${s.outSymbol} + repay${s.final ? " (close)" : ""}`;
  return "";
};

function Inner({
  onDone,
  onOpenSettings,
}: {
  onDone: (totalLamports: number | null) => void;
  onOpenSettings: () => void;
}) {
  const [wizard] = useState<WizardState | null>(() => readWizard());
  const [step, setStep] = useState<1 | 2 | 3>(wizard ? 3 : 1);
  const [opts, setOpts] = useState<Partial<Record<Key, SwitchOptions>>>({});
  const [loading, setLoading] = useState(true);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [key, setKey] = useState<Key | null>(wizard?.key ?? null);
  // vaultId drives the runCtx — correct synchronously even before the options
  // load; the full option object is derived below once opts arrive
  const [vaultId, setVaultId] = useState<number | null>(wizard?.vaultId ?? null);
  const [rebalance, setRebalance] = useState(wizard?.rebalance ?? true);

  const load = async () => {
    setLoading(true);
    setLoadErr(null);
    try {
      const [jlp, jupsol] = await Promise.all([
        api({ action: "switch-options", key: "JLP" }) as Promise<SwitchOptions>,
        api({ action: "switch-options", key: "JupSOL" }) as Promise<SwitchOptions>,
      ]);
      setOpts({ JLP: jlp, JupSOL: jupsol });
    } catch (e: any) {
      setLoadErr(String(e?.message ?? e));
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    const t = setTimeout(() => void load(), 0);
    return () => clearTimeout(t);
  }, []);

  // the selection is derived, not stored: a restored vault that is no longer a
  // valid target (switch completed, vault gone) invalidates the whole selection
  // render-side — effects then simply stop persisting it
  const resolvedVault = key && vaultId != null ? (opts[key]?.options.find(x => x.vaultId === vaultId) ?? null) : null;
  const selectionStale = !!(
    !loading &&
    key &&
    vaultId != null &&
    opts[key] &&
    (resolvedVault == null || opts[key]?.current?.vaultId === vaultId)
  );
  const effKey = selectionStale ? null : key;
  const effVaultId = selectionStale ? null : vaultId;
  const toVault = selectionStale ? null : resolvedVault;
  const effStep: 1 | 2 | 3 = !effKey ? 1 : effVaultId == null && step === 3 ? 2 : step;

  // keep the wizard selection durable — an app update/reload must land the
  // user back where they were, with the runCtx matching the saved run
  useEffect(() => {
    try {
      if (effKey && effVaultId != null)
        localStorage.setItem(WIZARD_LS, JSON.stringify({ key: effKey, vaultId: effVaultId, rebalance }));
      else localStorage.removeItem(WIZARD_LS);
    } catch {
      /* storage blocked — session-only wizard */
    }
  }, [effKey, effVaultId, rebalance]);

  const keyRef = useRef(effKey);
  const vaultRef = useRef<number | null>(null);
  const rebalanceRef = useRef(rebalance);
  useEffect(() => {
    keyRef.current = effKey;
    vaultRef.current = effVaultId;
    rebalanceRef.current = rebalance;
  }, [effKey, effVaultId, rebalance]);

  const r = useStageRunner({
    lsKey: LS_KEY,
    runCtx:
      effKey && effVaultId != null ? `switch:${effKey}:${effVaultId}:${rebalance ? "reb" : "keep"}` : "switch:none",
    fetchPlan: async () => {
      if (!keyRef.current || vaultRef.current == null) return null;
      return api({
        action: "switch-plan",
        key: keyRef.current,
        toVaultId: vaultRef.current,
        rebalance: rebalanceRef.current,
      }) as Promise<any>;
    },
    onDone,
  });
  const { plan, states, unfinished } = r;
  const planMode = plan && typeof plan === "object" ? (plan as unknown as SwitchPlanResponse) : null;

  // fetch the plan once both choices are made and the user reaches step 3
  useEffect(() => {
    if (effStep === 3 && effKey && toVault && !plan && !r.loadingPlan) void r.loadPlan();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effStep, effKey, toVault]);

  const wasUnfinished = useRef(false);
  useEffect(() => {
    if (unfinished) {
      wasUnfinished.current = true;
      return;
    }
    if (wasUnfinished.current && plan && states.length > 0 && states.every(s => s.status === "confirmed")) {
      wasUnfinished.current = false;
      // deferred past the commit — resetting synchronously would cascade renders
      const t = setTimeout(() => {
        setStep(1);
        setKey(null);
        setVaultId(null);
      }, 0);
      return () => clearTimeout(t);
    }
  }, [unfinished, plan, states]);

  const cur = effKey ? opts[effKey]?.current : null;
  const walletReady = r.connected && !r.wrongWallet && r.canSign;
  const walletMissing = !r.connected || !!r.wrongWallet;
  const canExecute =
    !r.running && walletReady && !!plan && (plan.stages?.length ?? 0) > 0 && !plan.error && !unfinished;

  // ---- step 1: pick the collateral ----
  if (effStep === 1) {
    return (
      <div className="space-y-3">
        <Card>
          <CardTitle
            right={
              <button
                onClick={() => void load()}
                disabled={loading}
                className="rounded-lg p-1 text-muted hover:bg-card2 disabled:opacity-50"
                aria-label="Refresh"
              >
                <IconRefresh size={14} className={loading ? "animate-spin" : ""} />
              </button>
            }
          >
            Which position?
          </CardTitle>
          {loading && <p className="text-xs text-muted">Fetching live positions…</p>}
          {loadErr && <p className="text-xs text-danger">{loadErr}</p>}
          {!loading &&
            (["JLP", "JupSOL"] as Key[]).map(k => {
              const c = opts[k]?.current;
              return (
                <button
                  key={k}
                  disabled={!c}
                  onClick={() => {
                    setKey(k);
                    setStep(2);
                  }}
                  className="mt-2 flex w-full items-center justify-between rounded-lg bg-card2/60 px-3 py-2 text-left disabled:opacity-50"
                >
                  <div>
                    <div className="text-sm font-semibold">{k}</div>
                    {c ? (
                      <div className="text-[11px] text-muted">
                        borrowing {c.borrowSymbol} · {fmtPct(apy(c.borrowRateBps), 2)} · debt ${fmtNum(c.debtUsd, 0)}
                      </div>
                    ) : (
                      <div className="text-[11px] text-muted">no borrow position</div>
                    )}
                  </div>
                  <IconChevronRight size={16} className="text-muted" />
                </button>
              );
            })}
        </Card>
      </div>
    );
  }

  // ---- step 2: pick the target counterparty ----
  if (effStep === 2 && effKey) {
    const o = opts[effKey];
    const rateCur = cur?.borrowRateBps ?? 0;
    const debtUsd = cur?.debtUsd ?? 0;
    return (
      <div className="space-y-3">
        <Card>
          <CardTitle
            right={
              <button
                onClick={() => {
                  setStep(1);
                  setVaultId(null);
                  setKey(null);
                }}
                className="flex items-center gap-0.5 rounded-lg p-1 text-muted hover:bg-card2"
                aria-label="Back"
              >
                <IconArrowLeft size={14} />
              </button>
            }
          >
            {key} counterparty
          </CardTitle>
          <div className="mt-1 space-y-1.5">
            {o?.options.map(v => {
              const isCurrent = cur?.vaultId === v.vaultId;
              const gain = (debtUsd * (rateCur - v.borrowRateBps)) / 10_000;
              return (
                <button
                  key={v.vaultId}
                  disabled={isCurrent}
                  onClick={() => {
                    setVaultId(v.vaultId);
                    setStep(3);
                  }}
                  className={`w-full rounded-lg px-3 py-2 text-left ${
                    isCurrent ? "cursor-default bg-accent/10" : "bg-card2/60 hover:bg-card2"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate text-sm font-semibold">{v.borrowSymbol}</span>
                      {(() => {
                        const warnings: string[] = [];
                        const infos: string[] = [];
                        if (v.riskMeta?.inception)
                          warnings.push(
                            `young stable — inception ${v.riskMeta.inception}, no crisis survived${v.rateStats?.since ? `; rate history ${v.rateStats.since}` : ""}`,
                          );
                        if (v.riskMeta?.delegate)
                          infos.push(
                            "permanent delegate: issuer can seize tokens (regulatory standard); matters for holding, not for borrowing",
                          );
                        if (v.riskMeta?.note) infos.push(v.riskMeta.note);
                        if (warnings.length)
                          return (
                            <Tip tone="warn" label={[...warnings, ...infos].join("\n\n")}>
                              <IconAlertTriangle size={14} />
                            </Tip>
                          );
                        if (infos.length)
                          return (
                            <Tip label={infos.join("\n\n")}>
                              <IconInfoCircle size={14} />
                            </Tip>
                          );
                        return null;
                      })()}
                      {isCurrent && (
                        <span className="flex shrink-0 items-center gap-0.5 text-[10px] font-semibold text-accent">
                          <IconCheck size={12} /> current
                        </span>
                      )}
                    </span>
                    <span className="shrink-0 text-sm">{fmtPct(apy(v.borrowRateBps), 2)}</span>
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-baseline gap-x-2 text-[11px] text-muted">
                    {!isCurrent && (
                      <span className={gain > 0 ? "font-semibold text-ok" : "font-semibold text-warn"}>
                        {gain >= 0 ? `save $${fmtNum(gain, 0)}/yr` : `+$${fmtNum(Math.abs(gain), 0)}/yr`}
                      </span>
                    )}
                    <span>liquidity ${fmtNum((v.borrowable / 1e6) * 1, 0)}</span>
                    <span>max LTV {fmtPct(v.collateralFactor, 0)}</span>
                    {v.rateStats && (
                      <span
                        title={`historical rate range (supply-side proxy)${v.rateStats.since ? ` — ${v.rateStats.since}` : ""}`}
                        className={v.rateStats.max >= 10 ? "text-warn" : ""}
                      >
                        hist {fmtNum(v.rateStats.min, 1)}–{fmtNum(v.rateStats.max, 1)}% ø{fmtNum(v.rateStats.mean, 1)}%
                      </span>
                    )}
                    {v.existingPositionId ? (
                      <span>existing position</span>
                    ) : (
                      <span>
                        new position
                        {v.cost?.creationSol ? ` (+${v.cost.creationSol.toFixed(4)} SOL)` : ""}
                      </span>
                    )}
                  </div>
                  {!isCurrent && v.cost && (
                    <div className="mt-0.5 flex flex-wrap items-baseline gap-x-2 text-[11px]">
                      {v.cost.totalUsd == null ? (
                        <span className="text-muted italic">switch cost unavailable — no live quote</span>
                      ) : (
                        <span className={v.cost.totalUsd < 0 ? "font-semibold text-ok" : "text-muted"}>
                          {v.cost.totalUsd < 0
                            ? `switch gain ≈ $${fmtNum(Math.abs(v.cost.totalUsd), 2)}`
                            : `switch cost ≈ $${fmtNum(v.cost.totalUsd, 2)}`}
                          {v.cost.conversionUsd != null &&
                            (v.cost.creationSol === 0
                              ? " (conversion)"
                              : ` (conversion ${v.cost.conversionUsd >= 0 ? `$${fmtNum(v.cost.conversionUsd, 2)}` : `−$${fmtNum(Math.abs(v.cost.conversionUsd), 2)}`} + creation $${
                                  v.cost.creationUsd != null ? fmtNum(v.cost.creationUsd, 2) : "?"
                                })`)}
                        </span>
                      )}
                      {(() => {
                        if (v.cost.totalUsd == null) return null;
                        if (v.cost.totalUsd <= 0 && gain > 0)
                          return <span className="font-semibold text-ok">profitable immediately</span>;
                        const days = switchBreakevenDays(v.cost.totalUsd, gain);
                        if (days == null)
                          return gain > 0 ? null : (
                            <span className="font-semibold text-warn">never pays back — rate is worse</span>
                          );
                        return (
                          <span className={days <= 60 ? "font-semibold text-ok" : "text-warn"}>
                            pays back in {days < 1 ? "<1" : fmtNum(days, 0)} day{days >= 2 ? "s" : ""}
                          </span>
                        );
                      })()}
                    </div>
                  )}
                </button>
              );
            })}
          </div>
        </Card>
      </div>
    );
  }

  // ---- step 3: recap + run ----
  return (
    <div className="space-y-3">
      <Card>
        <CardTitle
          right={
            <span className="flex items-center gap-0.5">
              <PlanInfo />
              <button
                onClick={() => {
                  if (!unfinished) {
                    setStep(2);
                    setVaultId(null);
                    r.discard();
                  }
                }}
                disabled={unfinished}
                className="rounded-lg p-1 text-muted hover:bg-card2 disabled:opacity-50"
                aria-label="Back"
              >
                <IconArrowLeft size={14} />
              </button>
              <button
                onClick={() => void r.loadPlan()}
                disabled={r.loadingPlan || unfinished}
                className="rounded-lg p-1 text-muted hover:bg-card2 disabled:opacity-50"
                aria-label="Refresh plan"
                title={unfinished ? "Discard the saved run to refresh the plan" : "Refresh plan"}
              >
                <IconRefresh size={14} className={r.loadingPlan ? "animate-spin" : ""} />
              </button>
            </span>
          }
        >
          Switch {effKey} {cur ? `${cur.borrowSymbol} → ${toVault?.borrowSymbol}` : ""}
        </CardTitle>
        {r.loadingPlan && !plan && <p className="text-xs text-muted">Building the plan…</p>}
        {r.planErr && <p className="text-xs text-danger">{r.planErr}</p>}
        {planMode && !planMode.error && cur && toVault && (
          <div className="mt-2 rounded-lg bg-card2/60 px-3 py-2 text-[11px]">
            <label
              className={`mb-1 flex items-center gap-2 ${planMode.mode === "loop" ? "opacity-60" : "cursor-pointer"}`}
            >
              <input
                type="checkbox"
                checked={rebalance && planMode.mode !== "loop"}
                disabled={planMode.mode === "loop" || unfinished || r.running}
                onChange={e => {
                  rebalanceRef.current = e.target.checked; // synchronous — the re-plan reads it
                  setRebalance(e.target.checked);
                  // re-plan with the new setting — amounts/structure change
                  setTimeout(() => void r.loadPlan(), 0);
                }}
                className="h-3.5 w-3.5 accent-accent"
              />
              <span>
                Rebalance to target ({fmtPct(planMode.targetLtv ?? 0, 0)})
                {planMode.mode === "loop" && <span className="text-muted"> — loop mode keeps the current LTV</span>}
              </span>
            </label>
            <div className="flex justify-between">
              <span className="text-muted">mode</span>
              <span className="font-semibold">
                {planMode.mode === "seed" ? "seed (Kamino USDG)" : `loop · ${planMode.tours} tours`}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted">transactions</span>
              <span className="font-semibold">{planMode.stages.length}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted">debt moved</span>
              <span className="font-semibold">${fmtNum(planMode.debtUsd, 0)}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted">LTV</span>
              <span className="font-semibold">
                {fmtPct(cur.ltv, 1)} → {fmtPct(planMode.newLtv, 1)}
              </span>
            </div>
            {toVault.cost && toVault.cost.totalUsd != null && (
              <>
                <div className="flex justify-between">
                  <span className="text-muted">
                    {toVault.cost.totalUsd < 0 ? "one-time switch gain" : "one-time switch cost"}
                  </span>
                  <span className={`font-semibold ${toVault.cost.totalUsd < 0 ? "text-ok" : ""}`}>
                    {toVault.cost.totalUsd < 0 ? "−" : ""}${fmtNum(Math.abs(toVault.cost.totalUsd ?? 0), 2)}
                    {toVault.cost.creationSol > 0 && (
                      <span className="font-normal text-muted">
                        {" "}
                        (incl. {toVault.cost.creationSol.toFixed(4)} SOL rent)
                      </span>
                    )}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-muted">rate saving</span>
                  {(() => {
                    const gain = (planMode.debtUsd * (cur.borrowRateBps - toVault.borrowRateBps)) / 10_000;
                    const days = switchBreakevenDays(toVault.cost.totalUsd, gain);
                    return (
                      <span className={`font-semibold ${gain > 0 ? "text-ok" : "text-warn"}`}>
                        {gain >= 0 ? `$${fmtNum(gain, 0)}/yr` : `−$${fmtNum(Math.abs(gain), 0)}/yr`}
                        {gain > 0 &&
                          ((toVault.cost.totalUsd ?? 0) <= 0
                            ? " — profitable immediately"
                            : days != null && ` — pays back in ${days < 1 ? "<1" : fmtNum(days, 0)}d`)}
                      </span>
                    );
                  })()}
                </div>
              </>
            )}
            {planMode.mode === "seed" && (
              <div className="flex justify-between">
                <span className="text-muted">seed needed / available</span>
                <span className="font-semibold">
                  ${fmtNum(planMode.seedNeededUsd, 0)} / ${fmtNum(planMode.kaminoUsdg, 0)}
                </span>
              </div>
            )}
          </div>
        )}
        {plan && (plan.stages?.length ?? 0) > 0 && (
          <StageList stages={plan.stages} states={states} detail={stageDetail} />
        )}
        {planMode?.error && <p className="mt-2 text-xs text-danger">{planMode.error}</p>}
      </Card>

      <RunActions
        running={r.running}
        unfinished={unfinished}
        walletReady={walletReady}
        walletMissing={walletMissing}
        connecting={r.connecting}
        canExecute={canExecute}
        signReady={r.signReady}
        awaitingSignature={states.some(s => s.status === "awaiting signature")}
        onSign={r.signNow}
        onCancel={r.cancelSign}
        onExecute={() => void r.execute()}
        onResume={() => void r.resume()}
        onDiscard={r.discard}
        onOpenSettings={onOpenSettings}
      />
    </div>
  );
}

export default function Switch({
  onDone,
  onOpenSettings,
}: {
  onDone: (totalLamports: number | null) => void;
  onOpenSettings: () => void;
}) {
  return (
    <WalletShell>
      <Inner onDone={onDone} onOpenSettings={onOpenSettings} />
    </WalletShell>
  );
}
