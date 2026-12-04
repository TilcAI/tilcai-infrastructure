import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { parseVaultDisburseInput } from "tilcai-core/vault";
import { createAppContext } from "../../src/app-context.ts";
import { buildServer } from "../../src/apps/api/server.ts";
import { loadEnv } from "../../src/config/env.ts";
import { networks } from "../../src/config/networks.ts";
import { openDatabase } from "../../src/db/sqlite.ts";
import { DomainError } from "../../src/shared/errors.ts";
import { silentLogger } from "../../src/shared/log.ts";
import { ChainIndexer } from "../../src/modules/indexer/service.ts";
import { SqliteChainIndex } from "../../src/modules/indexer/repository.ts";
import type { IndexTarget } from "../../src/modules/indexer/ports.ts";
import { SqliteVaultRepository } from "../../src/modules/vault/repository.ts";
import { VaultDisbursementService } from "../../src/modules/vault/service.ts";
import { disbursementIdBytes32 } from "../../src/modules/vault/disbursement-id.ts";
import type { Hex } from "../../src/shared/hex.ts";
import { FakeClock } from "../support/fakes.ts";
import { FakeChain } from "../support/fake-chain.ts";
import { BUYER, ENABLED_VAULT_POLICY, FakeVault, FakeVaultSubmitter, VAULT } from "../support/vault-fakes.ts";

// INF-06 · índice durable de movimientos del vault y recuperación tras caídas largas.
// Cadena y relayer son dobles: ningún RPC real, ningún vault ni fondos.
const fuji = networks(loadEnv({})).avalancheFuji;
const TOKEN = fuji.usdc.address.toLowerCase() as Hex;
const OTHER_TOKEN = `0x${"0".repeat(38)}ee` as Hex;
const USER = `0x${"0".repeat(38)}11` as Hex;
const OWNER = `0x${"0".repeat(38)}22` as Hex;
const STRANGER = `0x${"0".repeat(38)}33` as Hex;
const START = 100n;
const T0 = "tenant_legacy";
const target = (over: Partial<IndexTarget> = {}): IndexTarget => ({ tenantId: T0, network: fuji.id, asset: TOKEN, vault: VAULT, startBlock: START, ...over });
const code = (c: string) => (e: unknown) => { assert.ok(e instanceof DomainError); assert.equal(e.contract.code, c); return true; };

function world(t: TestContext, opts: { minConfirmations?: number; maxBatches?: number } = {}) {
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  const clock = new FakeClock();
  const chain = new FakeChain();
  chain.headBlock = 120n;
  const repo = new SqliteChainIndex(db);
  const t0 = target();
  const build = () => new ChainIndexer({
    repo, source: () => chain, logRange: () => 100, targets: async () => [t0], clock, log: silentLogger,
    options: { minConfirmations: opts.minConfirmations ?? 3, maxBatches: opts.maxBatches ?? 10, backoffBaseMs: 5000, backoffMaxMs: 60_000 },
  });
  const key = { network: fuji.id, asset: TOKEN, vault: VAULT };
  return { db, clock, chain, repo, indexer: build(), build, t0, key };
}

test("indexa recarga, cobro y retiro: el Transfer de salida se enlaza al Disbursed/Withdrawn y no cuenta como un segundo hecho", async (t) => {
  const w = world(t);
  w.chain.transfer(105n, TOKEN, USER, VAULT, 50_000_000n);
  w.chain.disbursed(106n, VAULT, TOKEN, `0x${"ab".repeat(32)}`, BUYER, 10_000_000n);
  w.chain.withdrawn(107n, VAULT, TOKEN, OWNER, 5_000_000n);
  w.chain.transfer(108n, TOKEN, VAULT, STRANGER, 1n); // sale sin evento que lo explique
  w.chain.transfer(109n, OTHER_TOKEN, USER, VAULT, 999n); // otro token: no es de este activo
  assert.equal((await w.indexer.scan(w.t0)).ok, true);
  const s = w.indexer.summary(w.t0);
  assert.equal(s.totals.recharged, 50_000_000n);
  assert.equal(s.totals.disbursed, 10_000_000n);
  assert.equal(s.totals.withdrawn, 5_000_000n);
  assert.equal(s.totals.unexplainedOut, 1n, "una salida sin explicación se ve pero no se suma");
  const kinds = s.events.map((e) => e.kind).sort();
  assert.deepEqual(kinds, ["PAYOUT", "RECHARGE", "TRANSFER_OUT", "TRANSFER_OUT", "TRANSFER_OUT_UNEXPLAINED", "WITHDRAWAL"]);
  assert.equal(s.events.find((e) => e.kind === "PAYOUT")!.disbursementId, `0x${"ab".repeat(32)}`);
});

