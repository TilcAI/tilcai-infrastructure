import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import {
  SqliteVaultRepository,
  ConcurrentUpdateError,
} from "../../src/modules/vault/repository.ts";
import {
  VaultDisbursementService,
  DISABLED_VAULT_POLICY,
} from "../../src/modules/vault/service.ts";
import { openDatabase } from "../../src/db/sqlite.ts";
import { tempDir } from "../support/sca.ts";
import {
  ENABLED_VAULT_POLICY,
  TENANT,
  VAULT,
  vaultHarness,
  vaultRequest,
} from "../support/vault-fakes.ts";

const tick = () => new Promise((r) => setImmediate(r));
test("worker persists DISPATCHING before I/O; a second connection cannot send", async () => {
  const tmp = tempDir();
  const a = openDatabase(join(tmp.dir, "v.sqlite")),
    b = openDatabase(join(tmp.dir, "v.sqlite"));
  try {
    const h = vaultHarness({}, a),
      svc = h.build(new SqliteVaultRepository(b));
    const r = await h.svc.create(vaultRequest(), TENANT);
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const submit = h.submitter.submit.bind(h.submitter);
    h.submitter.submit = async (...args) => {
      assert.equal(
        h.repo.get(r.disbursement.id)?.attempts[0]?.state,
        "DISPATCHING",
      );
      await gate;
      return submit(...args);
    };
    const first = h.svc.step(r.disbursement);
    await tick();
    await svc.step(r.disbursement);
    assert.equal(h.submitter.submits.length, 0);
    release();
    await first;
    assert.equal(h.submitter.submits.length, 1);
  } finally {
    a.close();
    b.close();
    tmp.cleanup();
  }
});
test("crash recovery after lease expiry changes DISPATCHING to UNKNOWN without sending", async () => {
  const h = vaultHarness();
  const r = await h.svc.create(vaultRequest(), TENANT);
  h.repo.claim(
    r.disbursement.id,
    0,
    h.clock.now().toISOString(),
    new Date(h.clock.t + 1000).toISOString(),
    "dead-worker",
  );
  h.repo.apply(r.disbursement, {
    type: "START_ATTEMPT",
    attemptId: "persisted-before-crash",
    at: h.clock.now().toISOString(),
  });
  h.clock.advance(1001);
  const d = await h.svc.step(h.svc.mustGet(r.disbursement.id));
  assert.equal(d.attempts[0]?.state, "UNKNOWN");
  h.clock.advance(3_600_000);
  await h.drive(d.id);
  assert.equal(h.submitter.submits.length, 0);
  assert.equal(h.repo.pendingAtomic(VAULT, "eip155:43113"), 10_500_000n);
});
test("stale writes cannot alter terminal payment, event history or reservation after reopening", async () => {
  const tmp = tempDir();
  const path = join(tmp.dir, "v.sqlite");
  const a = openDatabase(path);
  try {
    const h = vaultHarness({}, a);
    const r = await h.svc.create(vaultRequest(), TENANT);
    const stale = await h.svc.step(r.disbursement);
    const final = await h.drive(stale.id);
    const count = h.repo.events(final.id).length;
    assert.throws(
      () =>
        h.repo.apply(stale, {
          type: "OBSERVE_ATTEMPT",
          at: h.clock.now().toISOString(),
          attemptId: stale.attempts[0]!.id,
          state: "UNKNOWN",
          submissionId: stale.attempts[0]!.submissionId,
          failureCode: "RELAYER_TIMEOUT",
          closure: null,
        }),
      ConcurrentUpdateError,
    );
    assert.deepEqual(await h.svc.step(stale), final);
    const b = openDatabase(path);
    try {
      const repo = new SqliteVaultRepository(b);
      assert.deepEqual(repo.get(final.id), final);
      assert.equal(repo.events(final.id).length, count);
    } finally {
      b.close();
    }
  } finally {
    a.close();
    tmp.cleanup();
  }
});
test("confirmation invalidates an in-flight capacity snapshot (#35)", async () => {
  const h = vaultHarness();
  const r = await h.svc.create(vaultRequest(), TENANT);
  await h.svc.step(r.disbursement);
  const status = h.vault.status.bind(h.vault);
  h.vault.status = async () => {
    const s = await status();
    await h.svc.step(h.svc.mustGet(r.disbursement.id));
    return s;
  };
  await assert.rejects(
    h.svc.create(
      vaultRequest({ idempotencyKey: "second", externalRef: "second" }),
      TENANT,
    ),
    { message: "SERVICE_UNAVAILABLE" },
  );
  assert.equal(h.repo.capacityRevision("eip155:43113", VAULT), 1);
});
test("exact replay survives admission disabled and ignores current capacity", async () => {
  const h = vaultHarness();
  const request = vaultRequest();
  const r = await h.svc.create(request, TENANT);
  const deps = (
    h.svc as unknown as {
      d: ConstructorParameters<typeof VaultDisbursementService>[0];
    }
  ).d;
  const disabled = new VaultDisbursementService({
    ...deps,
    policy: DISABLED_VAULT_POLICY,
  });
  h.vault.status = async () => {
    throw new Error("offline");
  };
  assert.equal(
    (await disabled.create(request, TENANT)).disbursement.id,
    r.disbursement.id,
  );
  await assert.rejects(
    disabled.create(
      vaultRequest({ idempotencyKey: "new", externalRef: "new" }),
      TENANT,
    ),
    { message: "SERVICE_UNAVAILABLE" },
  );
});
for (const disabled of [
  "submissionEnabled",
  "resubmissionEnabled",
  "inspectionEnabled",
] as const)
  test(`independent capability gate ${disabled}`, async () => {
    const h = vaultHarness({
      policy: { ...ENABLED_VAULT_POLICY, [disabled]: false },
    });
    const r = await h.svc.create(vaultRequest(), TENANT);
    if (disabled === "resubmissionEnabled") {
      h.submitter.failNextSubmit = "rejected";
      await h.svc.step(r.disbursement);
    }
    await assert.rejects(h.svc.step(h.svc.mustGet(r.disbursement.id)), {
      message: "SERVICE_UNAVAILABLE",
    });
    assert.equal(h.submitter.submits.length, 0);
  });

