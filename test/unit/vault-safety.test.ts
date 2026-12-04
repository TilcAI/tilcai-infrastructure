import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { openDatabase } from "../../src/db/sqlite.ts";
import { SqliteVaultRepository } from "../../src/modules/vault/repository.ts";
import { disbursementIdBytes32 } from "../../src/modules/vault/disbursement-id.ts";
import { tempDir } from "../support/sca.ts";
import {
  TENANT,
  VAULT,
  BUYER,
  vaultHarness,
  vaultRequest,
} from "../support/vault-fakes.ts";

for (const capacity of ["balance", "daily"] as const)
  for (const sameKey of [false, true])
    test(`two connections: ${capacity}; ${sameKey ? "replay" : "last capacity"}`, async () => {
      const tmp = tempDir();
      const a = openDatabase(join(tmp.dir, "v.sqlite")),
        b = openDatabase(join(tmp.dir, "v.sqlite"));
      try {
        const h = vaultHarness({}, a),
          svc = h.build(new SqliteVaultRepository(b));
        if (capacity === "balance") h.vault.balance = 10_500_000n;
        else h.vault.dailyLimit = 10_500_000n;
        const results = await Promise.allSettled([
          h.svc.create(vaultRequest(), TENANT),
          svc.create(
            vaultRequest(
              sameKey ? {} : { idempotencyKey: "other", externalRef: "other" },
            ),
            TENANT,
          ),
        ]);
        assert.equal(
          results.filter((r) => r.status === "fulfilled").length,
          sameKey ? 2 : 1,
        );
        assert.equal(h.repo.pendingAtomic(VAULT, "eip155:43113"), 10_500_000n);
        if (sameKey)
          assert.equal(
            (results[0] as PromiseFulfilledResult<any>).value.disbursement.id,
            (results[1] as PromiseFulfilledResult<any>).value.disbursement.id,
          );
        assert.equal(h.submitter.submits.length, 0);
      } finally {
        a.close();
        b.close();
        tmp.cleanup();
      }
    });
for (const invalid of [
  "receiver",
  "amount",
  "no-hash",
  "rpc",
  "not-final",
  "wrong-id",
  "no-event",
] as const)
  test(`settlement recovery rejects ${invalid}`, async () => {
    const h = vaultHarness();
    h.submitter.failNextSubmit = "lost";
    const r = await h.svc.create(vaultRequest(), TENANT);
    let d = await h.svc.step(r.disbursement);
    const p = h.vault.paid.get(disbursementIdBytes32(d.id))!;
    const receipt = h.vault.txs.get(p.txHash)!;
    const original = h.vault.findDisbursed.bind(h.vault);
    if (invalid === "no-hash")
      h.vault.findDisbursed = async () => ({ ...p, txHash: null }) as never;
    if (invalid === "rpc")
      h.vault.findDisbursed = async () => {
        throw new Error("RPC unavailable");
      };
    if (receipt.kind === "mined") {
      if (invalid === "receiver") receipt.disbursed[0]!.to = VAULT;
      if (invalid === "amount") receipt.disbursed[0]!.amount += 1n;
      if (invalid === "not-final") receipt.confirmations = 0n;
      if (invalid === "wrong-id")
        receipt.disbursed[0]!.disbursementId = `0x${"ff".repeat(32)}`;
      if (invalid === "no-event") receipt.disbursed = [];
    }
    if (invalid === "rpc") await assert.rejects(h.svc.step(d));
    else d = await h.svc.step(d);
    assert.equal(h.svc.mustGet(d.id).status, "PENDING");
    assert.equal(h.svc.mustGet(d.id).reservation.state, "HELD");
    assert.equal(h.submitter.submits.length, 1);
    h.vault.findDisbursed = original;
  });
for (const delay of [31_000, 86_400_000])
  test(`stale capacity snapshot ${delay} cannot reserve`, async () => {
    const h = vaultHarness();
    const orig = h.vault.status.bind(h.vault);
    h.vault.status = async () => {
      const s = await orig();
      h.clock.advance(delay);
      return s;
    };
    await assert.rejects(h.svc.create(vaultRequest(), TENANT), {
      message: "SERVICE_UNAVAILABLE",
    });
    assert.equal(h.repo.pendingAtomic(VAULT, "eip155:43113"), 0n);
  });
test("admission rolls back obligation, reservation, event and outbox together", async () => {
  const h = vaultHarness();
  h.db.exec(
    "CREATE TRIGGER fail_event BEFORE INSERT ON vault_payment_events BEGIN SELECT RAISE(ABORT,'event failure'); END;",
  );
  await assert.rejects(h.svc.create(vaultRequest(), TENANT));
  for (const table of ["vault_payments", "vault_work", "vault_payment_events"])
    assert.equal(
      (
        h.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as {
          n: number;
        }
      ).n,
      0,
    );
});
test("a paid ID without any local submission can settle with receipt evidence", async () => {
  const h = vaultHarness();
  const r = await h.svc.create(vaultRequest(), TENANT);
  h.vault.execute(
    await h.submitter.sender(),
    h.vault.encodeDisburse(
      disbursementIdBytes32(r.disbursement.id),
      BUYER,
      10_500_000n,
    ),
  );
  const d = await h.svc.step(r.disbursement);
  assert.equal(d.status, "SETTLED");
  assert.equal(d.attempts.length, 0);
  assert.equal(h.submitter.submits.length, 0);
});
