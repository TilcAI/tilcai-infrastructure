import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { CollectionError, ProviderError, type ProviderId, type ProviderPayment, type QrProvider } from "../../src/modules/qrcollect/domain.ts";
import { AtcProvider, deriveWebhookSecret } from "../../src/modules/qrcollect/providers/atc.ts";
import { BANECO_LIMITS, BanecoProvider } from "../../src/modules/qrcollect/providers/baneco.ts";
import { MockProvider } from "../../src/modules/qrcollect/providers/mock.ts";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate, openDatabase } from "../../src/db/sqlite.ts";
import { collectionJson, registerQrCollectRoutes } from "../../src/modules/qrcollect/routes.ts";
import { SqliteCollectionRepository } from "../../src/modules/qrcollect/repository.ts";
import { QrCollectionService } from "../../src/modules/qrcollect/service.ts";
import { silentLogger } from "../../src/shared/log.ts";
import { eventsOf, qrHarness } from "../support/monitor-fakes.ts";
import { LEGACY_TENANT_ID } from "../../src/modules/tenants/ports.ts";

type Handler = (req: { url: string; method: string; headers: Record<string, string>; body: any }) => { status?: number; body: unknown } | Error;

/** A fetch that answers by route: `METHOD path-suffix` → handler. Records every call. */
function router(routes: Record<string, Handler>) {
  const calls: Array<{ key: string; url: string; headers: Record<string, string>; body: any }> = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const u = String(url);
    const key = Object.keys(routes).find((k) => {
      const [m, suffix] = k.split(" ") as [string, string];
      return m === method && u.includes(suffix);
    });
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    const body = init?.body ? (() => { try { return JSON.parse(String(init.body)); } catch { return String(init.body); } })() : undefined;
    calls.push({ key: key ?? `${method} ${u}`, url: u, headers, body });
    if (!key) return new Response("not found", { status: 404 });
    const r = routes[key]!({ url: u, method, headers, body });
    if (r instanceof Error) throw r;
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { impl, calls };
}

const KEY = "40A318B299F245C2B697176723088629"; // the specification's example key
const BANECO = { baseUrl: "https://baneco.test/ApiGateway/", user: "u", password: "p", encryptionKey: KEY, paymentAccount: "1234567890", timeoutMs: 1000 };
const ATC = {
  baseUrl: "https://atc.test/sandbox/",
  clientId: "cid",
  clientSecret: "csecret",
  establishmentId: 7,
  establishmentName: "Comercio",
  webhookUrl: "https://pay.test/v1/qr/webhooks/atc",
  webhookHeader: "x-tilcai-webhook",
  webhookSecret: "s3cret",
  timeoutMs: 1000,
};
const jwt = (expInSeconds: number) => `h.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + expInSeconds })).toString("base64url")}.s`;
const REQ = { reference: "123456789", amountCents: 1250, currency: "BOB" as const, description: "Pago de prueba", expiresAt: new Date("2026-10-15T20:00:00Z"), singleUse: true, modifyAmount: false };

// ── Baneco ──────────────────────────────────────────────────────────────────

test("baneco AES matches the specification's vector and round-trips", () => {
  const p = new BanecoProvider(BANECO);
  // The bank's own example: text "1234", key 40A3…8629.
  assert.equal(p.decrypt("KJAzqjmwjxIOqVo5J3IH0/7fGmNdzuyszrlqexVSeos="), "1234");
  const a = p.encrypt("1234567890");
  assert.notEqual(a, p.encrypt("1234567890"), "random IV per message");
  assert.equal(p.decrypt(a), "1234567890");
});

test("baneco: logs in once, encrypts the password and the account, sends the documented body", async () => {
  const http = router({
    "POST api/authentication/authenticate": () => ({ body: { token: jwt(1800), responseCode: 0, message: "" } }),
    "POST api/qrsimple/generateQR": () => ({ body: { qrId: "21061401016000000003", qrImage: "iVBOR", responseCode: 0, message: "" } }),
  });
  const p = new BanecoProvider(BANECO, http.impl);
  const first = await p.generate({ ...REQ, description: "x".repeat(150) });
  await p.generate(REQ);
  assert.equal(http.calls.filter((c) => c.key === "POST api/authentication/authenticate").length, 1, "token reused");
  const login = http.calls[0]!.body;
  assert.equal(login.userName, "u");
  assert.notEqual(login.password, "p");
  assert.equal(p.decrypt(login.password), "p");
  const gen = http.calls[1]!;
  assert.match(gen.headers.authorization!, /^Bearer h\./);
  assert.equal(p.decrypt(gen.body.accountCredit), "1234567890");
  assert.deepEqual(
    { ...gen.body, accountCredit: "*" },
    { transactionId: "123456789", accountCredit: "*", currency: "BOB", amount: 12.5, description: "x".repeat(BANECO_LIMITS.description), dueDate: "2026-10-15", singleUse: true, modifyAmount: false },
  );
  assert.equal(first.providerRef, "21061401016000000003");
  // The bank only takes a date: the QR lives until the end of that Bolivian day.
  assert.equal(first.expiresAt?.toISOString(), "2026-10-16T03:59:59.000Z");
});

test("baneco: field limits are checked before calling the bank", async () => {
  const http = router({});
  const longAccount = new BanecoProvider({ ...BANECO, paymentAccount: "12345678901" }, http.impl);
  await assert.rejects(longAccount.generate(REQ), (e: unknown) => e instanceof ProviderError && e.kind === "rejected" && /10 characters/.test(e.message));
  const p = new BanecoProvider(BANECO, http.impl);
  await assert.rejects(p.generate({ ...REQ, reference: "9".repeat(31) }), /transactionId exceeds 30/);
  assert.equal(http.calls.length, 0);
});

