import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { parseVaultDisburseInput, type VaultIdentity } from "tilcai-core/vault";
import { loadEnv } from "../../src/config/env.ts";
import { networks } from "../../src/config/networks.ts";
import { openDatabase } from "../../src/db/sqlite.ts";
import { DomainError } from "../../src/shared/errors.ts";
import { silentLogger } from "../../src/shared/log.ts";
import { SqliteBusinessVaultAdmin } from "../../src/modules/tenants/business-vaults.ts";
import { logicalVaultId, resolveActiveVaultIdentity, vaultIdentityOf } from "../../src/modules/tenants/business-vault-identity.ts";
import { SqliteTenantRegistry } from "../../src/modules/tenants/registry.ts";
import type { TenantId } from "../../src/modules/tenants/ports.ts";
import { SqliteVaultRepository } from "../../src/modules/vault/repository.ts";
import { VaultDisbursementService } from "../../src/modules/vault/service.ts";
import { FakeClock } from "../support/fakes.ts";
import { disbursementIdBytes32 } from "../../src/modules/vault/disbursement-id.ts";
import { BUYER, ENABLED_VAULT_POLICY, FakeVault, FakeVaultSubmitter, RELAYER } from "../support/vault-fakes.ts";

// INF-03 · aislamiento financiero sobre Core 0.3.0 y el registro de INF-01.
// Direcciones sintéticas: ningún vault real ni fondos. Dos vaults de prueba en la misma red (Fuji).
const fuji = networks(loadEnv({})).avalancheFuji;
const ASSET_ID = `${fuji.id}/erc20:${fuji.usdc.address.toLowerCase()}`;
const ADDRESS = (n: number) => `0x${"0".repeat(38)}${n.toString(16).padStart(2, "0")}` as const;
const EVIDENCE = { source: "unit-test", reference: "fictitious administrative registration" };
const AMOUNT = "10500000";

async function world(t: TestContext) {
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  const clock = new FakeClock();
  const tenants = new SqliteTenantRegistry(db, clock);
  const registry = new SqliteBusinessVaultAdmin(db, clock);
  const t1 = (await tenants.createTenant({ name: "Tenant one fixture" })).id;
  const t2 = (await tenants.createTenant({ name: "Tenant two fixture" })).id;
  const slot = (tenantId: TenantId) => ({ tenantId, environment: "testnet" as const, network: fuji.id, assetId: ASSET_ID });
  const register = (tenantId: TenantId, n: number) =>
    registry.addVault({ ...slot(tenantId), address: ADDRESS(n), evidence: EVIDENCE });
  const identity = (tenantId: TenantId) => resolveActiveVaultIdentity(registry, slot(tenantId), fuji.usdc.decimals);
  /** A service bound to one physical vault; every service shares the same database, as in production. */
  const service = (id: VaultIdentity, vault = new FakeVault(id.address as `0x${string}`), repoDb = db) => {
    const submitter = new FakeVaultSubmitter(vault);
    const svc = new VaultDisbursementService({
      repo: new SqliteVaultRepository(repoDb), vault, submitter, network: fuji, identity: id, policy: ENABLED_VAULT_POLICY,
      clock, log: silentLogger, options: { pollMs: 1000, minConfirmations: 1 },
    });
    return { svc, vault, submitter };
  };
  const request = (id: VaultIdentity, overrides: Record<string, unknown> = {}) => parseVaultDisburseInput({
    schema: "tilcai-payments-v2", vaultId: id.vaultId, asset: id.asset, to: BUYER, amountAtomic: AMOUNT,
    externalRef: "purchase:1", idempotencyKey: "key-isolation-01", ...overrides,
  });
  return { db, clock, registry, t1, t2, register, identity, service, request, slot };
}
/** Un ciclo del worker: avanza el reloj hasta la próxima revisión de ese vault y procesa solo lo suyo. */
async function cycle(w: { clock: FakeClock; db: ReturnType<typeof openDatabase> }, svc: VaultDisbursementService, limit = 20) {
  w.clock.advance(61_000);
  return svc.processDue(limit);
}
const code = (c: string) => (e: unknown) => { assert.ok(e instanceof DomainError); assert.equal(e.contract.code, c); return true; };

