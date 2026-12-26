/**
 * Wallet cleanup — pure classification logic (no RPC/IO imports — testable).
 * See cleanup.ts for the safety model documentation.
 */
import { TOKENS, USD_STABLES, WALLET_ROWS } from "../config.js";

/** Jupiter Earn EURC vault token — the fund's main position lives in the wallet
 *  as jlEURC. Absolutely never sweepable/burnable. */
export const JL_EURC_MINT = "GcV9tEj62VncGithz4o4N9x6HWXARxuRgEAYk9zahNA8";

/** Sheet-tracked + protocol token mints — never burnable, never swept when
 *  they are deliberate positions (backing rows). Stable dust IS sweepable. */
export const TRACKED_MINTS = new Set([...TOKENS.map(t => t.mint), ...WALLET_ROWS.map(r => r.mint)]);
export const STABLE_MINTS_ALL = new Set(Object.values(USD_STABLES).map(s => s.mint));
/** Backing positions the user holds deliberately — large balances are protected
 *  from sweep offers by the dust cap; only their dust is sweepable. */
export const BACKING_MINTS = new Set(WALLET_ROWS.map(r => r.mint));
/** Member protocol tokens — never sweepable regardless of balance. */
export const PROTOCOL_MINTS = new Set(TOKENS.filter(t => ["FSOL", "FiMs", "FLiP"].includes(t.symbol)).map(t => t.mint));

/** Operationally-active tokens — USDG/USDGO/EURC flow through the wallet
 *  constantly (Kamino cycles, debt operations, conversions) and JLP/JupSOL
 *  are the live collateral assets. All five are also the cleanup conversion
 *  TARGETS — offering to close an account the tool itself converts into
 *  would be incoherent. Their accounts are reused all the time, so they
 *  are never closable — closing them is pure rent churn. Their dust IS
 *  sweepable like any backing token (the dust cap protects large
 *  in-flight balances). */
export const ACTIVE_MINTS = new Set([
  USD_STABLES.USDG.mint,
  USD_STABLES.USDGO.mint,
  "HzwqbKZw8HxMN6bF2yFZNrht3c2iXXzpKcFu7uBEDKtr", // EURC
  "27G8MtK7VtTcCHkpASjSDdkWWYfoqT6ggEuKidVJidD4", // JLP
  "jupSoLaHXQiZZTSfEWMTRRgpnyFm8f6sZdosWBjx93v", // JupSOL
]);

/** NFT-shaped accounts (one indivisible unit) are never cleanup candidates.
 *  NFT spam is not worth treating: modern spam drops are compressed NFTs
 *  (no token account at all — unburnable by design), and the rare plain
 *  NFTs that do show up are either position receipts or worthless noise
 *  the user doesn't want to see. Out of scope entirely, never listed. */
export const isNftShaped = (a: { decimals: number; amountRaw: string }) => a.decimals === 0 && a.amountRaw === "1";

/** known symbols for tracked mints — display fallback before DAS metadata */
const TRACKED_SYMBOL = new Map<string, string>();
for (const t of TOKENS) TRACKED_SYMBOL.set(t.mint, t.symbol);
for (const [sym, s] of Object.entries(USD_STABLES)) if (!TRACKED_SYMBOL.has(s.mint)) TRACKED_SYMBOL.set(s.mint, sym);

export const isJvReceipt = (name: string, symbol: string) =>
  /jupiter vault/i.test(name) || /^jv\d+$/i.test(symbol.trim());

export interface WalletTokenAccount {
  account: string;
  mint: string;
  decimals: number;
  amount: number;
  amountRaw: string;
  state: string;
  lamports: number;
  programId: string;
  /** account data length in bytes — drives the rent-exempt minimum */
  space: number;
}

export type CleanupKind = "sweep" | "empty" | "spam";

export interface CleanupItem {
  account: string;
  mint: string;
  symbol: string;
  name: string;
  decimals: number;
  amount: number;
  amountRaw: string;
  kind: CleanupKind;
  /** estimated USD value for sweep items (full-balance quote), else null */
  usdValue: number | null;
  rentLamports: number;
  programId: string;
}

export interface CleanupPosition {
  key: "JLP" | "JupSOL";
  vaultId: number;
  positionId: number;
  debtMint: string;
  debtSymbol: string;
  debtDecimals: number;
  /** current debt, debt-token units */
  debt: number;
  collateralUsd: number;
  supplyPriceUsd: number;
}

export interface CleanupScan {
  items: CleanupItem[];
  /** frozen / protected non-zero accounts the tool refuses to touch */
  skipped: { frozen: number; protected: number };
  error: string | null;
  /** live borrow positions — deposit destinations for collateral adds and
   *  debt repayments. Undefined when the positions fetch failed (deposit
   *  stages simply become unavailable — the scan itself still works). */
  positions?: CleanupPosition[];
  /** wallet balances of the conversion targets, in token units — the deposit
   *  step consolidates pre-existing target dust along with the swept output */
  targetBalances?: Record<string, number>;
  /** rent-reduction recovery — accounts funded above the CURRENT rent-exempt
   *  minimum (Solana rent decreases over time; older accounts hold the
   *  difference). withdrawExcessLamports skims it back without touching the
   *  tokens themselves — safe for every account by construction */
  rent?: { accounts: { account: string; programId: string; excessLamports: number }[]; totalLamports: number };
}

