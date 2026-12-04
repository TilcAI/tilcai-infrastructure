import type { VaultDisbursement, VaultIdentity } from "./domain.ts";
import { DomainError } from "../../shared/errors.ts";
import type { Logger } from "../../shared/log.ts";
import type { VaultRepository } from "./repository.ts";
import { vaultEnvironment, type VaultDisbursementService } from "./service.ts";

/** What the registry says a tenant may use: the ACTIVE vault of a slot. Never a global fallback. */
export interface VaultSlot {
  tenantId: string;
  environment: "testnet" | "mainnet";
  network: string;
  assetId: string;
}

export interface VaultRouterDeps {
  repo: Pick<VaultRepository, "get" | "pendingIdentities">;
  /** The tenant's ACTIVE registry vault for the slot, as a frozen identity. Throws `INVALID_INPUT` when none is registered. */
  resolve(slot: VaultSlot): Promise<VaultIdentity>;
  /**
   * The service for one frozen identity of one tenant. `full` can admit and send; `inspect` only reads the chain and
   * needs no relayer. `undefined` when this runtime cannot serve that network in that mode.
   */
  build(identity: VaultIdentity, tenantId: string, mode: VaultMode): VaultDisbursementService | undefined;
  /** Beta registry membership gate, also applied to reads of historical obligations. */
  registered?(identity: VaultIdentity, tenantId: string): boolean;
  log: Logger;
}

export type VaultMode = "full" | "inspect";

const keyOf = (tenantId: string, v: VaultIdentity, mode: VaultMode = "full") =>
  JSON.stringify([tenantId, v.environment, v.asset.family, v.asset.network, v.asset.decimals, v.vaultId, v.version, v.address.toLowerCase(), v.asset.contract.toLowerCase(), mode]);

/**
 * Selects the vault service by the full identity, never by network alone. Admissions resolve the tenant's ACTIVE
 * registry vault; everything that already exists (reads, inspection, reconciliation) uses the identity frozen in the
 * obligation, so a retired vault keeps its own adapter until its work finishes. A tenant without a registry vault is
 * refused: there is no global fallback.
 */
export class VaultRouter {
  private readonly services = new Map<string, VaultDisbursementService | null>();
  private readonly warned = new Set<string>();
  constructor(private readonly d: VaultRouterDeps) {}

  /** The assetId of an EVM payment asset in the registry's CAIP-19 form. */
  static assetId(asset: { network: string; contract: string }): string {
    return `${asset.network}/erc20:${asset.contract.toLowerCase()}`;
  }

  async forAdmission(
    tenantId: string,
    asset: { family: string; network: string; contract: string },
  ): Promise<VaultDisbursementService> {
    return this.forActive(tenantId, asset, "full");
  }

  /** Read the active registry vault without requiring a submitter. */
  async forInspection(tenantId: string, asset: { family: string; network: string; contract: string }): Promise<VaultDisbursementService> {
    return this.forActive(tenantId, asset, "inspect");
  }

  private async forActive(tenantId: string, asset: { family: string; network: string; contract: string }, mode: VaultMode): Promise<VaultDisbursementService> {
    if (asset.family !== "evm") throw new DomainError("INVALID_INPUT", "the vault registry only serves EVM vaults");
    const identity = await this.d.resolve({
      tenantId,
      environment: vaultEnvironment(asset.network),
      network: asset.network,
      assetId: VaultRouter.assetId(asset),
    });
    return this.serviceFor(identity, tenantId, mode);
  }

  /** The service of the identity an obligation was admitted under (also a retired one). */
  forObligation(d: VaultDisbursement, mode: VaultMode = "full"): VaultDisbursementService {
    return this.serviceFor(d.vault, d.tenantId, mode);
  }

  mustGet(id: string, tenantId: string): VaultDisbursement {
    const d = this.d.repo.get(id);
    if (!d || d.tenantId !== tenantId) throw new DomainError("NOT_FOUND");
    if (this.d.registered && !this.d.registered(d.vault, tenantId))
      throw new DomainError("NETWORK_OR_ASSET", "historical obligation requires recovery outside the beta runtime");
    return d;
  }

  /** Reconciles every vault that still has PENDING work, each through its own frozen identity. */
  async processDue(limit = 20): Promise<number> {
    let n = 0;
    for (const { tenantId, vault } of this.d.repo.pendingIdentities()) {
      let service: VaultDisbursementService;
      try {
        service = this.serviceFor(vault, tenantId, "full");
      } catch {
        const key = keyOf(tenantId, vault);
        if (!this.warned.has(key)) {
          this.warned.add(key);
          this.d.log.warn("vault has pending payments but this runtime cannot serve its network", { vaultId: vault.vaultId, version: vault.version });
        }
        continue;
      }
      // One vault failing (RPC down, bad adapter) must not stop the vaults after it: each one has its own quota and backoff.
      try {
        n += await service.processDue(limit);
      } catch {
        this.d.log.error("vault reconciliation pass failed", { vaultId: vault.vaultId, version: vault.version });
      }
    }
    return n;
  }

  private serviceFor(identity: VaultIdentity, tenantId: string, mode: VaultMode): VaultDisbursementService {
    const key = keyOf(tenantId, identity, mode);
    let service = this.services.get(key);
    if (service === undefined) {
      service = this.d.build(identity, tenantId, mode) ?? null;
      this.services.set(key, service);
    }
    if (!service) throw new DomainError("SERVICE_UNAVAILABLE", `vault not configured for ${identity.asset.network}`);
    return service;
  }
}
