import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createAppContext } from "../../src/app-context.ts";
import { buildServer } from "../../src/apps/api/server.ts";
import { loadEnv } from "../../src/config/env.ts";
import { networks } from "../../src/config/networks.ts";
import { silentLogger } from "../../src/shared/log.ts";
import { SqliteBusinessVaultAdmin } from "../../src/modules/tenants/business-vaults.ts";
import { resolveActiveVaultIdentity } from "../../src/modules/tenants/business-vault-identity.ts";
import { LEGACY_TENANT_ID, type TenantId, type TenantScope } from "../../src/modules/tenants/ports.ts";
import { ChainIndexer } from "../../src/modules/indexer/service.ts";
import { SqliteChainIndex } from "../../src/modules/indexer/repository.ts";
import type { IndexTarget } from "../../src/modules/indexer/ports.ts";
import { ReadOnlyVaultSubmitter } from "../../src/modules/vault/read-only-submitter.ts";
import { SqliteVaultRepository } from "../../src/modules/vault/repository.ts";
import { VaultRouter } from "../../src/modules/vault/router.ts";
import { VaultDisbursementService } from "../../src/modules/vault/service.ts";
import type { Hex } from "../../src/shared/hex.ts";
import { FakeClock } from "../support/fakes.ts";
import { FakeChain } from "../support/fake-chain.ts";
import { BUYER, ENABLED_VAULT_POLICY, FakeVault, FakeVaultSubmitter } from "../support/vault-fakes.ts";

// INF-02 · autorización de la frontera API del vault: scopes de Core, propiedad por tenant, 403/404 sin revelar recursos
// ajenos y acceso legacy. Cadena y relayer son dobles; direcciones sintéticas.
const fuji = networks(loadEnv({})).avalancheFuji;
const ASSET_ID = `${fuji.id}/erc20:${fuji.usdc.address.toLowerCase()}`;
const TOKEN = fuji.usdc.address.toLowerCase() as Hex;
const ADDRESS = (n: number) => `0x${"0".repeat(38)}${n.toString(16).padStart(2, "0")}` as const;
const EVIDENCE = { source: "unit-test", reference: "fictitious administrative registration" };
const LEGACY_KEY = "clave-de-servicio-de-prueba";
const USER = `0x${"0".repeat(38)}11` as Hex;

