import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createAppContext } from "../../src/app-context.ts";
import { loadEnv, type Env } from "../../src/config/env.ts";
import { networks } from "../../src/config/networks.ts";
import { migrate, openDatabase } from "../../src/db/sqlite.ts";
import { SqliteBusinessVaultAdmin } from "../../src/modules/tenants/business-vaults.ts";
import { syncLegacyVaults } from "../../src/modules/tenants/business-vaults-sync.ts";
import { LEGACY_TENANT_ID } from "../../src/modules/tenants/ports.ts";
import { SqliteTenantRegistry } from "../../src/modules/tenants/registry.ts";
import { tempDir } from "../support/sca.ts";

// All vault addresses below are fictitious fixtures, with no deployment or real business allocation.
const ADDRESS_A = `0x${"0".repeat(38)}fa`;
const ADDRESS_B = `0x${"0".repeat(38)}fb`;
const ADDRESS_C = `0x${"0".repeat(38)}fc`;
const config = (over: Record<string, string> = {}) => loadEnv({ BUSINESS_VAULTS_ENABLED: "true", LOG_LEVEL: "error", ...over });
const rows = (db: DatabaseSync) => db.prepare("SELECT * FROM business_vaults ORDER BY network, version").all();
const dbFor = (t: TestContext) => {
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  return db;
};

test("the registry flag defaults to false and uses the existing strict flag parser", () => {
  assert.equal(loadEnv({}).BUSINESS_VAULTS_ENABLED, false);
  for (const value of ["false", "0", ""]) assert.equal(loadEnv({ BUSINESS_VAULTS_ENABLED: value }).BUSINESS_VAULTS_ENABLED, false);
  for (const value of ["true", "1"]) assert.equal(loadEnv({ BUSINESS_VAULTS_ENABLED: value }).BUSINESS_VAULTS_ENABLED, true);
  assert.throws(() => loadEnv({ BUSINESS_VAULTS_ENABLED: "yes" }));
});

test("disabled sync performs zero database reads or writes even with configured vaults", (t) => {
  const env = loadEnv({ VAULT_FUJI: ADDRESS_A, VAULT_MONAD_TESTNET: ADDRESS_B, VAULT_AVALANCHE_MAINNET: ADDRESS_C });
  const forbidden = new Proxy({}, { get() { assert.fail("a disabled sync must not touch any database method"); } }) as DatabaseSync;
  assert.deepEqual(syncLegacyVaults(forbidden, env), { added: 0, skipped: 0, conflicts: [] });
  const db = dbFor(t);
  const before = rows(db);
  assert.deepEqual(syncLegacyVaults(db, env), { added: 0, skipped: 0, conflicts: [] });
  assert.deepEqual(rows(db), before);
});

test("enabled sync imports only the three mapped EVM networks with canonical identity and exact public evidence", (t) => {
  const db = dbFor(t);
  const env = config({ VAULT_FUJI: ADDRESS_A.slice(0, -2) + "FA", VAULT_MONAD_TESTNET: ADDRESS_B,
    VAULT_AVALANCHE_MAINNET: ADDRESS_C, RELAYER_FUJI_ID: "fixture-fuji", RELAYER_MONAD_TESTNET_ID: "fixture-monad", RELAYER_AVALANCHE_MAINNET_ID: "" });
  assert.deepEqual(syncLegacyVaults(db, env), { added: 3, skipped: 0, conflicts: [] });
  const registry = networks(env);
  const expected = [
    { network: "eip155:43113", variable: "VAULT_FUJI", address: ADDRESS_A, relayer: "fixture-fuji" },
    { network: "eip155:10143", variable: "VAULT_MONAD_TESTNET", address: ADDRESS_B, relayer: "fixture-monad" },
    { network: "eip155:43114", variable: "VAULT_AVALANCHE_MAINNET", address: ADDRESS_C, relayer: null },
  ];
  for (const item of expected) {
    const row = db.prepare("SELECT * FROM business_vaults WHERE network = ?").get(item.network)!;
    const net = registry.byId(item.network);
    assert.ok(net?.family === "evm");
    assert.equal(row.tenant_id, LEGACY_TENANT_ID);
    assert.equal(row.environment, item.network === "eip155:43114" ? "mainnet" : "testnet");
    assert.equal(row.asset_id, `${net.id}/erc20:${net.usdc.address.toLowerCase()}`);
    assert.equal(row.address, item.address);
    assert.equal(row.relayer_id, item.relayer);
    assert.equal(row.status, "ACTIVE");
    assert.equal(row.version, 1);
    assert.deepEqual(JSON.parse(String(row.evidence_json)), { source: "env", variable: item.variable, inferred: true, verified: false });
  }
  const before = rows(db);
  assert.deepEqual(syncLegacyVaults(db, env), { added: 0, skipped: 3, conflicts: [] });
  assert.deepEqual(rows(db), before, "repetition cannot update timestamps, evidence, relayer or versions");
});

