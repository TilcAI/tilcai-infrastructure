import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import bs58 from "bs58";
import { migrate, openDatabase } from "../../src/db/sqlite.ts";
import { DomainError } from "../../src/shared/errors.ts";
import { runTenantCli } from "../../src/modules/tenants/admin-cli.ts";
import { canonicalizeVaultKey, SqliteBusinessVaultAdmin } from "../../src/modules/tenants/business-vaults.ts";
import type { BusinessVaultInput } from "../../src/modules/tenants/ports.ts";
import { SqliteTenantRegistry } from "../../src/modules/tenants/registry.ts";
import { TestClock, tempDir } from "../support/sca.ts";

// Fictitious addresses only: no deployment or real Optipagos vault is represented here.
const ADDRESS_A = `0x${"0".repeat(38)}fa`;
const ADDRESS_B = `0x${"0".repeat(38)}fb`;
const ASSET = `eip155:43113/erc20:0x${"0".repeat(38)}ab`;
const EVIDENCE = { source: "unit-test", reference: "fictitious administrative registration" };
const run = promisify(execFile);

function detail(pattern: RegExp) {
  return (e: unknown): boolean => {
    assert.ok(e instanceof DomainError);
    assert.match(e.detail ?? "", pattern);
    return true;
  };
}

async function harness(t: TestContext) {
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  const clock = new TestClock();
  const tenants = new SqliteTenantRegistry(db, clock);
  const tenant = await tenants.createTenant({ name: "Vault tenant fixture" });
  const other = await tenants.createTenant({ name: "Other vault tenant fixture" });
  const vaults = new SqliteBusinessVaultAdmin(db, clock);
  const input: BusinessVaultInput = { tenantId: tenant.id, environment: "testnet", network: "eip155:43113", assetId: ASSET, address: ADDRESS_A, evidence: EVIDENCE };
  const cli = async (...argv: string[]) => {
    const lines: string[] = [];
    const code = await runTenantCli(tenants, argv, (s) => lines.push(s), vaults);
    return { code, text: lines.join("\n") };
  };
  const args = ["vault-add", "--tenant", tenant.id, "--environment", "testnet", "--network", input.network,
    "--asset", ASSET, "--address", ADDRESS_A, "--evidence", JSON.stringify(EVIDENCE)];
  return { db, clock, tenants, tenant, other, vaults, input, cli, args };
}

test("administrative registration canonicalizes EVM identity and persists unverified evidence and relayer metadata", async (t) => {
  const { db, vaults, input } = await harness(t);
  const vault = await vaults.addVault({ ...input, assetId: ASSET.slice(0, -2) + "AB", address: ADDRESS_A.slice(0, -2) + "FA", relayerId: "fixture-relayer" });
  assert.equal(vault.assetId, ASSET);
  assert.equal(vault.address, ADDRESS_A);
  assert.equal(vault.version, 1);
  assert.equal(vault.status, "ACTIVE");
  assert.deepEqual(vault.evidence, { ...EVIDENCE, verified: false });
  assert.equal(vault.relayerId, "fixture-relayer");
  assert.deepEqual(await vaults.listVaults(input.tenantId), [vault]);
  assert.equal(JSON.parse(String(db.prepare("SELECT evidence_json FROM business_vaults").get()!.evidence_json)).verified, false);
});

test("one active allocation per canonical key; replacement requires retirement and gets the next immutable version", async (t) => {
  const { db, vaults, input } = await harness(t);
  const first = await vaults.addVault(input);
  await assert.rejects(vaults.addVault({ ...input, assetId: ASSET.slice(0, -2) + "AB", address: ADDRESS_B }), detail(/retira el activo primero/));
  const retired = await vaults.retireVault(first.id);
  assert.equal(retired.status, "RETIRED");
  assert.ok(retired.retiredAt);
  const beforeReplay = await vaults.listVaults(input.tenantId);
  await assert.rejects(vaults.retireVault(first.id), detail(/already retired/));
  assert.deepEqual(await vaults.listVaults(input.tenantId), beforeReplay);
  const second = await vaults.addVault({ ...input, address: ADDRESS_B });
  assert.equal(second.version, 2);
  await vaults.retireVault(second.id);
  const third = await vaults.addVault(input); // same address, new version; the retired row never reactivates
  assert.equal(third.version, 3);
  assert.deepEqual((await vaults.listVaults(input.tenantId)).map((v) => [v.version, v.status]), [[1, "RETIRED"], [2, "RETIRED"], [3, "ACTIVE"]]);
  assert.throws(() => db.prepare("DELETE FROM business_vaults WHERE id = ?").run(first.id), /must be retired, not deleted/);
  assert.throws(() => db.prepare("UPDATE business_vaults SET address = ? WHERE id = ?").run(ADDRESS_B, third.id), /identity is immutable/);
});

