import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Env } from "../../config/env.ts";
import { networks } from "../../config/networks.ts";
import { tx } from "../../db/sqlite.ts";
import { canonicalizeVaultKey } from "./business-vaults.ts";
import { LEGACY_TENANT_ID } from "./ports.ts";

export interface LegacyVaultSyncResult {
  added: number;
  /** Configured addresses already recorded, plus configured non-EVM vaults without an inferred asset. */
  skipped: number;
  conflicts: Array<{ variable: string; network: string }>;
}

/** Optional metadata import. Never changes an existing row, grants a capability, or reads the chain. */
export function syncLegacyVaults(db: DatabaseSync, env: Env): LegacyVaultSyncResult {
  const result: LegacyVaultSyncResult = { added: 0, skipped: 0, conflicts: [] };
  if (!env.BUSINESS_VAULTS_ENABLED) return result; // No database access at all while disabled.
  const nets = networks(env);
  const candidates = [
    { variable: "VAULT_FUJI" as const, net: nets.avalancheFuji, relayerId: env.RELAYER_FUJI_ID },
    { variable: "VAULT_MONAD_TESTNET" as const, net: nets.monadTestnet, relayerId: env.RELAYER_MONAD_TESTNET_ID },
    { variable: "VAULT_AVALANCHE_MAINNET" as const, net: nets.avalancheMainnet, relayerId: env.RELAYER_AVALANCHE_MAINNET_ID },
  ];
  return tx(db, () => {
    result.skipped = [env.VAULT_STELLAR, env.VAULT_STELLAR_MAINNET].filter(Boolean).length;
    for (const { variable, net, relayerId } of candidates) {
      const address = env[variable];
      if (!address) continue;
      const key = canonicalizeVaultKey({
        environment: net.id === nets.avalancheMainnet.id ? "mainnet" : "testnet",
        network: net.id, assetId: `${net.id}/erc20:${net.usdc.address}`, address,
      });
      if (db.prepare("SELECT 1 FROM business_vaults WHERE network = ? AND lower(address) = ?").get(key.network, key.address)) {
        result.skipped++;
        continue;
      }
      const scope = [LEGACY_TENANT_ID, key.environment, key.network, key.assetId];
      if (db.prepare("SELECT 1 FROM business_vaults WHERE tenant_id = ? AND environment = ? AND network = ? AND asset_id = ? AND status = 'ACTIVE'").get(...scope)) {
        result.conflicts.push({ variable, network: key.network });
        continue;
      }
      const last = db.prepare("SELECT coalesce(max(version), 0) AS version FROM business_vaults WHERE tenant_id = ? AND environment = ? AND network = ? AND asset_id = ?").get(...scope)!;
      const evidence = { source: "env", variable, inferred: true, verified: false };
      db.prepare(`INSERT INTO business_vaults
        (id, tenant_id, environment, network, asset_id, address, version, status, relayer_id, evidence_json, created_at, retired_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?, NULL)`)
        .run(`business_vault_${randomUUID()}`, ...scope, key.address, Number(last.version) + 1,
          relayerId || null, JSON.stringify(evidence), new Date().toISOString());
      result.added++;
    }
    return result;
  });
}