test("el cursor es durable: otra instancia sobre la misma base continúa sin releer y el mismo log no se cuenta dos veces", async (t) => {
  const w = world(t);
  w.chain.transfer(105n, TOKEN, USER, VAULT, 7n);
  await w.indexer.scan(w.t0);
  const cursor = w.repo.cursor(w.key)!;
  assert.equal(cursor.nextBlock, 119n, "head 120 con 3 confirmaciones: lo indexado llega hasta 118");
  const restarted = w.build();
  w.chain.logCalls.length = 0;
  await restarted.scan(w.t0);
  assert.equal(w.chain.logCalls.length, 0, "sin bloques nuevos finales no se consulta nada");
  w.chain.headBlock = 130n;
  w.chain.transfer(125n, TOKEN, USER, VAULT, 3n);
  await restarted.scan(w.t0);
  assert.equal(w.chain.logCalls[0]!.from, 119n, "retoma donde quedó, sin reescanear el historial");
  assert.equal(restarted.summary(w.t0).totals.recharged, 10n);
  const dup = w.repo.events(w.key).map((e) => ({ ...e }));
  assert.equal(w.repo.insertEvents(dup, "2026-12-03T00:00:00.000Z"), 0, "dedupe por red+activo+vault+txHash+logIndex");
});

test("un 429 a mitad de lote no adelanta el cursor ni pierde datos: se reintenta tras el backoff", async (t) => {
  const w = world(t);
  w.chain.headBlock = 400n;
  for (const [b, n] of [[150n, 1n], [250n, 2n], [350n, 4n]] as const) w.chain.transfer(b, TOKEN, USER, VAULT, n);
  w.chain.failOnLogCall = 7; // primera consulta de la tercera ventana
  const first = await w.indexer.scan(w.t0);
  assert.equal(first.ok, false);
  const c = w.repo.cursor(w.key)!;
  assert.equal(c.nextBlock, 300n, "las dos ventanas completas quedaron; la fallida no avanza");
  assert.equal(c.failures, 1);
  assert.ok(c.retryAt);
  assert.equal(w.indexer.summary(w.t0).totals.recharged, 3n, "solo lo que se leyó entero");
  w.chain.logCalls.length = 0;
  assert.equal((await w.indexer.scan(w.t0)).ok, false, "dentro del backoff no consulta");
  assert.equal(w.chain.logCalls.length, 0);
  w.clock.advance(5001);
  assert.equal((await w.indexer.scan(w.t0)).ok, true);
  const done = w.indexer.summary(w.t0);
  assert.equal(done.totals.recharged, 7n);
  assert.equal(w.repo.cursor(w.key)!.failures, 0);
  assert.equal(done.events.filter((e) => e.kind === "RECHARGE").length, 3, "ningún evento duplicado");
});

test("un fallo de la cabecera del nodo tampoco avanza nada ni lanza fuera del indexador", async (t) => {
  const w = world(t);
  await w.indexer.scan(w.t0);
  const before = w.repo.cursor(w.key)!.nextBlock;
  w.chain.failHead = true;
  w.chain.headBlock = 500n;
  assert.equal((await w.indexer.scan(w.t0)).ok, false);
  assert.equal(w.repo.cursor(w.key)!.nextBlock, before);
  assert.equal(w.repo.cursor(w.key)!.failures, 1);
});

test("un bloque sin las confirmaciones necesarias no se indexa ni adelanta el cursor hasta que las tiene", async (t) => {
  const w = world(t);
  w.chain.headBlock = 110n;
  w.chain.transfer(108n, TOKEN, USER, VAULT, 1n); // 3 confirmaciones: ya cuenta
  w.chain.transfer(109n, TOKEN, USER, VAULT, 2n); // 2 confirmaciones: todavía no
  await w.indexer.scan(w.t0);
  assert.equal(w.indexer.summary(w.t0).totals.recharged, 1n);
  assert.equal(w.repo.cursor(w.key)!.nextBlock, 109n);
  w.chain.headBlock = 111n;
  await w.indexer.scan(w.t0);
  assert.equal(w.indexer.summary(w.t0).totals.recharged, 3n);
});

