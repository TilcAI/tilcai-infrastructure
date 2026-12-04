import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { parseVaultDisburseInput } from "tilcai-core/vault";
import type { AppContext } from "../../app-context.ts";
import type { TenantId } from "../../modules/tenants/ports.ts";
import { DomainError } from "../../shared/errors.ts";

/** Shared HTTP handlers. Authentication/authorization belongs to the mounting server (INF-02). */
export function registerVaultRoutes(app: FastifyInstance, ctx: Pick<AppContext, "vaultRouter" | "nets">, h: {
  tenantOf(req: FastifyRequest): TenantId;
  idemKey(req: FastifyRequest): string;
  send(reply: FastifyReply, status: number, body: unknown): FastifyReply;
}): void {
  const router = () => {
    if (!ctx.vaultRouter) throw new DomainError("SERVICE_UNAVAILABLE", "tenant vault routing unavailable");
    return ctx.vaultRouter;
  };
  const obligation = (id: string, tenantId: TenantId) => {
    const d = router().mustGet(id, tenantId);
    if (d.vault.asset.family !== "evm") throw new DomainError("NETWORK_OR_ASSET", "Stellar is not supported in the beta");
    return d;
  };
  app.get("/v1/vault", async (req, reply) => {
    const network = z.object({ network: z.string().optional() }).parse(req.query).network ?? ctx.nets.avalanche.id;
    const net = ctx.nets.evm.find((n) => n.id === network);
    if (!net) throw new DomainError("NETWORK_OR_ASSET", "only registered EVM tenant vaults are supported");
    const service = await router().forInspection(h.tenantOf(req), { family: "evm", network: net.id, contract: net.usdc.address });
    return h.send(reply, 200, { vault: service.identity, policy: service.policy, snapshot: await service.inspectStatus() });
  });
  app.post("/v1/vault/disbursements", async (req, reply) => {
    let input;
    try { input = parseVaultDisburseInput(req.body); } catch { throw new DomainError("INVALID_INPUT"); }
    if (input.idempotencyKey !== h.idemKey(req)) throw new DomainError("INVALID_INPUT", "idempotency header/body mismatch");
    if (input.asset.family !== "evm") throw new DomainError("NETWORK_OR_ASSET", "Stellar is not supported in the beta");
    const service = await router().forAdmission(h.tenantOf(req), input.asset);
    const result = await service.create(input, h.tenantOf(req));
    return h.send(reply, result.httpStatus, result);
  });
  app.get<{ Params: { id: string } }>("/v1/vault/disbursements/:id", async (req, reply) =>
    h.send(reply, 200, { disbursement: obligation(req.params.id, h.tenantOf(req)), checkedAt: new Date().toISOString(), submissionPerformed: false }));
  for (const mode of ["inspect", "reconcile"] as const) {
    app.post<{ Params: { id: string } }>(`/v1/vault/disbursements/:id/${mode}`, async (req, reply) => {
      const d = obligation(req.params.id, h.tenantOf(req));
      const service = router().forObligation(d, mode === "inspect" ? "inspect" : "full");
      let submissionPerformed = false;
      const next = await service.step(d, mode === "inspect", () => { submissionPerformed = true; });
      return h.send(reply, 200, { disbursement: next, checkedAt: new Date().toISOString(), submissionPerformed });
    });
  }
}
