import { z } from "zod";
import { FxService, RATE_SCALE, haveIndependentFxOrigins, rateString, scaledRate, type FxProvider, type FxSnapshot, type IntegrityFailure } from "./service.ts";
import type { Env } from "../../config/env.ts";

export const httpsUrl = z.string().url().refine((s) => {
  const u = new URL(s);
  return u.protocol === "https:" && !u.username && !u.password && !u.hash;
}, "HTTPS without URL credentials required");
export const fallbackConfig = z.array(z.object({
  id: z.string().regex(/^[a-z0-9-]{1,40}$/).refine((id) => id !== "bolivia-p2p"),
  url: httpsUrl, apiKey: z.string().default(""),
  upstreams: z.array(z.string().regex(/^[a-z0-9-]{1,40}$/)).min(1).max(8).optional(),
})).max(5).refine((a) => new Set(a.map((p) => p.id)).size === a.length, "duplicate provider IDs");

const rateBound = z.string().refine((value) => {
  try { scaledRate(value); return true; } catch { return false; }
}, { message: "invalid rate bound", abort: true });
const bps = z.number().int().nonnegative();
export const integrityConfig = z.strictObject({
  revision: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
  minRate: rateBound, maxRate: rateBound,
  maxSpreadBps: bps, maxDeviationBps: bps, maxChangeBps: bps,
}).refine((policy) => scaledRate(policy.minRate) <= scaledRate(policy.maxRate), "inverted rate bounds");

const hostOrigin = (url: string) => `host:${new URL(url).hostname.replace(/\.$/, "")}`;

async function getJson(url: string, key: string, timeoutMs: number, fetchImpl: typeof fetch): Promise<unknown> {
  const res = await fetchImpl(url, {
    headers: { accept: "application/json", ...(key ? { "X-API-Key": key } : {}) },
    signal: AbortSignal.timeout(timeoutMs), redirect: "error",
  });
  if (!res.ok) { await res.body?.cancel(); throw new Error(`provider HTTP ${res.status}`); }
  // Limit both advertised and streamed bytes. Do not log provider payloads.
  if (Number(res.headers.get("content-length")) > 262_144) { await res.body?.cancel(); throw new Error("response too large"); }
  const reader = res.body?.getReader();
  if (!reader) throw new Error("empty response");
  let size = 0; const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 262_144) throw new Error("response too large");
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally { await reader.cancel(); }
}
const decimal = z.union([z.string(), z.number()]).transform((v) => rateString(scaledRate(v)));
const snapshotSchema = z.object({
  buyUsdcBob: decimal, sellUsdcBob: decimal, observedAt: z.string(),
  source: z.string().min(1).max(100), basis: z.string().min(1).max(200),
});
const market = (type: "BUY" | "SELL") => z.object({
  tradeType: z.literal(type), fiat: z.literal("BOB"), asset: z.literal("USDT"), referencePrice: decimal, validCount: z.number().int().positive(),
});
const p2pSchema = z.object({ timestamp: z.string(), stale: z.literal(false), status: z.literal("OK"), buyMarket: market("BUY"), sellMarket: market("SELL") });
const spotSchema = z.object({ symbol: z.literal("USDCUSDT"), price: decimal });

export class BoliviaP2pProvider implements FxProvider {
  readonly id = "bolivia-p2p";
  get origins() {
    return ["bolivia-p2p", "binance", hostOrigin(this.d.baseUrl), ...this.d.spotUrls.map(hostOrigin)];
  }
  constructor(private readonly d: { baseUrl: string; apiKey: string; spotUrls: string[]; timeoutMs: number; fetchImpl?: typeof fetch }) {}
  async fetch(): Promise<FxSnapshot> {
    if (!this.d.apiKey) throw new Error("provider unconfigured");
    const fetchImpl = this.d.fetchImpl ?? fetch;
    const p2p = p2pSchema.parse(await getJson(`${this.d.baseUrl.replace(/\/+$/, "")}/api/v1/rates/latest`, this.d.apiKey, this.d.timeoutMs, fetchImpl));
    let usdcUsdt: bigint | undefined;
    for (const url of this.d.spotUrls) {
      try {
        const spot = spotSchema.parse(await getJson(url, "", this.d.timeoutMs, fetchImpl));
        usdcUsdt = scaledRate(spot.price); break;
      } catch { /* redundant transport for the same spot market */ }
    }
    if (!usdcUsdt) throw new Error("USDC/USDT price unavailable");
    return {
      // Merchants SELL USDT when the customer buys it for BOB.
      buyUsdcBob: rateString(scaledRate(p2p.sellMarket.referencePrice) * usdcUsdt / RATE_SCALE),
      sellUsdcBob: rateString(scaledRate(p2p.buyMarket.referencePrice) * usdcUsdt / RATE_SCALE),
      observedAt: p2p.timestamp, source: this.id, basis: "P2P USDT/BOB × Binance spot USDC/USDT (indicative)",
    };
  }
}
export class NormalizedHttpFxProvider implements FxProvider {
  constructor(readonly id: string, private readonly d: { url: string; apiKey: string; timeoutMs: number; upstreams?: string[]; fetchImpl?: typeof fetch }) {}
  get origins() {
    return this.d.upstreams?.length ? [...new Set(this.d.upstreams), hostOrigin(this.d.url)] : undefined;
  }
  async fetch(): Promise<FxSnapshot> {
    const s = snapshotSchema.parse(await getJson(this.d.url, this.d.apiKey, this.d.timeoutMs, this.d.fetchImpl ?? fetch));
    return { ...s, source: this.id };
  }
}
function fxProviders(env: Env): FxProvider[] {
  const fallbacks = env.FX_FALLBACKS.map((p) => new NormalizedHttpFxProvider(p.id, { ...p, timeoutMs: env.FX_TIMEOUT_MS }));
  if (env.FX_INTEGRITY_POLICY && !env.FX_BOLIVIA_P2P_API_KEY) return fallbacks;
  const primary = new BoliviaP2pProvider({ baseUrl: env.FX_BOLIVIA_P2P_URL, apiKey: env.FX_BOLIVIA_P2P_API_KEY,
    spotUrls: env.FX_USDC_USDT_URLS, timeoutMs: env.FX_TIMEOUT_MS });
  return [primary, ...fallbacks];
}

export function hasConfiguredFxCorroborator(env: Env): boolean {
  const [primary, ...fallbacks] = fxProviders(env);
  return fallbacks.some((fallback) => haveIndependentFxOrigins(primary?.origins, fallback.origins));
}

export function createFxService(env: Env, onIntegrityFailure?: (reason: IntegrityFailure) => void): FxService {
  return new FxService({
    providers: fxProviders(env),
    cacheMs: env.FX_CACHE_SECONDS * 1000, maxAgeMs: env.FX_MAX_AGE_SECONDS * 1000,
    cooldownMs: env.FX_COOLDOWN_SECONDS * 1000, quoteTtlMs: env.FX_QUOTE_TTL_SECONDS * 1000,
    integrity: env.FX_INTEGRITY_POLICY, onIntegrityFailure,
  });
}