test("tras una caída larga se pone al día por lotes dentro del rango del RPC, sin ráfagas ni perder eventos", async (t) => {
  const w = world(t, { maxBatches: 10 });
  w.chain.headBlock = START + 10_000n;
  w.chain.transfer(START + 5_500n, TOKEN, USER, VAULT, 9n);
  let passes = 0;
  while ((w.repo.cursor(w.key)?.nextBlock ?? 0n) <= START + 9_998n && passes < 30) {
    await w.indexer.scan(w.t0);
    passes++;
    if (passes === 1) assert.equal(w.repo.cursor(w.key)!.nextBlock, START + 1000n, "un pase = como mucho 10 ventanas");
  }
  assert.equal(passes, 10);
  assert.equal(w.indexer.summary(w.t0).totals.recharged, 9n);
  assert.ok(w.chain.logCalls.every((q) => q.to - q.from + 1n <= 100n), "nunca excede el rango que admite el RPC");
});

test("una reorganización más profunda que las confirmaciones rebobina el cursor y reindexa la cadena nueva", async (t) => {
  const w = world(t);
  w.chain.transfer(105n, TOKEN, USER, VAULT, 5n);
  await w.indexer.scan(w.t0);
  assert.equal(w.indexer.summary(w.t0).totals.recharged, 5n);
  w.chain.reorg(104n);
  w.chain.headBlock = 130n;
  w.chain.transfer(106n, TOKEN, USER, VAULT, 8n); // lo que trae la cadena nueva
  await w.indexer.scan(w.t0);
  assert.equal(w.indexer.summary(w.t0).totals.recharged, 8n, "el evento huérfano desaparece y el nuevo se cuenta");
});

test("un depósito declarado por hash no acredita hasta verificar recibo, token, destino, importe y finalidad", async (t) => {
  const w = world(t);
  w.chain.headBlock = 120n;
  const tx = w.chain.transfer(119n, TOKEN, USER, VAULT, 40n); // 2 confirmaciones
  const declared = await w.indexer.declareDeposit(T0, { network: fuji.id, vault: VAULT, txHash: tx, amountAtomic: "40" });
  assert.equal(declared.status, "DECLARED");
  assert.equal(w.indexer.summary(w.t0).totals.recharged, 0n, "declarar no es acreditar");
  const unknown = await w.indexer.declareDeposit(T0, { network: fuji.id, vault: VAULT, txHash: `0x${"9".repeat(64)}`, amountAtomic: "1" });
  assert.equal(unknown.status, "DECLARED", "un hash que la cadena no conoce nunca acredita");
  w.chain.headBlock = 125n;
  await w.indexer.verifyPending();
  assert.equal(w.indexer.getDeclaration(T0, declared.id).status, "VERIFIED");
  assert.equal(w.indexer.getDeclaration(T0, unknown.id).status, "DECLARED");
  assert.equal(w.indexer.summary(w.t0).totals.recharged, 40n);
  await w.indexer.scan(w.t0); // el escaneo ve el mismo log: no suma otra vez
  assert.equal(w.indexer.summary(w.t0).totals.recharged, 40n);
  const again = await w.indexer.declareDeposit(T0, { network: fuji.id, vault: VAULT, txHash: tx, amountAtomic: "40" });
  assert.equal(again.id, declared.id, "declarar dos veces es la misma declaración");
  await assert.rejects(w.indexer.declareDeposit(T0, { network: fuji.id, vault: VAULT, txHash: tx, amountAtomic: "41" }), code("IDEMPOTENCY_CONFLICT"));
});

test("se rechazan, sin acreditar, el recibo revertido, otro token, otro destino y otro importe", async (t) => {
  const w = world(t);
  w.chain.headBlock = 200n;
  const reverted = w.chain.transfer(110n, TOKEN, USER, VAULT, 5n);
  w.chain.revert(reverted);
  const wrongToken = w.chain.transfer(111n, OTHER_TOKEN, USER, VAULT, 5n);
  const wrongDest = w.chain.transfer(112n, TOKEN, USER, STRANGER, 5n);
  const wrongAmount = w.chain.transfer(113n, TOKEN, USER, VAULT, 6n);
  const reasons: Array<[Hex, string]> = [[reverted, "REVERTED"], [wrongToken, "NO_TRANSFER_TO_VAULT"], [wrongDest, "NO_TRANSFER_TO_VAULT"], [wrongAmount, "AMOUNT_MISMATCH"]];
  for (const [tx, reason] of reasons) {
    const d = await w.indexer.declareDeposit(T0, { network: fuji.id, vault: VAULT, txHash: tx, amountAtomic: "5" });
    assert.equal(d.status, "REJECTED");
    assert.equal(d.reason, reason);
  }
  assert.equal(w.indexer.summary(w.t0).totals.recharged, 0n);
  await assert.rejects(w.indexer.declareDeposit(T0, { network: fuji.id, vault: STRANGER, txHash: reverted, amountAtomic: "5" }), code("NOT_FOUND"), "vault que este runtime no indexa");
  await assert.rejects(w.indexer.declareDeposit(T0, { network: fuji.id, vault: VAULT, txHash: "0x12", amountAtomic: "5" }), code("INVALID_INPUT"));
  await assert.rejects(w.indexer.declareDeposit(T0, { network: fuji.id, vault: VAULT, txHash: reverted, amountAtomic: "0" }), code("INVALID_INPUT"));
});