async function world(t: TestContext) {
  const ctx = createAppContext("api", loadEnv({ DATABASE_PATH: ":memory:", LOG_LEVEL: "fatal", TILCAI_API_KEYS: LEGACY_KEY, VAULT_REGISTRY_ROUTING: "true", CHAIN_INDEXER_ENABLED: "true" }));
  const app = buildServer(ctx);
  t.after(async () => { await app.close(); ctx.resources.stop(); ctx.db.close(); });
  const registry = new SqliteBusinessVaultAdmin(ctx.db);
  const clock = new FakeClock();
  const chains = new Map<string, { vault: FakeVault; submitter: FakeVaultSubmitter }>();
  const chain = (address: string) => {
    if (!chains.has(address)) { const vault = new FakeVault(address as Hex); chains.set(address, { vault, submitter: new FakeVaultSubmitter(vault) }); }
    return chains.get(address)!;
  };
  const slot = (tenantId: TenantId) => ({ tenantId, environment: "testnet" as const, network: fuji.id, assetId: ASSET_ID });
  ctx.vaultRouter = new VaultRouter({
    repo: new SqliteVaultRepository(ctx.db),
    resolve: (s) => resolveActiveVaultIdentity(registry, { ...s, tenantId: s.tenantId as TenantId }, fuji.usdc.decimals),
    build: (identity, tenantId, mode) => {
      const c = chain(identity.address);
      return new VaultDisbursementService({
        repo: new SqliteVaultRepository(ctx.db), vault: c.vault, submitter: mode === "inspect" ? new ReadOnlyVaultSubmitter() : c.submitter,
        network: fuji, identity, tenantId, clock, log: silentLogger, options: { pollMs: 1000, minConfirmations: 1 },
        policy: mode === "inspect" ? { ...ENABLED_VAULT_POLICY, admissionEnabled: false, submissionEnabled: false, resubmissionEnabled: false } : ENABLED_VAULT_POLICY,
      });
    },
    log: silentLogger,
  });
  const fakeChain = new FakeChain();
  fakeChain.headBlock = 300n;
  const owners = new Map<string, TenantId>();
  const targets = async (): Promise<IndexTarget[]> =>
    [...owners].map(([address, tenantId]) => ({ tenantId, network: fuji.id, asset: TOKEN, vault: address as Hex, startBlock: 100n }));
  ctx.indexer = new ChainIndexer({
    repo: new SqliteChainIndex(ctx.db), source: () => fakeChain, logRange: () => 100, targets, clock, log: silentLogger, options: { minConfirmations: 3 },
  });
  const tenant = async (name: string, scopes: readonly TenantScope[], vault?: number) => {
    const created = await ctx.tenants.createTenant({ name });
    const issued = await ctx.tenants.issueKey(created.id, { label: `${name} key`, scopes });
    if (vault !== undefined) {
      await registry.addVault({ ...slot(created.id), address: ADDRESS(vault), evidence: EVIDENCE });
      owners.set(ADDRESS(vault), created.id);
    }
    return { id: created.id, key: issued.key, info: issued.info };
  };
  const call = (key: string | null, method: "GET" | "POST", url: string, payload?: object, extra: Record<string, string> = {}) =>
    app.inject({ method, url, headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...extra }, ...(payload ? { payload } : {}) });
  const payloadOf = async (tenantId: TenantId, key: string, ref = "purchase:1") => {
    const id = await resolveActiveVaultIdentity(registry, slot(tenantId), fuji.usdc.decimals);
    return { schema: "tilcai-payments-v2", vaultId: id.vaultId, asset: id.asset, to: BUYER, amountAtomic: "10500000", externalRef: ref, idempotencyKey: key };
  };
  const create = async (who: { id: TenantId; key: string }, key = "key-create-1", ref = "purchase:1") => {
    const body = await payloadOf(who.id, key, ref);
    return call(who.key, "POST", "/v1/vault/disbursements", body, { "idempotency-key": key });
  };
  return { ctx, app, registry, chain, chains, fakeChain, owners, tenant, call, create, payloadOf, slot };
}
const READ = ["vault:read"] as const;
const DISBURSE = ["vault:disburse"] as const;
const BOTH = ["vault:read", "vault:disburse"] as const;

