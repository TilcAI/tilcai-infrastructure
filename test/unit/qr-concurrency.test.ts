import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { openDatabase } from "../../src/db/sqlite.ts";
import { CollectionError, ProviderError, type ProviderId, type ProviderQr, type QrProvider } from "../../src/modules/qrcollect/domain.ts";
import { QrCollectionService } from "../../src/modules/qrcollect/service.ts";
import { SqliteCollectionRepository } from "../../src/modules/qrcollect/repository.ts";
import { registerQrCollectRoutes } from "../../src/modules/qrcollect/routes.ts";
import { noEvents, type EventSink } from "../../src/modules/monitor/domain.ts";
import { silentLogger } from "../../src/shared/log.ts";
import type { TenantId } from "../../src/modules/tenants/ports.ts";
import { AtcProvider } from "../../src/modules/qrcollect/providers/atc.ts";
import { BanecoProvider } from "../../src/modules/qrcollect/providers/baneco.ts";

const input = { tenantId: "tenant-a", reference: "ORDER-1", amount: "12.50", description: "Compra" };
const qr = { providerRef: "bank-1", imageBase64: "image", expiresAt: null };
function deferred<T>() { let resolve!: (v: T) => void; const promise = new Promise<T>((r) => { resolve = r; }); return { promise, resolve }; }
function provider(id: ProviderId = "baneco") {
  const calls = { generate: 0 };
  const p: QrProvider & { calls: typeof calls } = { id, label: id, calls, configured: () => true,
    async generate() { calls.generate++; return { ...qr, providerRef: `${id}-${calls.generate}` }; },
    async status() { return { state: "PENDING", message: null, payments: [] }; }, async cancel() {} };
  return p;
}
function harness(providers: QrProvider[], events: EventSink = noEvents) {
  const db = openDatabase(":memory:");
  let instant = Date.parse("2026-12-05T02:10:08.000Z");
  const clock = { now: () => new Date(instant) };
  const repo = new SqliteCollectionRepository(db);
  const make = (ttl = 900) => new QrCollectionService({ repo, providers, mode: "live", clock, log: silentLogger, events, options: { defaultTtlSeconds: ttl } });
  return { db, repo, make, service: make(), advance: (ms: number) => { instant += ms; } };
}
const code = (expected: string) => (e: unknown) => e instanceof CollectionError && e.code === expected;

test("SEC-12: simultaneous creation claims one emission and returns the saved QR on replay", async () => {
  const p = provider();
  const hold = deferred<ProviderQr>();
  p.generate = async () => { p.calls.generate++; return p.calls.generate === 1 ? hold.promise : qr; };
  const h = harness([p]);
  const first = h.service.create(input);
  try {
    await assert.rejects(h.make().create(input), code("QR_ISSUANCE_IN_PROGRESS"));
    assert.equal(p.calls.generate, 1);
  } finally { hold.resolve(qr); await first.catch(() => {}); }
  try {
    const saved = await first;
    h.advance(60_000);
    const replay = await h.make(1200).create({ ...input, amount: 12.5, description: " Compra ", singleUse: true });
    assert.equal(replay.id, saved.id);
    assert.equal(replay.expiresAt, saved.expiresAt);
    assert.equal(p.calls.generate, 1);
  } finally { h.db.close(); }
});

test("SEC-12: changed payload conflicts before another emission, with tenant isolation", async () => {
  const p = provider(); const h = harness([p]);
  try {
    const saved = await h.service.create(input);
    for (const patch of [{ amount: 14 }, { description: "Otra" }, { expiresInSeconds: 1000 }, { singleUse: false }, { modifyAmount: true }, { provider: "baneco" as const }]) await assert.rejects(h.service.create({ ...input, ...patch }), code("REFERENCE_CONFLICT"));
    assert.equal(p.calls.generate, 1);
    const other = await h.service.create({ ...input, tenantId: "tenant-b" });
    assert.notEqual(other.id, saved.id);
    const one = await h.service.create({ ...input, reference: undefined });
    const two = await h.service.create({ ...input, reference: undefined });
    assert.notEqual(one.id, two.id);
    await assert.rejects(h.service.create({ ...input, amount: "bad" }), code("INVALID_INPUT"));
  } finally { h.db.close(); }
});