test("la identidad se resuelve desde el registro: versión, dirección y activo; el vaultId lógico sobrevive a la rotación", async (t) => {
  const w = await world(t);
  const v1 = await w.register(w.t1, 0xa1);
  const id1 = await w.identity(w.t1);
  assert.equal(id1.version, 1);
  assert.equal(id1.address, ADDRESS(0xa1));
  assert.equal(id1.environment, "testnet");
  assert.equal(id1.asset.contract, fuji.usdc.address.toLowerCase());
  assert.equal(id1.vaultId, logicalVaultId({ ...w.slot(w.t1) }));
  await w.registry.retireVault(v1.id);
  await assert.rejects(w.identity(w.t1), code("INVALID_INPUT"), "un vault retirado no se resuelve para altas nuevas");
  await w.register(w.t1, 0xa2);
  const id2 = await w.identity(w.t1);
  assert.equal(id2.version, 2);
  assert.equal(id2.address, ADDRESS(0xa2));
  assert.equal(id2.vaultId, id1.vaultId, "misma identidad lógica");
  assert.notEqual(id2.address, id1.address);
});

test("el vaultId lógico es distinto por tenant, entorno, red y activo, y solo se resuelven vaults EVM ERC-20", async (t) => {
  const w = await world(t);
  const base = w.slot(w.t1);
  const ids = new Set([
    logicalVaultId(base), logicalVaultId({ ...base, tenantId: w.t2 }),
    logicalVaultId({ ...base, environment: "mainnet" }), logicalVaultId({ ...base, network: "eip155:43114" }),
    logicalVaultId({ ...base, assetId: `${fuji.id}/erc20:0x${"0".repeat(38)}ab` }),
  ]);
  assert.equal(ids.size, 5);
  const v = await w.register(w.t1, 0xa1);
  assert.throws(() => vaultIdentityOf({ ...v, network: "stellar:testnet", assetId: "stellar:testnet/sac:CX" }, 6), code("INVALID_INPUT"));
  await assert.rejects(w.identity(w.t2), code("INVALID_INPUT"), "otro tenant no resuelve el vault de este");
});

test("la rotación conserva la identidad original de obligaciones e intentos y no reescribe ID, importe ni eventos", async (t) => {
  const w = await world(t);
  const v1 = await w.register(w.t1, 0xa1);
  const id1 = await w.identity(w.t1);
  const a = w.service(id1);
  const first = (await a.svc.create(w.request(id1), w.t1)).disbursement;
  await a.svc.step(first); // intento ACCEPTED/CONFIRMED sobre el vault A
  const before = { body: JSON.stringify(a.svc.mustGet(first.id)), events: JSON.stringify(a.svc.view(first.id).events) };
  await w.registry.retireVault(v1.id);
  await w.register(w.t1, 0xa2);
  const id2 = await w.identity(w.t1);
  const b = w.service(id2);
  const second = (await b.svc.create(w.request(id2, { externalRef: "purchase:2", idempotencyKey: "key-isolation-02" }), w.t1)).disbursement;
  assert.equal(second.vault.version, 2);
  assert.equal(second.vault.address, ADDRESS(0xa2));
  assert.equal(second.vault.vaultId, first.vault.vaultId);
  const kept = a.svc.mustGet(first.id);
  assert.equal(kept.vault.version, 1);
  assert.equal(kept.vault.address, ADDRESS(0xa1));
  assert.equal(kept.id, first.id);
  assert.equal(kept.amountAtomic, AMOUNT);
  assert.equal(JSON.stringify(kept), before.body, "la obligación no cambia con la rotación");
  assert.equal(JSON.stringify(a.svc.view(first.id).events), before.events, "los eventos tampoco");
});

