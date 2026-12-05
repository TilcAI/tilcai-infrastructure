import { registerFxRoutes } from "../../modules/fx/routes.ts";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { z } from "zod";
import type { AppContext } from "../../app-context.ts";
import { DomainError } from "../../shared/errors.ts";
import { atomicToDecimal } from "../../shared/amount.ts";
import type { CrosschainPayment, RouteQuote } from "../../modules/crosschain/domain.ts";
import { PAYMENT_MODES, paymentStateOf } from "../../modules/crosschain/domain.ts";
import { challengeBase64Url, encodeWebAuthnSignature, fromBase64Url, PasskeyFormatError } from "../../modules/accounts/evm/passkey.ts";
import { LEGACY_TENANT_ID, TENANT_SCOPES, type TenantApiKeyInfo, type TenantId, type TenantScope } from "../../modules/tenants/ports.ts";
import type { Hex } from "../../shared/hex.ts";
import { registerSolanaRoutes } from "./solana-routes.ts";
import { registerAccountRoutes } from "./accounts-routes.ts";
import type { VaultDisbursement } from "../../modules/vault/domain.ts";
import type { VaultDisbursementService } from "../../modules/vault/service.ts";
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

const QuoteBody = z.strictObject({
  sourceNetwork: z.enum(["eip155:43113", "eip155:43114", "eip155:10143"]),
  destinationNetwork: z.enum(["stellar:testnet", "stellar:pubnet"]),
  amount: z.string().max(40),
  payTo: z.string().max(69),
});
const PaymentBody = z.strictObject({
  quoteId: z.string().max(160),
  mode: z.enum(PAYMENT_MODES),
  payer: z.string().max(42).optional(),
  orderId: z.string().max(160).optional(),
});
const BurnBody = z.strictObject({ txHash: z.string().max(66) });
const AuthorizationBody = z.strictObject({ signature: z.string().regex(/^0x[0-9a-fA-F]{130}$/) });
/** `account` mode: the account's finished ERC-1271 signature, or the passkey assertion as the browser returned it (base64url). */
const AccountAuthorizationBody = z.union([
  z.strictObject({ signature: z.string().regex(/^0x([0-9a-fA-F]{2}){65,4096}$/) }),
  z.strictObject({
    webauthn: z.strictObject({
      authenticatorData: z.string().min(1).max(2048),
      clientDataJSON: z.string().min(1).max(4096),
      signature: z.string().min(1).max(256),
    }),
  }),
]);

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
function requirementOf(method: string, path: string): { scope: TenantScope | null; operator: boolean } {
  if (path === "/v1/auth/context") return { scope: null, operator: false };
  if (path === "/v1/accounts" || path.startsWith("/v1/accounts/")) return { scope: method === "GET" || method === "HEAD" ? "accounts:read" : "accounts:write", operator: false };
  const operator =
    ["/v1/vault", "/v1/monitor", "/v1/relayer"].some((prefix) => path === prefix || path.startsWith(`${prefix}/`)) ||
    path === "/v1/qr/providers" ||
    path.startsWith("/v1/dev/") ||
    (path.startsWith("/v1/qr/") && path.endsWith("/simulate-payment"));
  return { scope: "payments", operator };
}
const VAULT_NETWORKS = ["eip155:43113", "stellar:testnet", "eip155:43114", "stellar:pubnet", "eip155:10143"] as const;
const DisbursementBody = z.strictObject({
  /** Which network's vault pays. Without it: the active Avalanche vault, or the only configured vault. */
  network: z.enum(VAULT_NETWORKS).optional(),
  to: z.string().max(69),
  amount: z.string().max(40),
  reference: z.string().max(160).optional(),
});

