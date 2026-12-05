import type { DatabaseSync } from "node:sqlite";
import { tx } from "../../db/sqlite.ts";
import type { IssuanceRepository } from "./issuance.ts";
import { SqliteIssuanceRepository } from "./issuance-repository.ts";
import { isCountable, reconcile, type Attempt, type Collection, type CollectionState, type CountablePayment, type ProviderId, type ProviderPayment, type ProviderStatus } from "./domain.ts";

export interface CollectionUpdate {
  previous: Collection;
  collection: Collection;
}

export interface CollectionRepository {
  readonly issuance: IssuanceRepository;
  insert(c: Collection): void;
  get(id: string): Collection | undefined;
  byReference(tenantId: string, reference: string): Collection | undefined;
  byProviderRef(provider: ProviderId, providerRef: string): Collection | undefined;
  /**
   * Reloads the collection, records unique payments and disputes, and saves the reconciled summary in one transaction.
   * A response to an already closed collection cannot reopen it or announce it a second time.
   */
  settle(collectionId: string, status: ProviderStatus, nowIso: string): CollectionUpdate;
  /** On a provider outage only the check time changes; a stale request cannot overwrite a payment. */
  markChecked(collectionId: string, nowIso: string): Collection;
  cancel(collectionId: string, nowIso: string): CollectionUpdate;
  /** Pending collections not looked at since `beforeIso`, oldest check first. */
  due(beforeIso: string, limit: number): Collection[];
  list(tenantId: string, limit: number, status?: CollectionState): Collection[];
}

export class SqliteCollectionRepository implements CollectionRepository {
  readonly issuance: IssuanceRepository;
  constructor(private readonly db: DatabaseSync) {
    this.issuance = new SqliteIssuanceRepository(db, (c) => this.insert(c));
  }

