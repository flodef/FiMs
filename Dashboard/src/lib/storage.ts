import { neon, neonConfig } from "@neondatabase/serverless";
import { Agent, fetch as undiciFetch } from "undici";
import { offchainFromStored, type OffchainHoldings } from "./offchain.js";
import type { TrackedKind, TrackedPosition } from "./types.js";

const url = process.env.DATABASE_URL;
const sql = url ? neon(url) : null;

if (url) {
  // Dedicated dispatcher with keep-alive effectively disabled: pooled sockets
  // to the Neon proxy die silently during idle gaps (no RST), and undici then
  // hands the half-open socket to the next query — which hangs forever.
  // Fresh TCP+TLS per query costs ~100 ms, far cheaper than a hung request.
  const agent = new Agent({ keepAliveTimeout: 1, keepAliveMaxTimeout: 1 });
  neonConfig.fetchFunction = (u: string | URL | Request, init?: RequestInit) =>
    // the driver always passes a plain URL string; the cast bridges undici's
    // stricter Request typing (duplex) — no Request objects are ever sent
    undiciFetch(u as string, { ...init, dispatcher: agent, signal: AbortSignal.timeout(20_000) } as never);
}

export function dbReady(): boolean {
  return sql != null;
}

/**
 * Memory-first cache layer. The Railway process is persistent, so module state
 * survives across requests — and every Neon query resets the compute's 5-min
 * scale-to-zero timer, making compute-hours the scarce resource. Reads are
 * served from memory after the first load; durable user data writes through to
 * Neon; ephemeral cache entries (lastGood) never touch Neon on writes.
 * Assumes a single Railway replica (multi-replica would need shared invalidation).
 */
const kvMem = new Map<string, unknown>();
const kvLoaded = new Set<string>();

/** Read-through: memory first; Neon read at most once per key per process. */
const kvGetCached = async (key: string): Promise<unknown | null> => {
  if (kvLoaded.has(key)) return kvMem.get(key) ?? null;
  let v: unknown | null;
  try {
    v = await kvGet(key);
  } catch {
    return null; // transient failure — not negatively cached, retried next time
  }
  kvLoaded.add(key);
  if (v != null) kvMem.set(key, v);
  return v;
};

/** Ephemeral write: memory only, Neon never woken. */
const kvSetMem = (key: string, value: unknown): void => {
  kvMem.set(key, value);
  kvLoaded.add(key);
};

/** Durable write-through: memory + Neon (the write may wake the compute — reserved for rare user-driven data). */
const kvSetDurable = async (key: string, value: unknown): Promise<void> => {
  kvSetMem(key, value);
  await kvSet(key, value);
};

/** Generic durable KV access — reserved for rare caches the user explicitly wants persisted. */
export const kvRead = kvGetCached;
export const kvWriteDurable = kvSetDurable;

export const LASTGOOD_PREFIX = "lastGood:";
export const ALERT_STATE_KEY = "alert:state";

const kvGet = async (key: string): Promise<unknown | null> => {
  if (!sql) return null;
  const rows = await sql`select value::text as v from kv where key = ${key}`;
  const raw = rows[0]?.v;
  return typeof raw === "string" ? JSON.parse(raw) : null;
};

const kvSet = async (key: string, value: unknown): Promise<void> => {
  if (!sql) return;
  await sql`
    insert into kv (key, value) values (${key}, ${JSON.stringify(value)}::jsonb)
    on conflict (key) do update set value = excluded.value, updated_at = now()
  `;
};

export async function getLastGood<T>(source: string): Promise<{ data: T; at: number } | null> {
  try {
    const parsed = (await kvGetCached(`${LASTGOOD_PREFIX}${source}`)) as { data?: T; at?: number } | T | null;
    if (parsed == null) return null;
    if (typeof parsed === "object" && "data" in parsed) return parsed as { data: T; at: number };
    // legacy bare-data entries get at=0: usable as a failure fallback but never
    // fresh enough for the TTL cache (the next successful fetch rewrites the
    // {data, at} shape anyway)
    return { data: parsed as T, at: 0 };
  } catch {
    return null;
  }
}

