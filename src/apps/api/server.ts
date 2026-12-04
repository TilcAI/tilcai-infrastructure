import { registerFxRoutes } from "../../modules/fx/routes.ts";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { registerVaultRoutes } from "./vault-routes.ts";
import { PasskeyFormatError } from "../../modules/accounts/evm/passkey.ts";
import { z } from "zod";
import type { AppContext } from "../../app-context.ts";
import { DomainError } from "../../shared/errors.ts";
import { LEGACY_TENANT_ID, TENANT_SCOPES, type TenantApiKeyInfo, type TenantId, type TenantScope } from "../../modules/tenants/ports.ts";
import { registerSolanaRoutes } from "./solana-routes.ts";
import { registerAccountRoutes } from "./accounts-routes.ts";
import type { DepositDeclaration } from "../../modules/indexer/ports.ts";
import { Throttle } from "../../modules/monitor/service.ts";
import { QR_WEBHOOK_PREFIX, registerQrCollectRoutes } from "../../modules/qrcollect/routes.ts";
import { QR_MOCK_PREFIX, registerQrMock } from "../../modules/qrsimple/routes.ts";
import { systemClock } from "../../shared/clock.ts";
import { bearerOf, isLoopback } from "./auth.ts";
import { registerMonitorRoutes, RELAYER_WEBHOOK_PATH } from "./monitor-routes.ts";
import { READY_PATH, registerReadinessRoutes } from "./readiness-routes.ts";
import type { WorkerState } from "../../modules/readiness/service.ts";

const json = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x));
const send = (reply: FastifyReply, status: number, body: unknown) =>
  reply.code(status).type("application/json; charset=utf-8").send(json(body));

/** Who is calling, once the bearer key was matched to a tenant. */
interface Caller {
  tenantId: TenantId;
  scopes: readonly TenantScope[];
  key?: TenantApiKeyInfo;
}

/**
 * What a route asks of its caller. The vault, the event log and the relayer's status are TilcAI's
 * own: only the operator's keys (TILCAI_API_KEYS, the legacy tenant) reach them.
 */
/**
 * The vault is the one place where TilcAI's own treasury and a tenant's vault share a URL space, so it has its own
 * scopes (Core's `vault:read` / `vault:disburse`) instead of `payments`. Reading never sends; anything that creates,
 * reconciles or declares a deposit is `vault:disburse`. Null = not a vault path.
 */
function vaultScopeOf(method: string, path: string): "vault:read" | "vault:disburse" | null {
  if (path !== "/v1/vault" && !path.startsWith("/v1/vault/")) return null;
  const read = method === "GET" || method === "HEAD" || (method === "POST" && /^\/v1\/vault\/disbursements\/[^/]+\/inspect$/.test(path));
  return read ? "vault:read" : "vault:disburse";
}
function requirementOf(method: string, path: string): { scope: TenantScope | null; operator: boolean } {
  if (path === "/v1/auth/context") return { scope: null, operator: false };
  if (vaultScopeOf(method, path)) return { scope: null, operator: false };
  if (path === "/v1/accounts" || path.startsWith("/v1/accounts/")) return { scope: method === "GET" || method === "HEAD" ? "accounts:read" : "accounts:write", operator: false };
  const operator =
    ["/v1/monitor", "/v1/relayer"].some((prefix) => path === prefix || path.startsWith(`${prefix}/`)) ||
    path === "/v1/qr/providers" ||
    path.startsWith("/v1/dev/") ||
    (path.startsWith("/v1/qr/") && path.endsWith("/simulate-payment"));
  return { scope: "payments", operator };
}