test("los scopes de Core mandan: payments no es tesorería, leer no envía y ningún scope vault da acceso de operador", async (t) => {
  const w = await world(t);
  const owner = await w.tenant("Owner", BOTH, 0xa1);
  const created = await w.create(owner);
  assert.equal(created.statusCode, 201);
  const id = created.json().disbursement.id as string;
  const dep = await w.call(owner.key, "POST", "/v1/vault/deposits", { network: fuji.id, vault: ADDRESS(0xa1), txHash: `0x${"7".repeat(64)}`, amountAtomic: "1" });
  const depId = dep.json().deposit.id as string;
  const idem = { "idempotency-key": "key-matrix" };
  const routes: Array<{ name: string; need: "read" | "disburse"; run: (k: string) => ReturnType<typeof w.call> }> = [
    { name: "GET status", need: "read", run: (k) => w.call(k, "GET", `/v1/vault?network=${fuji.id}`) },
    { name: "GET disbursement", need: "read", run: (k) => w.call(k, "GET", `/v1/vault/disbursements/${id}`) },
    { name: "POST inspect", need: "read", run: (k) => w.call(k, "POST", `/v1/vault/disbursements/${id}/inspect`) },
    { name: "GET ledger", need: "read", run: (k) => w.call(k, "GET", `/v1/vault/ledger?network=${fuji.id}&vault=${ADDRESS(0xa1)}`) },
    { name: "GET deposit", need: "read", run: (k) => w.call(k, "GET", `/v1/vault/deposits/${depId}`) },
    { name: "POST create", need: "disburse", run: (k) => w.call(k, "POST", "/v1/vault/disbursements", {}, idem) },
    { name: "POST reconcile", need: "disburse", run: (k) => w.call(k, "POST", `/v1/vault/disbursements/${id}/reconcile`) },
    { name: "POST deposit", need: "disburse", run: (k) => w.call(k, "POST", "/v1/vault/deposits", {}) },
  ];
  const keys: Array<{ label: string; key: string; reads: boolean; disburses: boolean }> = [
    { label: "payments (+accounts)", key: (await w.tenant("Pay", ["payments", "accounts:read", "accounts:write"], 0xb2)).key, reads: false, disburses: false },
    { label: "vault:read", key: (await w.tenant("Reader", READ, 0xb3)).key, reads: true, disburses: false },
    { label: "vault:disburse", key: (await w.tenant("Sender", DISBURSE, 0xb4)).key, reads: false, disburses: true },
    { label: "vault:read+disburse", key: (await w.tenant("Both", BOTH, 0xb5)).key, reads: true, disburses: true },
  ];
  for (const k of keys) {
    for (const r of routes) {
      const allowed = r.need === "read" ? k.reads : k.disburses;
      const res = await r.run(k.key);
      if (allowed) assert.notEqual(res.statusCode, 403, `${k.label} → ${r.name} debería pasar la frontera`);
      else assert.equal(res.statusCode, 403, `${k.label} → ${r.name} debe ser 403`);
    }
  }
  const all = keys[3]!.key;
  for (const url of ["/v1/relayer/status", "/v1/monitor/events"]) {
    assert.equal((await w.call(all, "GET", url)).statusCode, 403, "los scopes vault nunca dan acceso de operador");
  }
  assert.equal((await w.call(null, "GET", `/v1/vault?network=${fuji.id}`)).statusCode, 401);
});

test("una clave antigua (solo payments, tenant legacy) sigue operando su vault y recursos legacy", async (t) => {
  const w = await world(t);
  await w.registry.addVault({ ...w.slot(LEGACY_TENANT_ID), address: ADDRESS(0x01), evidence: EVIDENCE });
  w.owners.set(ADDRESS(0x01), LEGACY_TENANT_ID);
  const legacy = { id: LEGACY_TENANT_ID as TenantId, key: LEGACY_KEY };
  const created = await w.create(legacy, "key-legacy-1");
  assert.equal(created.statusCode, 201);
  const id = created.json().disbursement.id as string;
  assert.equal((await w.call(LEGACY_KEY, "GET", `/v1/vault/disbursements/${id}`)).statusCode, 200);
  assert.equal((await w.call(LEGACY_KEY, "POST", `/v1/vault/disbursements/${id}/inspect`)).statusCode, 200);
  assert.equal((await w.call(LEGACY_KEY, "GET", `/v1/vault/ledger?network=${fuji.id}&vault=${ADDRESS(0x01)}`)).statusCode, 200);
  assert.equal((await w.call(LEGACY_KEY, "GET", "/v1/relayer/status")).statusCode, 200, "el operador conserva su acceso");
  // El operador no ve lo de un tenant: ni disbursement ni vault ni libro.
  const other = await w.tenant("Other", BOTH, 0xc1);
  const theirs = await w.create(other, "key-other-1");
  const theirId = theirs.json().disbursement.id as string;
  assert.equal((await w.call(LEGACY_KEY, "GET", `/v1/vault/disbursements/${theirId}`)).statusCode, 404);
  assert.equal((await w.call(LEGACY_KEY, "GET", `/v1/vault/ledger?network=${fuji.id}&vault=${ADDRESS(0xc1)}`)).statusCode, 404);
});

