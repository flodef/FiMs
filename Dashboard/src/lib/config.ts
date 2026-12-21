export const WALLET = "58kZBjjtHShTtXFmygr3ZT8VSU4dH28PanRAdouHbToh";
/** second FiMs wallet — its balances count toward the sheet Wallet!K cache */
export const WALLET2 = "FiMsyZhiBnpEvucssiCDXgiiK3kwUSmRxmr8keV3nJJF";
export const KAMINO_MARKET = "47tfyEG9SsdEnUm9cw5kY9BXngQGqu3LBoop9j5uTAv8";
/** Card deposit addresses — server-side only, never client-supplied. */
export type SpendCard = "jupiter" | "nexo";
export const SPEND_CARDS: Record<
  SpendCard,
  { label: string; address: string; offCurve: boolean; last4: string; network: string }
> = {
  jupiter: { label: "Jupiter", address: "9eu9NmhU3VRi57oGTyEp1zKZD8ecYrr3jSxA3VxZNvwT", offCurve: true, last4: "8453", network: "Visa" },
  nexo: { label: "Nexo", address: "5Sq3pLnuEShCCqCvdU2wVEUkUaa3xBhcApzVQmqVyHYG", offCurve: false, last4: "1961", network: "Mastercard" },
};
/** Jupiter Spend card address — default card */
export const SPEND_ADDRESS = SPEND_CARDS.jupiter.address;
export const DEFI_SHEET_ID = "1enXnuwZExO92B5FxPB8s2Rhqlxl1p9nUY9tRaHtV1kI";
export const SHEETS_REFERER = "https://www.fims.fi";
/** Wallet-V3 ledger endpoint serving member token circulation (FSOL/FiMs/FLiP) */
export const CIRCULATION_URL = "https://wallet-v3.fims.fi/api/fims/circulation";