export async function setLastGood(source: string, data: unknown): Promise<void> {
  // Memory only: a lastGood older than the TTL is useless for freshness anyway,
  // so persisting it would only burn compute-hours waking Neon on every refresh.
  kvSetMem(`${LASTGOOD_PREFIX}${source}`, { data, at: Date.now() });
}

/**
 * Drop every cached lastGood entry — called after wallet transactions execute
 * (rebalance / top-up / restore) so the next dashboard read refetches live
 * positions instead of serving the pre-execution snapshot for the rest of the
 * TTL window.
 */
let lastGoodBypassUntil = 0;

// The bypass timestamp is durable: on serverless, the instance executing the
// transaction is rarely the only warm one, and sibling instances would keep
// serving the pre-tx snapshot for the rest of the TTL. The write is rare
// (user-driven executions only) — exactly what durable writes are for.
const BYPASS_KV_KEY = "lastgood:bypass-until";
let bypassMirrorUntil = 0;
let bypassMirrorCheckedAt = 0;
// Reads hit Neon at most once per mirror window per instance — and only while
// someone is actually reading the dashboard.
const BYPASS_MIRROR_TTL_MS = 20_000;

export async function invalidateLastGood(): Promise<void> {
  for (const key of [...kvMem.keys()]) {
    if (key.startsWith(LASTGOOD_PREFIX)) kvMem.delete(key);
  }
  // Post-execution grace window: upstream indexers (Jupiter/Kamino APIs) lag
  // behind the chain, so the first refetch after a run still returns pre-tx
  // state. Bypass the TTL cache for a few minutes so every dashboard read
  // actually refetches — otherwise the stale refetch would be cached again
  // for the whole TTL and the user thinks the transaction did nothing.
  lastGoodBypassUntil = Date.now() + 180_000;
  bypassMirrorUntil = lastGoodBypassUntil;
  bypassMirrorCheckedAt = Date.now();
  await kvWriteDurable(BYPASS_KV_KEY, lastGoodBypassUntil).catch(() => {});
}

/** True while the post-execution grace window is active: skip TTL cache hits.
 *  Checks the durable timestamp written by whichever instance executed the
 *  transaction, mirrored in memory so the read path costs Neon at most one
 *  small query per mirror window. */
export async function lastGoodBypassed(): Promise<boolean> {
  const now = Date.now();
  if (now < lastGoodBypassUntil) return true;
  if (now - bypassMirrorCheckedAt > BYPASS_MIRROR_TTL_MS) {
    bypassMirrorCheckedAt = now;
    try {
      const v = await kvGet(BYPASS_KV_KEY);
      if (typeof v === "number") bypassMirrorUntil = v;
    } catch {
      /* transient — retried on the next window */
    }
  }
  return now < Math.max(lastGoodBypassUntil, bypassMirrorUntil);
}

let pushSubsCache: string[] | null = null;

export async function pushSubsAll(): Promise<string[]> {
  if (pushSubsCache) return pushSubsCache;
  if (!sql) return [];
  try {
    const rows = await sql`select subscription::text as s from push_subscriptions`;
    pushSubsCache = rows.map(r => r.s).filter((s): s is string => typeof s === "string");
    return pushSubsCache;
  } catch {
    return [];
  }
}

const subEndpoint = (json: string): string | null => {
  try {
    const ep = (JSON.parse(json) as { endpoint?: unknown })?.endpoint;
    return typeof ep === "string" && ep ? ep : null;
  } catch {
    return null;
  }
};

export async function pushSubsAdd(json: string): Promise<void> {
  const endpoint = subEndpoint(json);
  if (!sql || !endpoint) return;
  try {
    await sql`
      insert into push_subscriptions (endpoint, subscription)
      values (${endpoint}, ${json}::jsonb)
      on conflict (endpoint) do update set subscription = excluded.subscription
    `;
    pushSubsCache = null;
  } catch {
    // best effort
  }
}