test("si la cadena reorganiza y el recibo desaparece, la declaración verificada vuelve a pendiente y el crédito se retira", async (t) => {
  const w = world(t);
  w.chain.headBlock = 120n;
  const tx = w.chain.transfer(105n, TOKEN, USER, VAULT, 12n);
  const d = await w.indexer.declareDeposit(T0, { network: fuji.id, vault: VAULT, txHash: tx, amountAtomic: "12" });
  assert.equal(d.status, "VERIFIED");
  await w.indexer.scan(w.t0); // fija el cursor y el hash que se comparará
  assert.equal(w.indexer.summary(w.t0).totals.recharged, 12n);
  w.chain.reorg(104n); // el depósito no está en la cadena nueva
  w.chain.headBlock = 130n;
  await w.indexer.scan(w.t0);
  assert.equal(w.indexer.summary(w.t0).totals.recharged, 0n);
  assert.equal(w.indexer.getDeclaration(T0, d.id).status, "DECLARED");
});

test("recuperación fuera de la ventana del nodo: el índice nombra el pago y el recibo lo confirma; sin evidencia la reserva sigue incierta", async (t) => {
  for (const indexed of [true, false]) {
    const db = openDatabase(":memory:");
    t.after(() => db.close());
    const clock = new FakeClock();
    const vault = new FakeVault();
    const submitter = new FakeVaultSubmitter(vault);
    const index = new SqliteChainIndex(db);
    const svc = new VaultDisbursementService({
      repo: new SqliteVaultRepository(db), vault, submitter, network: fuji, policy: ENABLED_VAULT_POLICY, clock, log: silentLogger, index,
      options: { pollMs: 1000, minConfirmations: 1 },
    });
    submitter.failNextSubmit = "lost"; // se minó, el relayer no contestó
    const created = await svc.create(parseVaultDisburseInput({
      schema: "tilcai-payments-v2", vaultId: svc.identity.vaultId, asset: svc.identity.asset, to: BUYER, amountAtomic: "10500000",
      externalRef: "purchase:old", idempotencyKey: "key-old-payout",
    }), "tenant_operator");
    let d = await svc.step(created.disbursement);
    const id32 = disbursementIdBytes32(d.id);
    const paid = vault.paid.get(id32)!;
    vault.eventsVisible = false; // el evento queda fuera de lo que el nodo busca
    if (indexed) {
      index.insertEvents([{ network: fuji.id, asset: TOKEN, vault: svc.identity.address as Hex, txHash: paid.txHash, logIndex: 0, blockNumber: paid.blockNumber, blockHash: `0x${"1".repeat(64)}`, kind: "PAYOUT", counterparty: paid.to, amount: paid.amount, disbursementId: id32, source: "SCAN" }], clock.now().toISOString());
    }
    for (let i = 0; i < 6 && svc.mustGet(d.id).status === "PENDING"; i++) {
      clock.advance(61_000);
      d = await svc.step(svc.mustGet(d.id));
    }
    const final = svc.mustGet(d.id);
    if (indexed) {
      assert.equal(final.status, "SETTLED", "el índice permite recuperar sin la ventana del nodo");
      assert.equal(submitter.submits.length, 1, "sin reenviar");
    } else {
      assert.equal(final.status, "PENDING", "sin evidencia concordante no se cierra");
      assert.equal(final.reservation.state, "HELD", "la reserva sigue incierta");
    }
  }
});