test("un tenant jamás ve ni toca recursos ajenos: 404 idéntico al de un recurso que no existe, en cada ruta", async (t) => {
  const w = await world(t);
  const a = await w.tenant("A", BOTH, 0xa1);
  const b = await w.tenant("B", BOTH, 0xb2);
  const created = await w.create(a);
  const aId = created.json().disbursement.id as string;
  const dep = await w.call(a.key, "POST", "/v1/vault/deposits", { network: fuji.id, vault: ADDRESS(0xa1), txHash: `0x${"7".repeat(64)}`, amountAtomic: "1" });
  const aDep = dep.json().deposit.id as string;
  const missing = "vdis_00000000-0000-4000-8000-000000000000";
  const same = async (foreign: ReturnType<typeof w.call>, unknown: ReturnType<typeof w.call>, label: string) => {
    const [f, u] = [await foreign, await unknown];
    assert.equal(f.statusCode, 404, label);
    assert.equal(u.statusCode, 404, label);
    assert.deepEqual(f.json(), u.json(), `${label}: la respuesta no distingue «ajeno» de «no existe»`);
  };
  await same(w.call(b.key, "GET", `/v1/vault/disbursements/${aId}`), w.call(b.key, "GET", `/v1/vault/disbursements/${missing}`), "GET disbursement");
  await same(w.call(b.key, "POST", `/v1/vault/disbursements/${aId}/inspect`), w.call(b.key, "POST", `/v1/vault/disbursements/${missing}/inspect`), "inspect");
  await same(w.call(b.key, "POST", `/v1/vault/disbursements/${aId}/reconcile`), w.call(b.key, "POST", `/v1/vault/disbursements/${missing}/reconcile`), "reconcile");
  await same(w.call(b.key, "GET", `/v1/vault/ledger?network=${fuji.id}&vault=${ADDRESS(0xa1)}`), w.call(b.key, "GET", `/v1/vault/ledger?network=${fuji.id}&vault=${ADDRESS(0xee)}`), "ledger");
  await same(w.call(b.key, "GET", `/v1/vault/deposits/${aDep}`), w.call(b.key, "GET", "/v1/vault/deposits/dep_00000000-0000-4000-8000-000000000000"), "GET deposit");
  const body = { network: fuji.id, txHash: `0x${"8".repeat(64)}`, amountAtomic: "1" };
  await same(w.call(b.key, "POST", "/v1/vault/deposits", { ...body, vault: ADDRESS(0xa1) }), w.call(b.key, "POST", "/v1/vault/deposits", { ...body, vault: ADDRESS(0xee) }), "POST deposit");
  // Nada de lo anterior cambió el recurso del dueño, y el dueño sí lo ve.
  assert.equal((await w.call(a.key, "GET", `/v1/vault/disbursements/${aId}`)).statusCode, 200);
  assert.equal((await w.call(a.key, "GET", `/v1/vault/deposits/${aDep}`)).statusCode, 200);
  assert.equal(w.chain(ADDRESS(0xa1)).submitter.submits.length, 0);
  assert.equal(w.chain(ADDRESS(0xb2)).submitter.submits.length, 0, "ni siquiera el reconcile ajeno llegó a un relayer");
});

test("crear con el vaultId o la clave de otro tenant no usa su vault ni lo revela", async (t) => {
  const w = await world(t);
  const a = await w.tenant("A", BOTH, 0xa1);
  const b = await w.tenant("B", BOTH, 0xb2);
  const aBody = await w.payloadOf(a.id, "key-steal-1");
  const res = await w.call(b.key, "POST", "/v1/vault/disbursements", aBody, { "idempotency-key": "key-steal-1" });
  assert.notEqual(res.statusCode, 201, "el vaultId de A no sirve con la credencial de B");
  assert.ok(res.statusCode >= 400 && res.statusCode < 500);
  assert.equal(new SqliteVaultRepository(w.ctx.db).pendingIdentities().length, 0, "no se admitió nada");
  // La misma clave de idempotencia en dos tenants no choca: cada uno opera lo suyo.
  const first = await w.create(a, "key-shared-1");
  const second = await w.create(b, "key-shared-1");
  assert.equal(first.statusCode, 201);
  assert.equal(second.statusCode, 201);
  assert.notEqual(first.json().disbursement.id, second.json().disbursement.id);
});

