import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  parseVaultCreationResult,
  parseVaultInspectionResult,
  parseVaultReconciliationResult,
} from "tilcai-core/vault";
import { createAppContext } from "../../src/app-context.ts";
import { buildServer } from "../../src/apps/api/server.ts";
import { loadEnv } from "../../src/config/env.ts";
import { DomainError } from "../../src/shared/errors.ts";
import { VaultRouter } from "../../src/modules/vault/router.ts";
import { SqliteVaultRepository } from "../../src/modules/vault/repository.ts";
import { vaultHarness } from "../support/vault-fakes.ts";
const flows = JSON.parse(
  readFileSync(
    new URL("../fixtures/inf-00/flows.json", import.meta.url),
    "utf8",
  ),
);
const KEY = "clave-de-servicio-de-prueba";
function api() {
  const ctx = createAppContext(
    "api",
    loadEnv({
      DATABASE_PATH: ":memory:",
      LOG_LEVEL: "fatal",
      TILCAI_API_KEYS: KEY,
    }),
  );
  const h = vaultHarness({}, ctx.db);
  ctx.vaultRouter = new VaultRouter({ repo: new SqliteVaultRepository(ctx.db), resolve: async (slot) => { if (slot.network !== h.svc.identity.asset.network) throw new DomainError("SERVICE_UNAVAILABLE"); return h.svc.identity; }, build: () => h.svc, log: ctx.log });
  const app = buildServer(ctx);
  const headers = {
    authorization: `Bearer ${KEY}`,
    "idempotency-key": flows.request.idempotencyKey,
  };
  const post = (payload: unknown = flows.request) =>
    app.inject({
      method: "POST",
      url: "/v1/vault/disbursements",
      headers,
      payload: payload as object,
    });
  const close = async () => {
    await app.close();
    ctx.resources.stop();
    ctx.db.close();
  };
  return { ctx, h, app, headers, post, close };
}
test("INF-00 API: 201 durable admission, 200 exact replay, GET and inspection never submit", async () => {
  const t = api();
  try {
    const response = await t.post();
    assert.equal(response.statusCode, 201);
    const r = parseVaultCreationResult(response.json());
    const d = r.disbursement;
    assert.equal(d.status, flows.admission.status);
    assert.equal(d.reservation.state, flows.admission.reservation);
    assert.deepEqual(d.attempts, []);
    assert.equal(t.h.submitter.submits.length, 0);
    const replay = await t.post();
    assert.equal(replay.statusCode, 200);
    assert.equal(parseVaultCreationResult(replay.json()).disbursement.id, d.id);
    for (const [method, suffix] of [
      ["GET", ""],
      ["POST", "/inspect"],
    ] as const) {
      const res = await t.app.inject({
        method,
        url: `/v1/vault/disbursements/${d.id}${suffix}`,
        headers: t.headers,
      });
      assert.equal(res.statusCode, 200);
      assert.equal(
        parseVaultInspectionResult(res.json()).submissionPerformed,
        false,
      );
    }
    assert.equal(t.h.submitter.submits.length, 0);
    const reconcile = await t.app.inject({
      method: "POST",
      url: `/v1/vault/disbursements/${d.id}/reconcile`,
      headers: t.headers,
    });
    assert.equal(reconcile.statusCode, 200);
    assert.equal(
      parseVaultReconciliationResult(reconcile.json()).submissionPerformed,
      true,
    );
    assert.equal(t.h.submitter.submits.length, 1);
  } finally {
    await t.close();
  }
});
for (const outcome of flows.initialSendOutcomes as {
  relayer: "rejected" | "ambiguous" | "lost";
  attempt: string;
}[])
  test(`INF-00 API: admission is independent of first ${outcome.relayer}`, async () => {
    const t = api();
    try {
      t.h.submitter.failNextSubmit = outcome.relayer;
      const res = await t.post();
      assert.equal(res.statusCode, 201);
      const d = parseVaultCreationResult(res.json()).disbursement;
      assert.equal(d.attempts.length, 0);
      await t.h.svc.processDue();
      assert.equal(t.h.svc.mustGet(d.id).attempts[0]?.state, outcome.attempt);
    } finally {
      await t.close();
    }
  });
test("INF-00 API: removed payloads, mismatched key and changed terms rejected", async () => {
  const t = api();
  try {
    assert.equal(
      (
        await t.post({
          to: flows.request.to,
          amount: "10.5",
          network: "eip155:43113",
          reference: "old",
        })
      ).statusCode,
      400,
    );
    assert.equal(
      (await t.post({ ...flows.request, tenantId: "spoof" })).statusCode,
      400,
    );
    assert.equal(
      (await t.post({ ...flows.request, idempotencyKey: "different" }))
        .statusCode,
      400,
    );
    await t.post();
    assert.equal(
      (await t.post({ ...flows.request, amountAtomic: "1" })).statusCode,
      409,
    );
  } finally {
    await t.close();
  }
});
test("INF-00 API: unconfigured mainnet is 503 and absent transfer remains 404", async () => {
  const t = api();
  try {
    const mainnet = {
      ...flows.request,
      vaultId: "vault_eip155_43114_usdc",
      asset: { ...flows.request.asset, network: "eip155:43114" },
    };
    assert.equal((await t.post(mainnet)).statusCode, flows.unconfiguredMainnet);
    const res = await t.app.inject({
      method: "POST",
      url: "/v1/transfers",
      headers: t.headers,
      payload: {},
    });
    assert.equal(res.statusCode, flows.unimplementedTransfer);
  } finally {
    await t.close();
  }
});

test("INF-00: vault does not consume the crosschain sponsored quota, including when it is zero", async () => {
  const t = api();
  try {
    t.ctx.db
      .prepare(
        "UPDATE tenants SET quota_sponsored_ops_per_day=0 WHERE id='tenant_legacy'",
      )
      .run();
    const result = await t.post();
    assert.equal(result.statusCode, 201);
    await t.h.svc.processDue();
    assert.equal(t.h.submitter.submits.length, 1);
    assert.equal(
      (await t.ctx.tenants.usage("tenant_legacy" as never)).operations,
      0,
    );
  } finally {
    await t.close();
  }
});
test("INF-00: a tenant key cannot access operator vault routes", async () => {
  const t = api();
  try {
    const tenant = await t.ctx.tenants.createTenant({
      name: "test-integration",
    });
    const key = await t.ctx.tenants.issueKey(tenant.id, {
      label: "test",
      scopes: ["payments"],
    });
    const res = await t.app.inject({
      method: "POST",
      url: "/v1/vault/disbursements",
      headers: {
        authorization: `Bearer ${key.key}`,
        "idempotency-key": flows.request.idempotencyKey,
      },
      payload: flows.request,
    });
    assert.equal(res.statusCode, 403);
    assert.equal(t.h.submitter.submits.length, 0);
  } finally {
    await t.close();
  }
});