test("SEC-12: database failure after generation never triggers fallback and retains bank identity", async () => {
  const [p, fallback] = [provider(), provider("atc-simple")]; const h = harness([p, fallback]);
  try {
    h.db.exec("CREATE TRIGGER fail_insert BEFORE INSERT ON qr_collections BEGIN SELECT RAISE(ABORT, 'synthetic insert failure'); END;");
    await assert.rejects(h.service.create(input), code("STORAGE_ERROR"));
    assert.equal(p.calls.generate, 1);
    assert.equal(fallback.calls.generate, 0);
    const row = h.db.prepare("SELECT state, provider_ref FROM qr_issuance_attempts").get()!;
    assert.deepEqual([row.state, row.provider_ref], ["UNKNOWN", "baneco-1"]);
    h.db.exec("DROP TRIGGER fail_insert");
    await assert.rejects(h.make().create(input), code("QR_ISSUANCE_UNCERTAIN"));
    assert.equal(p.calls.generate, 1);
  } finally { h.db.close(); }
});

test("SEC-12: notification failure preserves success and never calls another provider", async () => {
  const [p, fallback] = [provider(), provider("atc-simple")]; const h = harness([p, fallback], { emit() { throw new Error("synthetic monitor failure"); } });
  try {
    const saved = await h.service.create(input);
    const replay = await h.make().create(input);
    assert.equal(replay.id, saved.id);
    assert.equal(p.calls.generate, 1); assert.equal(fallback.calls.generate, 0);
  } finally { h.db.close(); }
});

test("SEC-12: timeout, malformed response and generic failures retain uncertainty without leaking errors", async () => {
  for (const failure of [new ProviderError("baneco", "timeout", "SENSITIVE-PAYLOAD"), new ProviderError("baneco", "http", "SENSITIVE-PAYLOAD", 503), new ProviderError("baneco", "rejected", "SENSITIVE-PAYLOAD", 400), new Error("SENSITIVE-PAYLOAD"), null]) {
    const [p, fallback] = [provider(), provider("atc-simple")];
    p.generate = async () => { p.calls.generate++; if (failure) throw failure; return { ...qr, imageBase64: "" }; };
    const h = harness([p, fallback]);
    try {
      await assert.rejects(h.service.create(input), (e: unknown) => code("QR_ISSUANCE_UNCERTAIN")(e) && !JSON.stringify(e).includes("SENSITIVE-PAYLOAD"));
      await assert.rejects(h.make().create(input), code("QR_ISSUANCE_UNCERTAIN"));
      assert.equal(p.calls.generate, 1); assert.equal(fallback.calls.generate, 0);
      assert.ok(!JSON.stringify(h.db.prepare("SELECT * FROM qr_issuance_requests").all()).includes("SENSITIVE-PAYLOAD"));
    } finally { h.db.close(); }
  }
});

test("SEC-12: exhausted safe failures are durable, including absent providers", async () => {
  const p = provider(); p.generate = async () => { p.calls.generate++; throw new ProviderError("baneco", "auth", "login failed", 401, "not-issued"); };
  const h = harness([p]);
  try {
    await assert.rejects(h.service.create(input), code("ALL_PROVIDERS_FAILED"));
    await assert.rejects(h.make().create(input), code("ALL_PROVIDERS_FAILED"));
    assert.equal(p.calls.generate, 1);
  } finally { h.db.close(); }
  const absent = harness([]);
  try {
    await assert.rejects(absent.service.create(input), code("NO_PROVIDER"));
    await assert.rejects(absent.make().create(input), code("NO_PROVIDER"));
  } finally { absent.db.close(); }
});

test("SEC-12: reserved requests recover safely, while abandoned claims cannot expire into reissuance", async () => {
  const p = provider(); const h = harness([p]);
  try {
    const r = h.repo.issuance.reserve(input, { ttlSeconds: 900, singleUse: true, modifyAmount: false }, ["baneco"], "2026-12-05T02:10:08.000Z");
    const saved = await h.make().create(input);
    assert.equal(h.repo.issuance.get(r.id).collectionId, saved.id);
    const stuckInput = { ...input, reference: "stuck" };
    const stuck = h.repo.issuance.reserve(stuckInput, { ttlSeconds: 900, singleUse: true, modifyAmount: false }, ["baneco"], "2026-12-05T02:10:08.000Z");
    h.repo.issuance.claim(stuck, "baneco", "2026-12-05T02:10:08.000Z");
    h.advance(300_001);
    await assert.rejects(h.make().create(stuckInput), code("QR_ISSUANCE_UNCERTAIN"));
    assert.equal(p.calls.generate, 1);
    const expiredInput = { ...input, reference: "expired" };
    h.repo.issuance.reserve(expiredInput, { ttlSeconds: 60, singleUse: true, modifyAmount: false }, ["baneco"], "2026-12-05T02:10:08.000Z");
    await assert.rejects(h.make().create(expiredInput), code("ALL_PROVIDERS_FAILED"));
    assert.equal(p.calls.generate, 1, "an old unclaimed reservation cannot issue an already expired request");
  } finally { h.db.close(); }
});