test("a different asset or network has its own active allocation and version sequence", async (t) => {
  const { vaults, input } = await harness(t);
  await vaults.addVault(input);
  const anotherAsset = await vaults.addVault({ ...input, assetId: `${ASSET.slice(0, -2)}ac` });
  const anotherNetwork = await vaults.addVault({ ...input, network: "eip155:10143", assetId: ASSET.replace("43113", "10143") });
  assert.equal(anotherAsset.version, 1);
  assert.equal(anotherNetwork.version, 1);
  assert.equal((await vaults.listVaults(input.tenantId)).length, 3);
});

test("another tenant cannot claim an EVM address even after retirement or for a different asset", async (t) => {
  const { vaults, input, other } = await harness(t);
  const first = await vaults.addVault(input);
  const otherInput = { ...input, tenantId: other.id, address: ADDRESS_A.slice(0, -2) + "FA", assetId: `${ASSET.slice(0, -2)}ac` };
  await assert.rejects(vaults.addVault(otherInput), detail(/already assigned to another tenant/));
  await vaults.retireVault(first.id);
  await assert.rejects(vaults.addVault(otherInput), detail(/including retired/));
  assert.deepEqual(await vaults.listVaults(other.id), []);
});

test("base58 identities retain exact case through registration and ownership checks", async (t) => {
  const { vaults, input, other } = await harness(t);
  const address = bs58.encode(Buffer.alloc(32, 7));
  const different = address.replace("f", "F");
  assert.notEqual(address, different);
  const assetId = `solana:fixture/token:${bs58.encode(Buffer.alloc(32, 3))}`;
  const key = { network: "solana:fixture", assetId, address };
  const first = await vaults.addVault({ ...input, ...key });
  const second = await vaults.addVault({ ...input, ...key, tenantId: other.id, address: different });
  assert.equal(first.address, address);
  assert.equal(second.address, different);
  assert.equal(first.assetId, assetId);
  await vaults.retireVault(first.id);
  await assert.rejects(vaults.addVault({ ...input, ...key, tenantId: other.id, assetId: `${assetId}a` }), detail(/another tenant/));
});

test("known-network environment, CAIP-2, CAIP-19 and family address validation reject malformed inputs", async (t) => {
  const { vaults, input } = await harness(t);
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ environment: "production" }, /environment/],
    [{ environment: "mainnet" }, /does not match/],
    [{ network: "not-a-network" }, /CAIP-2/],
    [{ network: "eip155:043113", assetId: ASSET.replace("43113", "043113") }, /positive decimal/],
    [{ assetId: "USDC" }, /CAIP-19/],
    [{ assetId: ASSET.replace("43113", "43114") }, /same network/],
    [{ assetId: `${input.network}/erc20:not-an-address` }, /ERC-20/],
    [{ address: "0xwrong" }, /EVM address/],
    [{ address: `0x${"0".repeat(40)}` }, /nonzero/],
    [{ assetId: `${input.network}/erc20:0x${"0".repeat(40)}` }, /nonzero/],
    [{ network: "solana:fixture", assetId: "solana:fixture/token:FakeMint", address: "invalid-0OIl" }, /base58/],
    [{ network: "stellar:testnet", assetId: "stellar:testnet/token:FakeAsset", address: "not-a-contract" }, /Stellar contract/],
    [{ relayerId: "https://credentials.invalid" }, /public relayer ID/],
  ];
  for (const [overrides, pattern] of cases) await assert.rejects(vaults.addVault({ ...input, ...overrides } as BusinessVaultInput), detail(pattern));
  assert.deepEqual(await vaults.listVaults(input.tenantId), []);
});