test("rejected admission remains observable after the financial transaction rolls back", async () => {
  const h = vaultHarness();
  h.vault.balance = 0n;
  await assert.rejects(h.svc.create(vaultRequest(), TENANT), {
    message: "BUDGET",
  });
  assert.equal(h.events.at(-1)?.type, "vault.disbursement.rejected");
  assert.equal(h.events.at(-1)?.data?.code, "BUDGET");
  assert.equal(h.repo.pendingAtomic(VAULT, "eip155:43113"), 0n);
});
test("an attempt cannot start if the lease expired during simulation", async () => {
  const h = vaultHarness({ leaseMs: 1000 });
  const r = await h.svc.create(vaultRequest(), TENANT);
  h.vault.simulate = async () => {
    h.clock.advance(1001);
    return { ok: true };
  };
  await assert.rejects(h.svc.step(r.disbursement), ConcurrentUpdateError);
  assert.equal(h.submitter.submits.length, 0);
  assert.equal(h.svc.mustGet(r.disbursement.id).attempts.length, 0);
});
test("default policy disables admission, first send, resend and inspection", async () => {
  const h = vaultHarness({ policy: DISABLED_VAULT_POLICY });
  await assert.rejects(h.svc.create(vaultRequest(), TENANT), {
    message: "SERVICE_UNAVAILABLE",
  });
  assert.equal(h.submitter.submits.length, 0);
});
test("previous financial ledger is preserved and blocks accidental parallel operation", () => {
  const db = openDatabase(":memory:");
  db.prepare(
    `INSERT INTO vault_disbursements(id,state,network,vault,to_address,amount_atomic,idempotency_key,request_hash,from_block,next_check_at,created_at,updated_at)
    VALUES('old','REQUESTED','eip155:43113','vault','buyer','1','key','hash','1','now','now','now')`,
  ).run();
  assert.throws(() => new SqliteVaultRepository(db), /reconcile and archive/);
  assert.equal(
    (
      db
        .prepare("SELECT amount_atomic FROM vault_disbursements WHERE id='old'")
        .get() as { amount_atomic: string }
    ).amount_atomic,
    "1",
  );
  db.close();
});
test("replay survives a rotated vault, but processing requires its original adapter", async () => {
  const h = vaultHarness();
  const request = vaultRequest();
  const r = await h.svc.create(request, TENANT);
  const deps = (
    h.svc as unknown as {
      d: ConstructorParameters<typeof VaultDisbursementService>[0];
    }
  ).d;
  const next = "0x00000000000000000000000000000000000000fb";
  h.vault.address = () => next;
  const rotated = new VaultDisbursementService({
    ...deps,
    identity: { ...h.svc.identity, version: 2, address: next },
  });
  assert.deepEqual(
    (await rotated.create(request, TENANT)).disbursement.vault,
    r.disbursement.vault,
  );
  await assert.rejects(
    rotated.create(vaultRequest({ idempotencyKey: "new" }), TENANT),
    { message: "DUPLICATE" },
  );
  await assert.rejects(rotated.step(r.disbursement), {
    message: "SERVICE_UNAVAILABLE",
  });
  assert.equal(h.submitter.submits.length, 0);
});
test("mainnet global switch blocks admission even with a fully enabled vault policy", async () => {
  const h = vaultHarness();
  const deps = (
    h.svc as unknown as {
      d: ConstructorParameters<typeof VaultDisbursementService>[0];
    }
  ).d;
  const net = { ...deps.network, id: "eip155:43114" as const };
  const mainnet = new VaultDisbursementService({
    ...deps,
    network: net,
    transactionsEnabled: false,
  });
  await assert.rejects(
    mainnet.create(
      {
        ...vaultRequest(),
        vaultId: mainnet.identity.vaultId,
        asset: mainnet.identity.asset,
      },
      TENANT,
    ),
    { message: "SERVICE_UNAVAILABLE" },
  );
  assert.equal(h.submitter.submits.length, 0);
});