test("el replay no consulta el vault activo: sobrevive a la rotación y a un vault nuevo caído; un payload alterado es conflicto", async (t) => {
  const w = await world(t);
  const v1 = await w.register(w.t1, 0xa1);
  const id1 = await w.identity(w.t1);
  const first = (await w.service(id1).svc.create(w.request(id1), w.t1)).disbursement;
  await w.registry.retireVault(v1.id);
  await w.register(w.t1, 0xa2);
  const id2 = await w.identity(w.t1);
  const b = w.service(id2);
  b.vault.status = async () => { throw new Error("vault B is down"); };
  const replay = await b.svc.create(w.request(id2), w.t1);
  assert.equal(replay.httpStatus, 200);
  assert.equal(replay.replayed, true);
  assert.equal(replay.disbursement.id, first.id, "devuelve la obligación original, no una nueva");
  assert.equal(replay.disbursement.vault.address, ADDRESS(0xa1));
  await assert.rejects(b.svc.create(w.request(id2, { amountAtomic: "10500001" }), w.t1), code("IDEMPOTENCY_CONFLICT"));
  await assert.rejects(b.svc.create(w.request(id2, { to: ADDRESS(0xbb) }), w.t1), code("IDEMPOTENCY_CONFLICT"));
  await assert.rejects(b.svc.create(w.request(id2, { externalRef: "purchase:other" }), w.t1), code("IDEMPOTENCY_CONFLICT"));
  assert.equal((await b.svc.create(w.request(id2), w.t1)).disbursement.id, first.id, "el conflicto no cambió nada");
});

test("dos tenants pueden usar la misma clave y la misma referencia sin colisión, y cada uno solo ve lo suyo", async (t) => {
  const w = await world(t);
  await w.register(w.t1, 0xa1);
  await w.register(w.t2, 0xc1);
  const [i1, i2] = [await w.identity(w.t1), await w.identity(w.t2)];
  const [s1, s2] = [w.service(i1), w.service(i2)];
  const one = await s1.svc.create(w.request(i1), w.t1);
  const two = await s2.svc.create(w.request(i2), w.t2);
  assert.equal(one.httpStatus, 201);
  assert.equal(two.httpStatus, 201);
  assert.notEqual(one.disbursement.id, two.disbursement.id);
  assert.equal(one.disbursement.tenantId, w.t1);
  assert.equal(two.disbursement.tenantId, w.t2);
  assert.equal((await s1.svc.create(w.request(i1), w.t1)).disbursement.id, one.disbursement.id);
  assert.equal((await s2.svc.create(w.request(i2), w.t2)).disbursement.id, two.disbursement.id);
  assert.throws(() => s1.svc.mustGet(two.disbursement.id, w.t1), code("NOT_FOUND"));
  assert.throws(() => s2.svc.view(one.disbursement.id, w.t2), code("NOT_FOUND"));
});

test("la referencia comercial impide un segundo payout tras la rotación, aunque cambie la clave de idempotencia", async (t) => {
  const w = await world(t);
  const v1 = await w.register(w.t1, 0xa1);
  const id1 = await w.identity(w.t1);
  const a = w.service(id1);
  const first = (await a.svc.create(w.request(id1), w.t1)).disbursement;
  await w.registry.retireVault(v1.id);
  await w.register(w.t1, 0xa2);
  const id2 = await w.identity(w.t1);
  const b = w.service(id2);
  await assert.rejects(
    b.svc.create(w.request(id2, { idempotencyKey: "key-isolation-99" }), w.t1),
    code("DUPLICATE"),
  );
  await b.svc.processDue();
  assert.equal(b.submitter.submits.length, 0, "el vault nuevo no envió nada");
  assert.equal(b.svc.mustGet(first.id).vault.address, ADDRESS(0xa1));
  const rows = w.db.prepare("SELECT count(*) AS n FROM vault_payments WHERE tenant=? AND external_ref=?").get(w.t1, "purchase:1") as { n: number };
  assert.equal(rows.n, 1);
  // Otro tenant sí puede usar esa referencia: la unicidad es por tenant y entorno.
  await w.register(w.t2, 0xc1);
  const i2 = await w.identity(w.t2);
  assert.equal((await w.service(i2).svc.create(w.request(i2, { idempotencyKey: "key-isolation-99" }), w.t2)).httpStatus, 201);
});

