import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { loadEnv } from "../../src/config/env.ts";
import { networks } from "../../src/config/networks.ts";
import { MIGRATIONS } from "../../src/db/migrations.ts";
import { migrate, openDatabase } from "../../src/db/sqlite.ts";
import { tempDir } from "../support/sca.ts";

type Row = Record<string, any>;
const migration = MIGRATIONS.find((m) => m.id === 13)!;
const backfill = migration.sql.slice(migration.sql.indexOf("-- BEGIN INF-01 BACKFILL"));
const NOW = "2026-11-02T10:00:00.000Z";
// Fictitious fixtures only: these are not deployed vaults or an Optipagos allocation.
const ADDRESS_A = `0x${"0".repeat(38)}fa`;
const ADDRESS_B = `0x${"0".repeat(38)}fb`;
const ADDRESS_C = `0x${"0".repeat(38)}fc`;
const FAKE_ASSET = `eip155:43113/erc20:0x${"0".repeat(38)}aa`;

function previousDb(t: TestContext, upTo = 12): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  migrate(db, upTo);
  t.after(() => db.close());
  return db;
}

function disbursement(db: DatabaseSync, id: string, network: string, vault: string, createdAt = NOW, state = "REQUESTED") {
  db.prepare(`INSERT INTO vault_disbursements
    (id, state, uncertain, network, vault, to_address, amount_atomic, reference, idempotency_key,
     request_hash, from_block, attempts, next_check_at, created_at, updated_at, version)
    VALUES (?, ?, 1, ?, ?, ?, '9007199254740993123456789', ?, ?, 'fixture-hash',
            '9007199254740993', 2, ?, ?, ?, 7)`)
    .run(id, state, network, vault, ADDRESS_C, `ref-${id}`, `idem-${id}`, NOW, createdAt, NOW);
  db.prepare(`INSERT INTO vault_disbursement_events
    (disbursement_id, from_state, to_state, note, data_json, at)
    VALUES (?, NULL, ?, 'fictitious migration fixture', '{"fixture":true}', ?)`)
    .run(id, state, createdAt);
}

function seed(db: DatabaseSync) {
  db.exec(`INSERT INTO tenants VALUES ('tenant_optipagos_fixture', 'Optipagos fixture', 'ACTIVE', 20, 200, '${NOW}');
    INSERT INTO tenant_usage VALUES ('tenant_optipagos_fixture', '2026-11-02', 'operation', 3);
    INSERT INTO monitor_events (id, type, source, severity, summary, data_json, at)
      VALUES ('monitor_fixture', 'fixture', 'test', 'info', 'preserve me', '{}', '${NOW}');`);
  disbursement(db, "old-fuji", "eip155:43113", ADDRESS_A.toUpperCase().replace("0X", "0x"), "2026-11-01T10:00:00.000Z");
  disbursement(db, "same-fuji-case", "eip155:43113", ADDRESS_A, "2026-11-01T11:00:00.000Z", "SUBMITTED");
  disbursement(db, "new-fuji", "eip155:43113", ADDRESS_B, NOW, "CONFIRMED");
  disbursement(db, "tie-fuji", "eip155:43113", ADDRESS_C, NOW, "FAILED");
  disbursement(db, "mainnet", "eip155:43114", ADDRESS_A);
  disbursement(db, "monad", "eip155:10143", ADDRESS_A);
  disbursement(db, "stellar", "stellar:testnet", `C${"A".repeat(55)}`);
  disbursement(db, "unknown", "solana:devnet", "FictitiousBase58Vault");
}

