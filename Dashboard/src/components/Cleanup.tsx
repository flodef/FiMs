import { IconAlertTriangle, IconCheck, IconRefresh } from "@tabler/icons-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { fmtNum } from "../lib/format";
import { RESTORE_TOKENS, type PlanStage } from "../lib/rebalance/plan";
import { Card, CardTitle, Tip } from "./ui";
import { PlanInfo, RunActions, StageList } from "./plan-ui";
import { api } from "./wallet/shared";
import { WalletShell } from "./wallet/WalletShell";
import { useStageRunner } from "./wallet/useStageRunner";

const LS_KEY = "fims-cleanup";

type TargetKey = "jupsol" | "jlp" | "eurc" | "usdg";
const TARGETS: TargetKey[] = ["jupsol", "jlp", "eurc", "usdg"];

interface ScanItem {
  account: string;
  mint: string;
  symbol: string;
  name: string;
  decimals: number;
  amount: number;
  amountRaw: string;
  kind: "sweep" | "empty" | "spam";
  usdValue: number | null;
  rentLamports: number;
  programId: string;
}
interface Scan {
  items: ScanItem[];
  skipped: { frozen: number; protected: number };
  error: string | null;
}

/** sweep conversions are dust-sized — widest slippage the allow-list permits;
 *  stable-stable pairs are tightened to 1 bp server-side anyway */
const SWEEP_SLIPPAGE_BPS = 50;
/** pre-checked by default under this USD value — bigger balances need an explicit opt-in */
const PRECHECK_MAX_USD = 20;
const CLOSE_BATCH = 12;

const fmtSOL = (lamports: number) => (lamports / 1e9).toFixed(4);

const stageDetail = (s: PlanStage) => {
  if (s.type === "swap-mint") return `${s.inSymbol} → ${s.outSymbol}`;
  if (s.type === "close-accounts")
    return `${s.count} account${s.count > 1 ? "s" : ""} · +${fmtSOL(s.rentLamports)} SOL rent`;
  return "";
};