  insert(c: Collection): void {
    this.db
      .prepare(
        `INSERT INTO qr_collections (id, tenant_id, reference, provider, provider_ref, provider_reference, amount_cents, currency, description,
          single_use, modify_amount, status, status_message, expires_at, image_base64, attempts_json, paid_amount_cents, paid_at, payer_name,
          payer_bank, payer_account, bank_reference, created_at, updated_at, checked_at, bank_status, reconciliation, reconciliation_note)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(...values(c));
  }

  get(id: string): Collection | undefined {
    return map(this.db.prepare("SELECT * FROM qr_collections WHERE id = ?").get(id));
  }

  byReference(tenantId: string, reference: string): Collection | undefined {
    return map(this.db.prepare("SELECT * FROM qr_collections WHERE tenant_id = ? AND reference = ?").get(tenantId, reference));
  }

  byProviderRef(provider: ProviderId, providerRef: string): Collection | undefined {
    return map(this.db.prepare("SELECT * FROM qr_collections WHERE provider = ? AND provider_ref = ?").get(provider, providerRef));
  }

  private save(c: Collection, expectedVersion: number): void {
    const result = this.db
      .prepare(
        `UPDATE qr_collections SET status = ?, status_message = ?, expires_at = ?, attempts_json = ?, paid_amount_cents = ?, paid_at = ?,
           payer_name = ?, payer_bank = ?, payer_account = ?, bank_reference = ?, updated_at = ?, checked_at = ?,
           bank_status = ?, reconciliation = ?, reconciliation_note = ?, version = version + 1 WHERE id = ? AND version = ? AND status = 'PENDING'`,
      )
      .run(
        c.status, c.statusMessage, c.expiresAt, JSON.stringify(c.attempts), c.paidAmountCents, c.paidAt, c.payerName, c.payerBank, c.payerAccount,
        c.bankReference, c.updatedAt, c.checkedAt, c.bankStatus, c.reconciliation, c.reconciliationNote, c.id, expectedVersion,
      );
    if (Number(result.changes) !== 1) throw new Error("collection transition lost its expected version; transaction rolled back");
  }

  settle(collectionId: string, s: ProviderStatus, nowIso: string): CollectionUpdate {
    return tx(this.db, () => {
      const c = this.get(collectionId)!;
      if (c.status !== "PENDING") return { previous: c, collection: c };
      const usable = s.payments.filter(isCountable);
      const { receivedCents, conflicts, last } = this.recordPayments(collectionId, s.payments, nowIso);
      const r = reconcile({ expectedCents: c.amountCents, bankState: s.state, receivedCents, unusable: s.payments.length - usable.length, conflicts });
      const next: Collection = {
        ...c,
        version: c.version + 1,
        bankStatus: s.state,
        reconciliation: r.state,
        reconciliationNote: r.note,
        statusMessage: s.message,
        paidAmountCents: receivedCents > 0 ? receivedCents : null,
        ...(last ? { paidAt: last.paidAt, payerName: last.payerName, payerBank: last.payerBank, payerAccount: last.payerAccount, bankReference: last.bankReference } : {}),
        status: r.state === "COVERED" ? "PAID" : s.state === "PAID" || s.state === "PENDING" ? "PENDING" : s.state,
        checkedAt: c.checkedAt && c.checkedAt > nowIso ? c.checkedAt : nowIso,
        updatedAt: c.updatedAt > nowIso ? c.updatedAt : nowIso,
      };
      if (next.status === "PENDING" && Date.parse(c.expiresAt) + 60_000 < Date.parse(nowIso)) next.status = "EXPIRED";
      this.save(next, c.version);
      return { previous: c, collection: next };
    });
  }

  markChecked(collectionId: string, nowIso: string): Collection {
    this.db.prepare("UPDATE qr_collections SET checked_at = ? WHERE id = ? AND (checked_at IS NULL OR checked_at < ?)").run(nowIso, collectionId, nowIso);
    return this.get(collectionId)!;
  }

  cancel(collectionId: string, nowIso: string): CollectionUpdate {
    return tx(this.db, () => {
      const c = this.get(collectionId)!;
      if (c.status !== "PENDING") return { previous: c, collection: c };
      const next: Collection = { ...c, version: c.version + 1, status: "CANCELLED", bankStatus: "CANCELLED", updatedAt: c.updatedAt > nowIso ? c.updatedAt : nowIso, checkedAt: c.checkedAt && c.checkedAt > nowIso ? c.checkedAt : nowIso };
      this.save(next, c.version);
      return { previous: c, collection: next };
    });
  }

  /** Called only under settle's IMMEDIATE transaction. Disputes survive later responses and process restarts. */
  private recordPayments(collectionId: string, payments: readonly ProviderPayment[], nowIso: string): { receivedCents: number; conflicts: number; last: CountablePayment | undefined } {
    const insert = this.db.prepare(
      `INSERT INTO qr_collection_payments (collection_id, bank_reference, amount_cents, paid_at, payer_name, payer_bank, payer_account, recorded_at)
       VALUES (?,?,?,?,?,?,?,?) ON CONFLICT (collection_id, bank_reference) DO NOTHING`,
    );
    const dispute = this.db.prepare("UPDATE qr_collection_payments SET conflicted = 1 WHERE collection_id = ? AND bank_reference = ? AND amount_cents != ?");
    const invalid = this.db.prepare("UPDATE qr_collection_payments SET conflicted = 1 WHERE collection_id = ? AND bank_reference = ?");
    let last: CountablePayment | undefined;
    for (const p of payments) {
      if (!isCountable(p)) {
        // An unusable update to an existing reference must not silently keep its old amount trusted.
        if (p.bankReference !== null) invalid.run(collectionId, p.bankReference);
        continue;
      }
      const r = insert.run(collectionId, p.bankReference, p.amountCents, p.paidAt, p.payerName, p.payerBank, p.payerAccount, nowIso);
      if (Number(r.changes) > 0) last = p;
      else dispute.run(collectionId, p.bankReference, p.amountCents);
    }
    const sum = this.db.prepare("SELECT CAST(COALESCE(SUM(amount_cents), 0) AS TEXT) AS total, COALESCE(SUM(conflicted), 0) AS conflicts FROM qr_collection_payments WHERE collection_id = ?").get(collectionId) as { total: string; conflicts: number };
    const receivedCents = Number(sum.total);
    if (!Number.isSafeInteger(receivedCents)) throw new RangeError("counted payment total exceeds safe integer cents");
    return { receivedCents, conflicts: sum.conflicts, last };
  }

  due(beforeIso: string, limit: number): Collection[] {
    const rows = this.db
      .prepare("SELECT * FROM qr_collections WHERE status = 'PENDING' AND (checked_at IS NULL OR checked_at < ?) ORDER BY COALESCE(checked_at, created_at) LIMIT ?")
      .all(beforeIso, limit);
    return rows.map((r) => map(r)!);
  }

  list(tenantId: string, limit: number, status?: CollectionState): Collection[] {
    const rows = status
      ? this.db.prepare("SELECT * FROM qr_collections WHERE tenant_id = ? AND status = ? ORDER BY created_at DESC LIMIT ?").all(tenantId, status, limit)
      : this.db.prepare("SELECT * FROM qr_collections WHERE tenant_id = ? ORDER BY created_at DESC LIMIT ?").all(tenantId, limit);
    return rows.map((r) => map(r)!);
  }
}

function values(c: Collection) {
  return [
    c.id, c.tenantId, c.reference, c.provider, c.providerRef, c.providerReference, c.amountCents, c.currency, c.description,
    c.singleUse ? 1 : 0, c.modifyAmount ? 1 : 0, c.status, c.statusMessage, c.expiresAt, c.imageBase64, JSON.stringify(c.attempts),
    c.paidAmountCents, c.paidAt, c.payerName, c.payerBank, c.payerAccount, c.bankReference, c.createdAt, c.updatedAt, c.checkedAt,
    c.bankStatus, c.reconciliation, c.reconciliationNote,
  ] as const;
}

function map(row: unknown): Collection | undefined {
  if (!row) return undefined;
  const r = row as Record<string, any>;
  return {
    id: r.id,
    version: Number(r.version),
    tenantId: r.tenant_id,
    reference: r.reference,
    provider: r.provider,
    providerRef: r.provider_ref,
    providerReference: r.provider_reference,
    amountCents: Number(r.amount_cents),
    currency: r.currency,
    description: r.description,
    singleUse: r.single_use === 1,
    modifyAmount: r.modify_amount === 1,
    status: r.status,
    bankStatus: r.bank_status,
    reconciliation: r.reconciliation,
    reconciliationNote: r.reconciliation_note,
    statusMessage: r.status_message,
    expiresAt: r.expires_at,
    imageBase64: r.image_base64,
    attempts: JSON.parse(r.attempts_json) as Attempt[],
    paidAmountCents: r.paid_amount_cents === null ? null : Number(r.paid_amount_cents),
    paidAt: r.paid_at,
    payerName: r.payer_name,
    payerBank: r.payer_bank,
    payerAccount: r.payer_account,
    bankReference: r.bank_reference,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    checkedAt: r.checked_at,
  };
}
