import { useWallet } from "@solana/wallet-adapter-react";
import { VersionedTransaction } from "@solana/web3.js";
import { useCallback, useEffect, useRef, useState } from "react";
import { WALLET } from "../../lib/config";
import type { PlanStage, RebalancePlan } from "../../lib/rebalance/plan";
import {
  api,
  b64ToBytes,
  bytesToB64,
  type SavedRun,
  type SignReadyState,
  type StageState,
  type StageStatus,
} from "./shared";

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

interface TxResult {
  signature: string;
  status: string;
  feeLamports?: number;
}

const isConfirmed = (s: string) => s === "confirmed" || s === "finalized";

/** Transient user activation survives ~5 s — sign calls must happen within it. */
const ACTIVATION_MS = 3_000;

interface SignRequest {
  tx: VersionedTransaction;
  stageIndex: number;
  resolve: (signPromise: Promise<VersionedTransaction>) => void;
  reject: (e: unknown) => void;
}

const CANCEL_MSG = "Signature cancelled — nothing was sent. Tap Resume to retry.";
const signCancelError = () => {
  const e = new Error(CANCEL_MSG);
  (e as Error & { signCancelled?: boolean }).signCancelled = true;
  return e;
};

/**
 * Shared stage runner for wallet-signed flows (rebalance, top-up): plan fetch,
 * localStorage persistence/resume, sequential build → sign → send → confirm.
 * Each build is re-validated server-side against fresh on-chain state.
 *
 * A sent-but-unconfirmed tx is persisted (pendingTx) so a Resume first checks its
 * signature via `status` instead of blindly rebuilding — a tx that actually
 * landed is never executed twice.
 */