export async function pushSubsRemove(json: string): Promise<void> {
  const endpoint = subEndpoint(json);
  if (!sql || !endpoint) return;
  try {
    await sql`delete from push_subscriptions where endpoint = ${endpoint}`;
    pushSubsCache = null;
  } catch {
    // best effort
  }
}

export async function getAlertState<T>(): Promise<T | null> {
  try {
    return (await kvGetCached(ALERT_STATE_KEY)) as T | null;
  } catch {
    return null;
  }
}

/** Memory-first write that only wakes Neon when the value actually changed — for cron-written state keys. */
export async function kvWriteIfChanged(key: string, state: unknown): Promise<void> {
  const unchanged = JSON.stringify(kvMem.get(key) ?? null) === JSON.stringify(state);
  kvSetMem(key, state);
  if (unchanged) return;
  try {
    await kvSet(key, state);
  } catch {
    // best effort
  }
}

export async function setAlertState(state: unknown): Promise<void> {
  // cron writes every run — only wake Neon when the state actually changes
  await kvWriteIfChanged(ALERT_STATE_KEY, state);
}

export interface TrackedInput {
  kind: TrackedKind;
  label?: string | null;
  platform?: string | null;
  wallet?: string | null;
  tokens?: string | null;
  asset?: string | null;
  amount?: number | null;
  apy?: number | null;
  unit?: string | null;
}

const txt = (v: string | null | undefined) => (v && v.trim() ? v.trim() : null);

let trackedCache: TrackedPosition[] | null = null;

export async function trackedList(): Promise<TrackedPosition[]> {
  if (trackedCache) return trackedCache;
  if (!sql) return [];
  try {
    const rows = await sql`
      select id, kind, label, platform, wallet, tokens, asset, amount, apy, unit
      from tracked_positions order by id
    `;
    trackedCache = rows as unknown as TrackedPosition[];
    return trackedCache;
  } catch {
    return [];
  }
}

export async function trackedCreate(t: TrackedInput): Promise<number | null> {
  if (!sql) return null;
  const rows = await sql`
    insert into tracked_positions (kind, label, platform, wallet, tokens, asset, amount, apy, unit)
    values (${t.kind}, ${txt(t.label)}, ${txt(t.platform)}, ${txt(t.wallet)}, ${txt(t.tokens)}, ${txt(t.asset)},
            ${t.amount ?? null}, ${t.apy ?? null}, ${txt(t.unit)})
    returning id
  `;
  trackedCache = null;
  return (rows[0] as { id?: number } | undefined)?.id ?? null;
}

export async function trackedUpdate(id: number, t: TrackedInput): Promise<boolean> {
  if (!sql) return false;
  const rows = await sql`
    update tracked_positions set
      kind = ${t.kind}, label = ${txt(t.label)}, platform = ${txt(t.platform)},
      wallet = ${txt(t.wallet)}, tokens = ${txt(t.tokens)}, asset = ${txt(t.asset)},
      amount = ${t.amount ?? null}, apy = ${t.apy ?? null}, unit = ${txt(t.unit)},
      updated_at = now()
    where id = ${id}
    returning id
  `;
  trackedCache = null;
  return rows.length > 0;
}

export async function trackedDelete(id: number): Promise<boolean> {
  if (!sql) return false;
  const rows = await sql`delete from tracked_positions where id = ${id} returning id`;
  trackedCache = null;
  return rows.length > 0;
}

const OFFCHAIN_KEY = "offchain_holdings";

export async function offchainGet(): Promise<OffchainHoldings> {
  try {
    return offchainFromStored(await kvGetCached(OFFCHAIN_KEY));
  } catch {
    return offchainFromStored(null);
  }
}

export async function offchainSet(v: OffchainHoldings): Promise<void> {
  await kvSetDurable(OFFCHAIN_KEY, v);
}