function Inner({
  onDone,
  onOpenSettings,
}: {
  onDone: (totalLamports: number | null) => void;
  onOpenSettings: () => void;
}) {
  const [scan, setScan] = useState<Scan | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [target, setTarget] = useState<TargetKey>("usdg");
  const [checked, setChecked] = useState<Set<string>>(new Set());

  const load = async () => {
    setLoading(true);
    setLoadErr(null);
    try {
      const s = (await api({ action: "cleanup-scan" })) as Scan;
      setScan(s);
      // default selection — dust under the threshold pre-checked, empty accounts
      // always pre-checked (plain rent recovery), spam never (explicit opt-in)
      const pre = new Set<string>();
      for (const it of s.items) {
        if (it.kind === "empty") pre.add(it.account);
        if (it.kind === "sweep" && (it.usdValue ?? 0) < PRECHECK_MAX_USD) pre.add(it.account);
      }
      setChecked(pre);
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

  const targetMint = RESTORE_TOKENS[target].mint;
  const toggle = (account: string) =>
    setChecked(prev => {
      const next = new Set(prev);
      if (next.has(account)) next.delete(account);
      else next.add(account);
      return next;
    });

  // ---- plan assembly — fully client-side; every build is re-validated server-side
  const buildStages = (): PlanStage[] => {
    if (!scan) return [];
    const stages: PlanStage[] = [];
    const t = RESTORE_TOKENS[target];
    for (const it of scan.items) {
      if (!checked.has(it.account)) continue;
      if (it.kind === "sweep" && it.mint !== targetMint) {
        stages.push({
          type: "swap-mint",
          inMint: it.mint,
          inSymbol: it.symbol,
          inDecimals: it.decimals,
          outMint: t.mint,
          outSymbol: t.symbol,
          outDecimals: t.decimals,
          amount: it.amount,
          slippageBps: SWEEP_SLIPPAGE_BPS,
        });
      }
    }
    // closes after the sweeps — the target ATA is excluded: converting into it
    // recreates it anyway, closing it first would be pure waste
    const closeItems = scan.items.filter(
      (it): it is ScanItem & { kind: "empty" | "spam" } =>
        checked.has(it.account) && it.kind !== "sweep" && !(it.kind === "empty" && it.mint === targetMint),
    );
    for (let i = 0; i < closeItems.length; i += CLOSE_BATCH) {
      const chunk = closeItems.slice(i, i + CLOSE_BATCH);
      stages.push({
        type: "close-accounts",
        items: chunk.map(it => ({ account: it.account, mint: it.mint, expectRaw: it.amountRaw, kind: it.kind })),
        count: chunk.length,
        rentLamports: chunk.reduce((s2, it) => s2 + it.rentLamports, 0),
      });
    }
    return stages;
  };

  // selection/target refs — the runner's fetchPlan reads them synchronously
  const buildRef = useRef(buildStages);
  useEffect(() => {
    buildRef.current = buildStages;
  });
  const runCtx = useMemo(() => `cleanup:${target}:${[...checked].sort().join(",")}`, [target, checked]);

  const r = useStageRunner({
    lsKey: LS_KEY,
    runCtx,
    fetchPlan: async () => {
      const stages = buildRef.current();
      if (!stages.length) return null;
      return { positions: [], stages, kaminoUsdg: 0, error: null };
    },
    onDone,
  });
  const { plan, states, unfinished } = r;

  // (re)build the plan whenever the selection changes — local, instant
  useEffect(() => {
    if (!scan || unfinished || r.running) return;
    void r.loadPlan();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runCtx, scan]);

  // sweep items already denominated in the target mint are hidden — converting
  // X into X is a no-op, that dust is by definition already consolidated
  const sweeps = scan?.items.filter(it => it.kind === "sweep" && it.mint !== targetMint) ?? [];
  const empties = scan?.items.filter(it => it.kind === "empty") ?? [];
  const spams = scan?.items.filter(it => it.kind === "spam") ?? [];
  const totalRent =
    scan?.items
      .filter(it => checked.has(it.account) && it.kind !== "sweep")
      .reduce((s2, it) => s2 + it.rentLamports, 0) ?? 0;
  const sweepTotal = sweeps.filter(it => checked.has(it.account)).reduce((s2, it) => s2 + (it.usdValue ?? 0), 0);

  const walletReady = r.connected && !r.wrongWallet && r.canSign;
  const walletMissing = !r.connected || !!r.wrongWallet;
  const canExecute =
    !r.running && walletReady && !!plan && (plan.stages?.length ?? 0) > 0 && !plan.error && !unfinished;
  const locked = unfinished || r.running;

  const Row = ({ it, warn }: { it: ScanItem; warn?: boolean }) => (
    <label
      className={`flex items-center gap-2 rounded-lg bg-card2/60 px-3 py-2 ${locked ? "opacity-60" : "cursor-pointer"}`}
    >
      <input
        type="checkbox"
        checked={checked.has(it.account)}
        disabled={locked}
        onChange={() => toggle(it.account)}
        className="h-3.5 w-3.5 shrink-0 accent-accent"
      />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5">
          <span className="truncate text-sm font-semibold">{it.symbol}</span>
          {warn && (
            <Tip
              tone="warn"
              label="Unverified token with no market liquidity. Burning destroys it permanently — only close it if you are sure it is spam. Position receipts are already excluded."
            >
              <IconAlertTriangle size={13} className="shrink-0 text-warn" />
            </Tip>
          )}
        </span>
        <span className="block truncate text-[11px] text-muted">
          {it.kind === "sweep" && (
            <>
              {fmtNum(it.amount, 4)} {it.symbol}
              {it.usdValue != null && ` · ≈ $${fmtNum(it.usdValue, 2)}`}
            </>
          )}
          {it.kind === "empty" && `empty · +${fmtSOL(it.rentLamports)} SOL`}
          {it.kind === "spam" &&
            `${it.name && it.name !== it.symbol ? `${it.name} · ` : ""}+${fmtSOL(it.rentLamports)} SOL`}
        </span>
      </span>
    </label>
  );

  return (
    <div className="space-y-3">
      <Card>
        <CardTitle
          right={
            <span className="flex items-center gap-0.5">
              <PlanInfo />
              <button
                onClick={() => void load()}
                disabled={loading || locked}
                className="rounded-lg p-1 text-muted hover:bg-card2 disabled:opacity-50"
                aria-label="Rescan"
                title={locked ? "Finish or discard the current run to rescan" : "Rescan wallet"}
              >
                <IconRefresh size={14} className={loading ? "animate-spin" : ""} />
              </button>
            </span>
          }
        >
          Cleanup
        </CardTitle>

        {loading && <p className="text-xs text-muted">Scanning wallet accounts…</p>}
        {loadErr && <p className="text-xs text-danger">{loadErr}</p>}

        {scan && scan.items.length === 0 && (
          <p className="flex items-center gap-1.5 text-xs text-ok">
            <IconCheck size={14} /> Wallet is clean — no dust, no empty accounts, no spam.
          </p>
        )}

        {scan && sweeps.length > 0 && (
          <>
            <div className="mt-2 text-[11px] font-semibold text-muted">Convert dust into</div>
            <div className="mt-1 flex flex-wrap gap-1">
              {TARGETS.map(k => (
                <button
                  key={k}
                  disabled={locked}
                  onClick={() => setTarget(k)}
                  className={`rounded-lg px-2.5 py-1 text-xs font-semibold ${
                    target === k ? "bg-accent text-white" : "bg-card2 text-muted hover:text-fg"
                  } disabled:opacity-50`}
                >
                  {RESTORE_TOKENS[k].symbol}
                </button>
              ))}
            </div>
            <div className="mt-2 space-y-1.5">
              {sweeps.map(it => (
                <Row key={it.account} it={it} />
              ))}
            </div>
          </>
        )}

        {scan && empties.length > 0 && (
          <>
            <div className="mt-3 text-[11px] font-semibold text-muted">Empty accounts — recover rent</div>
            <div className="mt-1 space-y-1.5">
              {empties.map(it => (
                <Row key={it.account} it={it} />
              ))}
            </div>
          </>
        )}

        {scan && spams.length > 0 && (
          <>
            <div className="mt-3 flex items-center gap-1 text-[11px] font-semibold text-muted">
              Suspected spam — burn &amp; close
              <Tip label="These tokens have no market liquidity and are not used by the fund. Burning destroys them permanently. Position receipts (jupiter vault NFTs) and frozen accounts are never listed here.">
                <span className="text-muted">
                  <IconAlertTriangle size={12} />
                </span>
              </Tip>
            </div>
            <div className="mt-1 space-y-1.5">
              {spams.map(it => (
                <Row key={it.account} it={it} warn />
              ))}
            </div>
          </>
        )}

        {scan && (scan.skipped.frozen > 0 || scan.skipped.protected > 0) && (
          <p className="mt-3 text-[10px] text-muted">
            {scan.skipped.protected > 0 &&
              `${scan.skipped.protected} protected position${scan.skipped.protected > 1 ? "s" : ""} left untouched`}
            {scan.skipped.protected > 0 && scan.skipped.frozen > 0 && " · "}
            {scan.skipped.frozen > 0 &&
              `${scan.skipped.frozen} frozen account${scan.skipped.frozen > 1 ? "s" : ""} untouchable`}
          </p>
        )}

        {scan && (sweepTotal > 0 || totalRent > 0) && (
          <div className="mt-3 rounded-lg bg-card2/60 px-3 py-2 text-[11px]">
            {sweepTotal > 0 && (
              <div className="flex justify-between">
                <span className="text-muted">converting</span>
                <span className="font-semibold">
                  ≈ ${fmtNum(sweepTotal, 2)} → {RESTORE_TOKENS[target].symbol}
                </span>
              </div>
            )}
            {totalRent > 0 && (
              <div className="flex justify-between">
                <span className="text-muted">rent recovered</span>
                <span className="font-semibold text-ok">+{fmtSOL(totalRent)} SOL</span>
              </div>
            )}
          </div>
        )}

        {plan && (plan.stages?.length ?? 0) > 0 && (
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

export default function Cleanup({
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