export function useStageRunner(opts: {
  lsKey: string;
  fetchPlan: () => Promise<RebalancePlan | null>;
  /** total network fees paid by the run (lamports), or null if unknown */
  onDone: (totalLamports: number | null) => void;
  /** flow identity — a persisted run saved under a different ctx is stale
   *  (e.g. restore for another target/direction) and discarded instead of resumed */
  runCtx?: string;
}) {
  const { connected, connecting, publicKey, signTransaction } = useWallet();
  const fetchRef = useRef(opts.fetchPlan);
  const doneRef = useRef(opts.onDone);
  const lsKeyRef = useRef(opts.lsKey);
  const ctxRef = useRef(opts.runCtx);
  useEffect(() => {
    fetchRef.current = opts.fetchPlan;
    doneRef.current = opts.onDone;
    lsKeyRef.current = opts.lsKey;
    ctxRef.current = opts.runCtx;
  });

  const [plan, setPlan] = useState<RebalancePlan | null>(null);
  const [planErr, setPlanErr] = useState<string | null>(null);
  const [loadingPlan, setLoadingPlan] = useState(false);
  const [states, setStates] = useState<StageState[]>([]);
  // mirror of `states` readable synchronously — the run loop must see the
  // freshest per-stage status, not the render-closure snapshot (execute()
  // re-plans right before running, which can change the stage count)
  const statesRef = useRef<StageState[]>([]);
  const applyStates = (next: StageState[]) => {
    statesRef.current = next;
    setStates(next);
  };
  const [running, setRunning] = useState(false);
  const [runStart, setRunStart] = useState<number | null>(null);
  const [signReady, setSignReady] = useState<SignReadyState | null>(null);
  const signReqRef = useRef<SignRequest | null>(null);
  // armed while a tx waits on the wallet — rejects the pending sign await
  const cancelSignRef = useRef<(() => void) | null>(null);
  const lastTapAt = useRef(0);
  // per-stage fee totals — ref mirror so the run total is readable synchronously
  const feesRef = useRef<number[]>([]);

  const loadPlan = useCallback(async (): Promise<RebalancePlan | null> => {
    setLoadingPlan(true);
    setPlanErr(null);
    try {
      const p = await fetchRef.current();
      if (!p) {
        setPlan(null);
        applyStates([]);
        feesRef.current = [];
        return null;
      }
      setPlan(p);
      applyStates(p.stages.map(() => ({ status: "pending" })));
      feesRef.current = [];
      if (p.error) setPlanErr(p.error);
      return p;
    } catch (e: any) {
      setPlan(null);
      setPlanErr(String(e?.message ?? e));
      return null;
    } finally {
      setLoadingPlan(false);
    }
  }, []);

  // restore an unfinished saved run, else fetch a fresh plan
  useEffect(() => {
    const t = setTimeout(() => {
      const raw = localStorage.getItem(lsKeyRef.current);
      if (raw) {
        try {
          const saved = JSON.parse(raw) as SavedRun;
          const unfinished =
            saved?.plan?.stages?.length > 0 &&
            Array.isArray(saved.states) &&
            saved.states.some(s => s.status !== "confirmed");
          // a run belonging to another flow (different target/direction/source, or
          // saved before ctx tracking existed) must not be resumed — its stages
          // don't match the current intent even though the amounts may look close
          const mismatched = ctxRef.current != null && saved?.ctx !== ctxRef.current;
          if (unfinished && !mismatched) {
            setPlan(saved.plan);
            // confirmed stages stay confirmed; everything else retries fresh —
            // but keep pendingTx so Resume can check whether it already landed
            applyStates(
              saved.states.map(s =>
                s.status === "confirmed"
                  ? s
                  : {
                      status: "pending" as StageStatus,
                      pendingTx: s.pendingTx,
                      pendingIdx: s.pendingIdx,
                      pendingCount: s.pendingCount,
                      feeLamports: s.feeLamports,
                    },
              ),
            );
            feesRef.current = saved.states.map(s => s.feeLamports ?? 0);
            setRunStart(saved.startedAt ?? Date.now());
            return;
          }
        } catch {
          /* corrupted entry — fall through to fresh plan */
        }
        localStorage.removeItem(lsKeyRef.current);
      }
      void loadPlan();
    }, 0);
    return () => clearTimeout(t);
  }, [loadPlan]);

  const setStage = (i: number, s: Partial<StageState>) => {
    const next = statesRef.current.slice();
    while (next.length <= i) next.push({ status: "pending" });
    next[i] = { ...next[i], ...s };
    applyStates(next);
  };

  /** Accumulate a landed tx's network fee onto its stage (state + ref mirror). */
  const addStageFee = (i: number, fee?: number) => {
    if (typeof fee !== "number" || !Number.isFinite(fee) || fee <= 0) return;
    feesRef.current[i] = (feesRef.current[i] ?? 0) + fee;
    const next = statesRef.current.slice();
    if (i < next.length) next[i] = { ...next[i], feeLamports: (next[i].feeLamports ?? 0) + fee };
    applyStates(next);
  };

  // persist the run after each stage update; clear once everything is confirmed
  useEffect(() => {
    if (!plan || runStart == null) return;
    if (plan.stages.length > 0 && states.some(s => s.status !== "confirmed")) {
      try {
        localStorage.setItem(
          lsKeyRef.current,
          JSON.stringify({ plan, states, startedAt: runStart, ctx: ctxRef.current } satisfies SavedRun),
        );
      } catch {
        /* storage full/blocked — run continues in memory */
      }
    } else {
      localStorage.removeItem(lsKeyRef.current);
    }
  }, [plan, states, runStart]);

  const unfinished = runStart != null && states.some(s => s.status !== "confirmed");
  // nothing provably on-chain (no confirmed stage, no broadcast pending tx) —
  // discarding such a run loses nothing, so input changes may auto-discard it
  // instead of silently refusing to re-plan
  const unfinishedClean = unfinished && states.every(s => s.status !== "confirmed" && !s.pendingTx);
  const wrongWallet = connected && publicKey && publicKey.toBase58() !== WALLET;

  /** Poll `status` until the tx reaches a terminal state (never returns "pending"). */
  const awaitTerminal = async (signedB64: string): Promise<TxResult> => {
    for (;;) {
      const res = (await api({ action: "status", tx: signedB64 })) as TxResult;
      if (res.status !== "pending") return res;
      await sleep(2000);
    }
  };

  /**
   * Check a persisted pending tx before rebuilding its stage.
   * Returns "confirmed" (stage done) or "rebuild" (safe to rebuild the stage).
   */
  const resolvePending = async (i: number): Promise<"confirmed" | "rebuild"> => {
    const st = statesRef.current[i];
    if (!st?.pendingTx) return "rebuild";
    setStage(i, { status: "confirming", error: undefined });
    const res = await awaitTerminal(st.pendingTx);
    addStageFee(i, res.feeLamports);
    if (isConfirmed(res.status)) {
      const last = (st.pendingIdx ?? 0) === (st.pendingCount ?? 1) - 1;
      if (last) {
        setStage(i, { status: "confirmed", sig: res.signature, pendingTx: undefined });
        return "confirmed";
      }
      // an earlier tx of a split stage confirmed — rebuild the stage; the server
      // re-validates against fresh state so completed work isn't repeated
    }
    setStage(i, { status: "pending", pendingTx: undefined, sig: undefined, error: undefined });
    return "rebuild";
  };

  /**
   * Sign a built tx, send it, and poll to a terminal state.
   * The MWA hand-off needs transient user activation (~5 s): if the build took
   * longer than that since the last tap, wait for an explicit Sign tap instead
   * of calling signTransaction into an expired activation.
   */
  const signSendConfirm = async (
    i: number,
    j: number,
    count: number,
    txB64: string,
  ): Promise<{ ok: true; sig: string } | { ok: false; error: string; sig?: string }> => {
    const tx = VersionedTransaction.deserialize(b64ToBytes(txB64));
    // race the wallet promise against a user cancel — a late wallet result after
    // cancel is dropped by the promise machinery (never sent)
    const raceCancel = <T>(p: Promise<T>): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        cancelSignRef.current = () => reject(signCancelError());
        p.then(resolve, reject);
      }).finally(() => {
        cancelSignRef.current = null;
      });
    let signed: VersionedTransaction;
    if (!signTransaction || Date.now() - lastTapAt.current < ACTIVATION_MS) {
      // fresh activation (or no signer → fails fast upstream) — sign right away
      setStage(i, { status: "awaiting signature", error: undefined });
      signed = await raceCancel(signTransaction!(tx));
    } else {
      setStage(i, { status: "ready to sign", error: undefined });
      setSignReady({ stageIndex: i, txIndex: j, txCount: count });
      try {
        // resolves to a boxed wallet promise once signNow taps (a bare
        // Promise<Promise<T>> would flatten) — cancelled via cancelSignRef
        const boxed = await new Promise<{ p: Promise<VersionedTransaction> }>((resolve, reject) => {
          signReqRef.current = {
            tx,
            stageIndex: i,
            resolve: p => resolve({ p }),
            reject,
          };
          cancelSignRef.current = () => reject(signCancelError());
        });
        signed = await raceCancel(boxed.p);
      } finally {
        signReqRef.current = null;
        cancelSignRef.current = null;
        setSignReady(null);
      }
    }
    const signedB64 = bytesToB64(signed.serialize());
    // persist the signed tx so a crash/resume can check it via `status`
    setStage(i, { status: "sending", pendingTx: signedB64, pendingIdx: j, pendingCount: count });
    let res: TxResult;
    try {
      res = (await api({ action: "send", tx: signedB64 })) as TxResult;
    } catch (e: any) {
      return { ok: false, error: `send: ${String(e?.message ?? e)}` };
    }
    if (res.status === "pending") {
      setStage(i, { status: "confirming" });
      try {
        res = await awaitTerminal(signedB64);
      } catch (e: any) {
        return { ok: false, error: `confirm: ${String(e?.message ?? e)}` };
      }
    }
    addStageFee(i, res.feeLamports);
    if (!isConfirmed(res.status)) {
      // terminal but not confirmed — the tx can never land now, so drop pendingTx:
      // Resume rebuilds directly instead of re-checking (and re-counting) it
      setStage(i, { pendingTx: undefined });
      const msg =
        res.status === "expired"
          ? "Transaction expired without landing — nothing was debited. Tap Resume to rebuild it."
          : `tx ${res.signature}: ${res.status}`;
      return { ok: false, error: msg, sig: res.signature };
    }
    setStage(i, { status: "sending", pendingTx: undefined });
    return { ok: true, sig: res.signature };
  };

  const executeWith = async (p: RebalancePlan) => {
    if (!connected || wrongWallet || running) return;
    setRunning(true);
    setRunStart(prev => prev ?? Date.now());
    // align per-stage state with the plan actually being run — a re-plan can
    // add/remove stages vs. the displayed plan; confirmed stages keep their
    // state, missing ones start pending, extras are dropped
    const aligned = p.stages.map((_, i) => statesRef.current[i] ?? { status: "pending" as StageStatus });
    applyStates(aligned);
    feesRef.current = p.stages.map((_, i) => feesRef.current[i] ?? 0);
    try {
      // continue from the first non-confirmed stage — each build is re-validated
      // against fresh server-side state, so resumed amounts are never stale
      const indices = p.stages.map((_, i) => i).filter(i => statesRef.current[i]?.status !== "confirmed");
      for (const i of indices) {
        const stage: PlanStage = p.stages[i];
        // a previously sent tx may have landed — check before rebuilding
        let resolved: "confirmed" | "rebuild";
        try {
          resolved = await resolvePending(i);
        } catch (e: any) {
          setStage(i, { status: "failed", error: `status check: ${String(e?.message ?? e)}` });
          return;
        }
        if (resolved === "confirmed") continue;

        setStage(i, { status: "building", error: undefined });
        let built: any;
        try {
          built = await api({ action: "build", stage });
        } catch (e: any) {
          setStage(i, { status: "failed", error: String(e?.message ?? e) });
          return;
        }
        // sweep-type stages can be skipped server-side when there's nothing left to do
        if (built?.skip === true) {
          setStage(i, { status: "confirmed", pendingTx: undefined });
          continue;
        }
        const txs: { tx: string; size: number; split?: boolean; quote?: unknown; simulation: any }[] = built?.txs ?? [];
        if (!txs.length || txs.some(t => typeof t?.tx !== "string")) {
          setStage(i, { status: "failed", error: "server returned no transaction" });
          return;
        }
        let lastSig = "";
        for (let j = 0; j < txs.length; j++) {
          let r: Awaited<ReturnType<typeof signSendConfirm>>;
          try {
            r = await signSendConfirm(i, j, txs.length, txs[j].tx);
          } catch (e: any) {
            // wallet signature rejected/cancelled
            setStage(i, {
              status: "failed",
              error: e?.signCancelled ? String(e.message) : `signature: ${String(e?.message ?? e)}`,
            });
            return;
          }
          if (!r.ok) {
            setStage(i, { status: "failed", error: r.error, sig: r.sig });
            return;
          }
          lastSig = r.sig;
        }
        setStage(i, { status: "confirmed", sig: lastSig, pendingTx: undefined });
      }
      const totalFees = feesRef.current.reduce((s, f) => s + (f ?? 0), 0);
      localStorage.removeItem(lsKeyRef.current);
      setRunStart(null);
      doneRef.current(totalFees > 0 ? totalFees : null);
    } finally {
      setRunning(false);
    }
  };

  /**
   * Tap handler for the "ready to sign" state — MUST call signTransaction
   * synchronously (no awaits) so the MWA navigation still has user activation.
   */
  const signNow = () => {
    const req = signReqRef.current;
    if (!req || !signTransaction) return;
    lastTapAt.current = Date.now();
    signReqRef.current = null;
    setSignReady(null);
    setStage(req.stageIndex, { status: "awaiting signature", error: undefined });
    try {
      req.resolve(signTransaction(req.tx));
    } catch (e) {
      req.reject(e);
    }
  };

  /** User cancelled while the wallet was signing — the pending await rejects. */
  const cancelSign = () => {
    cancelSignRef.current?.();
  };

  const execute = async () => {
    lastTapAt.current = Date.now();
    if (!plan || !connected || wrongWallet || running || unfinished) return;
    // re-plan right before executing so amounts match current prices
    const fresh = await loadPlan();
    if (fresh && fresh.stages.length > 0 && !fresh.error) await executeWith(fresh);
  };

  // resume = keep the saved plan, rebuild each remaining stage fresh server-side
  const resume = async () => {
    lastTapAt.current = Date.now();
    if (!plan || running) return;
    await executeWith(plan);
  };

  const discard = () => {
    localStorage.removeItem(lsKeyRef.current);
    setRunStart(null);
    applyStates([]);
    void loadPlan();
  };

  return {
    plan,
    planErr,
    loadingPlan,
    states,
    running,
    unfinished,
    unfinishedClean,
    wrongWallet,
    connected,
    connecting,
    canSign: !!signTransaction,
    loadPlan,
    execute,
    resume,
    discard,
    signReady,
    signNow,
    cancelSign,
  };
}
