import { IconRefresh } from "@tabler/icons-react";
import { useState } from "react";
import { fmtNum } from "../lib/format";
import type { PlanStage } from "../lib/rebalance/plan";
import { Card, CardTitle } from "./ui";
import { PlanInfo, RunActions, StageList } from "./plan-ui";
import { api } from "./wallet/shared";
import { WalletShell } from "./wallet/WalletShell";
import { useStageRunner } from "./wallet/useStageRunner";

const LS_KEY = "fims-migrate";

const stageDetail = (s: PlanStage) => {
  if (s.type === "kamino-withdraw") return `≈ ${fmtNum(s.amountUsdg, 0)} USDG from Kamino (seed)`;
  if (s.type === "swap") return `≈ ${fmtNum(s.amount, 0)} USDG → USDT`;
  if (s.type === "migrate-close") {
    const bits = [];
    if (s.estRepaidUsdt != null) bits.push(`repay ≈ ${fmtNum(s.estRepaidUsdt, 0)} USDT`);
    if (s.estCol != null) bits.push(`withdraw ≈ ${fmtNum(s.estCol, 2)} ${s.key}`);
    return `${s.key} vault ${s.vaultId} — ${bits.join(" · ")}`;
  }
  if (s.type === "migrate-open") {
    const creates = s.positionId === 0 ? " (nouvelle position)" : "";
    return `${s.key} vault ${s.vaultId}${creates} — deposit + borrow ≈ ${fmtNum(s.borrowUsdc, 0)} USDC`;
  }
  if (s.type === "swap-any") return `≈ ${fmtNum(s.amount, 0)} USDC → USDG`;
  if (s.type === "kamino-deposit") return `≈ ${fmtNum(s.amountUsdg, 0)} USDG back to Kamino`;
  return "";
};

function Inner({
  onDone,
  onOpenSettings,
}: {
  onDone: (totalLamports: number | null) => void;
  onOpenSettings: () => void;
}) {
  const [acknowledged, setAcknowledged] = useState(false);
  const r = useStageRunner({
    lsKey: LS_KEY,
    runCtx: "usdt-usdc",
    fetchPlan: () => api({ action: "migration-plan" }),
    onDone,
  });
  const { plan, states, unfinished, loadPlan } = r;

  const walletReady = r.connected && !r.wrongWallet && r.canSign;
  const walletMissing = !r.connected || !!r.wrongWallet;
  const canExecute =
    !r.running && walletReady && !!plan && plan.stages.length > 0 && !plan.error && !unfinished && acknowledged;

  return (
    <div className="space-y-3">
      <Card>
        <CardTitle>Migration USDT → USDC</CardTitle>
        <p className="text-xs leading-relaxed text-muted">
          Migre tes positions des vaults USDT (taux élevé) vers les vaults USDC équivalents (mêmes paramètres de
          liquidation, taux d'emprunt plus bas). La seed Kamino couvre la dette pendant le transfert — aucun cycle de
          leverage. Chaque transaction est simulée côté serveur avant ta signature.
        </p>
        <p className="mt-2 text-xs leading-relaxed text-muted">
          <span className="font-semibold text-ink">Vérifie chaque transaction dans ton wallet</span> — les étapes sont
          détaillées ci-dessous. En cas d'interruption, ton collatéral est en wallet sans dette : aucun risque de
          liquidation en cours de route.
        </p>
        <label className="mt-3 flex items-start gap-2 text-xs text-ink">
          <input
            type="checkbox"
            checked={acknowledged}
            onChange={e => setAcknowledged(e.target.checked)}
            className="mt-0.5"
          />
          <span>Je comprends que je signe une série de transactions qui remboursent puis ré-empruntent ~la totalité de ma dette, et je vérifierai chacune dans mon wallet.</span>
        </label>
      </Card>

      <Card>
        <CardTitle
          right={
            <span className="flex items-center gap-0.5">
              <PlanInfo />
              <button
                onClick={() => void loadPlan()}
                disabled={r.loadingPlan || unfinished}
                className="rounded-lg p-1 text-muted hover:bg-card2 disabled:opacity-50"
                aria-label="Refresh plan"
              >
                <IconRefresh size={14} className={r.loadingPlan ? "animate-spin" : ""} />
              </button>
            </span>
          }
        >
          Plan
        </CardTitle>
        {r.loadingPlan && !plan && <p className="text-xs text-muted">Lecture des positions…</p>}
        {r.planErr && <p className="text-xs text-danger">{r.planErr}</p>}
        {plan?.error && <p className="text-xs text-danger">{plan.error}</p>}
        {plan && !plan.error && plan.stages.length > 0 && (
          <StageList stages={plan.stages} states={states} detail={stageDetail} />
        )}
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

export default function Migration({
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