test("baneco: generation 401 is uncertain and not retried; responseCode ≠ 0, 5xx and bad logins are typed", async () => {
  let logins = 0;
  let generates = 0;
  const http = router({
    "POST api/authentication/authenticate": () => ({ body: { token: jwt(1800), responseCode: 0 } }),
    "POST api/qrsimple/generateQR": () => {
      generates++;
      if (generates === 1) return { status: 401, body: {} };
      if (generates === 2) return { body: { responseCode: 12, message: "Cuenta no habilitada" } };
      return { status: 503, body: {} };
    },
  });
  const original = http.impl;
  const counting = (async (u: any, i: any) => {
    if (String(u).includes("authenticate")) logins++;
    return original(u, i);
  }) as typeof fetch;
  const p = new BanecoProvider(BANECO, counting);
  await assert.rejects(p.generate(REQ), (e: unknown) => e instanceof ProviderError && e.kind === "auth" && e.issuanceEffect === "unknown");
  assert.equal(generates, 1, "the POST is not retried internally");
  assert.equal(logins, 1);
  await assert.rejects(p.generate(REQ), (e: unknown) => e instanceof ProviderError && e.kind === "rejected" && e.issuanceEffect === "unknown" && /12: Cuenta no habilitada/.test(e.message));
  assert.equal(logins, 2, "a distinct request can refresh the cleared token");
  await assert.rejects(p.generate(REQ), (e: unknown) => e instanceof ProviderError && e.kind === "http" && e.httpStatus === 503);

  const bad = new BanecoProvider(BANECO, router({ "POST api/authentication/authenticate": () => ({ status: 401, body: { responseCode: 1, message: "Credenciales de autenticacion no validas." } }) }).impl);
  await assert.rejects(bad.generate(REQ), (e: unknown) => e instanceof ProviderError && e.kind === "auth");
  const down = new BanecoProvider(BANECO, router({ "POST api/authentication/authenticate": () => new Error("ECONNREFUSED") }).impl);
  await assert.rejects(down.generate(REQ), (e: unknown) => e instanceof ProviderError && e.kind === "network");
});

test("baneco: status codes 0/1/9, the payment of a paid QR, and cancel", async () => {
  const http = router({
    "POST api/authentication/authenticate": () => ({ body: { token: jwt(1800), responseCode: 0 } }),
    "GET statusQR/pending": () => ({ body: { statusQrCode: 0, responseCode: 0 } }),
    "GET statusQR/paid": () => ({
      body: { statusQrCode: 1, payment: [{ qrId: "paid", transactionId: "T1", paymentDate: "2021-06-14T00:00:00", paymentTime: "17:06:29", amount: 1.2, senderBankCode: "1016", senderName: "PEDRO PEREZ", senderAccount: "******1913" }], responseCode: 0 },
    }),
    "GET statusQR/void": () => ({ body: { statusQrCode: 9, responseCode: 0 } }),
    "DELETE api/qrsimple/cancelQR": () => ({ body: { responseCode: 0, message: "" } }),
  });
  const p = new BanecoProvider(BANECO, http.impl);
  assert.equal((await p.status("pending")).state, "PENDING");
  assert.equal((await p.status("void")).state, "CANCELLED");
  const paid = await p.status("paid");
  assert.equal(paid.state, "PAID");
  assert.deepEqual(paid.payments, [{ amountCents: 120, paidAt: "2021-06-14T17:06:29", payerName: "PEDRO PEREZ", payerBank: "1016", payerAccount: "******1913", bankReference: "T1" }]);
  await p.cancel("pending");
  assert.deepEqual(http.calls.at(-1)!.body, { qrId: "pending" });
});

// ── ATC ─────────────────────────────────────────────────────────────────────

test("atc: OAuth client credentials, headers, body and the simple/mld paths", async () => {
  const http = router({
    "POST oauth-client-credentials/access-token": () => ({ status: 201, body: { access_token: "tok", token_type: "Bearer", expires_in: 3600 } }),
    "POST qr/simple/v2/generate": () => ({ body: { success: true, data: { numeroReferencia: "11198511", estado: "PENDIENTE", fechaExpiracion: "2026-10-15T16:10:52", qr: "iVBOR" } } }),
    "POST qr/mld/v2/generate": () => ({ body: { success: true, data: { numeroReferencia: "11198512", estado: "PENDIENTE", qr: "iVBOR" } } }),
  });
  const simple = new AtcProvider("simple", ATC, http.impl, () => Date.parse("2026-10-15T19:00:00Z"));
  const mld = new AtcProvider("mld", ATC, http.impl, () => Date.parse("2026-10-15T19:00:00Z"));
  assert.deepEqual([simple.id, mld.id], ["atc-simple", "atc-mld"]);
  const q = await simple.generate(REQ);
  await mld.generate(REQ);
  const token = http.calls[0]!;
  assert.equal(token.headers.authorization, `Basic ${Buffer.from("cid:csecret").toString("base64")}`);
  assert.match(token.url, /\?grant_type=client_credentials$/);
  const gen = http.calls[1]!;
  assert.equal(gen.headers.access_token, "tok");
  assert.equal(gen.headers.client_id, "cid");
  assert.deepEqual(gen.body, {
    glosa: "Pago de prueba",
    moneda: "BOB",
    monto: 12.5,
    numeroReferencia: "123456789",
    vigencia: 3600,
    idEstablecimiento: 7,
    nombreEstablecimiento: "Comercio",
    webhook: { url: "https://pay.test/v1/qr/webhooks/atc", key: "x-tilcai-webhook", value: "s3cret" },
  });
  assert.equal(q.providerRef, "11198511");
  // "2026-10-15T16:10:52" is Bolivia time.
  assert.equal(q.expiresAt?.toISOString(), "2026-10-15T20:10:52.000Z");
  assert.equal(http.calls.filter((c) => c.key.includes("access-token")).length, 1, "QR Simple and QR MLD share one token");
});

test("atc: verify states, payment data, and error bodies", async () => {
  const http = router({
    "POST oauth-client-credentials": () => ({ body: { access_token: "tok", expires_in: 3600 } }),
    "GET verify/1": () => ({ body: { success: true, data: { estado: "PENDIENTE", importe: 0.1 } } }),
    "GET verify/2": () => ({
      body: {
        success: true,
        data: { estado: "PAGADO", importe: 12.5, clienteOrigen: { nombreCliente: "ANA", numeroCuenta: "***55", ciNitCliente: "1" }, bancoOrigen: { nombreBanco: "BNB", fechaTransaccion: "2026-10-15T15:00:00", numeroOrdenAch: "ACH9", codigoBanco: "1017" } },
      },
    }),
    "GET verify/3": () => ({ body: { success: true, data: { estado: "EXPIRADO" } } }),
    "GET verify/9": () => ({ status: 404, body: { success: false, message: "Error al consultar estado de QR", errors: [{ field: "numeroReferencia", message: "no existe", code: "TRANSACCION_NO_ENCONTRADA" }] } }),
    "POST qr/simple/v2/generate": () => ({ status: 500, body: { success: false, message: "Error al generar QR", errors: [{ field: "general", message: 'For input string: "1792094140434"', code: "QR_GENERATION_ERROR" }] } }),
  });
  const p = new AtcProvider("simple", ATC, http.impl);
  assert.equal((await p.status("1")).state, "PENDING");
  assert.equal((await p.status("3")).state, "EXPIRED");
  assert.deepEqual((await p.status("2")).payments, [{ amountCents: 1250, paidAt: "2026-10-15T15:00:00", payerName: "ANA", payerBank: "BNB", payerAccount: "***55", bankReference: "ACH9" }]);
  assert.deepEqual((await p.status("1")).payments, [], "the importe of a pending QR is the amount asked for, not a payment");
  await assert.rejects(p.status("9"), (e: unknown) => e instanceof ProviderError && e.kind === "rejected" && /TRANSACCION_NO_ENCONTRADA/.test(e.message));
  await assert.rejects(p.generate(REQ), (e: unknown) => e instanceof ProviderError && e.kind === "http" && e.httpStatus === 500 && /QR_GENERATION_ERROR|Error al generar/.test(e.message));
  assert.equal((p as QrProvider).cancel, undefined, "ATC documents no cancel");
  assert.equal(AtcProvider.webhookReference({ numeroReferencia: 11198511 }), "11198511");
  assert.match(deriveWebhookSecret("x"), /^[0-9a-f]{48}$/);
});

