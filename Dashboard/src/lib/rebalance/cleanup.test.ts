import { describe, expect, test } from "bun:test";
import { classifyAccounts, JL_EURC_MINT, type MetaLookup, type WalletTokenAccount } from "./cleanup-core";

const SPL = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const acct = (over: Partial<WalletTokenAccount>): WalletTokenAccount => ({
  account: `acc-${over.mint ?? "x"}`,
  mint: "mintX",
  decimals: 6,
  amount: 1,
  amountRaw: "1000000",
  state: "initialized",
  lamports: 2_039_280,
  programId: SPL,
  ...over,
});

const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const JUPSOL = "jupSoLaHXQiZZTSfEWMTRRgpnyFm8f6sZdosWBjx93v";
const JLP = "27G8MtK7VtTcCHkpASjSDdkWWYfoqT6ggEuKidVJidD4";
const FIMS = "D84wZMJRoievKkRaquXXrYSMuU5mA46RznCSrJ9HSK1u";
const ZEC_TRACKED = "A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS";

const noMeta: MetaLookup = new Map();

describe("cleanup classification", () => {
  test("empty accounts are closeable regardless of mint (incl. backing mints)", () => {
    const { items } = classifyAccounts([acct({ mint: JUPSOL, amount: 0, amountRaw: "0" })], noMeta);
    expect(items).toHaveLength(1);
    expect(items[0].kind).toBe("empty");
  });

  test("active tokens (USDG/USDGO/EURC) are entirely out of scope — dust AND empty", () => {
    const USDG = "2u1tszSeqZ3qBWF3uNGPFc8TzMk2tdiwknnRMWGWjGWH";
    const USDGO = "72puLt71H93Z9CzHuBRTwFpL4TG3WZUhnoCC7p8gxigu";
    const EURC = "HzwqbKZw8HxMN6bF2yFZNrht3c2iXXzpKcFu7uBEDKtr";
    const { items, sweepCandidates, protectedCount } = classifyAccounts(
      [
        acct({ mint: USDG, amount: 0.4, amountRaw: "400000" }), // dust — not sweepable
        acct({ mint: USDGO, amount: 1.2, amountRaw: "1200000" }), // dust — not sweepable
        acct({ mint: EURC, amount: 0, amountRaw: "0" }), // empty — not closeable
        acct({ mint: USDG, amount: 0, amountRaw: "0" }), // empty — not closeable
      ],
      noMeta,
    );
    expect(items).toHaveLength(0);
    expect(sweepCandidates).toHaveLength(0);
    expect(protectedCount).toBe(0); // out of scope silently — not "protected valuables"
  });

  test("other stables stay sweepable — USDT/USDC dust is fair game", () => {
    const USDT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
    const { sweepCandidates } = classifyAccounts(
      [acct({ mint: USDT, amount: 2.95, amountRaw: "2950000" }), acct({ mint: USDC, amount: 0.3, amountRaw: "300000" })],
      noMeta,
    );
    expect(sweepCandidates).toHaveLength(2);
  });

  test("frozen accounts are skipped entirely", () => {
    const { items, frozen } = classifyAccounts([acct({ state: "frozen" })], noMeta);
    expect(items).toHaveLength(0);
    expect(frozen).toBe(1);
  });

  test("jlEURC is never offered — the Earn position is untouchable", () => {
    const { items, sweepCandidates, protectedCount } = classifyAccounts(
      [acct({ mint: JL_EURC_MINT, amount: 183219 })],
      noMeta,
    );
    expect(items).toHaveLength(0);
    expect(sweepCandidates).toHaveLength(0);
    expect(protectedCount).toBe(1);
  });

  test("backing positions (JLP/JupSOL/tracked ZEC) are never sweep candidates", () => {
    const { sweepCandidates, protectedCount } = classifyAccounts(
      [acct({ mint: JLP }), acct({ mint: JUPSOL }), acct({ mint: ZEC_TRACKED, decimals: 8 })],
      noMeta,
    );
    expect(sweepCandidates).toHaveLength(0);
    expect(protectedCount).toBe(3);
  });

  test("protocol tokens (FiMs/FSOL/FLiP) are never sweep candidates", () => {
    const { sweepCandidates } = classifyAccounts([acct({ mint: FIMS })], noMeta);
    expect(sweepCandidates).toHaveLength(0);
  });

  test("stable dust (USDC) IS a sweep candidate — the reliquat use case", () => {
    const { sweepCandidates } = classifyAccounts([acct({ mint: USDC, amount: 0.34, amountRaw: "340000" })], noMeta);
    expect(sweepCandidates).toHaveLength(1);
    expect(sweepCandidates[0].mint).toBe(USDC);
  });

  test("untracked fungible tokens are sweep candidates (quotability decides later)", () => {
    const { sweepCandidates } = classifyAccounts([acct({ mint: "kUSDmint" })], noMeta);
    expect(sweepCandidates).toHaveLength(1);
  });

  test("jupiter vault receipts are never touchable, by name or by symbol", () => {
    const meta: MetaLookup = new Map([
      ["jvMint1", { name: "jupiter vault 106", symbol: "jv106" }],
      ["jvMint2", { name: "Jupiter Vault 18", symbol: "jv18" }],
    ]);
    const { items, sweepCandidates, protectedCount } = classifyAccounts(
      [
        acct({ mint: "jvMint1", decimals: 0, amount: 1, amountRaw: "1" }),
        acct({ mint: "jvMint2", decimals: 0, amount: 1, amountRaw: "1" }),
      ],
      meta,
    );
    expect(items).toHaveLength(0);
    expect(sweepCandidates).toHaveLength(0);
    expect(protectedCount).toBe(2);
  });

  test("NFT without metadata is fail-closed — never a spam candidate", () => {
    const { items, protectedCount } = classifyAccounts(
      [acct({ mint: "unknownNft", decimals: 0, amount: 1, amountRaw: "1" })],
      noMeta, // no metadata resolved — cannot prove it is not a position receipt
    );
    expect(items).toHaveLength(0);
    expect(protectedCount).toBe(1);
  });

  test("NFT with positive non-jv metadata IS a spam candidate", () => {
    const meta: MetaLookup = new Map([["spamNft", { name: "CLAIM REWARD NOW", symbol: "SCAM" }]]);
    const { items } = classifyAccounts([acct({ mint: "spamNft", decimals: 0, amount: 1, amountRaw: "1" })], meta);
    expect(items).toHaveLength(1);
    expect(items[0].kind).toBe("spam");
    expect(items[0].symbol).toBe("SCAM");
  });

  test("tracked symbols resolve without metadata; unknown mints fall back to prefix", () => {
    const { items } = classifyAccounts(
      [acct({ mint: USDC, amount: 0, amountRaw: "0" }), acct({ mint: "randommintxyz", amount: 0, amountRaw: "0" })],
      noMeta,
    );
    expect(items[0].symbol).toBe("USDC");
    expect(items[1].symbol).toBe("random");
  });

  test("mixed wallet reproduces the expected overall shape", () => {
    const meta: MetaLookup = new Map([
      ["jvMint", { name: "jupiter vault 50", symbol: "jv50" }],
      ["spamNft", { name: "Airdrop", symbol: "FREE" }],
    ]);
    const { items, sweepCandidates, frozen, protectedCount } = classifyAccounts(
      [
        acct({ mint: JL_EURC_MINT, amount: 183219 }), // protected
        acct({ mint: JLP, amount: 0, amountRaw: "0" }), // empty-close
        acct({ mint: USDC, amount: 0.34 }), // sweep candidate
        acct({ mint: "jvMint", decimals: 0 }), // receipt — protected
        acct({ mint: "spamNft", decimals: 0 }), // spam
        acct({ mint: "frozen1", state: "frozen" }), // frozen
      ],
      meta,
    );
    expect(items.map(i => i.kind).sort()).toEqual(["empty", "spam"]);
    expect(sweepCandidates.map(a => a.mint)).toEqual([USDC]);
    expect(frozen).toBe(1);
    expect(protectedCount).toBe(2); // jlEURC + jv receipt
  });
});
