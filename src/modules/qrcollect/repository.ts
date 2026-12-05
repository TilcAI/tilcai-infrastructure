import type { DatabaseSync } from "node:sqlite";
import type { Attempt, Collection, CollectionState, ProviderId } from "./domain.ts";
import type { FieldCipher } from "../../shared/field-crypto.ts";

/** Without a cipher the stored text is returned as is; an encrypted value without a configured key throws instead of reading as empty. */
const open = (cipher: FieldCipher | null, v: string | null, context: string) => {
  if (cipher) return cipher.open(v, context);
  if (v?.startsWith("enc:v1:")) throw new Error("personal data is encrypted but TILCAI_DATA_KEYS is not set");
  return v;
};

export interface CollectionRepository {
  insert(c: Collection): void;
  get(id: string): Collection | undefined;
  byReference(tenantId: string, reference: string): Collection | undefined;
  byProviderRef(provider: ProviderId, providerRef: string): Collection | undefined;
  save(c: Collection): void;
  /** Pending collections not looked at since `beforeIso`, oldest check first. */
  due(beforeIso: string, limit: number): Collection[];
  list(tenantId: string, limit: number, status?: CollectionState): Collection[];
  /** Removes the payer's name, bank and account from collections closed before `beforeIso`. Amounts, references and dates stay. Returns how many. */
  maskPayerData(beforeIso: string): number;
}

export class SqliteCollectionRepository implements CollectionRepository {
  constructor(private readonly db: DatabaseSync, private readonly cipher: FieldCipher | null = null) {}

  insert(c: Collection): void {
    this.db
      .prepare(
        `INSERT INTO qr_collections (id, tenant_id, reference, provider, provider_ref, provider_reference, amount_cents, currency, description,
          single_use, modify_amount, status, status_message, expires_at, image_base64, attempts_json, paid_amount_cents, paid_at, payer_name,
          payer_bank, payer_account, bank_reference, created_at, updated_at, checked_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(...values(c, this.cipher));
  }

  get(id: string): Collection | undefined {
    return map(this.db.prepare("SELECT * FROM qr_collections WHERE id = ?").get(id), this.cipher);
  }

  byReference(tenantId: string, reference: string): Collection | undefined {
    return map(this.db.prepare("SELECT * FROM qr_collections WHERE tenant_id = ? AND reference = ?").get(tenantId, reference), this.cipher);
  }

  byProviderRef(provider: ProviderId, providerRef: string): Collection | undefined {
    return map(this.db.prepare("SELECT * FROM qr_collections WHERE provider = ? AND provider_ref = ?").get(provider, providerRef), this.cipher);
  }

  save(c: Collection): void {
    this.db
      .prepare(
        `UPDATE qr_collections SET status = ?, status_message = ?, expires_at = ?, attempts_json = ?, paid_amount_cents = ?, paid_at = ?,
           payer_name = ?, payer_bank = ?, payer_account = ?, bank_reference = ?, updated_at = ?, checked_at = ? WHERE id = ?`,
      )
      .run(c.status, c.statusMessage, c.expiresAt, JSON.stringify(c.attempts), c.paidAmountCents, c.paidAt, ...payerColumns(c, this.cipher), c.bankReference, c.updatedAt, c.checkedAt, c.id);
  }

  due(beforeIso: string, limit: number): Collection[] {
    const rows = this.db
      .prepare("SELECT * FROM qr_collections WHERE status = 'PENDING' AND (checked_at IS NULL OR checked_at < ?) ORDER BY COALESCE(checked_at, created_at) LIMIT ?")
      .all(beforeIso, limit);
    return rows.map((r) => map(r, this.cipher)!);
  }

  list(tenantId: string, limit: number, status?: CollectionState): Collection[] {
    const rows = status
      ? this.db.prepare("SELECT * FROM qr_collections WHERE tenant_id = ? AND status = ? ORDER BY created_at DESC LIMIT ?").all(tenantId, status, limit)
      : this.db.prepare("SELECT * FROM qr_collections WHERE tenant_id = ? ORDER BY created_at DESC LIMIT ?").all(tenantId, limit);
    return rows.map((r) => map(r, this.cipher)!);
  }

  maskPayerData(beforeIso: string): number {
    const r = this.db
      .prepare(
        `UPDATE qr_collections SET payer_name = NULL, payer_bank = NULL, payer_account = NULL
         WHERE status IN ('PAID','EXPIRED','CANCELLED','ERROR') AND updated_at < ?
           AND (payer_name IS NOT NULL OR payer_bank IS NOT NULL OR payer_account IS NOT NULL)`,
      )
      .run(beforeIso);
    return Number(r.changes);
  }
}

/** Personal data is sealed per row and column: a value copied to another row or column does not open. */
const ctx = (id: string, column: string) => `qr_collections.${column}:${id}`;
const payerColumns = (c: Collection, cipher: FieldCipher | null) =>
  [c.payerName, c.payerBank, c.payerAccount].map((v, i) => (cipher ? cipher.seal(v, ctx(c.id, ["payer_name", "payer_bank", "payer_account"][i]!)) : v)) as [string | null, string | null, string | null];

function values(c: Collection, cipher: FieldCipher | null) {
  return [
    c.id, c.tenantId, c.reference, c.provider, c.providerRef, c.providerReference, c.amountCents, c.currency, c.description,
    c.singleUse ? 1 : 0, c.modifyAmount ? 1 : 0, c.status, c.statusMessage, c.expiresAt, c.imageBase64, JSON.stringify(c.attempts),
    c.paidAmountCents, c.paidAt, ...payerColumns(c, cipher), c.bankReference, c.createdAt, c.updatedAt, c.checkedAt,
  ] as const;
}

function map(row: unknown, cipher: FieldCipher | null): Collection | undefined {
  if (!row) return undefined;
  const r = row as Record<string, any>;
  return {
    id: r.id,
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
    statusMessage: r.status_message,
    expiresAt: r.expires_at,
    imageBase64: r.image_base64,
    attempts: JSON.parse(r.attempts_json) as Attempt[],
    paidAmountCents: r.paid_amount_cents === null ? null : Number(r.paid_amount_cents),
    paidAt: r.paid_at,
    payerName: open(cipher, r.payer_name, ctx(r.id, "payer_name")),
    payerBank: open(cipher, r.payer_bank, ctx(r.id, "payer_bank")),
    payerAccount: open(cipher, r.payer_account, ctx(r.id, "payer_account")),
    bankReference: r.bank_reference,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    checkedAt: r.checked_at,
  };
}