/** All preexisting tables, including sequence counters, with their schema and rows. */
function snapshot(db: DatabaseSync) {
  const tables = (db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT IN ('schema_migrations','business_vaults') ORDER BY name").all() as Row[]);
  return tables.map(({ name, sql }) => ({ name, sql, rows: db.prepare(`SELECT * FROM "${name}"`).all().map((r) => ({ ...r })) }));
}

test("migration 13 creates an empty registry on a fresh database with valid foreign keys", (t) => {
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  assert.equal(db.prepare("SELECT count(*) AS n FROM business_vaults").get()!.n, 0);
  assert.equal(db.prepare("SELECT max(id) AS id FROM schema_migrations").get()!.id, MIGRATIONS.at(-1)!.id);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  assert.equal(db.prepare("PRAGMA integrity_check").get()!.integrity_check, "ok");
});

test("migration 13 preserves every old table, disbursement ID, atomic amount and event without assigning Optipagos", (t) => {
  const db = previousDb(t);
  seed(db);
  const before = snapshot(db);
  const applied = db.prepare("SELECT * FROM schema_migrations ORDER BY id").all();
  migrate(db, 13);
  assert.deepEqual(snapshot(db), before);
  assert.deepEqual(db.prepare("SELECT * FROM schema_migrations WHERE id <= 12 ORDER BY id").all(), applied);
  const rows = db.prepare("SELECT * FROM business_vaults ORDER BY network, version").all() as Row[];
  assert.equal(rows.length, 5, "three Fuji versions, one C-Chain, one Monad");
  assert.deepEqual([...new Set(rows.map((r) => r.tenant_id))], ["tenant_legacy"]);
  assert.equal(db.prepare("SELECT count(*) AS n FROM business_vaults WHERE tenant_id = 'tenant_optipagos_fixture'").get()!.n, 0);
  for (const row of rows) {
    assert.deepEqual(JSON.parse(row.evidence_json), {
      source: "backfill", inferred: true, verified: false, assetSource: "src/config/networks.ts",
      lastSeenAt: row.address === ADDRESS_A && row.network === "eip155:43113" ? "2026-11-01T11:00:00.000Z" : NOW,
    });
    assert.equal(row.relayer_id, null, "a historical relayer cannot be recovered from these rows");
  }
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("backfill retains earlier addresses as numbered retired versions and resolves timestamp ties deterministically", (t) => {
  const db = previousDb(t);
  seed(db);
  migrate(db, 13);
  const rows = db.prepare("SELECT address, version, status, retired_at FROM business_vaults WHERE network = 'eip155:43113' ORDER BY version").all();
  assert.deepEqual(rows.map((r) => [r.address, r.version, r.status]), [
    [ADDRESS_A, 1, "RETIRED"], [ADDRESS_B, 2, "RETIRED"], [ADDRESS_C, 3, "ACTIVE"],
  ]);
  assert.ok(rows[0]!.retired_at && rows[1]!.retired_at);
  assert.equal(rows[2]!.retired_at, null);
});

test("the fixed SQL asset/environment mapping agrees with networks.ts for every supported backfill network", (t) => {
  const db = previousDb(t);
  for (const network of ["eip155:43113", "eip155:43114", "eip155:10143"]) disbursement(db, network, network, ADDRESS_A);
  migrate(db, 13);
  const registry = networks(loadEnv({}));
  for (const row of db.prepare("SELECT network, environment, asset_id FROM business_vaults").all()) {
    const net = registry.byId(String(row.network));
    assert.ok(net?.family === "evm");
    assert.equal(row.asset_id, `${net.id}/erc20:${net.usdc.address.toLowerCase()}`);
    assert.equal(row.environment, net.id === "eip155:43114" ? "mainnet" : "testnet");
    assert.match(String(row.asset_id), /^eip155:\d+\/erc20:0x[0-9a-f]{40}$/);
  }
});

test("unmapped and non-EVM historical networks stay untouched and receive no invented asset ID", (t) => {
  const db = previousDb(t);
  disbursement(db, "unknown", "solana:devnet", "FictitiousBase58Vault");
  disbursement(db, "stellar", "stellar:pubnet", `C${"A".repeat(55)}`);
  const before = snapshot(db);
  migrate(db, 13);
  assert.deepEqual(snapshot(db), before);
  assert.equal(db.prepare("SELECT count(*) AS n FROM business_vaults").get()!.n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM vault_disbursements").get()!.n, 2);
});

test("backfill SQL itself is idempotent and never reactivates a retired registry entry", (t) => {
  const db = previousDb(t);
  seed(db);
  migrate(db, 13);
  db.exec(`UPDATE business_vaults SET status = 'RETIRED', retired_at = '${NOW}' WHERE status = 'ACTIVE'`);
  const before = db.prepare("SELECT * FROM business_vaults ORDER BY id").all();
  db.exec(backfill);
  db.exec(backfill);
  migrate(db, 13);
  assert.deepEqual(db.prepare("SELECT * FROM business_vaults ORDER BY id").all(), before);
});

test("reopening a migrated database file twice adds neither vaults nor migration records", () => {
  const { dir, cleanup } = tempDir();
  const path = join(dir, "migration-13.db");
  try {
    const old = new DatabaseSync(path);
    migrate(old, 12);
    seed(old);
    const original = snapshot(old);
    old.close();
    let expected: unknown;
    for (let n = 0; n < 3; n++) {
      const db = new DatabaseSync(path);
      db.exec("PRAGMA foreign_keys = ON");
      migrate(db, 13);
      try {
        assert.deepEqual(snapshot(db), original);
        const current = db.prepare("SELECT * FROM business_vaults ORDER BY id").all();
        if (n === 0) expected = current;
        else assert.deepEqual(current, expected);
        assert.equal(db.prepare("SELECT count(*) AS n FROM schema_migrations WHERE id = 13").get()!.n, 1);
      } finally { db.close(); }
    }
  } finally { cleanup(); }
});

test("a pre-tenant database with vault history also upgrades without rewriting that history", (t) => {
  const db = previousDb(t, 4);
  disbursement(db, "pre-tenant", "eip155:43113", ADDRESS_A);
  const before = db.prepare("SELECT * FROM vault_disbursements").all();
  const events = db.prepare("SELECT * FROM vault_disbursement_events").all();
  migrate(db, 13);
  assert.deepEqual(db.prepare("SELECT * FROM vault_disbursements").all(), before);
  assert.deepEqual(db.prepare("SELECT * FROM vault_disbursement_events").all(), events);
  assert.equal(db.prepare("SELECT tenant_id FROM business_vaults").get()!.tenant_id, "tenant_legacy");
});

test("malformed historical vaults are skipped without blocking valid imports or changing old rows", (t) => {
  const db = previousDb(t);
  for (const [id, address] of [
    ["empty", ""], ["short", "0xfa"], ["non-hex", `0x${"g".repeat(40)}`], ["wrong-prefix", `zz${"a".repeat(40)}`],
  ]) disbursement(db, id!, "eip155:43113", address!);
  disbursement(db, "valid", "eip155:43113", ADDRESS_A);
  const before = snapshot(db);
  migrate(db, 13);
  assert.deepEqual(snapshot(db), before);
  assert.deepEqual(db.prepare("SELECT address FROM business_vaults").all().map((r) => r.address), [ADDRESS_A]);
  assert.equal(db.prepare("SELECT max(id) AS id FROM schema_migrations").get()!.id, 13);
});

test("historical timestamps in the future cannot block retirement or migration startup", (t) => {
  const db = previousDb(t);
  disbursement(db, "future-retired", "eip155:43113", ADDRESS_A, "2099-01-01T00:00:00.000Z");
  disbursement(db, "future-active", "eip155:43113", ADDRESS_B, "2099-01-02T00:00:00.000Z");
  const before = snapshot(db);
  migrate(db, 13);
  assert.deepEqual(snapshot(db), before);
  const retired = db.prepare("SELECT * FROM business_vaults WHERE status = 'RETIRED'").get()!;
  assert.equal(retired.address, ADDRESS_A);
  assert.ok(String(retired.retired_at) >= String(retired.created_at));
  assert.equal(retired.retired_at, "2099-01-01T00:00:00.000Z");
  assert.equal(db.prepare("SELECT address FROM business_vaults WHERE status = 'ACTIVE'").get()!.address, ADDRESS_B);
});

function registered(db: DatabaseSync, id: string, overrides: Row = {}, replace = false) {
  const row = {
    id, tenant_id: "tenant_legacy", environment: "testnet", network: "eip155:43113", asset_id: FAKE_ASSET,
    address: ADDRESS_A, version: 1, status: "ACTIVE", relayer_id: null,
    evidence_json: '{"source":"fixture","verified":false}', created_at: NOW, retired_at: null, ...overrides,
  };
  const columns = Object.keys(row);
  db.prepare(`INSERT ${replace ? "OR REPLACE " : ""}INTO business_vaults (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`)
    .run(...Object.values(row));
}

test("partial active and version unique indexes enforce their keys even without the replacement guards", (t) => {
  const db = previousDb(t);
  migrate(db, 13);
  db.exec("DROP TRIGGER trg_business_vaults_preserve");
  registered(db, "first");
  assert.throws(() => registered(db, "second", { address: ADDRESS_B, version: 2 }), /UNIQUE constraint failed: business_vaults.tenant_id, business_vaults.environment, business_vaults.network, business_vaults.asset_id$/);
  db.exec(`UPDATE business_vaults SET status = 'RETIRED', retired_at = '${NOW}' WHERE id = 'first'`);
  assert.throws(() => registered(db, "reused-version", { address: ADDRESS_B }), /UNIQUE constraint failed:.*business_vaults.version/);
  registered(db, "next", { address: ADDRESS_B, version: 2 });
  registered(db, "different-environment", { environment: "mainnet", address: ADDRESS_C });
});

test("registry identity, retirement and ownership triggers reject forbidden SQL mutations explicitly", (t) => {
  const db = previousDb(t);
  migrate(db, 13);
  db.exec(`INSERT INTO tenants VALUES ('tenant_other', 'Other fixture', 'ACTIVE', 20, 200, '${NOW}')`);
  registered(db, "first");
  for (const [column, value] of Object.entries({ id: "changed", tenant_id: "tenant_other", environment: "mainnet", network: "eip155:43114", asset_id: `${FAKE_ASSET}a`, address: ADDRESS_B, version: 2, created_at: "2026-11-01T00:00:00.000Z" })) {
    assert.throws(() => db.prepare(`UPDATE business_vaults SET ${column} = ? WHERE id = 'first'`).run(value), /business_vaults identity is immutable/, column);
  }
  assert.throws(() => db.exec("DELETE FROM business_vaults WHERE id = 'first'"), /must be retired, not deleted/);
  assert.throws(() => db.exec(`UPDATE business_vaults SET retired_at = '${NOW}' WHERE id = 'first'`), /may only retire an active vault/);
  assert.throws(() => db.exec("UPDATE business_vaults SET status = 'RETIRED' WHERE id = 'first'"), /CHECK constraint failed/);
  db.exec(`UPDATE business_vaults SET status = 'RETIRED', retired_at = '${NOW}' WHERE id = 'first'`);
  assert.throws(() => db.exec("UPDATE business_vaults SET status = 'ACTIVE', retired_at = NULL WHERE id = 'first'"), /may only retire an active vault/);
  assert.throws(() => db.exec("UPDATE business_vaults SET retired_at = '2026-11-03T00:00:00.000Z' WHERE id = 'first'"), /may only retire an active vault/);
  assert.throws(() => registered(db, "other-owner", { tenant_id: "tenant_other", environment: "mainnet", address: ADDRESS_A.toUpperCase().replace("0X", "0x") }), /address belongs to another tenant/);
  registered(db, "new-version", { version: 2 });
  assert.equal(db.prepare("SELECT status FROM business_vaults WHERE id = 'first'").get()!.status, "RETIRED");
});

test("non-EVM addresses retain case-sensitive identity across tenants", (t) => {
  const db = previousDb(t);
  migrate(db, 13);
  db.exec(`INSERT INTO tenants VALUES ('tenant_other', 'Other fixture', 'ACTIVE', 20, 200, '${NOW}')`);
  const common = { network: "solana:fixture", asset_id: "solana:fixture/token:FictitiousMint" };
  registered(db, "upper", { ...common, address: "FictitiousBase58Vault" });
  registered(db, "lower", { ...common, tenant_id: "tenant_other", address: "fictitiousBase58Vault" });
  assert.throws(() => registered(db, "exact", { ...common, tenant_id: "tenant_other", address: "FictitiousBase58Vault", version: 2, status: "RETIRED", retired_at: NOW }), /address belongs to another tenant/);
});

test("INSERT OR REPLACE cannot erase an existing ID, retired version or active allocation", (t) => {
  const db = previousDb(t);
  migrate(db, 13);
  registered(db, "first");
  assert.throws(() => registered(db, "first", { address: ADDRESS_B }, true), /id already exists/);
  assert.throws(() => registered(db, "other-id", { address: ADDRESS_B, version: 2 }, true), /already has an active vault/);
  db.exec(`UPDATE business_vaults SET status = 'RETIRED', retired_at = '${NOW}' WHERE id = 'first'`);
  assert.throws(() => registered(db, "other-id", { address: ADDRESS_B }, true), /version already exists/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM business_vaults").get()!.n, 1);
  assert.equal(db.prepare("SELECT status FROM business_vaults").get()!.status, "RETIRED");
});
