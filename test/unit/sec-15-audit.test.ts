import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createAppContext } from "../../src/app-context.ts";
import { buildServer } from "../../src/apps/api/server.ts";
import { loadEnv } from "../../src/config/env.ts";
import { migrate } from "../../src/db/sqlite.ts";
import { AuditService } from "../../src/modules/audit/service.ts";
import { allowData } from "../../src/modules/monitor/allowlist.ts";
import type { Collection } from "../../src/modules/qrcollect/domain.ts";
import { SqliteCollectionRepository } from "../../src/modules/qrcollect/repository.ts";
import { FieldCipher, maskAccount, parseDataKeys } from "../../src/shared/field-crypto.ts";
import { scrubText } from "../../src/shared/scrub.ts";
import { FakeClock } from "../support/fakes.ts";

// SEC-15 (R16): secrets in free text, personal data at rest, and who ordered a payout. Synthetic data only.
const KEY_A = `k1:${Buffer.alloc(32, 1).toString("base64")}`;
const KEY_B = `k2:${Buffer.alloc(32, 2).toString("base64")}`;
const API_KEY = "clave-de-servicio-de-prueba";

test("SEC-15: monitor events keep only what their type allows and drop secrets that no field name gives away", () => {
  const paid = allowData("qr.paid", { qrId: "q1", paymentId: "p1", amount: "10.00", currency: "BOB", payerName: "ANA PEREZ", payerBank: "BNB", description: "x", extra: "no" });
  assert.deepEqual(Object.keys(paid).sort(), ["amount", "currency", "description", "payerBank", "paymentId", "qrId"], "the payer's name and unlisted keys do not leave");
  const failed = allowData("qr.callback_failed", { qrId: "q", paymentId: "p", attempts: 3, final: true, error: "HTTP 401 Bearer abcdefghijklmnop0123", url: "https://user:pw@hook.test/cb?token=zzz&x=1" });
  assert.match(String(failed.error), /Bearer \[redacted\]/);
  assert.equal(failed.url, "https://[redacted]@hook.test/cb?[redacted]");
  const hex = "0x" + "ab".repeat(32);
  const leak = allowData("vault.disbursement.uncertain", { disbursementId: "d", state: "SUBMITTED", error: `signer ${hex} rejected`, attempts: 1 });
  assert.match(String(leak.error), /\[redacted-hex\]/);
  const tx = allowData("vault.disbursement.transition", { disbursementId: "d", txHash: hex, lastError: null });
  assert.equal(tx.txHash, hex, "a transaction hash in its own field is evidence, not a secret");
  assert.deepEqual(allowData("qr.unknown_type", { a: 1 }), {}, "a type with no entry carries nothing");
  assert.equal(allowData("qr.collection_created", { id: "c", attempts: [{ provider: "baneco", ok: false, error: "password=hunter2" }] }).attempts instanceof Array, true);
  assert.match(JSON.stringify(allowData("qr.collection_created", { id: "c", attempts: [{ error: "password=hunter2" }] })), /password=\[redacted\]/);
  assert.equal(scrubText("sin secretos"), "sin secretos");
});

test("SEC-15: payer data is sealed per row and column, rotates with an older key and still reads rows written before encryption", () => {
  const a = new FieldCipher(parseDataKeys(KEY_A));
  const sealed = a.seal("1234567890", "qr_collections.payer_account:c1")!;
  assert.match(sealed, /^enc:v1:k1:/);
  assert.ok(!sealed.includes("1234567890"));
  assert.equal(a.open(sealed, "qr_collections.payer_account:c1"), "1234567890");
  assert.throws(() => a.open(sealed, "qr_collections.payer_account:c2"), "moved to another row does not open");
  assert.throws(() => a.open(sealed.slice(0, -2) + "AA", "qr_collections.payer_account:c1"), "tampering does not open");
  const rotated = new FieldCipher(parseDataKeys(`${KEY_B},${KEY_A}`));
  assert.equal(rotated.open(sealed, "qr_collections.payer_account:c1"), "1234567890");
  assert.match(rotated.seal("x", "c")!, /^enc:v1:k2:/, "the first key encrypts");
  assert.throws(() => new FieldCipher(parseDataKeys(KEY_B)).open(sealed, "qr_collections.payer_account:c1"), /key k1 is not configured/);
  assert.equal(a.open("texto antiguo", "c"), "texto antiguo");
  assert.equal(a.seal(null, "c"), null);
  assert.throws(() => parseDataKeys("k1:corta"), /32 bytes/);
  assert.equal(maskAccount("1234 5678 9012"), "****9012");
  assert.equal(maskAccount(null), null);
});

