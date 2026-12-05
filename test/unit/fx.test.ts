import { test } from "node:test";
import assert from "node:assert/strict";
import { FxService, type FxSnapshot } from "../../src/modules/fx/service.ts";
import { BoliviaP2pProvider, NormalizedHttpFxProvider } from "../../src/modules/fx/providers.ts";
import { createAppContext } from "../../src/app-context.ts";
import { buildServer } from "../../src/apps/api/server.ts";
import { loadEnv } from "../../src/config/env.ts";

const T = Date.parse("2026-11-18T22:00:00Z");
const snapshot = (over: Partial<FxSnapshot> = {}): FxSnapshot => ({ buyUsdcBob: "12.00000000", sellUsdcBob: "11.50000000", observedAt: new Date(T).toISOString(), source: "test", basis: "USDC/BOB", ...over });
const options = { cacheMs: 30_000, maxAgeMs: 600_000, cooldownMs: 30_000, quoteTtlMs: 60_000 };
const integrity = { revision: "synthetic-v1", minRate: "10", maxRate: "14", maxSpreadBps: 500, maxDeviationBps: 100, maxChangeBps: 150 };

test("strict FX keeps exact quote evidence and expiry from the oldest corroborating observation", async () => {
  const backupTime = new Date(T - options.maxAgeMs + 5_000).toISOString();
  const backup = snapshot({ source: "corroborator", buyUsdcBob: "12.12", sellUsdcBob: "11.60", observedAt: backupTime });
  const service = new FxService({ ...options, integrity, now: () => T, providers: [
    { id: "primary", origins: ["bolivia-p2p", "binance"], fetch: async () => snapshot() },
    { id: "corroborator", origins: ["independent-market"], fetch: async () => backup },
  ] });
  const quote = await service.quote("120", "BOB", "USDC");
  const recorded = JSON.parse(JSON.stringify(quote));
  assert.equal(recorded.rateBobPerUsdc, "12.00000000");
  assert.equal(recorded.outputAmountAtomic, "10000000");
  assert.equal(recorded.rates.expiresAt, new Date(T + 5_000).toISOString());
  assert.deepEqual(recorded.rates.integrity, { policyRevision: integrity.revision, observations: [
    { ...snapshot({ source: "primary" }), origins: ["bolivia-p2p", "binance"] },
    { ...backup, origins: ["independent-market"] },
  ] });
  quote.rates.integrity!.observations.length = 0;
  assert.equal((await service.rates()).integrity!.observations.length, 2);
});

test("strict FX refuses shared upstreams and fresh outliers without falling back to the prior cache", async () => {
  let now = T;
  let second = snapshot();
  let primary = snapshot();
  const reasons: string[] = [];
  const providers = [
    { id: "primary", origins: ["bolivia-p2p", "binance"], fetch: async () => primary },
    { id: "other", origins: ["independent-market"], fetch: async () => second },
  ];
  const shared = new FxService({ ...options, integrity, now: () => now, onIntegrityFailure: (r) => reasons.push(r), providers: [
    providers[0]!, { ...providers[1]!, origins: ["bolivia-p2p", "spot-mirror"] },
  ] });
  await assert.rejects(shared.rates(), /SERVICE_UNAVAILABLE/);
  const service = new FxService({ ...options, integrity, now: () => now, onIntegrityFailure: (r) => reasons.push(r), providers });
  await service.rates();
  for (const [reason, candidate] of [
    ["bounds", snapshot({ buyUsdcBob: "100" })],
    ["spread", snapshot({ sellUsdcBob: "10" })],
    ["divergence", snapshot({ buyUsdcBob: "12.12000001", sellUsdcBob: "11.6" })],
    ["change", snapshot({ buyUsdcBob: "12.20", sellUsdcBob: "11.65" })],
    ["uncorroborated", snapshot({ observedAt: new Date(T - options.maxAgeMs).toISOString() })],
  ] as const) {
    now += 31_000;
    if (reason === "change") primary = candidate;
    second = candidate;
    await assert.rejects(service.rates(), /SERVICE_UNAVAILABLE/);
    await assert.rejects(service.rates(), /SERVICE_UNAVAILABLE/);
    assert.equal(reasons.at(-1), reason);
    primary = snapshot();
  }
  assert.deepEqual(reasons, ["uncorroborated", "bounds", "spread", "divergence", "change", "uncorroborated"]);
  now += 31_000;
  second = snapshot();
  assert.equal((await service.rates()).source, "primary");
});