// ── Gateway: fallback ───────────────────────────────────────────────────────

/** A scriptable provider. */
function fake(id: ProviderId, o: { configured?: boolean; failIssue?: string[] | "always"; states?: Array<string> } = {}) {
  const calls = { generate: 0, status: 0, cancel: 0 };
  const p: QrProvider & { calls: typeof calls; failing: boolean; state: "PENDING" | "PAID" | "CANCELLED" | "EXPIRED" | "ERROR"; down: boolean; payments: ProviderPayment[] | null } = {
    id,
    label: id,
    calls,
    failing: o.failIssue === "always",
    state: "PENDING",
    down: false,
    /** What the bank lists; null = the default single payment of Bs 12.50 once the state is PAID. */
    payments: null,
    configured: () => o.configured ?? true,
    async generate() {
      calls.generate++;
      // This fake models a pre-generation authentication failure, known not to issue.
      if (p.failing) throw new ProviderError(id, "http", `${id} auth endpoint is down`, 503, "not-issued");
      return { providerRef: `${id}-${calls.generate}`, imageBase64: "iVBOR", expiresAt: null };
    },
    async status() {
      calls.status++;
      if (p.down) throw new ProviderError(id, "network", "ECONNRESET");
      const dflt = p.state === "PAID" ? [{ amountCents: 1250, paidAt: "2026-10-15T15:00:00", payerName: "ANA", payerBank: "BNB", payerAccount: null, bankReference: "ACH1" }] : [];
      return { state: p.state, message: null, payments: p.payments ?? dflt };
    },
  };
  return p;
}

function gateway(providers: QrProvider[], mode: "live" | "mock" = "live") {
  const h = qrHarness();
  const service = new QrCollectionService({
    repo: new SqliteCollectionRepository(h.db),
    providers,
    mode,
    clock: h.clock,
    log: silentLogger,
    events: h.monitor,
    options: { breakerThreshold: 2, breakerCooldownMs: 60_000, pollIntervalMs: 5_000 },
  });
  return { ...h, service };
}
const ask = (service: QrCollectionService, over: Record<string, unknown> = {}) => service.create({ tenantId: LEGACY_TENANT_ID, amount: "12.50", description: "Pedido 1", ...over });

test("fallback: the principal issues when it works; the others are not asked", async () => {
  const [a, b, c] = [fake("baneco"), fake("atc-simple"), fake("atc-mld")];
  const g = gateway([a, b, c]);
  const q = await ask(g.service);
  assert.equal(q.provider, "baneco");
  assert.deepEqual([a.calls.generate, b.calls.generate, c.calls.generate], [1, 0, 0]);
  assert.deepEqual(q.attempts.map((x) => [x.provider, x.ok]), [["baneco", true]]);
  assert.equal(eventsOf(g.monitor.list({}), "qr.collection_created")[0]!.severity, "info");
});

test("fallback: it continues down the list until one provider issues, and records every attempt", async () => {
  const [a, b, c] = [fake("baneco", { failIssue: "always" }), fake("atc-simple", { failIssue: "always" }), fake("atc-mld")];
  const g = gateway([a, b, c]);
  const q = await ask(g.service);
  assert.equal(q.provider, "atc-mld");
  assert.deepEqual(q.attempts.map((x) => [x.provider, x.ok, x.kind ?? null]), [["baneco", false, "http"], ["atc-simple", false, "http"], ["atc-mld", true, null]]);
  const created = eventsOf(g.monitor.list({}), "qr.collection_created")[0]!;
  assert.equal(created.severity, "warning");
  assert.match(created.summary, /tras un fallo sin emisión/);
});

test("fallback: unconfigured providers are skipped; with none left the error carries the attempts", async () => {
  const g = gateway([fake("baneco", { configured: false }), fake("atc-simple", { failIssue: "always" })]);
  await assert.rejects(ask(g.service), (e: unknown) => {
    assert.ok(e instanceof CollectionError);
    assert.equal(e.code, "ALL_PROVIDERS_FAILED");
    assert.deepEqual(e.attempts.map((x) => [x.provider, x.skipped ?? x.kind]), [["baneco", "not-configured"], ["atc-simple", "http"]]);
    return true;
  });
  assert.deepEqual(eventsOf(g.monitor.list({}), "qr.provider_failed").map((e) => e.severity), ["error"]);
});

test("fallback: a provider that fails repeatedly cools down and is tried last; success clears it", async () => {
  const [a, b] = [fake("baneco", { failIssue: "always" }), fake("atc-simple")];
  const g = gateway([a, b]);
  await ask(g.service); // baneco fails (1)
  await ask(g.service); // baneco fails (2) → cooling down
  assert.equal(a.calls.generate, 2);
  assert.equal(g.service.providers()[0]!.coolingDown, true);
  const q = await ask(g.service); // atc first now; baneco not asked at all because atc succeeds
  assert.equal(q.provider, "atc-simple");
  assert.deepEqual(q.attempts.map((x) => x.provider), ["atc-simple"]);
  assert.equal(a.calls.generate, 2);
  // After the cooldown the principal is asked first again, and one success clears its record.
  g.clock.advance(61_000);
  a.failing = false;
  assert.equal((await ask(g.service)).provider, "baneco");
  assert.equal(g.service.providers()[0]!.failures, 0);
  // If every provider is cooling down they are all still tried (an outage must not become a blackout).
  a.failing = true;
  b.failing = true;
  for (let i = 0; i < 2; i++) await assert.rejects(ask(g.service));
  assert.ok(g.service.providers().every((p) => p.coolingDown));
  b.failing = false;
  assert.equal((await ask(g.service)).provider, "atc-simple");
});

