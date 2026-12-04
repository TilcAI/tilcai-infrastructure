import test from "node:test";
import assert from "node:assert/strict";
import { keccak256, toHex, toFunctionSelector } from "viem";
import {
  parseVaultCreationResult,
  parseVaultDisbursement,
  deriveVaultExecution,
} from "tilcai-core/vault";
import { ViemVault } from "../../src/modules/vault/adapters/evm.ts";
import { disbursementIdBytes32 } from "../../src/modules/vault/disbursement-id.ts";
import { networks } from "../../src/config/networks.ts";
import { loadEnv } from "../../src/config/env.ts";
import {
  BUYER,
  VAULT,
  TENANT,
  vaultHarness,
  vaultRequest,
  decodeDisburse,
} from "../support/vault-fakes.ts";

const rejects = (p: Promise<unknown>, code: string) =>
  assert.rejects(p, { message: code });
test("admission persists a Core obligation, hold and outbox without sending; worker settles with proof", async () => {
  const h = vaultHarness();
  const r = parseVaultCreationResult(
    await h.svc.create(vaultRequest(), TENANT),
  );
  assert.equal(r.httpStatus, 201);
  assert.equal(r.disbursement.status, "PENDING");
  assert.equal(r.disbursement.reservation.state, "HELD");
  assert.equal(h.submitter.submits.length, 0);
  assert.deepEqual(
    h.repo.events(r.disbursement.id).map((e) => e.type),
    ["ADMITTED"],
  );
  assert.equal(
    h.repo.listDue(h.clock.now().toISOString(), 20, "eip155:43113").length,
    1,
  );
  const final = parseVaultDisbursement(await h.drive(r.disbursement.id));
  assert.equal(final.status, "SETTLED");
  assert.equal(final.reservation.state, "CONSUMED");
  assert.equal(final.attempts[0]?.state, "CONFIRMED");
  assert.equal(final.evidence?.terms.tenantId, TENANT);
  assert.equal(final.evidence?.eventIndex, 0);
  assert.equal(h.submitter.submits.length, 1);
  assert.equal(h.repo.pendingAtomic(VAULT, "eip155:43113"), 0n);
});
test("replay is exact and scoped; reference remains unique even for another key", async () => {
  const h = vaultHarness();
  const r = await h.svc.create(vaultRequest(), TENANT);
  assert.deepEqual(await h.svc.create(vaultRequest(), TENANT), {
    ...r,
    httpStatus: 200,
    replayed: true,
  });
  await rejects(
    h.svc.create(vaultRequest({ amountAtomic: "1" }), TENANT),
    "IDEMPOTENCY_CONFLICT",
  );
  await rejects(
    h.svc.create(vaultRequest({ idempotencyKey: "another" }), TENANT),
    "DUPLICATE",
  );
  const other = await h.svc.create(vaultRequest(), "tenant_other");
  assert.notEqual(other.disbursement.id, r.disbursement.id);
  assert.throws(() => h.svc.mustGet(r.disbursement.id, "tenant_other"), {
    message: "NOT_FOUND",
  });
});
for (const invalid of ["-1", "0", "1.5", "01", 5])
  test(`noncanonical atomic amount ${invalid} is rejected before storage`, async () => {
    const h = vaultHarness();
    await rejects(
      h.svc.create({ ...vaultRequest(), amountAtomic: invalid }, TENANT),
      "INVALID_INPUT",
    );
    assert.equal(
      h.repo.listDue(h.clock.now().toISOString(), 20, "eip155:43113").length,
      0,
    );
  });
for (const [change, code] of [
  ["paused", "PAUSED"],
  ["balance", "BUDGET"],
  ["maximum", "PAYMENT_LIMIT"],
  ["daily", "PAYMENT_LIMIT"],
  ["operator", "SERVICE_UNAVAILABLE"],
])
  test(`admission checks ${change}`, async () => {
    const h = vaultHarness();
    if (change === "paused") h.vault.paused = true;
    if (change === "balance") h.vault.balance = 1n;
    if (change === "maximum") h.vault.maxPerDisbursement = 1n;
    if (change === "daily") h.vault.dailyLimit = 1n;
    if (change === "operator") h.vault.operator = BUYER;
    await rejects(h.svc.create(vaultRequest(), TENANT), code);
    assert.equal(h.repo.pendingAtomic(VAULT, "eip155:43113"), 0n);
  });