test("FX fallback, shared inflight request and cooldown avoid retry storms", async () => {
  let failed = 0, passed = 0; let now = T;
  const service = new FxService({ ...options, now: () => now, providers: [
    { id: "down", fetch: () => { failed++; return Promise.reject(new Error("secret")); } },
    { id: "backup", fetch: () => { passed++; return Promise.resolve(snapshot({ source: "backup" })); } },
  ] });
  const results = await Promise.all(Array.from({ length: 20 }, () => service.rates()));
  assert.equal(failed, 1); assert.equal(passed, 1);
  assert.ok(results.every((r) => r.degraded && r.source === "backup"));
  assert.equal((await service.rates()).cached, true);
  assert.equal((await service.rates()).degraded, true);
  now += 31_000; await service.rates(); assert.equal(failed, 2);
});

test("FX rejects stale/future/invalid providers and never returns an expired cached rate", async () => {
  let now = T;
  let response = snapshot();
  const service = new FxService({ ...options, now: () => now, providers: [{ id: "p", fetch: () => Promise.resolve(response) }] });
  await service.rates();
  now += 31_000; response = snapshot({ observedAt: "invalid" });
  assert.equal((await service.rates()).degraded, true);
  now += 600_000; await assert.rejects(service.rates(), /SERVICE_UNAVAILABLE/);
  for (const bad of [snapshot({ buyUsdcBob: "0" }), snapshot({ sellUsdcBob: "NaN" }), snapshot({ observedAt: new Date(T + 60_000).toISOString() })]) {
    const s = new FxService({ ...options, now: () => T, providers: [{ id: "p", fetch: () => Promise.resolve(bad) }] });
    await assert.rejects(s.rates(), /SERVICE_UNAVAILABLE/);
  }
});

test("FX quotes use directional rates and round outputs down with integer precision", async () => {
  const s = new FxService({ ...options, now: () => T, providers: [{ id: "p", fetch: () => Promise.resolve(snapshot()) }] });
  assert.equal((await s.quote("120", "BOB", "USDC")).outputAmount, "10.000000");
  assert.equal((await s.quote("10.000001", "USDC", "BOB")).outputAmount, "115.00");
  assert.equal((await s.quote("1", "BOB", "USDC")).outputAmountAtomic, "83333");
  for (const value of ["0", "-1", "1e3", "NaN", "1.001", "10000000000"]) await assert.rejects(s.quote(value, "BOB", "USDC"), /INVALID_INPUT/);
  await assert.rejects(s.quote("1", "USDC", "USDC"), /INVALID_INPUT/);
});

test("Bolivia adapter validates actual payload, selects merchant side and dynamically crosses USDC/USDT", async () => {
  const calls: Array<{url: string; key: string | null}> = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    calls.push({ url: String(url), key: new Headers(init?.headers).get("X-API-Key") });
    assert.equal(init?.redirect, "error");
    if (String(url).includes("spot-one")) return new Response("", { status: 503 });
    return Response.json(String(url).includes("latest")
      ? { timestamp: new Date(T).toISOString(), stale: false, status: "OK", buyMarket: { tradeType: "BUY", fiat: "BOB", asset: "USDT", referencePrice: 12, validCount: 10 }, sellMarket: { tradeType: "SELL", fiat: "BOB", asset: "USDT", referencePrice: 11.9, validCount: 10 } }
      : { symbol: "USDCUSDT", price: "1.00200000" });
  };
  const p = new BoliviaP2pProvider({ baseUrl: "https://provider.test/base/", apiKey: "private-test-key", spotUrls: ["https://spot-one.test", "https://spot-two.test"], timeoutMs: 100, fetchImpl });
  const s = await p.fetch();
  assert.equal(s.buyUsdcBob, "11.92380000"); assert.equal(s.sellUsdcBob, "12.02400000");
  assert.deepEqual(calls.map((c) => c.key), ["private-test-key", null, null]);
  assert.equal(calls[0].url, "https://provider.test/base/api/v1/rates/latest");
});

test("provider timeout, 429, stale and malformed payloads fail over without exposing errors", async () => {
  for (const fetchImpl of [
    (async () => { throw new Error("contains-private-key"); }) as typeof fetch,
    (async () => new Response("secret", { status: 429 })) as typeof fetch,
    (async () => Response.json({ stale: true })) as typeof fetch,
    (async () => new Response("not-json")) as typeof fetch,
  ]) {
    const p = new BoliviaP2pProvider({ baseUrl: "https://p.test", apiKey: "test", spotUrls: [], timeoutMs: 100, fetchImpl });
    const s = new FxService({ ...options, now: () => T, providers: [p] });
    await assert.rejects(s.rates(), (e: Error) => !String(e).includes("private-key") && /SERVICE_UNAVAILABLE/.test(String(e)));
  }
  const oversized = new NormalizedHttpFxProvider("large", { url: "https://p.test", apiKey: "", timeoutMs: 100, fetchImpl: async () => new Response("x".repeat(262145)) });
  await assert.rejects(oversized.fetch(), /too large/);
});

