import { useEffect } from "react";
import { recordAdjustment } from "../lib/adjustments";
import type { RebalancePlan } from "../lib/rebalance/plan";
import type { StageState } from "../components/wallet/shared";

/**
 * Optimistic Kamino balance: confirmed on-chain ops hit the chain instantly but the
 * Kamino position API lags for minutes — apply the delta locally until the API
 * catches up. Deduped by tx signature (resumed runs re-observe confirmed stages).
 * Withdrawals are exact (the operate instruction pulls a precise amount); deposits
 * are only recorded when the amount is plan-known — sweep deposits (baselineRaw)
 * capture whatever the wallet holds at execution time, so guessing would mislead.
 */
export function useKaminoAdjustments(plan: RebalancePlan | null, states: StageState[]): void {
  useEffect(() => {
    if (!plan) return;
    states.forEach((s, i) => {
      const stage = plan.stages[i];
      if (!s.sig || s.status !== "confirmed" || !stage) return;
      if (stage.type === "kamino-withdraw") {
        recordAdjustment(s.sig, "kamino:USDG", -(stage.usdgOut ?? stage.amountUsdg), plan.kaminoUsdg);
      } else if (stage.type === "kamino-deposit" && stage.baselineRaw == null) {
        recordAdjustment(s.sig, "kamino:USDG", stage.estUsdg ?? stage.amountUsdg, plan.kaminoUsdg);
      }
    });
  }, [states, plan]);
}
