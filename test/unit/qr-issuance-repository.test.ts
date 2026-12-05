import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { migrate, openDatabase } from "../../src/db/sqlite.ts";
import { CollectionError, type Collection } from "../../src/modules/qrcollect/domain.ts";
import { issuanceHash, normalizeIssuance, type IssuanceClaim } from "../../src/modules/qrcollect/issuance.ts";
import { SqliteCollectionRepository } from "../../src/modules/qrcollect/repository.ts";

const now = "2026-12-05T02:10:08.000Z";
const defaults = { ttlSeconds: 900, singleUse: true, modifyAmount: false };
const input = { tenantId: "tenant-a", reference: "order-1", amount: "12.50", description: "Compra" };
function collection(claim: IssuanceClaim): Collection {
  return { id: "qrc_test", version: 0, tenantId: input.tenantId, reference: input.reference, provider: claim.provider, providerRef: "bank-1", providerReference: claim.providerReference, amountCents: 1250, currency: "BOB", description: "Compra", singleUse: true, modifyAmount: false, status: "PENDING", bankStatus: "PENDING", reconciliation: "NONE", reconciliationNote: null, statusMessage: null, expiresAt: "2026-12-05T03:00:00.000Z", imageBase64: "qr", attempts: [{ provider: claim.provider, ok: true, ms: 1 }], paidAmountCents: null, paidAt: null, payerName: null, payerBank: null, payerAccount: null, bankReference: null, createdAt: now, updatedAt: now, checkedAt: null };
}

test("SEC-12: canonical request compares normalized money and stored defaults, and rejects changes", () => {
  const db = openDatabase(":memory:");
  try {
    const repo = new SqliteCollectionRepository(db).issuance;
    const one = repo.reserve(input, defaults, ["baneco"], now);
    const replay = repo.reserve({ ...input, amount: 12.5, description: " Compra ", expiresInSeconds: 900, singleUse: true, modifyAmount: false }, { ...defaults, ttlSeconds: 1200 }, [], now);
    assert.equal(replay.id, one.id);
    assert.equal(repo.reserve(input, { ...defaults, ttlSeconds: 1200 }, [], now).id, one.id, "omitted TTL uses original defaults, not new config");
    for (const patch of [{ amount: 13 }, { description: "Otra" }, { expiresInSeconds: 901 }, { singleUse: false }, { modifyAmount: true }, { provider: "baneco" as const }]) {
      assert.throws(() => repo.reserve({ ...input, ...patch }, defaults, ["baneco"], now), (e: unknown) => e instanceof CollectionError && e.code === "REFERENCE_CONFLICT");
    }
    assert.notEqual(repo.reserve({ ...input, tenantId: "tenant-b" }, defaults, ["baneco"], now).id, one.id);
    const noRef = { ...input, reference: undefined };
    assert.notEqual(repo.reserve(noRef, defaults, ["baneco"], now).id, repo.reserve(noRef, defaults, ["baneco"], now).id);
    assert.equal(issuanceHash(normalizeIssuance(input, defaults)), issuanceHash(normalizeIssuance({ ...input, amount: 12.5 }, defaults)));
  } finally { db.close(); }
});

test("SEC-12: only a current claim can send, finish or advance a durable issuance", () => {
  const db = openDatabase(":memory:");
  try {
    const repo = new SqliteCollectionRepository(db).issuance;
    const second = new SqliteCollectionRepository(db).issuance;
    const r = repo.reserve(input, defaults, ["baneco", "atc-simple"], now);
    const claim = repo.claim(r, "baneco", now)!;
    assert.equal(second.claim(r, "baneco", now), undefined);
    assert.equal(second.get(r.id).state, "IN_FLIGHT");
    const ready = repo.failAttempt(claim, { provider: "baneco", ok: false, kind: "auth", error: "issuance not sent", ms: 0 }, now);
    assert.equal(ready.state, "RESERVED");
    assert.throws(() => repo.failAttempt(claim, { provider: "baneco", ok: false, ms: 0 }, now), /no longer current/);
    assert.equal(repo.claim(r, "baneco", now), undefined, "obsolete owner cannot reclaim");
    const next = second.claim(ready, "atc-simple", now)!;
    assert.ok(Number(next.providerReference) < 2 ** 31);
    second.uncertain(next, { provider: "atc-simple", ok: false, kind: "timeout", error: "issuance outcome unknown", ms: 1 }, now);
    assert.equal(repo.get(r.id).state, "UNKNOWN");
    assert.equal(repo.claim(repo.get(r.id), "atc-simple", now), undefined);
    assert.equal(repo.reserve(input, defaults, ["baneco"], now).state, "UNKNOWN");
  } finally { db.close(); }
});

test("SEC-12: collection insertion and issuance completion roll back together", () => {
  const db = openDatabase(":memory:");
  try {
    const collections = new SqliteCollectionRepository(db);
    const repo = collections.issuance;
    const r = repo.reserve(input, defaults, ["baneco"], now);
    const claim = repo.claim(r, "baneco", now)!;
    db.exec("CREATE TRIGGER fail_completion BEFORE UPDATE ON qr_issuance_requests WHEN NEW.state = 'SUCCEEDED' BEGIN SELECT RAISE(ABORT, 'synthetic completion failure'); END;");
    assert.throws(() => repo.complete(claim, collection(claim), { provider: "baneco", ok: true, ms: 1 }, now), /synthetic completion failure/);
    assert.equal(collections.get("qrc_test"), undefined);
    assert.equal(repo.get(r.id).state, "IN_FLIGHT");
    assert.equal(db.prepare("SELECT state FROM qr_issuance_attempts").get()!.state, "IN_FLIGHT");
    db.exec("DROP TRIGGER fail_completion");
    repo.complete(claim, collection(claim), { provider: "baneco", ok: true, ms: 1 }, now);
    assert.equal(repo.get(r.id).collectionId, "qrc_test");
    assert.equal(repo.get(r.id).state, "SUCCEEDED");
    assert.throws(() => repo.complete(claim, collection(claim), { provider: "baneco", ok: true, ms: 1 }, now), /no longer current/);
  } finally { db.close(); }
});

test("SEC-12: migration preserves historical QRs, and failed migration is atomic", () => {
  const db = new DatabaseSync(":memory:");
  try {
    migrate(db, 12);
    db.exec(`INSERT INTO qr_collections (id, tenant_id, reference, provider, provider_ref, provider_reference, amount_cents, currency, description, single_use, modify_amount, status, expires_at, image_base64, attempts_json, created_at, updated_at)
      VALUES ('old','tenant-a','order-1','baneco','old-bank','123',1250,'BOB','Compra',1,0,'PENDING','2026-12-06','qr','[]','2026-12-05','2026-12-05');`);
    db.exec("CREATE TABLE qr_issuance_attempts (collision TEXT)");
    assert.throws(() => migrate(db), /already exists/);
    assert.equal(db.prepare("SELECT 1 FROM schema_migrations WHERE id = 17").get(), undefined);
    assert.equal(db.prepare("SELECT 1 FROM pragma_table_info('qr_collections') WHERE name = 'version'").get(), undefined);
    db.exec("DROP TABLE qr_issuance_attempts");
    migrate(db);
    const repo = new SqliteCollectionRepository(db);
    assert.equal(repo.get("old")!.providerRef, "old-bank");
    assert.throws(() => repo.issuance.reserve(input, defaults, ["baneco"], now), (e: unknown) => e instanceof CollectionError && e.code === "LEGACY_REFERENCE" && e.collectionId === "old");
  } finally { db.close(); }
});