test("FX HTTP routes enforce auth, payments scope, input and environment without financial side effects", async () => {
  for (const environment of ["mainnet", "testnet"] as const) {
    const ctx = createAppContext("fx-test", loadEnv({ DATABASE_PATH: ":memory:", TILCAI_API_KEYS: "operator-test", LOG_LEVEL: "fatal" }));
    // Isolate the route's environment contract; no Mainnet credentials or RPC required by this test.
    ctx.env.TILCAI_ENV = environment;
    ctx.fx = new FxService({ ...options, now: () => T, providers: [{ id: "p", fetch: () => Promise.resolve(snapshot()) }] });
    const app = buildServer(ctx);
    try {
      assert.equal((await app.inject({ url: "/v1/fx/rates", remoteAddress: "203.0.113.1" })).statusCode, 401);
      const tenant = await ctx.tenants.createTenant({ name: "partner", quota: { accountsPerDay: 1, sponsoredOpsPerDay: 1 } });
      const key = await ctx.tenants.issueKey(tenant.id, { label: "rates", scopes: ["payments"] });
      const headers = { authorization: `Bearer ${key.key}` };
      const r = await app.inject({ url: "/v1/fx/rates", headers });
      assert.equal(r.statusCode, 200); assert.equal(r.json().environment, environment);
      assert.equal(r.headers["cache-control"], "no-store");
      const q = await app.inject({ method: "POST", url: "/v1/fx/quotes", headers, payload: { amount: "120", from: "BOB", to: "USDC" } });
      assert.equal(q.statusCode, 200); assert.equal(q.json().quote.outputAmount, "10.000000");
      assert.equal((await app.inject({ method: "POST", url: "/v1/fx/quotes", headers, payload: { amount: "0", from: "BOB", to: "USDC" } })).statusCode, 400);
      ctx.fx = new FxService({ ...options, providers: [] });
      // Registered instance remains the original; service unavailable is tested in a separate server.
    } finally { await app.close(); ctx.resources.stop(); ctx.db.close(); }
  }
});

test("FX config rejects HTTP/URL credentials and malformed fallback JSON", () => {
  for (const e of [{ FX_BOLIVIA_P2P_URL: "http://plain.test" }, { FX_BOLIVIA_P2P_URL: "https://user:secret@p.test" }, { FX_FALLBACKS: "not-json" }]) assert.throws(() => loadEnv(e));
});

test("strict FX policy requires explicit bands, metadata and revision and is off by default", () => {
  assert.equal(loadEnv({}).FX_INTEGRITY_POLICY, undefined);
  const policy = { FX_INTEGRITY_POLICY: JSON.stringify(integrity) };
  assert.throws(() => loadEnv(policy), /FX_FALLBACKS/);
  const fallback = { id: "backup", url: "https://example.test/feed", upstreams: ["market-two"] };
  const withPrimary = { ...policy, FX_BOLIVIA_P2P_API_KEY: "synthetic", FX_FALLBACKS: JSON.stringify([fallback]) };
  assert.deepEqual(loadEnv(withPrimary).FX_INTEGRITY_POLICY, integrity);
  for (const invalid of [{ ...integrity, minRate: "invalid" }, { ...integrity, maxRate: "1" }, { ...integrity, maxDeviationBps: 0.5 }]) {
    assert.throws(() => loadEnv({ FX_INTEGRITY_POLICY: JSON.stringify(invalid), FX_FALLBACKS: JSON.stringify([fallback]) }), /FX_INTEGRITY_POLICY/);
  }
  const http = new NormalizedHttpFxProvider("backup", { ...fallback, url: "https://EXAMPLE.test./foo", apiKey: "", timeoutMs: 100 });
  assert.deepEqual(http.origins, ["market-two", "host:example.test"]);
});

test("strict FX refuses to start with sources that cannot corroborate its first configured provider", () => {
  const policy = { FX_INTEGRITY_POLICY: JSON.stringify(integrity) };
  const first = { id: "primary", url: "https://primary.test/latest", upstreams: ["market-one"] };
  const second = { id: "corroborator", url: "https://corroborator.test/latest", upstreams: ["market-two"] };
  for (const providers of [
    [first],
    [first, { ...second, url: "https://PRIMARY.test./same-origin" }],
    [first, { ...second, upstreams: first.upstreams }],
    [first, { ...second, upstreams: undefined }],
  ]) {
    assert.throws(() => loadEnv({ ...policy, FX_FALLBACKS: JSON.stringify(providers) }), /FX_FALLBACKS/);
  }
  assert.throws(() => loadEnv({ ...policy, FX_BOLIVIA_P2P_API_KEY: "synthetic",
    FX_FALLBACKS: JSON.stringify([{ ...second, upstreams: ["binance"] }]) }), /FX_FALLBACKS/);
  assert.deepEqual(loadEnv({ ...policy, FX_FALLBACKS: JSON.stringify([first, second]) }).FX_INTEGRITY_POLICY, integrity);
});