/** Tokens!A2:C — symbol → mint map for live Jupiter prices (stable sheet data). */
export const TOKENS: { symbol: string; name: string; mint: string }[] = [
  { symbol: "FSOL", name: "FiMs SOL", mint: "6hoGUYo5VengrsRtyyvs2y7KPf4mwWdv7V8C7GJg6Uy" },
  { symbol: "FiMs", name: "FiMs Token", mint: "D84wZMJRoievKkRaquXXrYSMuU5mA46RznCSrJ9HSK1u" },
  { symbol: "FLiP", name: "FiMs Liquidity Provider", mint: "FLiPpMfKenthVe7XHAE41msm5t63R5EwpUi5Swo5qjpN" },
  { symbol: "ZEC", name: "Zcash", mint: "A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS" },
  { symbol: "xBTC", name: "OKX Wrapped BTC", mint: "CtzPWv73Sn1dMGVU3ZtLv9yWSyUAanBni19YWDaznnkn" },
  { symbol: "ETH", name: "Ether", mint: "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs" },
  { symbol: "SOL", name: "Solana", mint: "So11111111111111111111111111111111111111112" },
  { symbol: "JUP", name: "Jupiter", mint: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN" },
  { symbol: "JUPSOL", name: "Jupiter Staked SOL", mint: "jupSoLaHXQiZZTSfEWMTRRgpnyFm8f6sZdosWBjx93v" },
  { symbol: "JLP", name: "Jupiter Perps LP", mint: "27G8MtK7VtTcCHkpASjSDdkWWYfoqT6ggEuKidVJidD4" },
  { symbol: "DSOL", name: "Drift Staked SOL", mint: "Dso1bDeDjCQxTrWHqUUi63oBvV7Mdm6WaobLbQ7gnPQ" },
  { symbol: "PYUSD", name: "Paypal USD", mint: "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo" },
  { symbol: "USDS", name: "USDS", mint: "USDSwr9ApdHk5bvJKMjzff41FfuX8bSxdKcR81vTwcA" },
  { symbol: "USDT", name: "USD Tether", mint: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB" },
  { symbol: "USDC", name: "USD Circle", mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" },
  { symbol: "EURC", name: "Euro Circle", mint: "HzwqbKZw8HxMN6bF2yFZNrht3c2iXXzpKcFu7uBEDKtr" },
];

/** Wallet!A2:B8 — the sheet's total rows (underlying, priced token, mint). */
export const WALLET_ROWS: { underlying: string; token: string; mint: string }[] = [
  { underlying: "FSOL", token: "SOL", mint: "So11111111111111111111111111111111111111112" },
  { underlying: "FSOL", token: "JUPSOL", mint: "jupSoLaHXQiZZTSfEWMTRRgpnyFm8f6sZdosWBjx93v" },
  { underlying: "FIMS", token: "EURC", mint: "HzwqbKZw8HxMN6bF2yFZNrht3c2iXXzpKcFu7uBEDKtr" },
  { underlying: "FLIP", token: "JLP", mint: "27G8MtK7VtTcCHkpASjSDdkWWYfoqT6ggEuKidVJidD4" },
  { underlying: "FSOL", token: "JUP", mint: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN" },
  { underlying: "FIMS", token: "xBTC", mint: "CtzPWv73Sn1dMGVU3ZtLv9yWSyUAanBni19YWDaznnkn" },
  { underlying: "FIMS", token: "ZEC", mint: "A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS" },
];

/** USD-stable borrow tokens allowed on Jupiter Lend vaults (symbol → mint/decimals).
 *  Matching on borrowToken.symbol is case-insensitive via usdStable(). */
export const USD_STABLES: Record<string, { mint: string; decimals: number }> = {
  USDT: { mint: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", decimals: 6 },
  USDC: { mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", decimals: 6 },
  USDG: { mint: "2u1tszSeqZ3qBWF3uNGPFc8TzMk2tdiwknnRMWGWjGWH", decimals: 6 },
  USDS: { mint: "USDSwr9ApdHk5bvJKMjzff41FfuX8bSxdKcR81vTwcA", decimals: 6 },
  JupUSD: { mint: "JuprjznTrTSp2UFa3ZBUFgwdAmtZCq4MQCwysN55USD", decimals: 6 },
  USDGO: { mint: "72puLt71H93Z9CzHuBRTwFpL4TG3WZUhnoCC7p8gxigu", decimals: 6 },
  PYUSD: { mint: "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo", decimals: 6 },
};
/** Case-insensitive USD-stable lookup — null when the symbol isn't an allowed stable. */
export const usdStable = (symbol: string): { symbol: string; mint: string; decimals: number } | null => {
  const key = Object.keys(USD_STABLES).find(k => k.toLowerCase() === symbol.toLowerCase());
  return key ? { symbol: key, ...USD_STABLES[key] } : null;
};

/** Jupiter stake program — staked-JUP positions (getStakedJup equivalent). */
export const JUP_STAKE_PROGRAM = "voTpe3tHQ7AjQHMapgSue2HJFAh2cGsdokqN3XqmVSj";

export const LTV_TARGETS: Record<string, number> = { EURC: 0, JLP: 0.7, JupSOL: 0.55 };
export const DANGER_RATIO = 0.95;
/** Hysteresis buffer on warn alerts: an LTV warn notification only fires above target+buffer,
 *  and only clears back below target — rebalancing exactly at target no longer re-alerts on noise. */
export const ALERT_LTV_BUFFER = 0.01;

export const JUP_STAKED = 17876.704897;
export const MULTIPLY_G7 = 2172184.69 / 2000286.9583778;
export const MULTIPLY_INIT_L9 = 212289.450885;
export const MULTIPLY_B17 = 3261.53;
export const MULTIPLY_CHANGE_RATE = 241.47;
export const MULTIPLY_C19 = 205094.17945312502;
export const START_DATE = { y: 2024, m: 11, d: 15 }; // A17, Europe/Paris

export const FETCH_TIMEOUT_MS = 8000;
export const DEFI_TIMEOUT_MS = 20000;

/** Danger-alert e-mail recipient (cron) */
/** Danger-alert recipients: pm.me = instant Proton-app push on the phone;
 *  flo@fims.fi = OVH mailbox watched by tidy-quest (push within ~15 min) + archive. */
export const ALERT_EMAILS = ["flodef@pm.me", "flo@fims.fi"];

/** Borrow-rate alert ceiling (APY fraction) — normal stable borrow sits at 4-5%;
 *  7% means the carry is dead (promo ended or liquidity crunch) and switching
 *  counterparty is worth it. Below the 15%+ disaster zone so there is time to act. */
export const BORROW_RATE_ALERT_APY = 0.07;