test("create validates input and is idempotent per reference", async () => {
  const a = fake("baneco");
  const g = gateway([a]);
  for (const bad of [{ amount: "0" }, { amount: "1.234" }, { amount: "abc" }, { description: "" }, { description: "x".repeat(121) }, { expiresInSeconds: 5 }]) {
    await assert.rejects(ask(g.service, bad), (e: unknown) => e instanceof CollectionError && e.code === "INVALID_INPUT", JSON.stringify(bad));
  }
  assert.equal(a.calls.generate, 0);
  const one = await ask(g.service, { reference: "ORDER-1" });
  const two = await ask(g.service, { reference: "ORDER-1" });
  assert.equal(two.id, one.id);
  assert.equal(a.calls.generate, 1);
  await assert.rejects(g.service.get("other-tenant", one.id), (e: unknown) => e instanceof CollectionError && e.code === "NOT_FOUND");
  await assert.rejects(ask(g.service, { provider: "atc-mld" }), (e: unknown) => e instanceof CollectionError && e.code === "NO_PROVIDER");
});

test("status goes to the issuing provider, marks PAID once, and survives a provider outage", async () => {
  const [a, b] = [fake("baneco", { failIssue: "always" }), fake("atc-simple")];
  const g = gateway([a, b]);
  const q = await ask(g.service);
  assert.equal(q.provider, "atc-simple");

  b.down = true;
  assert.equal((await g.service.get(LEGACY_TENANT_ID, q.id)).status, "PENDING", "outage keeps the stored state");
  assert.equal(a.calls.status, 0, "never asks a provider that did not issue it");

  b.down = false;
  b.state = "PAID";
  const paid = await g.service.get(LEGACY_TENANT_ID, q.id);
  assert.equal(paid.status, "PAID");
  assert.equal(paid.paidAmountCents, 1250);
  assert.equal(paid.payerName, "ANA");
  const calls = b.calls.status;
  await g.service.get(LEGACY_TENANT_ID, q.id);
  assert.equal(b.calls.status, calls, "a final state is not asked again");
  assert.equal(eventsOf(g.monitor.list({}), "qr.collection_paid").length, 1);
});

test("worker: processDue asks pending QRs not seen within the poll interval, and expires stale ones", async () => {
  const a = fake("baneco");
  const g = gateway([a]);
  const q = await ask(g.service, { expiresInSeconds: 120 });
  assert.equal(await g.service.processDue(), 1);
  assert.equal(await g.service.processDue(), 0, "just checked");
  g.clock.advance(6_000);
  a.state = "PAID";
  assert.equal(await g.service.processDue(), 1);
  assert.equal(g.service.find(LEGACY_TENANT_ID, q.id).status, "PAID");

  const old = await ask(g.service, { expiresInSeconds: 60, reference: "late" });
  g.clock.advance(60_000 + 61_000 + 6_000);
  a.state = "PENDING";
  await g.service.processDue();
  assert.equal(g.service.find(LEGACY_TENANT_ID, old.id).status, "EXPIRED");
});

test("cancel: calls the provider that supports it and refuses the one that does not", async () => {
  const withCancel = fake("baneco");
  withCancel.cancel = async () => void withCancel.calls.cancel++;
  const noCancel = fake("atc-simple");
  const g = gateway([withCancel, noCancel]);
  const a = await ask(g.service, { provider: "baneco" });
  const b = await ask(g.service, { provider: "atc-simple" });
  assert.equal((await g.service.cancel(LEGACY_TENANT_ID, a.id)).status, "CANCELLED");
  assert.equal(withCancel.calls.cancel, 1);
  await assert.rejects(g.service.cancel(LEGACY_TENANT_ID, b.id), (e: unknown) => e instanceof CollectionError && e.code === "UNSUPPORTED");
  await assert.rejects(g.service.cancel(LEGACY_TENANT_ID, a.id), (e: unknown) => e instanceof CollectionError && e.code === "INVALID_INPUT");
});

// ── Mock replaces the real providers ────────────────────────────────────────

test("mock mode: the mock is the only provider; a simulated deposit shows as PAID", async () => {
  const h = qrHarness();
  const service = new QrCollectionService({
    repo: new SqliteCollectionRepository(h.db),
    providers: [new MockProvider(h.mock, { email: "caja@comercio.test", password: "clave-de-prueba" })],
    mode: "mock",
    clock: h.clock,
    log: silentLogger,
    events: h.monitor,
  });
  assert.equal(service.mode, "mock");
  const q = await service.create({ tenantId: LEGACY_TENANT_ID, amount: "34.50", description: "Pedido mock" });
  assert.equal(q.provider, "mock");
  assert.equal(q.status, "PENDING");
  assert.ok(Buffer.from(q.imageBase64, "base64").subarray(1, 4).toString() === "PNG");
  await h.mock.simulateDeposit({ qrId: q.providerRef, payerName: "ANA", payerBank: "BNB" });
  const paid = await service.get(LEGACY_TENANT_ID, q.id);
  assert.equal(paid.status, "PAID");
  assert.equal(paid.paidAmountCents, 3450);
  assert.equal(paid.payerName, "ANA");
});

// ── HTTP: webhooks ──────────────────────────────────────────────────────────

test("webhooks: wrong secret → 401; right secret refreshes the matching QR from the provider", async () => {
  const b = fake("atc-simple");
  const g = gateway([b]);
  const q = await ask(g.service);
  b.state = "PAID";

  const app = Fastify();
  registerQrCollectRoutes(app, {
    service: g.service,
    tenantOf: () => LEGACY_TENANT_ID,
    webhook: { header: "x-tilcai-webhook", secret: "s3cret" },
    mock: null,
    dev: true,
    send: (reply, status, body) => reply.code(status).send(body),
  });
  const bad = await app.inject({ method: "POST", url: "/v1/qr/webhooks/atc", headers: { "x-tilcai-webhook": "nope" }, payload: { numeroReferencia: q.providerRef } });
  assert.equal(bad.statusCode, 401);
  assert.equal(g.service.find(LEGACY_TENANT_ID, q.id).status, "PENDING");

  const ok = await app.inject({ method: "POST", url: "/v1/qr/webhooks/atc", headers: { "x-tilcai-webhook": "s3cret" }, payload: { numeroReferencia: q.providerRef, codigoRespuesta: "SUCCESS" } });
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(ok.json(), { received: true, matched: true });
  assert.equal(g.service.find(LEGACY_TENANT_ID, q.id).status, "PAID");

  const baneco = await app.inject({ method: "POST", url: "/v1/qr/webhooks/baneco?key=wrong", payload: { payment: { qrId: "x" } } });
  assert.equal(baneco.statusCode, 401);

  // The public contract: create answers 201 with the image and the attempts; the providers listing shows the order.
  const created = await app.inject({ method: "POST", url: "/v1/qr", payload: { amount: "5.00", description: "HTTP" } });
  assert.equal(created.statusCode, 201);
  const body = created.json();
  assert.equal(body.provider, "atc-simple");
  assert.equal(body.amount, "5.00");
  assert.ok(body.qr_image);
  assert.equal((await app.inject({ method: "POST", url: "/v1/qr", payload: { amount: "-1", description: "x" } })).statusCode, 400);
  const list = (await app.inject({ method: "GET", url: "/v1/qr/providers" })).json();
  assert.deepEqual(list.providers.map((p: any) => [p.id, p.role]), [["atc-simple", "principal"]]);
  await app.close();
});