test("mixed-case INF-00 mainnet asset normalizes exactly to the asset imported by migration 13", (t) => {
  // INF-00 (ACCEPTED): el activo de mainnet con mayúsculas mezcladas vive en capabilities.json.
  const caps = JSON.parse(readFileSync(new URL("../fixtures/inf-00/capabilities.json", import.meta.url), "utf8"));
  const mainnet = caps.networks.find((n: { id: string }) => n.id === "eip155:43114");
  assert.ok(mainnet);
  const assetId = `${mainnet.asset.network}/erc20:${mainnet.asset.contract}`;
  const key = canonicalizeVaultKey({ environment: "mainnet", network: mainnet.asset.network, assetId, address: ADDRESS_A });
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  migrate(db, 12);
  db.prepare(`INSERT INTO vault_disbursements
    (id,state,network,vault,to_address,amount_atomic,idempotency_key,request_hash,from_block,next_check_at,created_at,updated_at)
    VALUES ('fixture','REQUESTED','eip155:43114',?,?,'1','fixture','fixture','1','x','2026-01-01T00:00:00.000Z','x')`)
    .run(ADDRESS_A, ADDRESS_B);
  migrate(db);
  const backfilled = db.prepare("SELECT asset_id, address FROM business_vaults").get()!;
  assert.equal(key.assetId, backfilled.asset_id);
  assert.equal(key.address, backfilled.address);
});

test("registration requires an active existing tenant, but suspended tenants can retire their vaults", async (t) => {
  const { vaults, tenants, input } = await harness(t);
  await assert.rejects(vaults.addVault({ ...input, tenantId: "tenant_missing" as never }), detail(/tenant not found/));
  const first = await vaults.addVault(input);
  await tenants.setStatus(input.tenantId, "SUSPENDED");
  await assert.rejects(vaults.addVault({ ...input, assetId: `${ASSET.slice(0, -2)}ac` }), detail(/suspended/));
  assert.equal((await vaults.retireVault(first.id)).status, "RETIRED");
  await assert.rejects(vaults.retireVault("missing"), detail(/vault not found/));
});

test("a vault imported by the historical backfill remains legacy-owned even after retirement", async (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("PRAGMA foreign_keys = ON");
  migrate(db, 12);
  db.prepare(`INSERT INTO vault_disbursements
    (id,state,network,vault,to_address,amount_atomic,idempotency_key,request_hash,from_block,next_check_at,created_at,updated_at)
    VALUES ('legacy-fixture','CONFIRMED','eip155:43113',?,?,'1','legacy-fixture','fixture','1','x','2026-01-01T00:00:00.000Z','x')`)
    .run(ADDRESS_A, ADDRESS_B);
  migrate(db);
  const tenants = new SqliteTenantRegistry(db);
  const tenant = await tenants.createTenant({ name: "New exclusive vault fixture" });
  const vaults = new SqliteBusinessVaultAdmin(db);
  const legacy = db.prepare("SELECT id, asset_id FROM business_vaults").get()!;
  const input: BusinessVaultInput = { tenantId: tenant.id, environment: "testnet", network: "eip155:43113", assetId: String(legacy.asset_id), address: ADDRESS_A, evidence: EVIDENCE };
  await assert.rejects(vaults.addVault(input), detail(/another tenant/));
  await vaults.retireVault(String(legacy.id));
  await assert.rejects(vaults.addVault(input), detail(/including retired/));
  const exclusive = await vaults.addVault({ ...input, address: ADDRESS_B });
  assert.equal(exclusive.tenantId, tenant.id);
  assert.equal(db.prepare("SELECT tenant_id FROM business_vaults WHERE id = ?").get(legacy.id!)!.tenant_id, "tenant_legacy");
});

test("evidence must be an unverified JSON object containing no credentials", async (t) => {
  const { vaults, input } = await harness(t);
  for (const evidence of [undefined, null, [], "text", { verified: true }, { verified: "false" },
    { apiKey: "fictitious-do-not-store" }, { nested: { privateKey: "fictitious-do-not-store" } },
    { note: "Bearer fictitious-do-not-store" }, { note: "x".repeat(16_385) }]) {
    await assert.rejects(vaults.addVault({ ...input, evidence }), detail(/evidence/));
  }
  assert.deepEqual(await vaults.listVaults(input.tenantId), []);
  const valid = await vaults.addVault({ ...input, evidence: { verified: false, txHash: `0x${"0".repeat(64)}` } });
  assert.equal(valid.evidence.verified, false);
});