/** `worker`: the reconciliation worker when it runs in this process, so `/ready` can tell whether it keeps going. */
export function buildServer(ctx: AppContext, opts: { worker?: () => WorkerState } = {}): FastifyInstance {
  const app = Fastify({
    logger: {
      level: ctx.env.LOG_LEVEL,
      redact: ["req.headers.authorization", "req.headers['idempotency-key']", "req.headers['x-tilcai-webhook']", "err.rawPacket"],
      serializers: {
        // Baneco uses a query credential. Log paths only, including for rejected callbacks.
        req: (req: FastifyRequest) => ({ method: req.method, url: req.url.split("?", 1)[0], host: req.host, remoteAddress: req.ip }),
      },
    },
    bodyLimit: 64 * 1024,
    // An open event stream must not keep the process from shutting down.
    forceCloseConnections: true,
  });

  const keys = ctx.runtime.apiKeys;
  const callers = new WeakMap<FastifyRequest, Caller>();
  const devLoopback = ctx.env.TILCAI_DEV_LOOPBACK;
  if (keys.length === 0) {
    app.log.warn(devLoopback ? "TILCAI_API_KEYS empty: TILCAI_DEV_LOOPBACK makes this host the operator, unauthenticated" : "TILCAI_API_KEYS empty: only issued tenant keys authenticate");
  }

  app.addHook("onRequest", async (req, reply) => {
    const path = req.url.split("?", 1)[0]!;
    // These authenticate on their own: the relayer signs its webhooks and the QR mock speaks
    // Vendis's API, with Vendis's tokens.
    if (path === "/health" || path === READY_PATH || path === RELAYER_WEBHOOK_PATH || path.startsWith(QR_WEBHOOK_PREFIX) || path === QR_MOCK_PREFIX || path.startsWith(`${QR_MOCK_PREFIX}/`)) return;
    const presented = bearerOf(req.headers.authorization);
    const known = presented ? await ctx.tenants.authenticate(presented) : undefined;
    let caller: Caller | undefined = known ? { tenantId: known.tenant.id, scopes: known.scopes, ...(known.key ? { key: known.key } : {}) } : undefined;
    // Development, and only when asked for (TILCAI_DEV_LOOPBACK): without operator keys, this host is the operator.
    if (!caller && devLoopback && req.headers.authorization === undefined && keys.length === 0 && isLoopback(req.ip)) caller = { tenantId: LEGACY_TENANT_ID, scopes: TENANT_SCOPES };
    if (!caller) return send(reply, 401, { error: new DomainError("UNAUTHENTICATED").contract });
    const need = requirementOf(req.method, path);
    if ((need.operator && caller.tenantId !== LEGACY_TENANT_ID) || (need.scope !== null && !caller.scopes.includes(need.scope))) {
      return send(reply, 403, { error: new DomainError("FORBIDDEN").contract });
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
      vault: ctx.vault ? "on" : "off",
      networks: [...ctx.nets.evm.map((n) => n.id), ctx.nets.stellar.id],
      vaultStellar: ctx.vaults[ctx.nets.stellar.id] ? "on" : "off",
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
    registerQrMock(app, { mock: ctx.qrMock, apiKeys: keys, simulatorKey: ctx.env.QR_MOCK_SIMULATOR_KEY, callbackUrl: ctx.env.QR_MOCK_CALLBACK_URL, devLoopback });
  }

  if (ctx.qrCollect) {
    registerQrCollectRoutes(app, { service: ctx.qrCollect, tenantOf, webhook: ctx.qrWebhook, mock: ctx.qrMock, dev: ctx.env.TILCAI_ENV !== "mainnet", send });
  }

  registerAccountRoutes(app, ctx, { tenantOf, idemKey, send });
  registerSolanaRoutes(app, ctx, { tenantOf, idemKey, send });

  app.get("/v1/routes", async (_req, reply) =>
    send(reply, 200, {
      routes: ctx.nets.evm.map((source) => ({
        protocol: "cctp-v2",
        source: { network: source.id, asset: source.usdc.address, domain: source.cctpDomain },
        destination: { network: ctx.nets.stellar.id, asset: ctx.nets.stellar.usdc.sac, domain: ctx.nets.stellar.cctpDomain },
        finality: "standard",
        mintSubmitter: ctx.env.STELLAR_MINT_SUBMITTER,
        transactionsEnabled: ctx.runtime.transactionsEnabled,
        // Which of the payment modes this source network can serve with what is deployed on it.
        gasless: Boolean(source.cctpRouter),
        account: Boolean(source.cctpRouterV2 && source.accountFactory),
        vault: Boolean(source.vault),
      })),
    }),
  );

  app.post("/v1/crosschain/quotes", async (req, reply) => {
    const body = QuoteBody.parse(req.body);
    const q = await ctx.crosschain.quote({ ...body, tenantId: tenantOf(req) });
    return send(reply, 201, { quote: publicQuote(q) });
  });

  app.get<{ Params: { id: string } }>("/v1/crosschain/quotes/:id", async (req, reply) =>
    send(reply, 200, { quote: publicQuote(ctx.crosschain.getQuote(req.params.id, tenantOf(req))) }),
  );

  app.post("/v1/crosschain/payments", async (req, reply) => {
    const body = PaymentBody.parse(req.body);
    const idempotencyKey = idemKey(req);
    const r = await ctx.crosschain.createPayment({ ...body, idempotencyKey, tenantId: tenantOf(req) });
    const awaitingSignature = r.payment.state === "AWAITING_BURN" && !r.payment.burnAuthorization;
    return send(reply, r.replayed ? 200 : 201, {
      payment: publicPayment(r.payment),
      // Exact calls for the payer's wallet, in order. TilcAI never asks for the payer's key.
      unsignedCalls: r.calls,
      // Gasless: sign this typed data (eth_signTypedData_v4) and POST the signature; the relayer pays the gas.
      ...(r.authorization
        ? {
            authorization: {
              router: r.authorization.router,
              nonce: r.authorization.nonce,
              validBefore: r.authorization.validBefore,
              typedData: r.authorization.typedData,
              // Smart account: the owner's passkey signs `challenge`, which wraps typedData and names the account (ERC-7739).
              ...(r.authorization.account
                ? {
                    account: {
                      challenge: r.authorization.account.challenge,
                      challengeBase64Url: challengeBase64Url(r.authorization.account.challenge),
                      appDomainSeparator: r.authorization.account.contents.appDomainSeparator,
                      contentsHash: r.authorization.account.contents.contentsHash,
                      contentsType: r.authorization.account.contents.contentsType,
                    },
                  }
                : {}),
            },
          }
        : {}),
      next: r.payment.mode === "account" && awaitingSignature
        ? `ask the owner's passkey for navigator.credentials.get({ challenge: authorization.account.challenge, userVerification: "required" }), then POST /v1/crosschain/payments/${r.payment.id}/authorization {"webauthn": {authenticatorData, clientDataJSON, signature}} (base64url)`
        : r.payment.mode === "gasless" && awaitingSignature
        ? `sign authorization.typedData with eth_signTypedData_v4, then POST /v1/crosschain/payments/${r.payment.id}/authorization {"signature": "0x…"}`
        : r.payment.mode === "external" && r.payment.state === "AWAITING_BURN"
        ? `sign and broadcast the calls, then POST /v1/crosschain/payments/${r.payment.id}/burn {"txHash": "<burn tx>"}`
        : "poll GET /v1/crosschain/payments/:id",
    });
  });

  app.get<{ Params: { id: string } }>("/v1/crosschain/payments/:id", async (req, reply) => {
    const v = ctx.crosschain.view(req.params.id, tenantOf(req));
    return send(reply, 200, { ...v, payment: publicPayment(v.payment), quote: publicQuote(v.quote) });
  });

  app.post<{ Params: { id: string } }>("/v1/crosschain/payments/:id/authorization", async (req, reply) => {
    const tenantId = tenantOf(req);
    if (ctx.crosschain.mustGet(req.params.id, tenantId).mode === "account") {
      const body = AccountAuthorizationBody.parse(req.body);
      const signed =
        "signature" in body
          ? { signature: body.signature as Hex }
          : {
              passkeySignature: encodeWebAuthnSignature({
                authenticatorData: fromBase64Url(body.webauthn.authenticatorData, "authenticatorData"),
                clientDataJSON: fromBase64Url(body.webauthn.clientDataJSON, "clientDataJSON"),
                signature: fromBase64Url(body.webauthn.signature, "signature"),
              }),
            };
      return send(reply, 200, { payment: publicPayment(await ctx.crosschain.submitAccountAuthorization(req.params.id, signed, tenantId)) });
    }
    const { signature } = AuthorizationBody.parse(req.body);
    const v = parseInt(signature.slice(130, 132), 16);
    const p = await ctx.crosschain.submitAuthorization(
      req.params.id,
      { v: v < 27 ? v + 27 : v, r: `0x${signature.slice(2, 66)}`, s: `0x${signature.slice(66, 130)}` },
      tenantId,
    );
    return send(reply, 200, { payment: publicPayment(p) });
  });

  app.post<{ Params: { id: string } }>("/v1/crosschain/payments/:id/burn", async (req, reply) => {
    const { txHash } = BurnBody.parse(req.body);
    return send(reply, 200, { payment: publicPayment(ctx.crosschain.attachBurn(req.params.id, txHash, tenantOf(req))) });
  });

  /** Runs one reconciliation step now (the worker does the same on its own cadence). */
  app.post<{ Params: { id: string } }>("/v1/crosschain/payments/:id/reconcile", async (req, reply) => {
    const p = await ctx.crosschain.step(ctx.crosschain.mustGet(req.params.id, tenantOf(req)));
    return send(reply, 200, { payment: publicPayment(p) });
  });

  // ── Vault: payouts of purchases settled off-chain ─────────────────────────

  /** The vault service of a network; without `network`, the active Avalanche vault or the first configured one. */
  const vaultOf = (network?: string): VaultDisbursementService => {
    const found = network ? ctx.vaults[network as (typeof VAULT_NETWORKS)[number]] : (ctx.vault ?? Object.values(ctx.vaults)[0]);
    if (found) return found;
    if (network && !(VAULT_NETWORKS as readonly string[]).includes(network)) throw new DomainError("INVALID_INPUT", `unknown network ${network}`);
    throw new DomainError("SERVICE_UNAVAILABLE", `vault not configured for ${network ?? "the active environment"}`);
  };
  /** The service that owns a payout, found by its id through the shared repository. */
  const vaultOfDisbursement = (id: string): { service: VaultDisbursementService; disbursement: VaultDisbursement } => {
    const any = vaultOf();
    const disbursement = any.mustGet(id);
    return { service: vaultOf(disbursement.network), disbursement };
  };
  const usdcOf = (network: string) => {
    const net = ctx.nets.byId(network);
    return { decimals: net?.usdc.decimals ?? 6, asset: net?.family === "stellar" ? (net as { usdc: { sac: string } }).usdc.sac : (net as { usdc: { address: string } } | undefined)?.usdc.address, explorer: net?.explorer };
  };
  const publicDisbursement = (d: VaultDisbursement) => ({
    id: d.id,
    state: d.state,
    uncertain: d.uncertain,
    network: d.network,
    vault: d.vault,
    to: d.to,
    asset: "USDC",
    amountAtomic: d.amountAtomic,
    amount: atomicToDecimal(d.amountAtomic, usdcOf(d.network).decimals),
    reference: d.reference,
    submissionId: d.submissionId,
    txHash: d.txHash,
    blockNumber: d.blockNumber,
    attempts: d.attempts,
    lastError: d.lastError,
    failureCode: d.failureCode,
    nextCheckAt: d.nextCheckAt,
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
  });
  const txLink = (d: VaultDisbursement) => ({ tx: d.txHash ? `${usdcOf(d.network).explorer}/tx/${d.txHash}` : null });

  app.get("/v1/vault", async (req, reply) => {
    const network = z.object({ network: z.enum(VAULT_NETWORKS).optional() }).parse(req.query).network;
    const service = vaultOf(network);
    const s = await service.status();
    const net = network ?? (ctx.vault ? ctx.nets.avalanche.id : (Object.keys(ctx.vaults)[0] as string));
    const { decimals, asset, explorer } = usdcOf(net);
    const usdc = (atomic: bigint) => atomicToDecimal(atomic, decimals);
    return send(reply, 200, {
      vault: {
        network: net,
        address: s.address,
        asset,
        owner: s.owner,
        operator: s.operator,
        relayer: s.relayer,
        operatorIsRelayer: s.operatorIsRelayer,
        paused: s.paused,
        balance: usdc(s.balanceAtomic),
        pending: usdc(s.pendingAtomic),
        maxPerDisbursement: usdc(s.maxPerDisbursementAtomic),
        dailyLimit: usdc(s.dailyLimitAtomic),
        availableToday: usdc(s.availableTodayAtomic),
        explorer: `${explorer}/${net.startsWith("stellar:") ? "contract" : "address"}/${s.address}`,
      },
    });
  });

  app.post("/v1/vault/disbursements", async (req, reply) => {
    const { network, ...body } = DisbursementBody.parse(req.body);
    const r = await vaultOf(network).create({ ...body, idempotencyKey: idemKey(req) });
    return send(reply, r.replayed ? 200 : 201, { disbursement: publicDisbursement(r.disbursement), links: txLink(r.disbursement) });
  });

  app.get<{ Params: { id: string } }>("/v1/vault/disbursements/:id", async (req, reply) => {
    const { service } = vaultOfDisbursement(req.params.id);
    const v = service.view(req.params.id);
    return send(reply, 200, { disbursement: publicDisbursement(v.disbursement), links: v.links, events: v.events });
  });

  /** Runs one reconciliation step now (the worker does the same on its own cadence). */
  app.post<{ Params: { id: string } }>("/v1/vault/disbursements/:id/reconcile", async (req, reply) => {
    const { service, disbursement } = vaultOfDisbursement(req.params.id);
    const d = await service.step(disbursement);
    return send(reply, 200, { disbursement: publicDisbursement(d), links: txLink(d) });
  });

  app.get("/v1/relayer/status", async (_req, reply) => {
    const up = await ctx.relayer.health();
    if (!up || !ctx.runtime.relayerApiKey) return send(reply, 200, { up, authenticated: false });
    const [supported, stellar] = await Promise.allSettled([
      // No plugin id (mainnet before x402 is enabled there): nothing to ask the relayer.
      ctx.runtime.x402PluginId ? ctx.relayer.x402(ctx.runtime.x402PluginId, "/supported") : Promise.resolve({ body: { configured: false } }),
      ctx.relayer.getRelayer(ctx.runtime.stellarRelayerId),
    ]);
    return send(reply, 200, {
      up,
      authenticated: true,
      x402: supported.status === "fulfilled" ? supported.value.body : { error: String(supported.reason) },
      stellarRelayer: stellar.status === "fulfilled" ? pick(stellar.value, ["id", "network", "paused", "address", "network_type"]) : { error: String(stellar.reason) },
    });
  });

  return app;
}

function idemKey(req: FastifyRequest): string {
  const k = req.headers["idempotency-key"];
  if (typeof k !== "string") throw new DomainError("INVALID_INPUT", "Idempotency-Key header required");
  return k;
}

function publicQuote(q: RouteQuote) {
  return {
    id: q.id,
    route: { protocol: "cctp-v2", source: q.sourceNetwork, destination: q.destinationNetwork, sourceDomain: q.sourceDomain, destinationDomain: q.destinationDomain },
    payTo: q.payTo,
    destination: { asset: "USDC", amountAtomic: q.destinationAmountAtomic, amount: atomicToDecimal(q.destinationAmountAtomic, 7), decimals: 7 },
    burn: { asset: q.burnToken, amountAtomic: q.burnAmountAtomic, amount: atomicToDecimal(q.burnAmountAtomic, 6), decimals: 6 },
    fees: { protocolBpsHundredths: q.feeBpsHundredths, maxFeeAtomic: q.maxFeeAtomic, destinationGas: "sponsored by TilcAI relayer" },
    finality: q.finality === 2000 ? "standard" : "fast",
    cctp: q.target,
    preflight: q.preflight,
    createdAt: q.createdAt,
    expiresAt: q.expiresAt,
  };
}

function publicPayment(p: CrosschainPayment) {
  return {
    id: p.id,
    quoteId: p.quoteId,
    orderId: p.orderId,
    mode: p.mode,
    state: p.state,
    paymentState: paymentStateOf(p.state, p.uncertain),
    uncertain: p.uncertain,
    payer: p.payer,
    burnSubmissionId: p.burnSubmissionId,
    burnTxHash: p.burnTxHash,
    burnBlock: p.burnBlock,
    cctpNonce: p.cctpNonce,
    feeExecutedAtomic: p.feeExecutedAtomic,
    mintSubmitter: p.mintSubmitter,
    mintTxHash: p.mintTxHash,
    attempts: p.attempts,
    lastError: p.lastError,
    failureCode: p.failureCode,
    nextCheckAt: p.nextCheckAt,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  };
}

const pick = (o: Record<string, unknown>, ks: string[]) => Object.fromEntries(ks.filter((k) => k in o).map((k) => [k, o[k]]));