test("forcing a provider (dev path and POST /v1/qr field): no fallback outside mainnet; refused in mainnet", async () => {
  const mount = (dev: boolean, providers: QrProvider[]) => {
    const g = gateway(providers);
    const app = Fastify();
    registerQrCollectRoutes(app, { service: g.service, tenantOf: () => LEGACY_TENANT_ID, webhook: { header: "x-tilcai-webhook", secret: "s" }, mock: null, dev, send: (reply, status, body) => reply.code(status).send(body) });
    return { app, g };
  };
  const down = fake("baneco", { failIssue: "always" });
  const up = fake("atc-simple");
  const { app } = mount(true, [down, up]);
  const payload = { amount: "1.00", description: "dev" };

  // The principal is down and the fallback is up, but the dev endpoint does not fall back.
  const forced = await app.inject({ method: "POST", url: "/v1/dev/qr/baneco", payload });
  assert.equal(forced.statusCode, 502);
  assert.equal(forced.json().error.code, "ALL_PROVIDERS_FAILED");
  assert.deepEqual(forced.json().attempts.map((a: any) => a.provider), ["baneco"]);
  assert.equal(up.calls.generate, 0);

  const ok = await app.inject({ method: "POST", url: "/v1/dev/qr/atc-simple", payload });
  assert.equal(ok.statusCode, 201);
  assert.equal(ok.json().provider, "atc-simple");
  assert.equal(ok.json().dev, true);
  assert.equal(down.calls.generate, 1, "only the failed forced attempt");

  assert.equal((await app.inject({ method: "POST", url: "/v1/dev/qr/nope", payload })).statusCode, 400);
  assert.equal((await app.inject({ method: "POST", url: "/v1/dev/qr/atc-mld", payload })).statusCode, 503, "not in this instance's list");
  // The same forcing as a field of POST /v1/qr: honoured outside mainnet, with no fallback.
  const field = await app.inject({ method: "POST", url: "/v1/qr", payload: { ...payload, provider: "baneco" } });
  assert.equal(field.statusCode, 502);
  assert.deepEqual(field.json().attempts.map((a: any) => a.provider), ["baneco"]);
  const fieldOk = await app.inject({ method: "POST", url: "/v1/qr", payload: { ...payload, provider: "atc-simple" } });
  assert.equal(fieldOk.statusCode, 201);
  assert.equal(fieldOk.json().provider, "atc-simple");
  // The dev path owns the provider: a body that names one too is refused.
  assert.equal((await app.inject({ method: "POST", url: "/v1/dev/qr/atc-simple", payload: { ...payload, provider: "baneco" } })).statusCode, 400);
  await app.close();

  // Mainnet: no dev path, and the field is refused instead of silently falling back.
  const prod = mount(false, [down, up]);
  assert.equal((await prod.app.inject({ method: "POST", url: "/v1/dev/qr/atc-simple", payload })).statusCode, 404);
  const refused = await prod.app.inject({ method: "POST", url: "/v1/qr", payload: { ...payload, provider: "atc-simple" } });
  assert.equal(refused.statusCode, 400);
  assert.match(refused.json().detail, /only available outside mainnet/);
  const normal = await prod.app.inject({ method: "POST", url: "/v1/qr", payload });
  assert.equal(normal.statusCode, 201, "without the field the fallback chain still works");
  assert.equal(normal.json().provider, "atc-simple");
  await prod.app.close();
});

// ── SEC-06: the bank's state is not an amount ───────────────────────────────

const bankPay = (ref: string | null, cents: number | null, over: Partial<ProviderPayment> = {}): ProviderPayment => ({
  amountCents: cents,
  paidAt: "2026-10-15T15:00:00",
  payerName: "ANA",
  payerBank: "BNB",
  payerAccount: null,
  bankReference: ref,
  ...over,
});
const counted = (g: ReturnType<typeof gateway>, id: string) => ({ ...(g.db.prepare("SELECT COALESCE(SUM(amount_cents), 0) AS total, count(*) AS n FROM qr_collection_payments WHERE collection_id = ?").get(id) as { total: number; n: number }) });
const paidEvents = (g: ReturnType<typeof gateway>) => eventsOf(g.monitor.list({}), "qr.collection_paid");
/** The one rule that matters to a caller: PAID only when the counted payments reach the amount. */
function assertSafe(c: { status: string; reconciliation: string; paidAmountCents: number | null; amountCents: number }) {
  if (c.status === "PAID") {
    assert.equal(c.reconciliation, "COVERED");
    assert.ok((c.paidAmountCents ?? 0) >= c.amountCents, "PAID without enough counted money");
  }
}

test("SEC-06: PAID without detail invents no amount or time, delivers nothing and ends as EXPIRED", async () => {
  const a = fake("baneco");
  const g = gateway([a]);
  const q = await ask(g.service);
  a.state = "PAID";
  a.payments = [];
  const c = await g.service.get(LEGACY_TENANT_ID, q.id);
  assertSafe(c);
  assert.equal(c.status, "PENDING");
  assert.equal(c.bankStatus, "PAID");
  assert.equal(c.reconciliation, "UNVERIFIED");
  assert.equal(c.paidAmountCents, null, "no amount made up from the one asked for");
  assert.equal(c.paidAt, null, "no time made up from the clock");
  assert.deepEqual(counted(g, q.id), { total: 0, n: 0 });
  assert.equal(paidEvents(g).length, 0);

  g.clock.advance(20 * 60_000);
  const late = await g.service.get(LEGACY_TENANT_ID, q.id);
  assertSafe(late);
  assert.equal(late.status, "EXPIRED");
  assert.equal(late.reconciliation, "UNVERIFIED", "what the bank said stays visible after it closes");
  assert.equal(paidEvents(g).length, 0);
  assert.equal(eventsOf(g.monitor.list({}), "qr.collection_closed").at(-1)?.severity, "warning");
});

test("SEC-06: a payment without a valid amount or bank reference is not counted", async () => {
  const a = fake("baneco");
  const g = gateway([a]);
  const q = await ask(g.service);
  a.state = "PAID";
  a.payments = [bankPay("A1", null), bankPay("A2", 0), bankPay(null, 1250)];
  const c = await g.service.get(LEGACY_TENANT_ID, q.id);
  assertSafe(c);
  assert.equal(c.status, "PENDING");
  assert.equal(c.reconciliation, "UNVERIFIED");
  assert.match(c.reconciliationNote ?? "", /no payment can be counted/);
  assert.deepEqual(counted(g, q.id), { total: 0, n: 0 });
  assert.equal(paidEvents(g).length, 0);
});