test("trigger and unique-version errors are translated to administrative errors without inserting a row", async (t) => {
  const { db, vaults, input } = await harness(t);
  db.exec("CREATE TRIGGER inject_version BEFORE INSERT ON business_vaults BEGIN SELECT RAISE(ABORT, 'business_vaults version already exists'); END");
  await assert.rejects(vaults.addVault(input), detail(/version already exists/));
  assert.deepEqual(await vaults.listVaults(input.tenantId), []);
});

test("vault CLI adds, lists, retires and versions registrations with safe JSON and human output", async (t) => {
  const { cli, args, input, vaults, other } = await harness(t);
  const added = await cli(...args, "--json");
  assert.equal(added.code, 0);
  const first = JSON.parse(added.text);
  assert.equal(first.version, 1);
  assert.equal(first.verified, false);
  assert.ok(!("evidence" in first));
  assert.ok(!added.text.includes(EVIDENCE.reference));
  assert.deepEqual(JSON.parse((await cli("vault-list", "--tenant", other.id, "--json")).text), []);
  assert.equal(JSON.parse((await cli("vault-list", "--tenant", input.tenantId, "--json")).text)[0].id, first.id);
  assert.match((await cli("vault-list", "--tenant", input.tenantId)).text, /ACTIVE/);
  const duplicate = await cli(...args);
  assert.equal(duplicate.code, 1);
  assert.match(duplicate.text, /retira el activo primero/);
  assert.equal((await cli("vault-retire", "--vault", first.id, "--json")).code, 0);
  const repeated = await cli("vault-retire", "--vault", first.id);
  assert.equal(repeated.code, 1);
  assert.match(repeated.text, /already retired/);
  const second = await cli(...args, "--json");
  assert.equal(JSON.parse(second.text).version, 2);
  assert.equal((await vaults.listVaults(input.tenantId)).length, 2);
});

test("vault CLI requires every registration flag explicitly and reports malformed evidence without echoing it", async (t) => {
  const { cli, args, input, vaults } = await harness(t);
  for (const flag of ["--tenant", "--environment", "--network", "--asset", "--address", "--evidence"]) {
    const index = args.indexOf(flag);
    const without = [...args.slice(0, index), ...args.slice(index + 2)];
    const result = await cli(...without);
    assert.equal(result.code, 1, flag);
    assert.ok(result.text.includes(`${flag} is required`), result.text);
  }
  for (const evidence of ["malformed-json-fictitious", "[]", '{"verified":true}', '{"apiKey":"fictitious-do-not-store"}']) {
    const result = await cli(...args.slice(0, -1), evidence);
    assert.equal(result.code, 1);
    assert.ok(!result.text.includes("fictitious-do-not-store"));
    assert.ok(!result.text.includes("malformed-json-fictitious"));
  }
  assert.equal((await cli("vault-list")).code, 1);
  assert.equal((await cli("vault-retire")).code, 1);
  assert.deepEqual(await vaults.listVaults(input.tenantId), []);
});

test("the real tenant command registers, lists and retires a vault across separate processes", async () => {
  const { dir, cleanup } = tempDir();
  try {
    const root = join(import.meta.dirname, "..", "..");
    const env = { ...process.env, TILCAI_ENV: "testnet", DATABASE_PATH: join(dir, "business-vaults.db"), LOG_LEVEL: "fatal" };
    const cli = (...args: string[]) => run(process.execPath, ["--import", "tsx", "--no-warnings", join(root, "src/apps/cli/tenant.ts"), ...args], { cwd: root, env, encoding: "utf8" });
    const tenant = JSON.parse((await cli("create", "--name", "CLI vault fixture", "--json")).stdout);
    const added = JSON.parse((await cli("vault-add", "--tenant", tenant.id, "--environment", "testnet", "--network", "eip155:43113",
      "--asset", ASSET, "--address", ADDRESS_A, "--evidence", JSON.stringify(EVIDENCE), "--json")).stdout);
    assert.equal(added.status, "ACTIVE");
    assert.equal(JSON.parse((await cli("vault-list", "--tenant", tenant.id, "--json")).stdout)[0].id, added.id);
    assert.equal(JSON.parse((await cli("vault-retire", "--vault", added.id, "--json")).stdout).status, "RETIRED");
    await assert.rejects(cli("vault-retire", "--vault", added.id), (e: any) => e.code === 1 && /already retired/.test(e.stdout));
    assert.equal(JSON.parse((await cli("vault-list", "--tenant", tenant.id, "--json")).stdout)[0].status, "RETIRED");
  } finally { cleanup(); }
});
