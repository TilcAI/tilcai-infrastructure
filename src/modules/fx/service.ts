import { randomUUID } from "node:crypto";
import { DomainError } from "../../shared/errors.ts";

export const RATE_SCALE = 100_000_000n;
/** Decimal arithmetic only: no floating-point money or fixed USDT/USDC parity. */
export function scaledRate(value: unknown): bigint {
  const s = typeof value === "number" ? String(value) : value;
  if (typeof s !== "string" || !/^\d{1,6}(\.\d{1,8})?$/.test(s)) throw new Error("invalid rate");
  const [whole, fraction = ""] = s.split(".");
  const n = BigInt(whole) * RATE_SCALE + BigInt(fraction.padEnd(8, "0"));
  if (n <= 0n) throw new Error("rate must be positive");
  return n;
}
export function rateString(n: bigint): string {
  return `${n / RATE_SCALE}.${(n % RATE_SCALE).toString().padStart(8, "0")}`;
}
export interface FxSnapshot {
  /** BOB paid to buy one USDC / BOB received when selling one USDC. */
  buyUsdcBob: string;
  sellUsdcBob: string;
  observedAt: string;
  source: string;
  basis: string;
}
export interface FxProvider {
  id: string;
  /** Economic upstreams and endpoint hosts, determined by the adapter/operator. */
  origins?: readonly string[];
  fetch(): Promise<FxSnapshot>;
}

export function haveIndependentFxOrigins(left?: readonly string[], right?: readonly string[]): boolean {
  return Boolean(left?.length && right?.length && right.every((origin) => !left.includes(origin)));
}
export interface FxIntegrityPolicy {
  revision: string;
  minRate: string;
  maxRate: string;
  maxSpreadBps: number;
  maxDeviationBps: number;
  maxChangeBps: number;
}
export type IntegrityFailure = "bounds" | "spread" | "divergence" | "change" | "uncorroborated";
interface FxIntegrityEvidence {
  policyRevision: string;
  observations: Array<FxSnapshot & { origins: readonly string[] }>;
}
export interface FxRates extends FxSnapshot {
  fetchedAt: string;
  expiresAt: string;
  cached: boolean;
  degraded: boolean;
  integrity?: FxIntegrityEvidence;
}
export interface FxQuote {
  id: string;
  from: "BOB" | "USDC";
  to: "BOB" | "USDC";
  inputAmount: string;
  outputAmount: string;
  outputAmountAtomic: string;
  rateBobPerUsdc: string;
  rates: FxRates;
  /** Market reference, not an executable exchange order or bank deposit confirmation. */
  indicative: true;
}

function exceedsBps(left: string, right: string, limit: number, relativeTo?: string): boolean {
  const a = scaledRate(left);
  const b = scaledRate(right);
  const difference = a > b ? a - b : b - a;
  const denominator = relativeTo ? scaledRate(relativeTo) : (a < b ? a : b);
  return difference * 10_000n > denominator * BigInt(limit);
}

