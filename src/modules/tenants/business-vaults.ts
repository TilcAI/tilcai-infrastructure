import type { VaultIdentity } from "tilcai-core/vault";
import { logicalVaultId } from "./business-vault-identity.ts";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { StrKey } from "@stellar/stellar-sdk";
import { AVALANCHE_MAINNET, MONAD_TESTNET, STELLAR_MAINNET } from "../../config/networks.ts";
import { tx } from "../../db/sqlite.ts";
import { systemClock, iso, type Clock } from "../../shared/clock.ts";
import { DomainError } from "../../shared/errors.ts";
import { parseSolanaAddress } from "../accounts/solana/identity.ts";
import type { BusinessVault, BusinessVaultAdmin, BusinessVaultInput, BusinessVaultKey, TenantId } from "./ports.ts";

const invalid = (detail: string): never => { throw new DomainError("INVALID_INPUT", detail); };
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/** Use this for registration and future lookups: EVM assets/addresses fold case; other families do not. */
export function canonicalizeVaultKey(input: BusinessVaultKey): BusinessVaultKey {
  const { environment, network, assetId, address } = input;
  if (environment !== "testnet" && environment !== "mainnet") invalid("environment must be testnet or mainnet");
  if (typeof network !== "string" || !/^[a-z0-9-]{3,8}:[a-zA-Z0-9_-]{1,32}$/.test(network)) invalid("network must be a CAIP-2 identifier");
  const knownEnvironment = network === AVALANCHE_MAINNET.id || network === STELLAR_MAINNET.id ? "mainnet"
    : ["eip155:43113", MONAD_TESTNET.id, "stellar:testnet"].includes(network) ? "testnet" : undefined;
  if (knownEnvironment && environment !== knownEnvironment) invalid("environment does not match the network registry");
  if (typeof assetId !== "string" || !assetId.startsWith(`${network}/`)
      || !/^[a-z0-9-]{3,8}:[a-zA-Z0-9_-]{1,32}\/[a-z0-9-]{3,8}:[a-zA-Z0-9.%_-]{1,128}$/.test(assetId)) {
    invalid("assetId must be a CAIP-19 identifier for the same network");
  }
  if (typeof address !== "string") invalid("vault address is required");
  if (network.startsWith("eip155:")) {
    if (!/^eip155:[1-9][0-9]*$/.test(network)) invalid("EVM network must contain a positive decimal chain ID");
    if (!EVM_ADDRESS.test(address) || /^0x0{40}$/.test(address)) invalid("vault address must be a nonzero EVM address");
    const token = assetId.slice(`${network}/erc20:`.length);
    if (!assetId.startsWith(`${network}/erc20:`) || !EVM_ADDRESS.test(token) || /^0x0{40}$/.test(token)) {
      invalid("EVM assetId must identify a nonzero ERC-20 address");
    }
    return { environment, network, assetId: assetId.toLowerCase(), address: address.toLowerCase() };
  }
  if (network.startsWith("stellar:")) {
    if (!StrKey.isValidContract(address)) invalid("vault address must be a Stellar contract address");
  } else if (network.startsWith("solana:")) {
    try { parseSolanaAddress(address); } catch { invalid("vault address must be a 32-byte base58 Solana address"); }
  } else invalid("unsupported vault address family");
  return { environment, network, assetId, address };
}

/** Reject credentials instead of storing or echoing them as registration evidence. */
function registrationEvidence(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) {
    invalid("evidence must be a JSON object");
  }
  const record = value as Record<string, unknown>;
  if (record.verified !== undefined && record.verified !== false) invalid("administrative evidence must have verified:false; verification belongs to INF-05");
  let encoded: string;
  try { encoded = JSON.stringify(record); } catch { return invalid("evidence must be a JSON object"); }
  if (Buffer.byteLength(encoded, "utf8") > 16_384) invalid("evidence exceeds 16 KiB");
  const inspect = (v: unknown, key = "") => {
    const name = key.replace(/[_-]/g, "").toLowerCase();
    if (/(?:secret|password|privatekey|apikey|authorization|accesstoken|refreshtoken|authtoken)/.test(name)) invalid("evidence must not contain credentials or secrets");
    if (typeof v === "string" && (/BEGIN [A-Z ]*PRIVATE KEY|\bBearer\s+\S|\btilc_(?:test|live)_\w+|\bS[A-Z2-7]{55}\b/.test(v)
        || (/0x[0-9a-fA-F]{64}\b/.test(v) && !["txhash", "blockhash", "codehash"].includes(name)))) {
      invalid("evidence must not contain credentials or secrets");
    }
    if (v && typeof v === "object") for (const [k, item] of Object.entries(v)) inspect(item, k);
  };
  const parsed = JSON.parse(encoded) as Record<string, unknown>;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) invalid("evidence must be a JSON object");
  if (parsed.verified !== undefined && parsed.verified !== false) invalid("administrative evidence must have verified:false; verification belongs to INF-05");
  inspect(parsed);
  return { ...parsed, verified: false };
}

type Row = Record<string, any>;

export class SqliteBusinessVaultAdmin implements BusinessVaultAdmin {
  constructor(private readonly db: DatabaseSync, private readonly clock: Clock = systemClock) {}