/** `worker`: the reconciliation worker when it runs in this process, so `/ready` can tell whether it keeps going. */
export function buildServer(ctx: AppContext, opts: { worker?: () => WorkerState } = {}): FastifyInstance {
  const app = Fastify({
    logger: { level: ctx.env.LOG_LEVEL, redact: ["req.headers.authorization", "req.headers['idempotency-key']"] },
    bodyLimit: 64 * 1024,
    // An open event stream must not keep the process from shutting down.
    forceCloseConnections: true,
  });

  const keys = ctx.runtime.apiKeys;
  const callers = new WeakMap<FastifyRequest, Caller>();
  if (keys.length === 0) app.log.warn("TILCAI_API_KEYS empty: API only reachable unauthenticated on loopback");

  app.addHook("onRequest", async (req, reply) => {
    const path = req.url.split("?", 1)[0]!;
    // These authenticate on their own: the relayer signs its webhooks and the QR mock speaks
    // Vendis's API, with Vendis's tokens.
    if (path === "/health" || path === READY_PATH || path === RELAYER_WEBHOOK_PATH || path.startsWith(QR_WEBHOOK_PREFIX) || path === QR_MOCK_PREFIX || path.startsWith(`${QR_MOCK_PREFIX}/`)) return;
    const presented = bearerOf(req.headers.authorization);
    const known = presented ? await ctx.tenants.authenticate(presented) : undefined;
    let caller: Caller | undefined = known ? { tenantId: known.tenant.id, scopes: known.scopes, ...(known.key ? { key: known.key } : {}) } : undefined;
    // Development: without operator keys, this host is the operator.
    if (!caller && req.headers.authorization === undefined && keys.length === 0 && isLoopback(req.ip)) caller = { tenantId: LEGACY_TENANT_ID, scopes: TENANT_SCOPES };
    if (!caller) return send(reply, 401, { error: new DomainError("UNAUTHENTICATED").contract });
    const need = requirementOf(req.method, path);
    if ((need.operator && caller.tenantId !== LEGACY_TENANT_ID) || (need.scope !== null && !caller.scopes.includes(need.scope))) {
      return send(reply, 403, { error: new DomainError("FORBIDDEN").contract });
    }
    const vaultScope = vaultScopeOf(req.method, path);
    if (vaultScope) {
      // Keys issued before the vault scopes existed carry only `payments`: the operator's own keys (legacy tenant) keep
      // reaching the vault they always reached. For any other tenant `payments` is not treasury access.
      const legacy = caller.tenantId === LEGACY_TENANT_ID;
      if (!caller.scopes.includes(vaultScope) && !(legacy && caller.scopes.includes("payments"))) {
        return send(reply, 403, { error: new DomainError("FORBIDDEN").contract });
      }
      // Without registry routing the only vault is the global one: a tenant never falls back to it.
      if (!legacy && !ctx.vaultRouter) return send(reply, 503, { error: new DomainError("SERVICE_UNAVAILABLE").contract });
    }
    callers.set(req, caller);
  });
  const tenantOf = (req: FastifyRequest): TenantId => {
    const caller = callers.get(req);
    if (!caller) throw new DomainError("UNAUTHENTICATED");
    return caller.tenantId;
  };

  // A failing dependency shows on the dashboard once a minute, not once per request.
  const rejections = new Throttle(systemClock);
  const announceFailure = (req: FastifyRequest, status: number, code: string, detail?: string) => {
    const route = `${req.method} ${req.routeOptions?.url ?? req.url.split("?", 1)[0]}`;
    const pass = rejections.pass(`${route} ${code}`);
    if (!pass) return;
    ctx.monitor.emit({
      type: "api.request_rejected",
      severity: "error",
      subject: route,
      summary: `API ${route} → ${status} ${code}${detail ? `: ${detail}` : ""}`,
      data: { route, status, code, detail: detail ?? null, repeatedSinceLast: pass.suppressed },
    });
  };

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof DomainError) {
      req.log.info({ code: err.contract.code, detail: err.detail }, "domain error");
      if (err.httpStatus >= 500) announceFailure(req, err.httpStatus, err.contract.code, err.detail);
      return send(reply, err.httpStatus, { error: err.contract, ...(err.detail && err.httpStatus < 500 ? { detail: err.detail } : {}) });
    }
    if (err instanceof PasskeyFormatError) return send(reply, 400, { error: new DomainError("INVALID_INPUT").contract, detail: err.message });
    if (err instanceof z.ZodError) {
      return send(reply, 400, { error: new DomainError("INVALID_INPUT").contract, detail: err.issues.map((i) => i.path.join(".") || i.message).join("; ").slice(0, 300) });
    }
    if ((err as { statusCode?: number }).statusCode === 400 || (err as { code?: string }).code === "FST_ERR_CTP_INVALID_JSON_BODY") {
      return send(reply, 400, { error: new DomainError("INVALID_INPUT").contract });
    }
    req.log.error({ err }, "unhandled error");
    announceFailure(req, 500, "INTERNAL_ERROR");
    return send(reply, 500, { error: new DomainError("INTERNAL_ERROR").contract });
  });

  // Liveness: 200 while the process runs, whatever the relayer does (that is `/ready`), so an
  // outage of a dependency never makes the platform restart this container.
  app.get("/health", async (_req, reply) => {
    const relayer = await ctx.relayer.health();
    return send(reply, 200, {
      ok: true,
      env: ctx.env.TILCAI_ENV,
      transactionsEnabled: ctx.runtime.transactionsEnabled,
      relayer: relayer ? "up" : "down",
      vault: ctx.env.VAULT_REGISTRY_ROUTING ? "tenant-registry" : "off",
      networks: ctx.nets.evm.map((n) => n.id),
      stellarSupported: false,
      accounts: ctx.accountService ? "on" : "off",
      qrMock: ctx.qrMock ? "on" : "off",
      qr: ctx.qrCollect ? { mode: ctx.qrCollect.mode, providers: ctx.qrCollect.providers().map((p) => p.id) } : "off",
      monitor: ctx.forwarder ? "push" : "local",
    });
  });

  registerReadinessRoutes(app, ctx, opts.worker);
  registerFxRoutes(app, ctx.fx, ctx.env.TILCAI_ENV);

  app.get("/v1/auth/context", async (req, reply) => {
    const caller = callers.get(req)!;
    const tenant = await ctx.tenants.get(caller.tenantId);
    reply.header("cache-control", "no-store");
    return send(reply, 200, {
      tenantId: caller.tenantId,
      tenantName: tenant?.name,
      scopes: caller.scopes,
      environment: ctx.env.TILCAI_ENV,
      credential: caller.key ?? null,
    });
  });

  registerMonitorRoutes(app, ctx);
  if (ctx.qrMock) {
    registerQrMock(app, { mock: ctx.qrMock, apiKeys: keys, simulatorKey: ctx.env.QR_MOCK_SIMULATOR_KEY, callbackUrl: ctx.env.QR_MOCK_CALLBACK_URL });
  }

  if (ctx.qrCollect) {
    registerQrCollectRoutes(app, { service: ctx.qrCollect, tenantOf, webhook: ctx.qrWebhook, mock: ctx.qrMock, dev: ctx.env.TILCAI_ENV !== "mainnet", send });
  }

  registerAccountRoutes(app, ctx, { tenantOf, idemKey, send });
  registerSolanaRoutes(app, ctx, { tenantOf, idemKey, send });

  app.get("/v1/routes", async (_req, reply) => send(reply, 200, { routes: [], model: "tenant-vault-evm", stellarSupported: false }));
  app.all("/v1/crosschain/*", async () => {
    throw new DomainError("NETWORK_OR_ASSET", "Stellar/CCTP is not supported in the beta");
  });

  registerVaultRoutes(app, ctx, { tenantOf, idemKey, send });

  // ── INF-06: deposit declarations and the vault ledger, read from the durable chain index (operator only) ──

  const indexerOf = () => {
    if (!ctx.indexer) throw new DomainError("SERVICE_UNAVAILABLE", "chain indexer not enabled");
    return ctx.indexer;
  };
  const depositView = (d: DepositDeclaration) => ({ ...d, amount: d.amount.toString() });
  /** A declaration is a claim, never a credit: it counts only once the receipt, token, destination, amount and finality check out. */
  app.post("/v1/vault/deposits", async (req, reply) => {
    const body = z
      .object({ network: z.string().min(1).max(40), vault: z.string(), asset: z.string().optional(), txHash: z.string(), amountAtomic: z.string() })
      .strict()
      .safeParse(req.body);
    if (!body.success) throw new DomainError("INVALID_INPUT");
    const d = await indexerOf().declareDeposit(tenantOf(req), body.data);
    return send(reply, d.status === "DECLARED" ? 202 : 200, { deposit: depositView(d), credited: d.status === "VERIFIED" });
  });
  app.get<{ Params: { id: string } }>("/v1/vault/deposits/:id", async (req, reply) => {
    const d = indexerOf().getDeclaration(tenantOf(req), req.params.id);
    return send(reply, 200, { deposit: depositView(d), credited: d.status === "VERIFIED" });
  });
  /** Totals and recent events from the index: no chain access, no history scan. */
  app.get("/v1/vault/ledger", async (req, reply) => {
    const q = z.object({ network: z.string().min(1).max(40), vault: z.string(), asset: z.string().optional() }).safeParse(req.query);
    if (!q.success) throw new DomainError("INVALID_INPUT");
    const indexer = indexerOf();
    const target = await indexer.target(tenantOf(req), q.data.network, q.data.vault, q.data.asset);
    const s = indexer.summary(target);
    const { recharged, disbursed, withdrawn, unexplainedOut } = s.totals;
    return send(reply, 200, {
      network: target.network, vault: target.vault, asset: target.asset,
      totals: { recharged: recharged.toString(), disbursed: disbursed.toString(), withdrawn: withdrawn.toString(), unexplainedOut: unexplainedOut.toString() },
      cursor: s.cursor ? { startBlock: s.cursor.startBlock.toString(), nextBlock: s.cursor.nextBlock.toString(), failures: s.cursor.failures, retryAt: s.cursor.retryAt } : null,
      events: s.events.map((e) => ({ ...e, blockNumber: e.blockNumber.toString(), amount: e.amount.toString() })),
      checkedAt: new Date().toISOString(), chainAccessed: false,
    });
  });

  app.get("/v1/relayer/status", async (_req, reply) => {
    const up = await ctx.relayer.health();
    if (!up || !ctx.runtime.relayerApiKey) return send(reply, 200, { up, authenticated: false });
    return send(reply, 200, { up, authenticated: true, stellarSupported: false });
  });

  return app;
}

function idemKey(req: FastifyRequest): string {
  const k = req.headers["idempotency-key"];
  if (typeof k !== "string") throw new DomainError("INVALID_INPUT", "Idempotency-Key header required");
  return k;
}