test("SEC-12: HTTP distinguishes conflict, in-progress, uncertainty, storage and legacy references", async () => {
  const p = provider(); const hold = deferred<ProviderQr>();
  p.generate = async () => { p.calls.generate++; return p.calls.generate === 1 ? hold.promise : { ...qr, providerRef: `bank-${p.calls.generate}` }; };
  const h = harness([p]);
  const app = Fastify();
  registerQrCollectRoutes(app, { service: h.service, tenantOf: () => "tenant-a" as TenantId, webhook: { header: "x-test", secret: "synthetic" }, mock: null, dev: true, send: (reply, status, body) => reply.code(status).send(body) });
  const body = { reference: "ORDER-1", amount: "12.50", description: "Compra" };
  const first = h.service.create(input);
  try {
    const pending = await app.inject({ method: "POST", url: "/v1/qr", payload: body });
    assert.equal(pending.statusCode, 409); assert.equal(pending.json().error.code, "QR_ISSUANCE_IN_PROGRESS");
    assert.equal(pending.headers["retry-after"], "2"); assert.match(pending.json().error.operation_id, /^qri_/);
    const mismatch = await app.inject({ method: "POST", url: "/v1/qr", payload: { ...body, amount: 13 } });
    assert.equal(mismatch.statusCode, 409); assert.equal(mismatch.json().error.code, "REFERENCE_CONFLICT");
    h.advance(300_001);
    const unknown = await app.inject({ method: "POST", url: "/v1/qr", payload: body });
    assert.equal(unknown.statusCode, 409); assert.equal(unknown.json().error.code, "QR_ISSUANCE_UNCERTAIN");
    assert.equal(unknown.headers["retry-after"], undefined);
    hold.resolve(qr);
    const saved = await first;
    const replay = await app.inject({ method: "POST", url: "/v1/qr", payload: body });
    assert.equal(replay.statusCode, 201); assert.equal(replay.json().id, saved.id);
    const dev = await app.inject({ method: "POST", url: "/v1/dev/qr/baneco", payload: { ...body, reference: "dev" } });
    assert.equal(dev.statusCode, 201);
    h.repo.insert({ ...saved, id: "legacy", reference: "legacy", providerRef: "legacy-bank" });
    const legacy = await app.inject({ method: "POST", url: "/v1/qr", payload: { ...body, reference: "legacy" } });
    assert.equal(legacy.statusCode, 409); assert.equal(legacy.json().error.code, "LEGACY_REFERENCE"); assert.equal(legacy.json().error.collection_id, "legacy");
    h.db.exec("CREATE TRIGGER fail_http_insert BEFORE INSERT ON qr_collections BEGIN SELECT RAISE(ABORT, 'synthetic storage failure'); END;");
    const storage = await app.inject({ method: "POST", url: "/v1/qr", payload: { ...body, reference: "storage" } });
    assert.equal(storage.statusCode, 503); assert.equal(storage.json().error.code, "STORAGE_ERROR");
  } finally { hold.resolve(qr); await first.catch(() => {}); await app.close(); h.db.close(); }
});

test("SEC-12: bank adapters never replay generation on 401/403 and classify login failures as not-issued", async () => {
  for (const kind of ["baneco", "atc-simple", "atc-mld"] as const) {
    let generations = 0;
    const http = (async (url: unknown) => {
      const login = String(url).includes("authenticate") || String(url).includes("access-token");
      if (login) return new Response(JSON.stringify(kind === "baneco" ? { responseCode: 0, token: "opaque" } : { access_token: "opaque", expires_in: 3600 }), { status: 200 });
      generations++; return new Response("{}", { status: kind === "baneco" ? 401 : 403 });
    }) as typeof fetch;
    const p = kind === "baneco" ? new BanecoProvider({ baseUrl: "https://bank.test/", user: "u", password: "p", encryptionKey: "x".repeat(32), paymentAccount: "123", timeoutMs: 1000 }, http) : new AtcProvider(kind === "atc-simple" ? "simple" : "mld", { baseUrl: "https://bank.test/", clientId: "id", clientSecret: "secret", establishmentId: 1, establishmentName: "test", webhookUrl: "https://test.invalid/", webhookHeader: "x-test", webhookSecret: "test", timeoutMs: 1000 }, http);
    await assert.rejects(p.generate({ reference: "123", amountCents: 1250, currency: "BOB", description: "test", expiresAt: new Date(Date.now() + 900_000), singleUse: true, modifyAmount: false }), (e: unknown) => e instanceof ProviderError && e.issuanceEffect === "unknown");
    assert.equal(generations, 1);
    const down = (async () => { throw new Error("synthetic login outage"); }) as typeof fetch;
    const auth = kind === "baneco" ? new BanecoProvider({ baseUrl: "https://bank.test/", user: "u", password: "p", encryptionKey: "x".repeat(32), paymentAccount: "123", timeoutMs: 1000 }, down) : new AtcProvider("simple", { baseUrl: "https://bank.test/", clientId: "id", clientSecret: "secret", establishmentId: 1, establishmentName: "test", webhookUrl: "https://test.invalid/", webhookHeader: "x-test", webhookSecret: "test", timeoutMs: 1000 }, down);
    await assert.rejects(auth.generate({ reference: "123", amountCents: 1250, currency: "BOB", description: "test", expiresAt: new Date(Date.now() + 900_000), singleUse: true, modifyAmount: false }), (e: unknown) => e instanceof ProviderError && e.issuanceEffect === "not-issued");
  }
});

