// SCA phase M1 · owners: Jhamil (data, quotas) + Omar (authentication, API). A tenant is a third party (Optus is the first) that asks TilcAI to
// issue and sponsor accounts and to move payments. Replaces the flat TILCAI_API_KEYS list.
export type TenantId = string & { readonly __brand: "tenant" };

import type { TenantScope } from "tilcai-core/api";
export type { TenantScope } from "tilcai-core/api";
/** Core's five scopes. `payments` is not a wildcard: the vault needs `vault:read` / `vault:disburse`, and none of them grants operator access. */
export const TENANT_SCOPES: readonly TenantScope[] = ["payments", "accounts:read", "accounts:write", "vault:read", "vault:disburse"];

/** What TilcAI's relayers will pay for a tenant per UTC day. */
export interface TenantQuota {
  accountsPerDay: number;
  sponsoredOpsPerDay: number;
}

/** `account` = an account deployment, `operation` = any other sponsored action (UserOp, delegation, burn…). */
export type QuotaKind = "account" | "operation";

export interface Tenant {
  id: TenantId;
  name: string;
  status: "ACTIVE" | "SUSPENDED";
  /** What TilcAI's relayers will pay for this tenant per UTC day. */
  quota: TenantQuota;
  createdAt: string;
}

/**
 * The tenant that owns everything created before tenants existed. The keys listed in
 * TILCAI_API_KEYS authenticate as this tenant with the `payments` scope only, so Optipagos and
 * optus-agentBE keep working unchanged. Created by migration 5.
 */
export const LEGACY_TENANT_ID = "tenant_legacy" as TenantId;

export interface TenantRegistry {
  /** Keys are stored hashed; the comparison is constant-time. */
  authenticate(apiKey: string): Promise<{ tenant: Tenant; scopes: readonly TenantScope[]; key?: TenantApiKeyInfo } | undefined>;
  get(id: TenantId): Promise<Tenant | undefined>;
  /** Atomic: counts one sponsored action against today's quota, or returns false and counts nothing. */
  consumeQuota(id: TenantId, kind: QuotaKind): Promise<boolean>;
  /** What the tenant has used today (UTC). Reading never counts. */
  usage(id: TenantId): Promise<{ accounts: number; operations: number }>;
}

export interface TenantApiKeyInfo {
  id: string;
  tenantId: TenantId;
  /** First characters of the key, to recognise it in a list. The key itself is never stored. */
  hint: string;
  label: string;
  scopes: readonly TenantScope[];
  /** `env` keys mirror TILCAI_API_KEYS and follow it; `issued` keys come from the CLI. */
  source: "issued" | "env";
  createdAt: string;
  revokedAt?: string;
  environment?: "testnet" | "mainnet";
  expiresAt?: string;
  lastUsedAt?: string;
}

/** Operator side (CLI). Never exposed over HTTP. */
export interface TenantAdmin {
  createTenant(input: { name: string; quota?: Partial<TenantQuota> }): Promise<Tenant>;
  setStatus(id: TenantId, status: Tenant["status"]): Promise<Tenant>;
  list(): Promise<Tenant[]>;
  /** The returned `key` is the only time the secret exists in clear: only its hash is kept. */
  issueKey(id: TenantId, input: { label: string; scopes: readonly TenantScope[]; expiresAt?: string }): Promise<{ info: TenantApiKeyInfo; key: string }>;
  rotateKey(keyId: string, overlapSeconds?: number): Promise<{ info: TenantApiKeyInfo; key: string }>;
  revokeKey(keyId: string): Promise<void>;
  listKeys(id: TenantId): Promise<TenantApiKeyInfo[]>;
  /** Makes the legacy tenant's `env` keys match TILCAI_API_KEYS exactly: adds new ones, revokes the ones removed. */
  syncLegacyKeys(keys: readonly string[]): Promise<{ added: number; revoked: number; active: number }>;
}

export type VaultEnvironment = "testnet" | "mainnet";

/** Canonical registry identity. It grants no payment capability or on-chain permission. */
export interface BusinessVaultKey {
  environment: VaultEnvironment;
  network: string;
  assetId: string;
  address: string;
}

export interface BusinessVault extends BusinessVaultKey {
  id: string;
  tenantId: TenantId;
  version: number;
  status: "ACTIVE" | "RETIRED";
  relayerId: string | null;
  evidence: Record<string, unknown>;
  createdAt: string;
  retiredAt: string | null;
}

export interface BusinessVaultInput extends BusinessVaultKey {
  tenantId: TenantId;
  relayerId?: string;
  /** Public audit metadata only; administrative registration cannot assert verified:true. */
  evidence: unknown;
}

/** Administrative registry only: never injected into a payment service or HTTP route. */
export interface BusinessVaultAdmin {
  addVault(input: BusinessVaultInput): Promise<BusinessVault>;
  retireVault(id: string): Promise<BusinessVault>;
  listVaults(tenantId: TenantId): Promise<BusinessVault[]>;
}