test("backfilled addresses are skipped without overwriting evidence or reactivating retired history", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  migrate(db, 12);
  db.prepare(`INSERT INTO vault_disbursements
    (id,state,network,vault,to_address,amount_atomic,idempotency_key,request_hash,from_block,next_check_at,created_at,updated_at)
    VALUES ('fixture','CONFIRMED','eip155:43113',?,?,'1','fixture','fixture','1','x','2026-01-01T00:00:00.000Z','x')`)
    .run(ADDRESS_A, ADDRESS_B);
  migrate(db);
  const payments = db.prepare("SELECT * FROM vault_disbursements").all();
  const env = config({ VAULT_FUJI: ADDRESS_A });
  const before = rows(db);
  assert.deepEqual(syncLegacyVaults(db, env), { added: 0, skipped: 1, conflicts: [] });
  assert.deepEqual(rows(db), before);
  db.exec("UPDATE business_vaults SET status = 'RETIRED', retired_at = '2026-11-01T00:00:00.000Z'");
  const retired = rows(db);
  assert.deepEqual(syncLegacyVaults(db, env), { added: 0, skipped: 1, conflicts: [] });
  assert.deepEqual(rows(db), retired);
  assert.deepEqual(db.prepare("SELECT * FROM vault_disbursements").all(), payments);
});

test("a different active legacy vault is returned as a safe conflict and never replaced or retired", async (t) => {
  const db = dbFor(t);
  syncLegacyVaults(db, config({ VAULT_FUJI: ADDRESS_A }));
  const before = rows(db);
  assert.deepEqual(syncLegacyVaults(db, config({ VAULT_FUJI: ADDRESS_B })), {
    added: 0, skipped: 0, conflicts: [{ variable: "VAULT_FUJI", network: "eip155:43113" }],
  });
  assert.deepEqual(rows(db), before);
  await new SqliteBusinessVaultAdmin(db).retireVault(String(before[0]!.id));
  const retired = rows(db)[0]!;
  assert.deepEqual(syncLegacyVaults(db, config({ VAULT_FUJI: ADDRESS_B })), { added: 1, skipped: 0, conflicts: [] });
  assert.deepEqual(rows(db)[0], retired);
  assert.equal(rows(db)[1]!.version, 2);
});

test("configured Stellar vaults and empty variables are omitted without inventing asset IDs", (t) => {
  const db = dbFor(t);
  assert.deepEqual(syncLegacyVaults(db, config()), { added: 0, skipped: 0, conflicts: [] });
  const env = config({ VAULT_STELLAR: `C${"A".repeat(55)}`, VAULT_STELLAR_MAINNET: `C${"B".repeat(55)}` });
  assert.deepEqual(syncLegacyVaults(db, env), { added: 0, skipped: 2, conflicts: [] });
  assert.deepEqual(rows(db), []);
});

test("an address already owned by another tenant is skipped with no change to that tenant's evidence", async (t) => {
  const db = dbFor(t);
  const tenants = new SqliteTenantRegistry(db);
  const tenant = await tenants.createTenant({ name: "Existing owner fixture" });
  const vaults = new SqliteBusinessVaultAdmin(db);
  const env = config({ VAULT_FUJI: ADDRESS_A });
  const net = networks(env).avalancheFuji;
  await vaults.addVault({ tenantId: tenant.id, environment: "testnet", network: net.id,
    assetId: `${net.id}/erc20:${net.usdc.address}`, address: ADDRESS_A, evidence: { source: "unit-test" } });
  const before = rows(db);
  assert.deepEqual(syncLegacyVaults(db, env), { added: 0, skipped: 1, conflicts: [] });
  assert.deepEqual(rows(db), before);
  assert.equal(db.prepare("SELECT count(*) AS n FROM business_vaults WHERE tenant_id = ?").get(LEGACY_TENANT_ID)!.n, 0);
});