test("la garantía de referencia única por tenant/entorno sigue declarada en el esquema (sin cambio de índice)", async (t) => {
  const w = await world(t);
  const unique = (w.db.prepare("PRAGMA index_list(vault_payments)").all() as { name: string; unique: number }[])
    .filter((i) => i.unique === 1)
    .map((i) => (w.db.prepare(`PRAGMA index_info(${JSON.stringify(i.name)})`).all() as { name: string }[]).map((c) => c.name).join(","));
  assert.ok(unique.includes("tenant,environment,external_ref"), unique.join(" | "));
  assert.ok(unique.includes("namespace"));
});

test("la capacidad es del vault físico: la reserva de A no consume la de B y una obligación fallida conserva su reserva", async (t) => {
  const w = await world(t);
  const v1 = await w.register(w.t1, 0xa1);
  const id1 = await w.identity(w.t1);
  const a = w.service(id1);
  a.vault.dailyLimit = 15_000_000n; // cabe una sola obligación de 10,5 USDC
  await a.svc.create(w.request(id1), w.t1);
  await assert.rejects(a.svc.create(w.request(id1, { externalRef: "purchase:2", idempotencyKey: "key-isolation-02" }), w.t1), code("PAYMENT_LIMIT"));
  await w.registry.retireVault(v1.id);
  await w.register(w.t1, 0xa2);
  const id2 = await w.identity(w.t1);
  const b = w.service(id2);
  const ok = await b.svc.create(w.request(id2, { externalRef: "purchase:2", idempotencyKey: "key-isolation-02" }), w.t1);
  assert.equal(ok.httpStatus, 201, "el límite diario de A no limita a B");
  const repo = new SqliteVaultRepository(w.db);
  assert.equal(repo.pendingAtomic(ADDRESS(0xa1), fuji.id, id1.asset), 10_500_000n);
  assert.equal(repo.pendingAtomic(ADDRESS(0xa2), fuji.id, id2.asset), 10_500_000n);
  const other = { ...id1.asset, contract: `0x${"0".repeat(38)}ee` };
  assert.equal(repo.pendingAtomic(ADDRESS(0xa1), fuji.id, other), 0n, "otro activo no comparte capacidad");
  assert.equal(repo.capacityRevision(fuji.id, ADDRESS(0xa1), other), 0);
});

test("una obligación fallida conserva su reserva hasta una liberación explícita y sigue contando en la capacidad de su vault", async (t) => {
  const w = await world(t);
  await w.register(w.t1, 0xa1);
  const id1 = await w.identity(w.t1);
  const a = w.service(id1);
  const svc = new VaultDisbursementService({
    repo: new SqliteVaultRepository(w.db), vault: a.vault, submitter: a.submitter, network: fuji, identity: id1,
    policy: ENABLED_VAULT_POLICY, clock: w.clock, log: silentLogger, options: { pollMs: 1000, minConfirmations: 1, maxAttempts: 1 },
  });
  a.submitter.failNextSubmit = "rejected";
  const d = (await svc.create(w.request(id1), w.t1)).disbursement;
  await svc.step(d);
  const failed = svc.mustGet(d.id);
  assert.equal(failed.status, "FAILED");
  assert.equal(failed.reservation.state, "HELD");
  assert.equal(new SqliteVaultRepository(w.db).pendingAtomic(ADDRESS(0xa1), fuji.id, id1.asset), 10_500_000n);
  assert.equal((await svc.status()).pendingAtomic, 10_500_000n);
});

