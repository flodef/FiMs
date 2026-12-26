import { describe, expect, test } from "bun:test";
import { extractCardTxs, mergeCardTxs } from "./cards";

const WALLET = "58kZBjjtHShTtXFmygr3ZT8VSU4dH28PanRAdouHbToh";
const CARD = "9eu9NmhU3VRi57oGTyEp1zKZD8ecYrr3jSxA3VxZNvwT";
const USDT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";

const tx = (sig: string, time: number, transfers: object[], err?: unknown) => ({
  signature: sig,
  timestamp: time,
  transactionError: err,
  tokenTransfers: transfers,
});
const transfer = (from: string, to: string, amount: number) => ({
  fromUserAccount: from,
  toUserAccount: to,
  mint: USDT,
  tokenAmount: amount,
});

describe("extractCardTxs", () => {
  test("keeps only positive transfers from the user wallet to the card", () => {
    const out = extractCardTxs(
      [
        tx("a", 100, [transfer(WALLET, CARD, 42.5)]), // genuine top-up
        tx("b", 101, [transfer("GC5Lcashback", CARD, 2.4)]), // rebate noise — not the user
        tx("c", 102, [transfer(CARD, "DBdspissuer", 99)]), // issuer sweep — outgoing
        tx("d", 103, [transfer(WALLET, CARD, 0)]), // zero-amount noise
        tx("e", 104, [transfer(WALLET, CARD, 10)], { err: "failed" }), // failed tx
      ] as never,
      "jupiter",
      CARD,
      WALLET,
    );
    expect(out).toHaveLength(1);
    expect(out[0]).toEqual({ sig: "a", time: 100, card: "jupiter", amount: 42.5, mint: USDT, kind: "topup" });
  });

  test("sub-cent dust spam is ignored — it must not create phantom months", () => {
    // real-world noise: 0.001$ USDC micro-transfers into the deposit address
    const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
    const out = extractCardTxs(
      [
        tx("dust1", 100, [{ fromUserAccount: "spammer", toUserAccount: CARD, mint: USDC, tokenAmount: 0.001 }]),
        tx("dust2", 101, [transfer(WALLET, CARD, 0.005)]),
        tx("real", 102, [transfer(WALLET, CARD, 10)]),
      ] as never,
      "jupiter",
      CARD,
      WALLET,
    );
    expect(out).toHaveLength(1);
    expect(out[0].sig).toBe("real");
  });

  test("incoming USDC from third parties is cashback, other tokens ignored", () => {
    const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
    const out = extractCardTxs(
      [
        tx("cb", 100, [{ fromUserAccount: "GC5Lrewards", toUserAccount: CARD, mint: USDC, tokenAmount: 2.4 }]),
        tx("notcb", 101, [{ fromUserAccount: "someone", toUserAccount: CARD, mint: USDT, tokenAmount: 50 }]),
      ] as never,
      "jupiter",
      CARD,
      WALLET,
    );
    expect(out).toHaveLength(1);
    expect(out[0].kind).toBe("cashback");
    expect(out[0].sig).toBe("cb");
  });
});

describe("mergeCardTxs", () => {
  const base = { sig: "a", time: 100, card: "jupiter" as const, amount: 1, mint: USDT, kind: "topup" as const };
  test("dedupes by sig+card+mint and sorts newest first", () => {
    const merged = mergeCardTxs([base], [{ ...base, sig: "b", time: 200 }, base]);
    expect(merged).toHaveLength(2);
    expect(merged[0].sig).toBe("b");
    expect(merged[1].sig).toBe("a");
  });
  test("same sig on both cards stays distinct", () => {
    const merged = mergeCardTxs([base], [{ ...base, card: "nexo" as const }]);
    expect(merged).toHaveLength(2);
  });
  test("caps the history", () => {
    const many = Array.from({ length: 10 }, (_, i) => ({ ...base, sig: `s${i}`, time: i }));
    expect(mergeCardTxs([], many, 5)).toHaveLength(5);
  });
});