test("API: con la bandera apagada no hay índice (503); encendida, declara y lee el libro del índice sin tocar la cadena", async (t) => {
  const KEY = "clave-de-servicio-de-prueba";
  const mk = (flag: boolean) => {
    const ctx = createAppContext("api", loadEnv({ DATABASE_PATH: ":memory:", LOG_LEVEL: "fatal", TILCAI_API_KEYS: KEY, ...(flag ? { CHAIN_INDEXER_ENABLED: "true" } : {}) }));
    const app = buildServer(ctx);
    t.after(async () => { await app.close(); ctx.resources.stop(); ctx.db.close(); });
    return { ctx, app };
  };
  const headers = { authorization: `Bearer ${KEY}` };
  const off = mk(false);
  assert.equal(off.ctx.indexer, null);
  assert.equal((await off.app.inject({ method: "POST", url: "/v1/vault/deposits", headers, payload: {} })).statusCode, 400, "el cuerpo se valida primero");
  const body = { network: fuji.id, vault: VAULT, txHash: `0x${"7".repeat(64)}`, amountAtomic: "1" };
  assert.equal((await off.app.inject({ method: "POST", url: "/v1/vault/deposits", headers, payload: body })).statusCode, 503);
  assert.equal((await off.app.inject({ method: "GET", url: `/v1/vault/ledger?network=${fuji.id}&vault=${VAULT}`, headers })).statusCode, 503);

  const on = mk(true);
  assert.ok(on.ctx.indexer);
  // El runtime sin vault configurado no indexa ese vault: se rechaza en vez de aceptar un hash sobre un destino ajeno.
  const res = await on.app.inject({ method: "POST", url: "/v1/vault/deposits", headers, payload: body });
  assert.equal(res.statusCode, 404);
  assert.equal((await on.app.inject({ method: "POST", url: "/v1/vault/deposits", headers: {}, payload: body })).statusCode, 401, "sin credencial no entra");
});

test("API → indexador → persistencia: declarar por HTTP, ver el libro desde el índice y comprobar que leer no consulta la cadena", async (t) => {
  const KEY = "clave-de-servicio-de-prueba";
  const ctx = createAppContext("api", loadEnv({ DATABASE_PATH: ":memory:", LOG_LEVEL: "fatal", TILCAI_API_KEYS: KEY, CHAIN_INDEXER_ENABLED: "true" }));
  const app = buildServer(ctx);
  t.after(async () => { await app.close(); ctx.resources.stop(); ctx.db.close(); });
  const chain = new FakeChain();
  chain.headBlock = 200n;
  const clock = new FakeClock();
  const t0 = target();
  ctx.indexer = new ChainIndexer({
    repo: new SqliteChainIndex(ctx.db), source: () => chain, logRange: () => 100, targets: async () => [t0], clock, log: silentLogger,
    options: { minConfirmations: 3 },
  });
  const headers = { authorization: `Bearer ${KEY}` };
  const tx = chain.transfer(150n, TOKEN, USER, VAULT, 25n);
  const declared = await app.inject({ method: "POST", url: "/v1/vault/deposits", headers, payload: { network: fuji.id, vault: VAULT, txHash: tx, amountAtomic: "25" } });
  assert.equal(declared.statusCode, 200);
  assert.equal(declared.json().credited, true);
  const id = declared.json().deposit.id as string;
  chain.logCalls.length = 0;
  const get = await app.inject({ method: "GET", url: `/v1/vault/deposits/${id}`, headers });
  assert.equal(get.json().deposit.status, "VERIFIED");
  const ledger = await app.inject({ method: "GET", url: `/v1/vault/ledger?network=${fuji.id}&vault=${VAULT}`, headers });
  assert.equal(ledger.statusCode, 200);
  assert.equal(ledger.json().totals.recharged, "25");
  assert.equal(ledger.json().chainAccessed, false);
  assert.equal(chain.logCalls.length, 0, "el libro sale del índice: no se reescanea el historial");
  const pending = await app.inject({ method: "POST", url: "/v1/vault/deposits", headers, payload: { network: fuji.id, vault: VAULT, txHash: `0x${"5".repeat(64)}`, amountAtomic: "1" } });
  assert.equal(pending.statusCode, 202, "un hash que la cadena no conoce queda declarado, sin acreditar");
  assert.equal(pending.json().credited, false);
  assert.equal((await app.inject({ method: "GET", url: `/v1/vault/deposits/dep_unknown`, headers })).statusCode, 404);
  assert.equal((await app.inject({ method: "POST", url: "/v1/vault/deposits", headers, payload: { network: fuji.id, vault: VAULT, txHash: tx, amountAtomic: "25", extra: 1 } })).statusCode, 400);
});