test("la cola de trabajo es por vault: el vault nuevo no toca ni desplaza las obligaciones congeladas al anterior", async (t) => {
  const w = await world(t);
  const v1 = await w.register(w.t1, 0xa1);
  const id1 = await w.identity(w.t1);
  const a = w.service(id1);
  const old = (await a.svc.create(w.request(id1), w.t1)).disbursement;
  w.clock.advance(1000);
  await w.registry.retireVault(v1.id);
  await w.register(w.t1, 0xa2);
  const id2 = await w.identity(w.t1);
  const b = w.service(id2);
  const fresh = (await b.svc.create(w.request(id2, { externalRef: "purchase:2", idempotencyKey: "key-isolation-02" }), w.t1)).disbursement;
  w.clock.advance(5000);
  const repo = new SqliteVaultRepository(w.db);
  const now = w.clock.now().toISOString();
  assert.deepEqual(repo.listDue(now, 10, fuji.id, { address: id2.address, asset: id2.asset }).map((x) => x.disbursement.id), [fresh.id]);
  assert.deepEqual(repo.listDue(now, 10, fuji.id, { address: id1.address, asset: id1.asset }).map((x) => x.disbursement.id), [old.id]);
  assert.equal(repo.listDue(now, 10, fuji.id).length, 2, "sin filtro conserva el comportamiento anterior");
  // Con un solo cupo, la obligación más antigua del vault anterior no debe ocupar el turno del nuevo.
  assert.equal(await cycle(w, b.svc, 1), 1);
  assert.equal(await cycle(w, b.svc, 1), 1);
  assert.equal(b.svc.mustGet(old.id).attempts.length, 0, "B no intentó nada sobre la obligación de A");
  assert.equal(b.svc.mustGet(fresh.id).status, "SETTLED");
  assert.equal(b.submitter.submits.length, 1);
  assert.equal(b.submitter.submits[0]!.to, b.vault.address(), "B solo envía a su propio vault");
  assert.equal(a.submitter.submits.length, 0, "A aún no actuó");
  await cycle(w, a.svc);
  await cycle(w, a.svc);
  assert.equal(a.svc.mustGet(old.id).status, "SETTLED", "el vault original termina lo suyo");
  assert.equal(a.submitter.submits.length, 1);
  assert.equal(a.submitter.submits[0]!.to, a.vault.address());
});

test("crash tras la admisión y rotación: al reiniciar cada vault retoma solo lo suyo y paga una única vez", async (t) => {
  const w = await world(t);
  const v1 = await w.register(w.t1, 0xa1);
  const id1 = await w.identity(w.t1);
  const a = w.service(id1);
  const old = (await a.svc.create(w.request(id1), w.t1)).disbursement; // el proceso muere aquí: nadie envió nada
  assert.equal(a.submitter.submits.length, 0);
  await w.registry.retireVault(v1.id);
  await w.register(w.t1, 0xa2);
  const id2 = await w.identity(w.t1);
  // «Reinicio»: servicios nuevos sobre la misma base y los mismos vaults.
  const restartedB = w.service(id2);
  const restartedA = w.service(id1, a.vault);
  assert.equal(await cycle(w, restartedB.svc), 0, "el vault nuevo no hereda trabajo ajeno");
  assert.equal(restartedB.submitter.submits.length, 0);
  assert.equal(await cycle(w, restartedA.svc), 1);
  await cycle(w, restartedA.svc);
  assert.equal(restartedA.svc.mustGet(old.id).status, "SETTLED");
  assert.equal(restartedA.submitter.submits.length, 1);
  assert.equal(a.vault.paid.size, 1, "una sola vez en cadena");
  assert.equal(await cycle(w, restartedA.svc), 0, "nada más que hacer");
  assert.equal(a.vault.paid.size, 1);
  assert.equal(restartedB.submitter.submits.length, 0);
});