test("SEC-06: an amount below the QR is a partial payment: nothing is delivered and several payments add up exactly, across a restart", async () => {
  const a = fake("baneco");
  const g = gateway([a]);
  const q = await ask(g.service); // Bs 12.50
  a.state = "PAID"; // the bank closes the QR on the first payment, even if it is short
  a.payments = [bankPay("P1", 500)];
  const first = await g.service.get(LEGACY_TENANT_ID, q.id);
  assertSafe(first);
  assert.equal(first.status, "PENDING");
  assert.equal(first.reconciliation, "PARTIAL");
  assert.equal(first.paidAmountCents, 500);
  const json = collectionJson(first, { withImage: false });
  assert.deepEqual([json.status, json.payment, json.reconciliation.received, json.reconciliation.remaining], ["PENDING", null, "5.00", "7.50"]);

  await g.service.get(LEGACY_TENANT_ID, q.id); // the same payment reported again (a poll, a webhook)
  assert.deepEqual(counted(g, q.id), { total: 500, n: 1 });

  // A restarted process over the same database keeps counting from what is stored.
  const again = new QrCollectionService({ repo: new SqliteCollectionRepository(g.db), providers: [a], mode: "live", clock: g.clock, log: silentLogger, events: g.monitor });
  a.payments = [bankPay("P1", 500), bankPay("P2", 750)];
  const done = await again.get(LEGACY_TENANT_ID, q.id);
  assertSafe(done);
  assert.equal(done.status, "PAID");
  assert.equal(done.reconciliation, "COVERED");
  assert.equal(done.paidAmountCents, 1250, "exact sum, each payment once");
  assert.equal(paidEvents(g).length, 1);
});

test("SEC-06: a multi-use QR that the bank still calls pending is paid once its listed payments reach the amount", async () => {
  const a = fake("baneco");
  const g = gateway([a]);
  const q = await ask(g.service, { singleUse: false });
  a.payments = [bankPay("M1", 400), bankPay("M2", 400)];
  const some = await g.service.get(LEGACY_TENANT_ID, q.id);
  assert.deepEqual([some.status, some.reconciliation, some.paidAmountCents], ["PENDING", "PARTIAL", 800]);
  a.payments = [bankPay("M1", 400), bankPay("M2", 400), bankPay("M3", 450)];
  const full = await g.service.get(LEGACY_TENANT_ID, q.id);
  assertSafe(full);
  assert.deepEqual([full.status, full.bankStatus, full.reconciliation, full.paidAmountCents], ["PAID", "PENDING", "COVERED", 1250]);
});

test("SEC-06: a duplicated payment is counted once and a changed amount for a counted payment blocks delivery", async () => {
  const a = fake("baneco");
  const g = gateway([a]);
  const q = await ask(g.service);
  a.state = "PAID";
  a.payments = [bankPay("D1", 700), bankPay("D1", 700)]; // the same payment twice in one answer
  const dup = await g.service.get(LEGACY_TENANT_ID, q.id);
  assertSafe(dup);
  assert.deepEqual([dup.status, dup.reconciliation, dup.paidAmountCents], ["PENDING", "PARTIAL", 700]);
  assert.equal(counted(g, q.id).n, 1);

  a.payments = [bankPay("D1", 1300)]; // the bank now says that payment was bigger: do not trust either
  const clash = await g.service.get(LEGACY_TENANT_ID, q.id);
  assertSafe(clash);
  assert.deepEqual([clash.status, clash.reconciliation, clash.paidAmountCents], ["PENDING", "UNVERIFIED", 700]);
  assert.deepEqual(counted(g, q.id), { total: 700, n: 1 });
});

test("SEC-06: an overpayment still delivers, with the surplus and a warning; a closed bank state next to covering payments does not", async () => {
  const a = fake("baneco");
  const g = gateway([a]);
  const q = await ask(g.service);
  a.state = "PAID";
  a.payments = [bankPay("O1", 2000)];
  const over = await g.service.get(LEGACY_TENANT_ID, q.id);
  assertSafe(over);
  assert.equal(over.status, "PAID");
  const json = collectionJson(over, { withImage: false });
  assert.deepEqual([json.reconciliation.state, json.reconciliation.surplus, json.payment?.amount], ["COVERED", "7.50", "20.00"]);
  assert.equal(paidEvents(g)[0]?.severity, "warning");

  const b = fake("atc-simple");
  const h = gateway([b]);
  const r = await ask(h.service);
  b.state = "CANCELLED";
  b.payments = [bankPay("C1", 1250)];
  const odd = await h.service.get(LEGACY_TENANT_ID, r.id);
  assertSafe(odd);
  assert.deepEqual([odd.status, odd.reconciliation], ["CANCELLED", "UNVERIFIED"]);
});

test("SEC-06: providers read every payment, refuse amounts with extra decimals and never take a pending QR's importe as a payment", async () => {
  const http = router({
    "POST api/authentication/authenticate": () => ({ body: { token: jwt(1800), responseCode: 0 } }),
    "GET statusQR/multi": () => ({
      body: {
        statusQrCode: 0,
        responseCode: 0,
        payment: [
          { transactionId: "T1", amount: 5, paymentDate: "2026-10-15T00:00:00", paymentTime: "10:00:00" },
          { transactionId: "T2", amount: "7.5" },
          { transactionId: "T3", amount: 1.239 },
          { amount: 3 },
        ],
      },
    }),
  });
  const p = new BanecoProvider(BANECO, http.impl);
  const s = await p.status("multi");
  assert.equal(s.state, "PENDING");
  assert.deepEqual(s.payments.map((x) => [x.bankReference, x.amountCents]), [["T1", 500], ["T2", 750], ["T3", null], [null, 300]]);
  assert.equal(s.payments[1]!.paidAt, null, "a missing date stays missing");
  const atc = new AtcProvider("simple", ATC, router({
    "POST oauth-client-credentials": () => ({ body: { access_token: "tok", expires_in: 3600 } }),
    "GET verify/7": () => ({ body: { success: true, data: { estado: "PAGADO" } } }),
  }).impl);
  assert.deepEqual((await atc.status("7")).payments.map((x) => x.amountCents), [null], "PAGADO without importe carries no amount");
});

