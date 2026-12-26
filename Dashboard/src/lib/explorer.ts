/** User-chosen Solana explorer for tx links (localStorage); default solscan. */

export type ExplorerId = "solscan" | "orb" | "solana";

const LS_KEY = "fims-explorer";

export const EXPLORERS: { id: ExplorerId; label: string; txUrl: (sig: string) => string }[] = [
  { id: "solscan", label: "Solscan", txUrl: sig => `https://solscan.io/tx/${sig}` },
  { id: "orb", label: "Orb", txUrl: sig => `https://orb.helius.dev/tx/${sig}/history` },
  { id: "solana", label: "Solana Explorer", txUrl: sig => `https://explorer.solana.com/tx/${sig}` },
];

export function explorerPref(): ExplorerId {
  try {
    const v = localStorage.getItem(LS_KEY);
    if (v === "orb" || v === "solana") return v;
  } catch {
    /* storage may be unavailable */
  }
  return "solscan";
}

export function setExplorerPref(id: ExplorerId) {
  try {
    localStorage.setItem(LS_KEY, id);
  } catch {
    /* ignore */
  }
}

export function explorerTxUrl(sig: string): string {
  return (EXPLORERS.find(e => e.id === explorerPref()) ?? EXPLORERS[0]).txUrl(sig);
}