test("concurrencia entre tenants sobre el mismo vault físico: con capacidad para una sola, solo una admisión gana", async (t) => {
  const w = await world(t);
  await w.register(w.t1, 0xa1);
  const id = await w.identity(w.t1);
  const shared = w.service(id);
  shared.vault.dailyLimit = 15_000_000n;
  const sameVault = w.service(id, shared.vault);
  const results = await Promise.allSettled([
    shared.svc.create(w.request(id, { externalRef: "t1:1", idempotencyKey: "key-concurrent-01" }), w.t1),
    sameVault.svc.create(w.request(id, { externalRef: "t2:1", idempotencyKey: "key-concurrent-02" }), w.t2),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
  const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
  assert.ok(rejected.reason instanceof DomainError);
  assert.match(rejected.reason.contract.code, /PAYMENT_LIMIT|SERVICE_UNAVAILABLE/);
  assert.equal(new SqliteVaultRepository(w.db).pendingAtomic(id.address, fuji.id, id.asset), 10_500_000n);
});

test("la misma solicitud concurrente de un mismo tenant produce una sola obligación y un replay", async (t) => {
  const w = await world(t);
  await w.register(w.t1, 0xa1);
  const id = await w.identity(w.t1);
  const { svc } = w.service(id);
  const results = await Promise.all([svc.create(w.request(id), w.t1), svc.create(w.request(id), w.t1)]);
  assert.deepEqual(results.map((r) => r.httpStatus).sort(), [200, 201]);
  assert.equal(results[0]!.disbursement.id, results[1]!.disbursement.id);
  assert.equal((w.db.prepare("SELECT count(*) AS n FROM vault_payments").get() as { n: number }).n, 1);
});

// --- Liberación explícita y verificada de la reserva de una obligación fallida -------------------------------------

/** Una obligación FAILED (único intento rechazado, maxAttempts 1) cuya reserva sigue HELD. */
async function failed(w: Awaited<ReturnType<typeof world>>, id: VaultIdentity, vault = new FakeVault(id.address as `0x${string}`)) {
  const submitter = new FakeVaultSubmitter(vault);
  const svc = new VaultDisbursementService({
    repo: new SqliteVaultRepository(w.db), vault, submitter, network: fuji, identity: id, policy: ENABLED_VAULT_POLICY,
    clock: w.clock, log: silentLogger, options: { pollMs: 1000, minConfirmations: 1, maxAttempts: 1 },
  });
  submitter.failNextSubmit = "rejected";
  const d = (await svc.create(w.request(id), w.t1)).disbursement;
  await svc.step(d);
  assert.equal(svc.mustGet(d.id).status, "FAILED");
  assert.equal(svc.mustGet(d.id).reservation.state, "HELD");
  return { svc, vault, submitter, d };
}

test("la liberación verificada libera la capacidad, conserva el estado FAILED y deja la referencia comercial usada", async (t) => {
  const w = await world(t);
  await w.register(w.t1, 0xa1);
  const id = await w.identity(w.t1);
  const { svc, vault, d } = await failed(w, id);
  vault.dailyLimit = 15_000_000n; // con la reserva retenida no cabe otra obligación
  await assert.rejects(svc.create(w.request(id, { externalRef: "purchase:2", idempotencyKey: "key-isolation-02" }), w.t1), code("PAYMENT_LIMIT"));
  const repo = new SqliteVaultRepository(w.db);
  const before = repo.capacityRevision(fuji.id, id.address, id.asset);
  w.clock.advance(1000);
  const released = await svc.releaseReservation(d.id, "ops-ticket-0001", w.t1);
  assert.equal(released.status, "FAILED", "liberar la reserva no reescribe el fallo");
  assert.equal(released.reservation.state, "RELEASED");
  assert.deepEqual({ reason: released.reservation.release?.reason, reference: released.reservation.release?.reference },
    { reason: "NO_LIABILITY", reference: "ops-ticket-0001" });
  assert.equal(released.amountAtomic, d.amountAtomic);
  assert.equal(repo.pendingAtomic(id.address, fuji.id, id.asset), 0n);
  assert.equal(repo.capacityRevision(fuji.id, id.address, id.asset), before + 1, "la revisión de capacidad cambia");
  assert.ok(svc.view(d.id).events.some((e) => e.type === "RELEASE_RESERVATION"));
  assert.equal((await svc.create(w.request(id, { externalRef: "purchase:2", idempotencyKey: "key-isolation-02" }), w.t1)).httpStatus, 201, "la capacidad liberada se puede usar");
  vault.dailyLimit = 500_000_000n; // con capacidad de sobra, lo que rechaza es la referencia (sin capacidad sería PAYMENT_LIMIT: tampoco habría pago)
  await assert.rejects(svc.create(w.request(id, { idempotencyKey: "key-isolation-99" }), w.t1), code("DUPLICATE"), "la referencia sigue usada: no hay segundo payout");
  assert.equal((await svc.create(w.request(id), w.t1)).disbursement.id, d.id, "el replay devuelve la obligación original");
});

test("no se libera si la cadena muestra el pago, ni si la obligación no está FAILED/HELD, ni dos veces", async (t) => {
  const w = await world(t);
  await w.register(w.t1, 0xa1);
  const id = await w.identity(w.t1);
  const paid = await failed(w, id);
  paid.vault.execute(RELAYER, paid.vault.encodeDisburse(disbursementIdBytes32(paid.d.id), BUYER, BigInt(paid.d.amountAtomic)));
  await assert.rejects(paid.svc.releaseReservation(paid.d.id, "ops-ticket-0002", w.t1), code("INVALID_STATE_TRANSITION"));
  assert.equal(paid.svc.mustGet(paid.d.id).reservation.state, "HELD", "un pago en cadena nunca libera la reserva");

  const w2 = await world(t);
  await w2.register(w2.t1, 0xa1);
  const id2 = await w2.identity(w2.t1);
  const live = w2.service(id2);
  const pending = (await live.svc.create(w2.request(id2), w2.t1)).disbursement;
  await assert.rejects(live.svc.releaseReservation(pending.id, "ops-ticket-0003", w2.t1), code("INVALID_STATE_TRANSITION"), "PENDING");
  await live.svc.step(pending);
  w2.clock.advance(61_000);
  await live.svc.processDue();
  assert.equal(live.svc.mustGet(pending.id).status, "SETTLED");
  await assert.rejects(live.svc.releaseReservation(pending.id, "ops-ticket-0003", w2.t1), code("INVALID_STATE_TRANSITION"), "SETTLED");

  const w3 = await world(t);
  await w3.register(w3.t1, 0xa1);
  const id3 = await w3.identity(w3.t1);
  const twice = await failed(w3, id3);
  await twice.svc.releaseReservation(twice.d.id, "ops-ticket-0004", w3.t1);
  await assert.rejects(twice.svc.releaseReservation(twice.d.id, "ops-ticket-0005", w3.t1), code("INVALID_STATE_TRANSITION"), "ya liberada");
  assert.equal(twice.svc.mustGet(twice.d.id).reservation.release?.reference, "ops-ticket-0004", "la primera liberación no se reescribe");
});

test("la liberación valida la referencia, el tenant y que el servicio sea el del vault congelado de la obligación", async (t) => {
  const w = await world(t);
  const v1 = await w.register(w.t1, 0xa1);
  await w.register(w.t2, 0xc1);
  const id = await w.identity(w.t1);
  const { svc, d } = await failed(w, id);
  for (const bad of ["", " padded ", "x".repeat(257)]) await assert.rejects(svc.releaseReservation(d.id, bad, w.t1), code("INVALID_INPUT"));
  await assert.rejects(svc.releaseReservation(d.id, "ops-ticket-0006", w.t2), code("NOT_FOUND"), "otro tenant no libera");
  // Tras rotar, el servicio del vault nuevo no puede liberar lo congelado al anterior.
  await w.registry.retireVault(v1.id);
  await w.register(w.t1, 0xa2);
  const next = w.service(await w.identity(w.t1));
  await assert.rejects(next.svc.releaseReservation(d.id, "ops-ticket-0007", w.t1), code("SERVICE_UNAVAILABLE"));
  assert.equal(svc.mustGet(d.id).reservation.state, "HELD");
  assert.equal((await svc.releaseReservation(d.id, "ops-ticket-0007", w.t1)).reservation.state, "RELEASED", "el vault original sí puede");
});
