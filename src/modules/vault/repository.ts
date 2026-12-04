import type { DatabaseSync } from "node:sqlite";
import { tx } from "../../db/sqlite.ts";
import {
  applyVaultEvent,
  parseVaultDisbursement,
  type VaultDisbursement,
  type VaultEvent,
  type VaultIdentity,
} from "tilcai-core/vault";
import {
  paymentIdempotencyNamespace,
  sameAsset,
  type PaymentAsset,
} from "tilcai-core/payments";

/** The exact vault a service may process. `vaultId`, `version` and `tenantId` narrow it further when given. */
export interface VaultScope {
  address: string;
  asset: PaymentAsset;
  vaultId?: string;
  version?: number;
  tenantId?: string;
}

export class ConcurrentUpdateError extends Error {
  constructor() {
    super("Disbursement was modified concurrently.");
  }
}
export interface Work {
  disbursement: VaultDisbursement;
  fromBlock: bigint;
  nextCheckAt: string;
}
export type FinancialEvent = { type: "ADMITTED"; at: string } | VaultEvent;
export interface VaultRepository {
  insert(
    d: VaultDisbursement,
    fromBlock: bigint,
    admit: (pending: bigint) => void,
  ): VaultDisbursement | undefined;
  get(id: string): VaultDisbursement | undefined;
  getByIdempotencyKey(
    tenant: string,
    environment: "testnet" | "mainnet",
    key: string,
  ): VaultDisbursement | undefined;
  /** Capacity belongs to one physical vault: network + address (+ asset when given). Never to a tenant. */
  capacityRevision(network: string, vault: string, asset?: PaymentAsset): number;
  pendingAtomic(vault: string, network: string, asset?: PaymentAsset): bigint;
  /** With `vault`, only the obligations frozen to that exact physical vault: a rotated-out vault must not occupy the new one's queue. */
  listDue(now: string, limit: number, network: string, vault?: VaultScope): Work[];
  /** Distinct frozen identities (and their tenant) with PENDING work: the vaults a worker must still serve, retired ones included. */
  pendingIdentities(): { tenantId: string; vault: VaultIdentity }[];
  work(id: string): Work;
  claim(
    id: string,
    revision: number,
    now: string,
    until: string,
    token: string,
  ): boolean;
  finish(id: string, token: string, nextCheckAt: string): void;
  apply(
    d: VaultDisbursement,
    event: VaultEvent,
    leaseToken?: string,
  ): VaultDisbursement;
  events(id: string): FinancialEvent[];
}
const namespace = (d: VaultDisbursement) =>
  paymentIdempotencyNamespace(
    d.tenantId,
    d.vault.environment,
    "vault",
    d.idempotencyKey,
  );
const address = (network: string, value: string) =>
  network.startsWith("eip155:") ? value.toLowerCase() : value;
type Row = { body: string; from_block: string; next_check_at: string };