function collection(over: Partial<Collection> = {}): Collection {
  return {
    id: "qrc_1", tenantId: "tenant_legacy", reference: "ref-1", provider: "baneco", providerRef: "pr1", providerReference: "r1", amountCents: 1250, currency: "BOB",
    description: "Pedido", singleUse: true, modifyAmount: false, status: "PAID", statusMessage: null, expiresAt: "2026-12-01T10:00:00.000Z", imageBase64: "img", attempts: [],
    paidAmountCents: 1250, paidAt: "2026-12-01T09:00:00.000Z", payerName: "ANA PEREZ", payerBank: "BNB", payerAccount: "1234567890", bankReference: "B-1",
    createdAt: "2026-12-01T08:00:00.000Z", updatedAt: "2026-12-01T09:00:00.000Z", checkedAt: null, ...over,
  };
}
const raw = (db: DatabaseSync, id: string) => db.prepare("SELECT payer_name, payer_bank, payer_account, bank_reference, paid_amount_cents FROM qr_collections WHERE id = ?").get(id) as Record<string, unknown>;

test("SEC-15: the QR repository stores payer data encrypted, reads it back, and removes it after retention without touching the money record", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  migrate(db);
  const repo = new SqliteCollectionRepository(db, new FieldCipher(parseDataKeys(KEY_A)));
  repo.insert(collection());
  repo.insert(collection({ id: "qrc_2", reference: "ref-2", providerRef: "pr2", providerReference: "r2", status: "PENDING", paidAmountCents: null, paidAt: null, payerName: "LUIS", payerBank: null, payerAccount: null, bankReference: null }));
  const stored = JSON.stringify(raw(db, "qrc_1"));
  assert.ok(!/ANA PEREZ|1234567890|BNB/.test(stored), "no personal data in clear in the file");
  assert.equal(raw(db, "qrc_1").bank_reference, "B-1", "the bank reference stays: it is the reconciliation key");
  const back = repo.get("qrc_1")!;
  assert.deepEqual([back.payerName, back.payerBank, back.payerAccount], ["ANA PEREZ", "BNB", "1234567890"]);
  repo.save({ ...back, updatedAt: "2026-12-02T09:00:00.000Z" });
  assert.equal(repo.get("qrc_1")!.payerAccount, "1234567890", "a save keeps it readable");
  assert.throws(() => new SqliteCollectionRepository(db).get("qrc_1"), /TILCAI_DATA_KEYS is not set/, "encrypted data is never read as empty");

  assert.equal(repo.maskPayerData("2026-12-01T00:00:00.000Z"), 0, "inside the window nothing is removed");
  assert.equal(repo.maskPayerData("2027-01-01T00:00:00.000Z"), 1, "only the closed collection");
  const after = repo.get("qrc_1")!;
  assert.deepEqual([after.payerName, after.payerBank, after.payerAccount], [null, null, null]);
  assert.deepEqual([after.paidAmountCents, after.bankReference, after.paidAt], [1250, "B-1", "2026-12-01T09:00:00.000Z"], "amount, reference and date are financial evidence");
  assert.equal(repo.get("qrc_2")!.payerName, "LUIS", "an open collection keeps what it needs");
});

test("SEC-15: the audit chain verifies, detects an edited row, and refuses updates and deletes", () => {
  const db = new DatabaseSync(":memory:");
  migrate(db);
  const audit = new AuditService(db, new FakeClock(), Buffer.alloc(32, 9));
  assert.deepEqual(audit.verify(), { ok: true, checked: 0 });
  for (let i = 0; i < 3; i++) audit.record({ action: "vault.disburse", outcome: "REQUESTED", actor: "credential", credentialId: "key_1", amount: `${i + 1}.00`, destination: "0xabc", idempotencyKey: `k-${i}` });
  assert.deepEqual(audit.verify(), { ok: true, checked: 3 });
  const rows = audit.list();
  assert.equal(rows[1]!.prevHash, rows[0]!.hash);
  assert.notEqual(rows[0]!.idempotencyKeyHash, "k-0", "the idempotency key is stored hashed");
  assert.throws(() => db.exec("UPDATE audit_log SET amount = '9' WHERE seq = 2"), /append-only/);
  assert.throws(() => db.exec("DELETE FROM audit_log WHERE seq = 2"), /append-only/);
  db.exec("DROP TRIGGER audit_log_no_update");
  db.exec("UPDATE audit_log SET amount = '999.00' WHERE seq = 2");
  assert.deepEqual(audit.verify(), { ok: false, checked: 1, brokenAt: 2 }, "a rewritten row breaks the chain at that row");
  assert.notEqual(audit.sourceHash("203.0.113.7"), new AuditService(db, new FakeClock(), null).sourceHash("203.0.113.7"), "the address hash is keyed when a data key exists");
});