for (const outcome of ["rejected", "ambiguous", "lost"] as const)
  test(`initial ${outcome} has a persistent independent attempt`, async () => {
    const h = vaultHarness();
    h.submitter.failNextSubmit = outcome;
    const r = await h.svc.create(vaultRequest(), TENANT);
    assert.equal(r.disbursement.attempts.length, 0);
    const first = await h.svc.step(r.disbursement);
    assert.equal(first.status, "PENDING");
    assert.equal(
      first.attempts[0]!.state,
      outcome === "rejected" ? "REJECTED" : "UNKNOWN",
    );
    assert.equal(first.reservation.state, "HELD");
    const final = await h.drive(first.id);
    if (outcome === "ambiguous") {
      assert.equal(final.status, "PENDING");
      assert.equal(
        final.attempts.length,
        1,
        "unknown outcome never authorizes resubmission",
      );
      assert.equal(deriveVaultExecution(final), "UNCERTAIN");
    } else {
      assert.equal(final.status, "SETTLED");
      assert.equal(final.attempts.length, outcome === "rejected" ? 2 : 1);
      assert.equal(h.submitter.submits.length, 1);
    }
  });
test("final revert closes only its attempt; retry keeps the obligation ID and history", async () => {
  const h = vaultHarness();
  h.submitter.autoMine = false;
  const r = await h.svc.create(vaultRequest(), TENANT);
  let d = await h.svc.step(r.disbursement);
  h.vault.paused = true;
  h.submitter.mine(d.attempts[0]!.submissionId!);
  d = await h.svc.step(d);
  assert.equal(d.attempts[0]!.state, "REVERTED");
  assert.equal(d.status, "PENDING");
  h.vault.paused = false;
  h.submitter.autoMine = true;
  d = await h.drive(d.id);
  assert.equal(d.status, "SETTLED");
  assert.equal(d.id, r.disbursement.id);
  assert.deepEqual(
    d.attempts.map((a) => a.state),
    ["REVERTED", "CONFIRMED"],
  );
});
test("provider failed alone is insufficient to authorize retry or failure", async () => {
  const h = vaultHarness();
  h.submitter.autoMine = false;
  const r = await h.svc.create(vaultRequest(), TENANT);
  let d = await h.svc.step(r.disbursement);
  h.submitter.statuses.set(d.attempts[0]!.submissionId!, {
    state: "failed",
    reason: "unverified",
  });
  d = await h.svc.step(d);
  assert.equal(d.attempts[0]!.state, "UNKNOWN");
  assert.equal((await h.drive(d.id)).status, "PENDING");
  assert.equal(h.submitter.submits.length, 1);
});
test("exhausted definite rejections fail execution but retain liability and reference", async () => {
  const h = vaultHarness({ maxAttempts: 1 });
  h.submitter.failNextSubmit = "rejected";
  const r = await h.svc.create(vaultRequest(), TENANT);
  const d = await h.svc.step(r.disbursement);
  assert.equal(d.status, "FAILED");
  assert.equal(d.reservation.state, "HELD");
  assert.equal(
    h.repo.pendingAtomic(VAULT, "eip155:43113"),
    BigInt(d.amountAtomic),
  );
  await rejects(
    h.svc.create(vaultRequest({ idempotencyKey: "another-key" }), TENANT),
    "DUPLICATE",
  );
  const released = h.repo.apply(d, {
    type: "RELEASE_RESERVATION",
    at: h.clock.now().toISOString(),
    reason: "REFUND_CONFIRMED",
    reference: "trusted-refund-fixture",
  });
  assert.equal(released.reservation.state, "RELEASED");
  assert.equal(h.repo.pendingAtomic(VAULT, "eip155:43113"), 0n);
});
test("read-only inspection cannot initiate the first submission", async () => {
  const h = vaultHarness();
  const r = await h.svc.create(vaultRequest(), TENANT);
  assert.equal((await h.svc.step(r.disbursement, true)).attempts.length, 0);
  assert.equal(h.submitter.submits.length, 0);
});
test("calldata keeps the immutable physical bytes32 identity", () => {
  const id32 = disbursementIdBytes32("vault_disbursement_abc");
  assert.equal(id32, keccak256(toHex("vault_disbursement_abc")));
  const data = new ViemVault(
    networks(loadEnv({})).avalancheFuji,
    VAULT,
  ).encodeDisburse(id32, BUYER, 10_500_000n);
  assert.equal(
    data.slice(0, 10),
    toFunctionSelector("disburse(bytes32,address,uint256)"),
  );
  assert.deepEqual(
    decodeDisburse(data)
      .map(String)
      .map((x) => x.toLowerCase()),
    [id32, BUYER, "10500000"],
  );
});

test("replay key is a financial namespace across networks; changed asset conflicts", async () => {
  const h = vaultHarness();
  await h.svc.create(vaultRequest(), TENANT);
  await assert.rejects(
    h.svc.create(
      {
        ...vaultRequest(),
        asset: { ...vaultRequest().asset, network: "eip155:10143" },
      },
      TENANT,
    ),
    { message: "IDEMPOTENCY_CONFLICT" },
  );
});