test("SEC-12: cancellation wins over late status responses without regressing terminal state", async () => {
  for (const state of ["PENDING", "PAID"] as const) {
    const p = provider(); let closed = 0; let paid = 0;
    const h = harness([p], { emit(e) { if (e.type === "qr.collection_closed") closed++; if (e.type === "qr.collection_paid") paid++; } });
    try {
      const q = await h.service.create(input);
      const late = deferred<Awaited<ReturnType<QrProvider["status"]>>>(); p.status = () => late.promise;
      const polling = h.make().get(input.tenantId, q.id);
      const cancelled = await h.service.cancel(input.tenantId, q.id);
      assert.deepEqual([cancelled.status, cancelled.version], ["CANCELLED", 1]);
      late.resolve({ state, message: null, payments: state === "PAID" ? [{ amountCents: 1250, bankReference: "late", paidAt: null, payerName: null, payerBank: null, payerAccount: null }] : [] });
      const kept = await polling;
      assert.deepEqual([kept.status, kept.bankStatus, kept.version], ["CANCELLED", "CANCELLED", 1]);
      assert.equal(closed, 1); assert.equal(paid, 0);
      assert.equal(h.db.prepare("SELECT COUNT(*) AS n FROM qr_collection_payments").get()!.n, 0, "late payments retain SEC-06's manual reconciliation policy");
      assert.throws(() => h.db.prepare("UPDATE qr_collections SET status = 'PENDING' WHERE id = ?").run(q.id), /terminal state is immutable/);
    } finally { h.db.close(); }
  }
});

test("SEC-12: failed versioned update rolls back money and can be recomputed on the next poll", async () => {
  const p = provider(); const h = harness([p]);
  try {
    const q = await h.service.create(input);
    p.status = async () => ({ state: "PAID", message: null, payments: [{ amountCents: 1250, bankReference: "once", paidAt: null, payerName: null, payerBank: null, payerAccount: null }] });
    h.db.exec("CREATE TRIGGER ignore_transition BEFORE UPDATE ON qr_collections WHEN NEW.status = 'PAID' BEGIN SELECT RAISE(IGNORE); END;");
    await assert.rejects(h.service.get(input.tenantId, q.id), /expected version/);
    assert.equal(h.repo.get(q.id)!.version, 0);
    assert.equal(h.db.prepare("SELECT COUNT(*) AS n FROM qr_collection_payments").get()!.n, 0);
    h.db.exec("DROP TRIGGER ignore_transition");
    const paid = await h.service.get(input.tenantId, q.id);
    assert.deepEqual([paid.status, paid.version, paid.paidAmountCents], ["PAID", 1, 1250]);
    assert.equal(h.db.prepare("SELECT COUNT(*) AS n FROM qr_collection_payments").get()!.n, 1);
  } finally { h.db.close(); }
});

test("SEC-12: polling timestamps remain monotonic without discarding newly observed money", async () => {
  const p = provider(); const h = harness([p]);
  try {
    const q = await h.service.create(input);
    const future = "2026-12-05T02:20:08.000Z";
    h.repo.markChecked(q.id, future);
    assert.equal(h.repo.get(q.id)!.version, 0, "poll bookkeeping does not claim a financial revision");
    const first = h.repo.settle(q.id, { state: "PENDING", message: null, payments: [{ amountCents: 500, bankReference: "a", paidAt: null, payerName: null, payerBank: null, payerAccount: null }] }, "2026-12-05T02:11:08.000Z").collection;
    const second = h.repo.settle(q.id, { state: "PENDING", message: null, payments: [{ amountCents: 750, bankReference: "b", paidAt: null, payerName: null, payerBank: null, payerAccount: null }] }, "2026-12-05T02:10:58.000Z").collection;
    assert.deepEqual([first.checkedAt, second.checkedAt], [future, future]);
    assert.equal(second.updatedAt, first.updatedAt);
    assert.deepEqual([second.status, second.version, second.paidAmountCents], ["PAID", 2, 1250]);
  } finally { h.db.close(); }
});