export class FxService {
  private cache?: { snapshot: FxSnapshot; fetchedAt: number; degraded: boolean; integrity?: FxIntegrityEvidence };
  private previous?: FxSnapshot;
  private blockedUntil = 0;
  private pending?: Promise<FxRates>;
  private readonly cooldown = new Map<string, number>();
  constructor(private readonly d: {
    providers: readonly FxProvider[];
    now?: () => number;
    cacheMs: number;
    maxAgeMs: number;
    cooldownMs: number;
    quoteTtlMs: number;
    integrity?: FxIntegrityPolicy;
    onIntegrityFailure?: (reason: IntegrityFailure) => void;
  }) {}
  private now(): number { return this.d.now?.() ?? Date.now(); }
  private valid(s: FxSnapshot): boolean {
    try {
      scaledRate(s.buyUsdcBob); scaledRate(s.sellUsdcBob);
      const age = this.now() - Date.parse(s.observedAt);
      return Number.isFinite(age) && age >= -30_000 && age < this.d.maxAgeMs && s.source.length > 0 && s.basis.length > 0;
    } catch { return false; }
  }
  private result(cached: boolean, degraded: boolean): FxRates {
    const c = this.cache!;
    const observations = c.integrity?.observations ?? [c.snapshot];
    const expires = Math.min(c.fetchedAt + this.d.quoteTtlMs, ...observations.map((s) => Date.parse(s.observedAt) + this.d.maxAgeMs));
    return {
      ...c.snapshot, fetchedAt: new Date(c.fetchedAt).toISOString(), expiresAt: new Date(expires).toISOString(),
      cached, degraded: degraded || c.degraded,
      ...(c.integrity && { integrity: structuredClone(c.integrity) }),
    };
  }
  rates(): Promise<FxRates> {
    if (this.cache && this.valid(this.cache.snapshot) && this.now() - this.cache.fetchedAt < this.d.cacheMs && this.now() < Date.parse(this.result(true, false).expiresAt)) {
      return Promise.resolve(this.result(true, false));
    }
    if (this.pending) return this.pending;
    const policy = this.d.integrity;
    if (policy && this.now() < this.blockedUntil) {
      return Promise.reject(new DomainError("SERVICE_UNAVAILABLE", "exchange rate failed integrity checks"));
    }
    this.pending = (policy ? this.refreshVerified(policy) : this.refresh()).finally(() => { this.pending = undefined; });
    return this.pending;
  }
  private integrityFailure(reason: IntegrityFailure): never {
    this.cache = undefined;
    this.blockedUntil = this.now() + this.d.cooldownMs;
    this.d.onIntegrityFailure?.(reason);
    throw new DomainError("SERVICE_UNAVAILABLE", "exchange rate failed integrity checks");
  }
  private async refreshVerified(policy: FxIntegrityPolicy): Promise<FxRates> {
    const candidates = await Promise.all(this.d.providers.map(async (provider) => {
      if (!provider.origins?.length || (this.cooldown.get(provider.id) ?? 0) > this.now()) return null;
      try {
        const snapshot = await provider.fetch();
        if (!this.valid(snapshot)) throw new Error("invalid or stale snapshot");
        this.cooldown.delete(provider.id);
        return { ...snapshot, source: provider.id, origins: [...provider.origins] };
      } catch {
        this.cooldown.set(provider.id, this.now() + this.d.cooldownMs);
        return null;
      }
    }));
    const observations = candidates.filter((s): s is NonNullable<typeof s> => s !== null && this.valid(s));
    const [selected] = observations;
    if (!selected) this.integrityFailure("uncorroborated");

    const min = scaledRate(policy.minRate);
    const max = scaledRate(policy.maxRate);
    for (const s of observations) {
      if ([s.buyUsdcBob, s.sellUsdcBob].some((raw) => scaledRate(raw) < min || scaledRate(raw) > max)) {
        this.integrityFailure("bounds");
      }
      if (exceedsBps(s.buyUsdcBob, s.sellUsdcBob, policy.maxSpreadBps)) this.integrityFailure("spread");
    }
    if (!observations.some((s) => haveIndependentFxOrigins(selected.origins, s.origins))) {
      this.integrityFailure("uncorroborated");
    }
    for (const [index, a] of observations.entries()) {
      for (const b of observations.slice(index + 1)) {
        if (exceedsBps(a.buyUsdcBob, b.buyUsdcBob, policy.maxDeviationBps)
          || exceedsBps(a.sellUsdcBob, b.sellUsdcBob, policy.maxDeviationBps)) this.integrityFailure("divergence");
      }
    }
    const previous = this.previous;
    if (previous && this.valid(previous) && (
      exceedsBps(selected.buyUsdcBob, previous.buyUsdcBob, policy.maxChangeBps, previous.buyUsdcBob)
      || exceedsBps(selected.sellUsdcBob, previous.sellUsdcBob, policy.maxChangeBps, previous.sellUsdcBob)
    )) this.integrityFailure("change");

    const snapshot: FxSnapshot = {
      buyUsdcBob: selected.buyUsdcBob, sellUsdcBob: selected.sellUsdcBob, observedAt: selected.observedAt,
      source: selected.source, basis: selected.basis,
    };
    this.previous = snapshot;
    this.cache = {
      snapshot, fetchedAt: this.now(), degraded: candidates.some((s) => !s || !observations.includes(s)),
      integrity: { policyRevision: policy.revision, observations },
    };
    return this.result(false, false);
  }
  private async refresh(): Promise<FxRates> {
    for (const [index, provider] of this.d.providers.entries()) {
      if ((this.cooldown.get(provider.id) ?? 0) > this.now()) continue;
      try {
        const snapshot = await provider.fetch();
        if (!this.valid(snapshot)) throw new Error("invalid or stale snapshot");
        this.cache = { snapshot, fetchedAt: this.now(), degraded: index > 0 };
        this.cooldown.delete(provider.id);
        return this.result(false, index > 0);
      } catch {
        // Errors can contain provider credentials/URLs: never expose their raw text.
        this.cooldown.set(provider.id, this.now() + this.d.cooldownMs);
      }
    }
    if (this.cache && this.valid(this.cache.snapshot) && this.now() < Date.parse(this.result(true, true).expiresAt)) return this.result(true, true);
    throw new DomainError("SERVICE_UNAVAILABLE", "no fresh exchange-rate provider available");
  }
  async quote(amount: string, from: "BOB" | "USDC", to: "BOB" | "USDC"): Promise<FxQuote> {
    if (from === to) throw new DomainError("INVALID_INPUT", "currencies must differ");
    const decimals = from === "BOB" ? 2 : 6;
    const pattern = new RegExp(`^\\d{1,9}(\\.\\d{1,${decimals}})?$`);
    if (!pattern.test(amount)) throw new DomainError("INVALID_INPUT", "invalid decimal amount");
    const [whole, fraction = ""] = amount.split(".");
    const input = BigInt(whole) * 10n ** BigInt(decimals) + BigInt(fraction.padEnd(decimals, "0"));
    if (input <= 0n) throw new DomainError("INVALID_INPUT", "amount must be positive");
    const rates = await this.rates();
    const rate = scaledRate(from === "BOB" ? rates.buyUsdcBob : rates.sellUsdcBob);
    // Both directions round output down. One cent = 10,000 USDC atoms / BOB-per-USDC.
    const output = from === "BOB" ? input * 10_000n * RATE_SCALE / rate : input * rate / (10_000n * RATE_SCALE);
    if (output === 0n) throw new DomainError("INVALID_INPUT", "amount below output precision");
    const precision = to === "BOB" ? 2 : 6;
    const scale = 10n ** BigInt(precision);
    return {
      id: `fxq_${randomUUID()}`, from, to, inputAmount: amount,
      outputAmount: `${output / scale}.${(output % scale).toString().padStart(precision, "0")}`,
      outputAmountAtomic: output.toString(), rateBobPerUsdc: rateString(rate), rates, indicative: true,
    };
  }
}
