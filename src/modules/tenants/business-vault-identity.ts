import { createHash } from "node:crypto";
import { parseVaultIdentity, type VaultIdentity } from "tilcai-core/vault";
import { DomainError } from "../../shared/errors.ts";
import type { BusinessVault, BusinessVaultAdmin, BusinessVaultKey, TenantId } from "./ports.ts";

type Slot = Pick<BusinessVaultKey, "environment" | "network" | "assetId"> & { tenantId: TenantId };

/**
 * Core's logical `vaultId` is the registry slot (tenant/environment/network/asset), not a row: it stays the same
 * when the vault is rotated, while `version` and `address` change. Obligations freeze the whole identity at
 * admission, so a rotation never rewrites them and a replay can still compare the original logical vault.
 */
export function logicalVaultId(slot: Slot): string {
  const digest = createHash("sha256").update(JSON.stringify([slot.tenantId, slot.environment, slot.network, slot.assetId])).digest("hex");
  return `vault_${digest.slice(0, 32)}`;
}

/** Registry row → Core identity. Only EVM ERC-20 vaults are registered today; other families fail instead of being guessed. */
export function vaultIdentityOf(vault: BusinessVault, decimals: number): VaultIdentity {
  const erc20 = `${vault.network}/erc20:`;
  if (!vault.network.startsWith("eip155:") || !vault.assetId.startsWith(erc20)) {
    throw new DomainError("INVALID_INPUT", "only EVM ERC-20 vaults can be resolved");
  }
  return parseVaultIdentity({
    vaultId: logicalVaultId(vault),
    version: vault.version,
    environment: vault.environment,
    asset: { family: "evm", network: vault.network, contract: vault.assetId.slice(erc20.length), decimals },
    address: vault.address,
  });
}

/** The identity a new admission must freeze: the ACTIVE registry entry of this tenant for the slot. Retired versions never resolve. */
export async function resolveActiveVaultIdentity(
  registry: Pick<BusinessVaultAdmin, "listVaults">,
  slot: Slot,
  decimals: number,
): Promise<VaultIdentity> {
  const active = (await registry.listVaults(slot.tenantId)).find((v) =>
    v.status === "ACTIVE" && v.environment === slot.environment && v.network === slot.network && v.assetId === slot.assetId);
  if (!active) throw new DomainError("INVALID_INPUT", "vault/asset not registered");
  return vaultIdentityOf(active, decimals);
}