test("SEC-15: a payout order is attributed to its credential before it runs, refusals are audited once per window, and only the operator reads the trail", async (t) => {
  const ctx = createAppContext("api", loadEnv({ DATABASE_PATH: ":memory:", LOG_LEVEL: "fatal", TILCAI_API_KEYS: API_KEY, TILCAI_DATA_KEYS: KEY_A }));
  const app = buildServer(ctx);
  t.after(async () => { await app.close(); ctx.resources.stop(); ctx.db.close(); });
  const op = { authorization: `Bearer ${API_KEY}` };
  const tenant = await ctx.tenants.createTenant({ name: "Comercio" });
  const issued = await ctx.tenants.issueKey(tenant.id, { label: "k", scopes: ["accounts:read"] });
  const other = { authorization: `Bearer ${issued.key}` };

  // Refusals: the same one five times is one row with the rest counted next time; a different credential is its own row.
  for (let i = 0; i < 5; i++) assert.equal((await app.inject({ url: "/v1/accounts", headers: { authorization: "Bearer nope" } })).statusCode, 401);
  assert.equal((await app.inject({ method: "POST", url: "/v1/accounts", headers: other, payload: {} })).statusCode, 403);
  // The operator order: the vault is not configured here, but the order is still attributed and its outcome recorded.
  const order = await app.inject({ method: "POST", url: "/v1/vault/disbursements", headers: { ...op, "idempotency-key": "idem-1" }, payload: { to: "0x" + "11".repeat(20), amount: "10.5", network: "eip155:43113" } });
  assert.ok(order.statusCode >= 400);

  const trail = (await app.inject({ url: "/v1/audit", headers: op })).json() as { entries: Array<Record<string, any>> };
  const denied = trail.entries.filter((e) => e.action === "auth.denied");
  assert.equal(denied.filter((e) => e.status === 401).length, 1, "five identical 401 are one row");
  const forbidden = denied.find((e) => e.status === 403)!;
  assert.equal(forbidden.credentialId, issued.info.id);
  const orders = trail.entries.filter((e) => e.action === "vault.disburse");
  assert.deepEqual(orders.map((e) => e.outcome), ["REQUESTED", "REJECTED"]);
  assert.equal(orders[0]!.credentialSource, "env", "TILCAI_API_KEYS credentials are attributed by id");
  assert.equal(orders[0]!.destination, "0x" + "11".repeat(20));
  assert.equal(orders[0]!.amount, "10.5");
  assert.ok(orders[0]!.credentialId);
  assert.ok(!JSON.stringify(trail).includes(API_KEY) && !JSON.stringify(trail).includes(issued.key), "no credential in the trail");
  assert.deepEqual((await app.inject({ url: "/v1/audit/verify", headers: op })).json().ok, true);

  assert.equal((await app.inject({ url: "/v1/audit", headers: other })).statusCode, 403);
  assert.equal((await app.inject({ url: "/v1/%61udit", headers: other })).statusCode, 403, "an encoded path does not get around the operator check");
  assert.equal((await app.inject({ url: "/v1/audit/verify", headers: other })).statusCode, 403);

  // Fail closed: no record, no order.
  const before = ctx.audit.head()!.seq;
  (ctx.audit as unknown as { record: () => never }).record = () => { throw new Error("disk full"); };
  const refused = await app.inject({ method: "POST", url: "/v1/vault/disbursements", headers: { ...op, "idempotency-key": "idem-2" }, payload: { to: "0x" + "11".repeat(20), amount: "1" } });
  assert.equal(refused.statusCode, 503);
  assert.equal(ctx.audit.head()!.seq, before);
});