test("the whole optional sync is one transaction and a later failure rolls back earlier additions", (t) => {
  const db = dbFor(t);
  db.exec("CREATE TRIGGER fail_optional_sync BEFORE INSERT ON business_vaults WHEN NEW.network = 'eip155:10143' BEGIN SELECT RAISE(ABORT, 'fictitious injected failure'); END");
  assert.throws(() => syncLegacyVaults(db, config({ VAULT_FUJI: ADDRESS_A, VAULT_MONAD_TESTNET: ADDRESS_B })), /fictitious injected failure/);
  assert.deepEqual(rows(db), []);
  assert.equal(db.prepare("SELECT count(*) AS n FROM tenants").get()!.n, 1);
});

test("two real application startups sync configured vaults once and a disabled startup leaves them untouched", () => {
  const { dir, cleanup } = tempDir();
  try {
    const env = config({ DATABASE_PATH: join(dir, "startup.db"), VAULT_FUJI: ADDRESS_A });
    let expected: unknown;
    for (let n = 0; n < 3; n++) {
      const selected: Env = n === 2 ? { ...env, BUSINESS_VAULTS_ENABLED: false, VAULT_FUJI: ADDRESS_B } : env;
      const ctx = createAppContext("registry-sync-test", selected);
      try {
        if (n === 0) expected = rows(ctx.db);
        else assert.deepEqual(rows(ctx.db), expected);
        assert.equal(rows(ctx.db).length, 0, "beta never imports global configuration automatically");
        assert.equal(ctx.vault, null, "registry metadata alone does not enable a payment service");
      } finally { ctx.resources.stop(); ctx.db.close(); }
    }
  } finally { cleanup(); }
});

test("beta ignores optional global sync without executing its failing trigger", () => {
  const { dir, cleanup } = tempDir();
  try {
    const path = join(dir, "startup-failure.db");
    const db = openDatabase(path);
    db.exec("CREATE TRIGGER fail_optional_sync BEFORE INSERT ON business_vaults WHEN NEW.network = 'eip155:10143' BEGIN SELECT RAISE(ABORT, 'never-log-this-fixture-marker'); END");
    db.close();
    let logged = "";
    const original = process.stderr.write;
    process.stderr.write = ((chunk: string | Uint8Array) => ((logged += String(chunk)), true)) as typeof process.stderr.write;
    try {
      const ctx = createAppContext("registry-sync-test", config({ DATABASE_PATH: path, VAULT_FUJI: ADDRESS_A, VAULT_MONAD_TESTNET: ADDRESS_B }));
      try {
        assert.deepEqual(rows(ctx.db), []);
        assert.ok(ctx.accounts && ctx.tenants, "tenant services still compose");
        assert.equal(ctx.crosschain, null, "retired Stellar runtime is not composed");
      } finally { ctx.resources.stop(); ctx.db.close(); }
    } finally { process.stderr.write = original; }
    assert.doesNotMatch(logged, /optional legacy vault registry sync failed; continuing startup/);
    assert.ok(!logged.includes("never-log-this-fixture-marker"));
    assert.ok(!logged.includes(ADDRESS_A) && !logged.includes(ADDRESS_B));
  } finally { cleanup(); }
});

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? sourceFiles(path) : entry.name.endsWith(".ts") ? [path] : [];
  });
}

test("the business vault table is isolated from every payment service, API route and worker", () => {
  const root = join(import.meta.dirname, "..", "..", "src");
  for (const path of sourceFiles(root)) {
    const name = relative(root, path).replace(/\\/g, "/");
    const source = readFileSync(path, "utf8");
    if (name !== "db/migrations.ts" && !name.startsWith("modules/tenants/")) assert.doesNotMatch(source, /\bbusiness_vaults\b/, name);
    if (["modules/vault/", "modules/crosschain/", "apps/api/", "apps/worker/"].some((prefix) => name.startsWith(prefix))) {
      assert.doesNotMatch(source, /business-vaults|BusinessVaultAdmin|BUSINESS_VAULTS_ENABLED/, name);
    }
  }
});