export type MetaLookup = Map<string, { name: string; symbol: string }>;

const displayOf = (a: WalletTokenAccount, meta: MetaLookup): { symbol: string; name: string } => {
  const m = meta.get(a.mint);
  const symbol = TRACKED_SYMBOL.get(a.mint) ?? m?.symbol ?? a.mint.slice(0, 6);
  const name = m?.name ?? TRACKED_SYMBOL.get(a.mint) ?? "";
  return { symbol: symbol.trim() || a.mint.slice(0, 6), name };
};

const baseItem = (a: WalletTokenAccount, kind: CleanupKind, meta: MetaLookup): CleanupItem => {
  const { symbol, name } = displayOf(a, meta);
  return {
    account: a.account,
    mint: a.mint,
    symbol,
    name,
    decimals: a.decimals,
    amount: a.amount,
    amountRaw: a.amountRaw,
    kind,
    usdValue: null,
    rentLamports: a.lamports,
    programId: a.programId,
  };
};

/** Pure pre-quote classification — the safety-critical rules.
 *  Returns the closeable (empty/spam-NFT) items + sweep candidates + skip counts;
 *  sweep candidates still need the quotability pass to split sweep vs spam. */
export function classifyAccounts(
  accounts: WalletTokenAccount[],
  meta: MetaLookup,
): {
  items: CleanupItem[];
  sweepCandidates: WalletTokenAccount[];
  frozen: number;
  protectedCount: number;
} {
  let frozen = 0;
  let protectedCount = 0;
  const sweepCandidates: WalletTokenAccount[] = [];
  const items: CleanupItem[] = [];

  for (const a of accounts) {
    if (a.state === "frozen") {
      frozen++;
      continue;
    }
    if (a.amount === 0) {
      // empty accounts are closeable — except operationally-active mints,
      // whose accounts are constantly reused (closing them is rent churn)
      if (!ACTIVE_MINTS.has(a.mint)) items.push({ ...baseItem(a, "empty", meta), amount: 0 });
      continue;
    }
    // non-zero balances — jlEURC and protocol tokens are absolutely untouchable;
    // backing/active mints DO flow into sweep candidates: their dust is
    // sweepable, the post-quote dust cap protects deliberate positions
    if (a.mint === JL_EURC_MINT || PROTOCOL_MINTS.has(a.mint)) {
      protectedCount++;
      continue;
    }
    const { symbol, name } = displayOf(a, meta);
    // jupiter vault receipts — never touch (active-position control)
    if (isJvReceipt(name, symbol)) {
      protectedCount++;
      continue;
    }
    // NFT-shaped accounts — never listed at all (see isNftShaped)
    if (isNftShaped(a)) continue;
    // zero-decimals tokens holding more than one unit — never quotable in
    // practice; the spam-close path still requires POSITIVE metadata proof
    // the asset is not some position receipt (fail-closed).
    if (a.decimals === 0) {
      const hasMeta = meta.has(a.mint);
      if (!TRACKED_MINTS.has(a.mint) && !STABLE_MINTS_ALL.has(a.mint) && hasMeta) {
        items.push(baseItem(a, "spam", meta));
      } else {
        protectedCount++;
      }
      continue;
    }
    sweepCandidates.push(a);
  }
  return { items, sweepCandidates, frozen, protectedCount };
}

/** post-quote split helper — quotable → sweep, unquotable+untracked → spam */
export function sweepOrSpam(a: WalletTokenAccount, usd: number | null, meta: MetaLookup): CleanupItem | null {
  if (usd != null) return { ...baseItem(a, "sweep", meta), usdValue: usd };
  if (!TRACKED_MINTS.has(a.mint) && !STABLE_MINTS_ALL.has(a.mint)) return baseItem(a, "spam", meta);
  return null; // unquotable but tracked/stable (rare) — simply not offered
}

/** Backing/active balances above this USD value are never offered as sweeps.
 *  Deliberate sheet-tracked positions (e.g. the multi-thousand-$ ZEC backing)
 *  and in-flight operation money sit far above it; genuine dust sits far below. */
export const BACKING_DUST_CAP_USD = 100;

/** full post-quote decision — the dust cap guards backing/active mints, then
 *  the regular sweep/spam split applies. Pure & testable. */
export function decideSweepItem(a: WalletTokenAccount, usd: number | null, meta: MetaLookup): CleanupItem | null {
  if (BACKING_MINTS.has(a.mint) || ACTIVE_MINTS.has(a.mint)) {
    if (usd == null || usd > BACKING_DUST_CAP_USD) return null; // deliberate position or unpriceable — fail closed
  }
  return sweepOrSpam(a, usd, meta);
}