test("SEC-06: collections paid before the migration are marked LEGACY, not vouched for", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  migrate(db, 11);
  const row = (id: string, status: string) =>
    db
      .prepare(
        `INSERT INTO qr_collections (id, tenant_id, provider, provider_ref, provider_reference, amount_cents, currency, description, single_use, modify_amount,
           status, expires_at, image_base64, attempts_json, paid_amount_cents, created_at, updated_at) VALUES (?, 't', 'baneco', ?, '1', 1250, 'BOB', 'x', 1, 0, ?, 'e', 'i', '[]', ?, 'c', 'u')`,
      )
      .run(id, id, status, status === "PAID" ? 1250 : null);
  row("qrc_old_paid", "PAID");
  row("qrc_old_open", "PENDING");
  migrate(db);
  const r = (id: string) => ({ ...(db.prepare("SELECT status, bank_status, reconciliation FROM qr_collections WHERE id = ?").get(id) as object) });
  assert.deepEqual(r("qrc_old_paid"), { status: "ERROR", bank_status: "PAID", reconciliation: "LEGACY" });
  assert.deepEqual(r("qrc_old_open"), { status: "PENDING", bank_status: "PENDING", reconciliation: "NONE" });
  const legacy = new SqliteCollectionRepository(db).get("qrc_old_paid")!;
  assertSafe(legacy);
  assert.equal(legacy.paidAmountCents, null, "an inferred amount is not counted money");
  assert.equal(collectionJson(legacy, { withImage: false }).payment, null);
  assert.equal(db.prepare("SELECT amount_cents FROM qr_collection_legacy_payments WHERE collection_id = ?").get(legacy.id)?.amount_cents, 1250, "preserve the old evidence for manual review");
  migrate(db); // re-running startup cannot restore the old PAID or duplicate the archive
  assert.equal(db.prepare("SELECT count(*) AS n FROM qr_collection_legacy_payments").get()?.n, 1);
  db.close();
});

test("SEC-06: only nonempty references and positive safe integer cents enter the ledger", async () => {
  const a = fake("baneco");
  const g = gateway([a]);
  a.state = "PAID";
  for (const payment of [bankPay("", 1250), bankPay("   ", 1250), bankPay("fraction", 1250.5), bankPay("infinite", Infinity), bankPay("unsafe", Number.MAX_SAFE_INTEGER + 1), bankPay("negative", -1)]) {
    const q = await ask(g.service);
    a.payments = [payment];
    const c = await g.service.get(LEGACY_TENANT_ID, q.id);
    assert.deepEqual([c.status, c.reconciliation, c.paidAmountCents], ["PENDING", "UNVERIFIED", null]);
    assert.equal(counted(g, q.id).n, 0);
  }
  assert.equal(paidEvents(g).length, 0);
});

test("SEC-06: a disputed payment stays UNVERIFIED across later polls and a service restart", async () => {
  const a = fake("baneco");
  const g = gateway([a]);
  const q = await ask(g.service);
  a.state = "PAID";
  a.payments = [bankPay("disputed", 700)];
  await g.service.get(LEGACY_TENANT_ID, q.id);
  a.payments = [bankPay("disputed", 1300)];
  assert.equal((await g.service.get(LEGACY_TENANT_ID, q.id)).reconciliation, "UNVERIFIED");
  const again = new QrCollectionService({ repo: new SqliteCollectionRepository(g.db), providers: [a], mode: "live", clock: g.clock, log: silentLogger, events: g.monitor });
  a.payments = [bankPay("disputed", 700), bankPay("second", 550)];
  const c = await again.get(LEGACY_TENANT_ID, q.id);
  assert.deepEqual([c.status, c.reconciliation, c.paidAmountCents], ["PENDING", "UNVERIFIED", 1250]);
  assert.equal(paidEvents(g).length, 0);
});

test("SEC-06: concurrent worker and webhook responses cannot regress PAID or announce it twice", async (t) => {
  for (const outcome of ["pending", "outage"] as const) await t.test(outcome, async () => {
    const a = fake("baneco");
    const g = gateway([a]);
    const q = await ask(g.service);
    const other = new QrCollectionService({ repo: new SqliteCollectionRepository(g.db), providers: [a], mode: "live", clock: g.clock, log: silentLogger, events: g.monitor });
    const waits: Array<{ resolve: (s: Awaited<ReturnType<QrProvider["status"]>>) => void; reject: (e: Error) => void }> = [];
    a.status = () => new Promise((resolve, reject) => waits.push({ resolve, reject }));
    const poll = g.service.get(LEGACY_TENANT_ID, q.id);
    const notification = other.onNotification("baneco", q.providerRef);
    assert.equal(waits.length, 2);
    waits[0]!.resolve({ state: "PAID", message: null, payments: [bankPay("once", 1250)] });
    await poll;
    if (outcome === "outage") waits[1]!.reject(new ProviderError("baneco", "network", "synthetic outage"));
    else waits[1]!.resolve({ state: "PENDING", message: null, payments: [] });
    const late = await notification;
    assert.equal(late?.status, "PAID");
    assert.equal(g.service.find(LEGACY_TENANT_ID, q.id).status, "PAID");
    assert.equal(paidEvents(g).length, 1);
    assert.deepEqual(counted(g, q.id), { total: 1250, n: 1 });
  });
});

test("SEC-06: payment records and the collection summary roll back together on a storage failure", async () => {
  const a = fake("baneco");
  const g = gateway([a]);
  const q = await ask(g.service);
  a.state = "PAID";
  a.payments = [bankPay("atomic", 1250)];
  g.db.exec(`CREATE TRIGGER sec06_fail BEFORE UPDATE ON qr_collections WHEN NEW.reconciliation = 'COVERED'
    BEGIN SELECT RAISE(ABORT, 'synthetic persist failure'); END;`);
  await assert.rejects(g.service.get(LEGACY_TENANT_ID, q.id), /synthetic persist failure/);
  assert.deepEqual(counted(g, q.id), { total: 0, n: 0 });
  assert.equal(g.service.find(LEGACY_TENANT_ID, q.id).status, "PENDING");
  assert.equal(paidEvents(g).length, 0);
  g.db.exec("DROP TRIGGER sec06_fail");
  assert.equal((await g.service.get(LEGACY_TENANT_ID, q.id)).status, "PAID");
  assert.deepEqual(counted(g, q.id), { total: 1250, n: 1 });
});

test("SEC-06: a cancellation response cannot overwrite a payment committed while it was in flight", async () => {
  const a = fake("baneco");
  const g = gateway([a]);
  const q = await ask(g.service);
  let finishCancel!: () => void;
  a.cancel = () => new Promise<void>((resolve) => { finishCancel = resolve; });
  const cancelling = g.service.cancel(LEGACY_TENANT_ID, q.id);
  a.state = "PAID";
  await g.service.get(LEGACY_TENANT_ID, q.id);
  finishCancel();
  assert.equal((await cancelling).status, "PAID");
  assert.equal(g.service.find(LEGACY_TENANT_ID, q.id).status, "PAID");
  assert.equal(eventsOf(g.monitor.list({}), "qr.collection_closed").length, 0);
});