  /** Frozen obligations may use retired registered versions, never an unregistered global vault. */
  containsIdentity(tenantId: TenantId, identity: VaultIdentity): boolean {
    const assetId = `${identity.asset.network}/erc20:${identity.asset.contract.toLowerCase()}`;
    const slot = { tenantId, environment: identity.environment, network: identity.asset.network, assetId };
    return identity.asset.family === "evm" && identity.vaultId === logicalVaultId(slot) && Boolean(this.db.prepare(
      "SELECT 1 FROM business_vaults WHERE tenant_id=? AND environment=? AND network=? AND asset_id=? AND version=? AND address=?",
    ).get(tenantId, slot.environment, slot.network, assetId, identity.version, identity.address.toLowerCase()));
  }

  async addVault(input: BusinessVaultInput): Promise<BusinessVault> {
    const key = canonicalizeVaultKey(input);
    const evidence = registrationEvidence(input.evidence);
    if (input.relayerId !== undefined && !/^[a-zA-Z0-9_-]{1,128}$/.test(input.relayerId)) invalid("relayer must be a public relayer ID, not a credential");
    try {
      return tx(this.db, () => {
        const tenant = this.db.prepare("SELECT status FROM tenants WHERE id = ?").get(input.tenantId);
        if (!tenant) throw new DomainError("NOT_FOUND", "tenant not found");
        if (tenant.status !== "ACTIVE") throw new DomainError("FORBIDDEN", "tenant is suspended");
        const args = [input.tenantId, key.environment, key.network, key.assetId];
        if (this.db.prepare("SELECT 1 FROM business_vaults WHERE tenant_id = ? AND environment = ? AND network = ? AND asset_id = ? AND status = 'ACTIVE'").get(...args)) {
          throw new DomainError("DUPLICATE", "retira el activo primero (retire the active vault before adding a new version)");
        }
        const last = this.db.prepare("SELECT coalesce(max(version), 0) AS version FROM business_vaults WHERE tenant_id = ? AND environment = ? AND network = ? AND asset_id = ?").get(...args)!;
        const vault: BusinessVault = {
          ...key, id: `business_vault_${randomUUID()}`, tenantId: input.tenantId, version: Number(last.version) + 1,
          status: "ACTIVE", relayerId: input.relayerId ?? null, evidence, createdAt: iso(this.clock.now()), retiredAt: null,
        };
        this.db.prepare(`INSERT INTO business_vaults
          (id, tenant_id, environment, network, asset_id, address, version, status, relayer_id, evidence_json, created_at, retired_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?, NULL)`)
          .run(vault.id, vault.tenantId, vault.environment, vault.network, vault.assetId, vault.address,
            vault.version, vault.relayerId, JSON.stringify(evidence), vault.createdAt);
        return vault;
      });
    } catch (e) { return registryError(e); }
  }

  async retireVault(id: string): Promise<BusinessVault> {
    return tx(this.db, () => {
      const row = this.db.prepare("SELECT * FROM business_vaults WHERE id = ?").get(id) as Row | undefined;
      if (!row) throw new DomainError("NOT_FOUND", "vault not found");
      if (row.status === "RETIRED") throw new DomainError("INVALID_STATE_TRANSITION", "vault is already retired; no changes made");
      const retiredAt = [iso(this.clock.now()), row.created_at].sort().at(-1)!;
      this.db.prepare("UPDATE business_vaults SET status = 'RETIRED', retired_at = ? WHERE id = ?").run(retiredAt, id);
      return toVault({ ...row, status: "RETIRED", retired_at: retiredAt });
    });
  }

  async listVaults(tenantId: TenantId): Promise<BusinessVault[]> {
    if (!this.db.prepare("SELECT 1 FROM tenants WHERE id = ?").get(tenantId)) throw new DomainError("NOT_FOUND", "tenant not found");
    return (this.db.prepare("SELECT * FROM business_vaults WHERE tenant_id = ? ORDER BY environment, network, asset_id, version").all(tenantId) as Row[]).map(toVault);
  }
}

function registryError(e: unknown): never {
  const detail = String(e);
  if (detail.includes("address belongs to another tenant")) throw new DomainError("DUPLICATE", "vault address is already assigned to another tenant, including retired vaults");
  if (detail.includes("version already exists") || /UNIQUE constraint failed:.*business_vaults.version/.test(detail)) {
    throw new DomainError("DUPLICATE", "vault version already exists; retry the administrative operation");
  }
  if (detail.includes("already has an active vault") || /UNIQUE constraint failed: business_vaults.tenant_id/.test(detail)) {
    throw new DomainError("DUPLICATE", "retira el activo primero (retire the active vault before adding a new version)");
  }
  throw e;
}

function toVault(row: Row): BusinessVault {
  return {
    id: row.id, tenantId: row.tenant_id as TenantId, environment: row.environment, network: row.network,
    assetId: row.asset_id, address: row.address, version: row.version, status: row.status, relayerId: row.relayer_id,
    evidence: JSON.parse(row.evidence_json), createdAt: row.created_at, retiredAt: row.retired_at,
  };
}
