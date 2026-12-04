import { test } from "node:test";
import assert from "node:assert/strict";
import { createAppContext } from "../../src/app-context.ts";
import { buildServer } from "../../src/apps/api/server.ts";
import { announceStart } from "../../src/apps/lifecycle.ts";
import { loadEnv } from "../../src/config/env.ts";
import { LEGACY_TENANT_ID } from "../../src/modules/tenants/ports.ts";

// SEC-04: trusting this host without a credential is a development mode someone switches on, never a fallback.
const OUTSIDE = "203.0.113.7";

/** The API without operator keys (TILCAI_API_KEYS empty), over an in-memory database. */
function api(env: Record<string, string> = {}) {
  const ctx = createAppContext("api", loadEnv({ DATABASE_PATH: ":memory:", LOG_LEVEL: "fatal", TILCAI_API_KEYS: "", ...env }));
  const app = buildServer(ctx);
  const get = (url: string, remoteAddress = "127.0.0.1", headers: Record<string, string> = {}) => app.inject({ url, remoteAddress, headers });
  const close = async () => {
    await app.close();
    ctx.resources.stop();
    ctx.db.close();
  };
  return { ctx, get, close };
}

test("dev loopback: off by default, a request from this host is not the operator", async () => {
  const t = api();
  assert.equal(t.ctx.env.TILCAI_DEV_LOOPBACK, false);
  for (const address of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
    assert.equal((await t.get("/v1/monitor/events", address)).statusCode, 401, address);
    assert.equal((await t.get("/v1/auth/context", address)).statusCode, 401, address);
  }
  await t.close();
});

test("dev loopback: a remote request relayed by a local proxy gains nothing", async () => {
  // What a reverse proxy on the same host delivers: the socket is loopback, the real sender is in the headers.
  const t = api();
  const proxied = { "x-forwarded-for": OUTSIDE, "x-real-ip": OUTSIDE, forwarded: `for=${OUTSIDE}` };
  assert.equal((await t.get("/v1/monitor/events", "127.0.0.1", proxied)).statusCode, 401);
  assert.equal((await t.get("/v1/vault", "127.0.0.1", proxied)).statusCode, 401);
  await t.close();
});

test("dev loopback: switched on, this host is the operator and nobody else is", async () => {
  const t = api({ TILCAI_DEV_LOOPBACK: "true" });
  const context = await t.get("/v1/auth/context");
  assert.equal(context.statusCode, 200);
  assert.equal((context.json() as { tenantId: string }).tenantId, LEGACY_TENANT_ID);
  assert.equal((await t.get("/v1/monitor/events", "::1")).statusCode, 200);
  assert.equal((await t.get("/v1/monitor/events", OUTSIDE)).statusCode, 401);
  // A credential that does not authenticate never falls back to the development operator.
  assert.equal((await t.get("/v1/monitor/events", "127.0.0.1", { authorization: "Bearer not-a-key" })).statusCode, 401);
  await t.close();
});

test("dev loopback: operator keys win over the development mode", async () => {
  // With TILCAI_API_KEYS set, the loopback operator does not exist even with the mode on.
  const t = api({ TILCAI_DEV_LOOPBACK: "true", TILCAI_API_KEYS: "clave-de-operador" });
  assert.equal((await t.get("/v1/monitor/events")).statusCode, 401);
  assert.equal((await t.get("/v1/monitor/events", "127.0.0.1", { authorization: "Bearer clave-de-operador" })).statusCode, 200);
  await t.close();
});

test("dev loopback: the startup event says whether the mode is on", async () => {
  for (const on of [false, true]) {
    const t = api(on ? { TILCAI_DEV_LOOPBACK: "true" } : {});
    announceStart(t.ctx);
    const started = t.ctx.monitor.tail(10, { type: "system.started" })[0];
    assert.equal(started?.data.devLoopback, on);
    await t.close();
  }
});