export class SqliteVaultRepository implements VaultRepository {
  constructor(private readonly db: DatabaseSync) {
    // No inferred conversion of in-flight money. An operator must reconcile the old ledger first.
    if (
      (
        db.prepare("SELECT count(*) AS n FROM vault_disbursements").get() as {
          n: number;
        }
      ).n > 0
    ) {
      throw new Error(
        "Core 0.3 requires a reconfigured vault database: reconcile and archive the previous vault ledger before startup. Existing records were preserved.",
      );
    }
  }
  get(id: string): VaultDisbursement | undefined {
    const row = this.db
      .prepare("SELECT body FROM vault_payments WHERE id=?")
      .get(id) as Row | undefined;
    return row && parseVaultDisbursement(JSON.parse(row.body));
  }
  getByIdempotencyKey(
    tenant: string,
    environment: "testnet" | "mainnet",
    key: string,
  ): VaultDisbursement | undefined {
    const row = this.db
      .prepare("SELECT body FROM vault_payments WHERE namespace=?")
      .get(paymentIdempotencyNamespace(tenant, environment, "vault", key)) as
      Row | undefined;
    return row && parseVaultDisbursement(JSON.parse(row.body));
  }
  insert(
    value: VaultDisbursement,
    fromBlock: bigint,
    admit: (pending: bigint) => void,
  ): VaultDisbursement | undefined {
    const d = parseVaultDisbursement(value);
    return tx(this.db, () => {
      const existing = this.getByIdempotencyKey(
        d.tenantId,
        d.vault.environment,
        d.idempotencyKey,
      );
      if (existing) return existing;
      admit(this.pendingAtomic(d.vault.address, d.vault.asset.network));
      this.db
        .prepare(
          `INSERT INTO vault_payments(id,namespace,tenant,environment,external_ref,network,vault,body,revision,capacity_revision)
        VALUES(?,?,?,?,?,?,?,?,?,0)`,
        )
        .run(
          d.id,
          namespace(d),
          d.tenantId,
          d.vault.environment,
          d.externalRef,
          d.vault.asset.network,
          address(d.vault.asset.network, d.vault.address),
          JSON.stringify(d),
          d.revision,
        );
      // Outbox and obligation/hold/event are committed together; POST never submits.
      this.db
        .prepare(
          "INSERT INTO vault_work(id,from_block,next_check_at) VALUES(?,?,?)",
        )
        .run(d.id, fromBlock.toString(), d.createdAt);
      this.append(d.id, { type: "ADMITTED", at: d.createdAt });
      return undefined;
    });
  }
  pendingAtomic(vault: string, network: string, asset?: PaymentAsset): bigint {
    const rows = this.db
      .prepare("SELECT body FROM vault_payments WHERE vault=? AND network=?")
      .all(address(network, vault), network) as Row[];
    // Physical treasury capacity includes all tenants and FAILED obligations whose hold remains.
    return rows.reduce((n, row) => {
      const d = parseVaultDisbursement(JSON.parse(row.body));
      if (asset && !sameAsset(d.vault.asset, asset)) return n;
      return n + (d.reservation.state === "HELD" ? BigInt(d.amountAtomic) : 0n);
    }, 0n);
  }
  capacityRevision(network: string, vault: string, asset?: PaymentAsset): number {
    if (!asset)
      return (
        this.db
          .prepare(
            "SELECT COALESCE(SUM(capacity_revision),0) AS n FROM vault_payments WHERE network=? AND vault=?",
          )
          .get(network, address(network, vault)) as { n: number }
      ).n;
    const rows = this.db
      .prepare(
        "SELECT body,capacity_revision AS n FROM vault_payments WHERE network=? AND vault=?",
      )
      .all(network, address(network, vault)) as (Row & { n: number })[];
    return rows.reduce(
      (sum, row) =>
        sameAsset(parseVaultDisbursement(JSON.parse(row.body)).vault.asset, asset)
          ? sum + row.n
          : sum,
      0,
    );
  }
  work(id: string): Work {
    const r = this.db
      .prepare(
        "SELECT p.body,w.from_block,w.next_check_at FROM vault_payments p JOIN vault_work w USING(id) WHERE id=?",
      )
      .get(id) as Row;
    return {
      disbursement: parseVaultDisbursement(JSON.parse(r.body)),
      fromBlock: BigInt(r.from_block),
      nextCheckAt: r.next_check_at,
    };
  }
  listDue(now: string, limit: number, network: string, vault?: VaultScope): Work[] {
    const rows = this.db
      .prepare(
        `SELECT p.id FROM vault_payments p JOIN vault_work w USING(id)
      WHERE p.network=? AND (? IS NULL OR p.vault=?) AND json_extract(p.body,'$.status')='PENDING' AND w.next_check_at<=?
        AND (w.lease_until IS NULL OR w.lease_until<=?) ORDER BY w.next_check_at,p.id`,
      )
      .all(
        network,
        vault ? address(network, vault.address) : null,
        vault ? address(network, vault.address) : null,
        now,
        now,
      ) as { id: string }[];
    // The asset is inside the frozen body: filter it here so the LIMIT only counts this vault's work.
    const work: Work[] = [];
    for (const r of rows) {
      const w = this.work(r.id);
      const d = w.disbursement;
      if (
        vault &&
        (!sameAsset(d.vault.asset, vault.asset) ||
          (vault.vaultId !== undefined && d.vault.vaultId !== vault.vaultId) ||
          (vault.version !== undefined && d.vault.version !== vault.version) ||
          (vault.tenantId !== undefined && d.tenantId !== vault.tenantId))
      )
        continue;
      work.push(w);
      if (work.length === limit) break;
    }
    return work;
  }
  pendingIdentities(): { tenantId: string; vault: VaultIdentity }[] {
    const rows = this.db
      .prepare("SELECT body FROM vault_payments WHERE json_extract(body,'$.status')='PENDING'")
      .all() as Row[];
    const seen = new Map<string, { tenantId: string; vault: VaultIdentity }>();
    for (const row of rows) {
      const d = parseVaultDisbursement(JSON.parse(row.body));
      const key = JSON.stringify([d.tenantId, d.vault]);
      if (!seen.has(key)) seen.set(key, { tenantId: d.tenantId, vault: d.vault });
    }
    return [...seen.values()];
  }
  claim(
    id: string,
    revision: number,
    now: string,
    until: string,
    token: string,
  ): boolean {
    return (
      Number(
        this.db
          .prepare(
            `UPDATE vault_work SET lease_until=?,lease_token=? WHERE id=? AND
      (lease_until IS NULL OR lease_until<=?) AND EXISTS(SELECT 1 FROM vault_payments p WHERE p.id=vault_work.id AND p.revision=?)`,
          )
          .run(until, token, id, now, revision).changes,
      ) === 1
    );
  }
  finish(id: string, token: string, nextCheckAt: string): void {
    this.db
      .prepare(
        "UPDATE vault_work SET next_check_at=?,lease_until=NULL,lease_token=NULL WHERE id=? AND lease_token=?",
      )
      .run(nextCheckAt, id, token);
  }
  apply(
    d: VaultDisbursement,
    event: VaultEvent,
    leaseToken?: string,
  ): VaultDisbursement {
    const next = applyVaultEvent(d, event);
    tx(this.db, () => {
      if (
        leaseToken &&
        !this.db
          .prepare(
            "SELECT 1 FROM vault_work WHERE id=? AND lease_token=? AND lease_until>?",
          )
          .get(d.id, leaseToken, event.at)
      )
        throw new ConcurrentUpdateError();
      const changedCapacity =
        d.reservation.state !== next.reservation.state ? 1 : 0;
      const r = this.db
        .prepare(
          "UPDATE vault_payments SET body=?,revision=?,capacity_revision=capacity_revision+? WHERE id=? AND revision=?",
        )
        .run(
          JSON.stringify(next),
          next.revision,
          changedCapacity,
          d.id,
          d.revision,
        );
      if (Number(r.changes) !== 1) throw new ConcurrentUpdateError();
      this.append(d.id, event);
    });
    return next;
  }
  events(id: string): FinancialEvent[] {
    return (
      this.db
        .prepare(
          "SELECT body FROM vault_payment_events WHERE payment_id=? ORDER BY seq",
        )
        .all(id) as { body: string }[]
    ).map((r) => JSON.parse(r.body));
  }
  private append(id: string, event: FinancialEvent): void {
    this.db
      .prepare("INSERT INTO vault_payment_events(payment_id,body) VALUES(?,?)")
      .run(id, JSON.stringify(event));
  }
}