test("un tenant sin vault registrado no cae al vault global ni al de otro; sin routing, un tenant no entra al vault", async (t) => {
  const w = await world(t);
  await w.registry.addVault({ ...w.slot(LEGACY_TENANT_ID), address: ADDRESS(0x01), evidence: EVIDENCE });
  w.owners.set(ADDRESS(0x01), LEGACY_TENANT_ID);
  const orphan = await w.tenant("Orphan", BOTH); // sin vault
  const body = await w.payloadOf(LEGACY_TENANT_ID, "key-orphan-1");
  const create = await w.call(orphan.key, "POST", "/v1/vault/disbursements", body, { "idempotency-key": "key-orphan-1" });
  assert.equal(create.statusCode, 400);
  assert.equal((await w.call(orphan.key, "GET", `/v1/vault?network=${fuji.id}`)).statusCode, 400);
  assert.equal((await w.call(orphan.key, "GET", `/v1/vault/ledger?network=${fuji.id}&vault=${ADDRESS(0x01)}`)).statusCode, 404);
  assert.equal(w.chain(ADDRESS(0x01)).submitter.submits.length, 0, "el vault global/legacy no se tocó");

  // Routing apagado: la beta no compone ningún vault global (INF-04); nadie entra, ni siquiera la clave legacy.
  const ctx = createAppContext("api", loadEnv({ DATABASE_PATH: ":memory:", LOG_LEVEL: "fatal", TILCAI_API_KEYS: LEGACY_KEY }));
  const app = buildServer(ctx);
  t.after(async () => { await app.close(); ctx.resources.stop(); ctx.db.close(); });
  const tenant = await ctx.tenants.createTenant({ name: "No routing" });
  const issued = await ctx.tenants.issueKey(tenant.id, { label: "k", scopes: BOTH });
  const get = (key: string) => app.inject({ method: "GET", url: `/v1/vault?network=${fuji.id}`, headers: { authorization: `Bearer ${key}` } });
  assert.equal((await get(issued.key)).statusCode, 503, "sin routing nadie llega a ningún vault");
  assert.equal((await get(LEGACY_KEY)).statusCode, 503, "sin routing la clave legacy tampoco tiene vault global al que caer");
});

test("suspensión, revocación y credencial desconocida cierran el vault: 401, sin llegar a ningún recurso", async (t) => {
  const w = await world(t);
  const a = await w.tenant("A", BOTH, 0xa1);
  const created = await w.create(a);
  const id = created.json().disbursement.id as string;
  const url = `/v1/vault/disbursements/${id}`;
  assert.equal((await w.call(a.key, "GET", url)).statusCode, 200);
  await w.ctx.tenants.setStatus(a.id, "SUSPENDED");
  for (const [method, path] of [["GET", url], ["POST", `${url}/reconcile`], ["GET", `/v1/vault?network=${fuji.id}`]] as const) {
    assert.equal((await w.call(a.key, method, path)).statusCode, 401, `suspendido: ${method} ${path}`);
  }
  await w.ctx.tenants.setStatus(a.id, "ACTIVE");
  assert.equal((await w.call(a.key, "GET", url)).statusCode, 200, "reactivado vuelve a operar");
  await w.ctx.tenants.revokeKey(a.info.id);
  assert.equal((await w.call(a.key, "GET", url)).statusCode, 401, "clave revocada");
  assert.equal((await w.call("clave-que-no-existe", "GET", url)).statusCode, 401);
  const fresh = await w.ctx.tenants.issueKey(a.id, { label: "after revoke", scopes: READ });
  assert.equal((await w.call(fresh.key, "GET", url)).statusCode, 200, "una clave nueva del mismo tenant ve lo suyo");
  assert.equal((await w.call(fresh.key, "POST", `${url}/reconcile`)).statusCode, 403, "pero solo con sus scopes");
});

test("los scopes vault se pueden emitir y los desconocidos se rechazan", async (t) => {
  const w = await world(t);
  const tenant = await w.ctx.tenants.createTenant({ name: "Scopes" });
  const ok = await w.ctx.tenants.issueKey(tenant.id, { label: "vault", scopes: ["vault:read", "vault:disburse"] });
  assert.deepEqual([...ok.info.scopes].sort(), ["vault:disburse", "vault:read"]);
  await assert.rejects(w.ctx.tenants.issueKey(tenant.id, { label: "bogus", scopes: ["vault:admin" as TenantScope] }));
});