test("SEC-06: tenant reads and provider notifications cannot reconcile another collection", async () => {
  const a = fake("baneco");
  const b = fake("atc-simple");
  const g = gateway([a, b]);
  const q = await ask(g.service, { reference: "same-order", tenantId: "tenant-a" });
  const r = await ask(g.service, { reference: "same-order", tenantId: "tenant-b", provider: "atc-simple" });
  await assert.rejects(g.service.get("tenant-b", q.id), (e: unknown) => e instanceof CollectionError && e.code === "NOT_FOUND");
  assert.equal(a.calls.status, 0);
  a.state = "PAID";
  a.payments = [bankPay("bank-ref", 1250)];
  assert.equal(await g.service.onNotification("atc-simple", q.providerRef), null);
  await g.service.onNotification("baneco", q.providerRef);
  assert.equal(g.service.find("tenant-a", q.id).status, "PAID");
  assert.equal(g.service.find("tenant-b", r.id).status, "PENDING");
  assert.deepEqual(counted(g, r.id), { total: 0, n: 0 });
});

test("SEC-06: late notifications do not reopen an expired collection or deliver it", async () => {
  const a = fake("baneco");
  const g = gateway([a]);
  const q = await ask(g.service, { expiresInSeconds: 60, singleUse: false });
  a.payments = [bankPay("early", 500)];
  await g.service.get(LEGACY_TENANT_ID, q.id);
  g.clock.advance(121_000);
  assert.equal((await g.service.get(LEGACY_TENANT_ID, q.id)).status, "EXPIRED");
  a.state = "PAID";
  a.payments = [bankPay("early", 500), bankPay("late", 750)];
  assert.equal((await g.service.onNotification("baneco", q.providerRef))?.status, "EXPIRED");
  assert.deepEqual(counted(g, q.id), { total: 500, n: 1 });
  assert.equal(paidEvents(g).length, 0);
});

test("SEC-06: counted money and disputes survive closing and reopening the SQLite file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tilcai-sec06-db-"));
  const file = join(dir, "qr.db");
  let db = openDatabase(file);
  const a = fake("baneco");
  const h = qrHarness();
  const service = () => new QrCollectionService({ repo: new SqliteCollectionRepository(db), providers: [a], mode: "live", clock: h.clock, log: silentLogger, events: h.monitor });
  try {
    const first = service();
    const q = await ask(first);
    const disputed = await ask(first);
    a.state = "PAID";
    a.payments = [bankPay("first", 500)];
    await first.get(LEGACY_TENANT_ID, q.id);
    await first.get(LEGACY_TENANT_ID, disputed.id);
    a.payments = [bankPay("first", 600)];
    await first.get(LEGACY_TENANT_ID, disputed.id);
    db.close();
    db = openDatabase(file);
    const restarted = service();
    a.payments = [bankPay("first", 500), bankPay("second", 750)];
    const full = await restarted.get(LEGACY_TENANT_ID, q.id);
    assert.deepEqual([full.status, full.reconciliation, full.paidAmountCents], ["PAID", "COVERED", 1250]);
    const held = await restarted.get(LEGACY_TENANT_ID, disputed.id);
    assert.deepEqual([held.status, held.reconciliation, held.paidAmountCents], ["PENDING", "UNVERIFIED", 1250]);
  } finally {
    db.close();
    h.db.close();
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${file}${suffix}`, { force: true });
    rmdirSync(dir);
  }
});

test("SEC-06: migration failure leaves the previous schema usable and can be retried", () => {
  const db = new DatabaseSync(":memory:");
  migrate(db, 11);
  db.exec("CREATE TABLE qr_collection_legacy_payments (synthetic_collision TEXT)");
  assert.throws(() => migrate(db), /already exists/);
  assert.equal(db.prepare("SELECT 1 FROM schema_migrations WHERE id = 12").get(), undefined);
  const columns = db.prepare("PRAGMA table_info(qr_collections)").all().map((c) => c.name);
  assert.ok(!columns.includes("bank_status"), "ALTER TABLE rolled back with the failed migration");
  db.exec("DROP TABLE qr_collection_legacy_payments");
  migrate(db);
  assert.ok(db.prepare("SELECT 1 FROM schema_migrations WHERE id = 12").get());
  db.close();
});

test("SEC-06: an accumulated total outside safe integer cents rolls back instead of rounding", async () => {
  const a = fake("baneco");
  const g = gateway([a]);
  const q = await ask(g.service);
  a.state = "PAID";
  a.payments = [bankPay("held", 1)];
  await g.service.get(LEGACY_TENANT_ID, q.id);
  a.payments = [bankPay("held", 2)];
  await g.service.get(LEGACY_TENANT_ID, q.id);
  a.payments = [bankPay("too-large-total", Number.MAX_SAFE_INTEGER)];
  await assert.rejects(g.service.get(LEGACY_TENANT_ID, q.id), /safe integer cents/);
  assert.deepEqual(counted(g, q.id), { total: 1, n: 1 });
  assert.equal(g.service.find(LEGACY_TENANT_ID, q.id).reconciliation, "UNVERIFIED");
  assert.equal(paidEvents(g).length, 0);
});

test("SEC-06: a fully covered payment without a bank time keeps paid_at null", async () => {
  const a = fake("baneco");
  const g = gateway([a]);
  const q = await ask(g.service);
  a.state = "PAID";
  a.payments = [bankPay("no-time", 1250, { paidAt: null })];
  const c = await g.service.get(LEGACY_TENANT_ID, q.id);
  assertSafe(c);
  assert.equal(c.status, "PAID");
  assert.equal(c.paidAt, null);
  assert.equal(collectionJson(c, { withImage: false }).payment?.paid_at, null);
});

test("SEC-06: an invalid new amount for an already counted reference also persists as a dispute", async () => {
  for (const invalid of [null, 0, -1, 700.5, Infinity]) {
    const a = fake("baneco");
    const g = gateway([a]);
    const q = await ask(g.service);
    a.state = "PAID";
    a.payments = [bankPay("known", 700)];
    await g.service.get(LEGACY_TENANT_ID, q.id);
    a.payments = [bankPay("known", invalid), bankPay("new", 550)];
    const c = await g.service.get(LEGACY_TENANT_ID, q.id);
    assert.deepEqual([c.status, c.reconciliation, c.paidAmountCents], ["PENDING", "UNVERIFIED", 1250]);
    a.payments = [];
    assert.equal((await g.service.get(LEGACY_TENANT_ID, q.id)).reconciliation, "UNVERIFIED");
    assert.equal(paidEvents(g).length, 0);
  }
});
