import { createHash, createHmac } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { iso, type Clock } from "../../shared/clock.ts";
import { scrubText } from "../../shared/scrub.ts";

/**
 * Durable, append-only record of who ordered what and who was refused. Each row carries the hash of the one before it, so a
 * row that is edited or removed from the middle breaks `verify()`. It cannot prove that the newest rows were not cut off:
 * copy `head()` somewhere outside this database to anchor it. Never store a credential, only its id.
 */
export type AuditOutcome = "REQUESTED" | "ACCEPTED" | "REJECTED" | "DENIED" | "DONE";
export interface AuditEntry {
  action: string;
  outcome: AuditOutcome;
  actor: "credential" | "anonymous" | "system";
  credentialId?: string | null;
  credentialSource?: string | null;
  tenantId?: string | null;
  route?: string | null;
  resourceId?: string | null;
  idempotencyKey?: string | null;
  amount?: string | null;
  asset?: string | null;
  destination?: string | null;
  receiptId?: string | null;
  status?: number | null;
  reasonCode?: string | null;
  /** The caller's address, kept only as a keyed hash. */
  source?: string | null;
  repeated?: number;
}
export interface AuditRow {
  seq: number; at: string; action: string; outcome: AuditOutcome; actor: string; credentialId: string | null; credentialSource: string | null;
  tenantId: string | null; route: string | null; resourceId: string | null; idempotencyKeyHash: string | null; amount: string | null;
  asset: string | null; destination: string | null; receiptId: string | null; status: number | null; reasonCode: string | null;
  sourceHash: string | null; repeated: number; prevHash: string; hash: string;
}

const GENESIS = "0".repeat(64);
const text = (v: string | null | undefined, max: number) => (v == null ? null : scrubText(v, { hex: false }).slice(0, max));
const FIELDS = ["at", "action", "outcome", "actor", "credential_id", "credential_source", "tenant_id", "route", "resource_id", "idempotency_key_hash", "amount", "asset", "destination", "receipt_id", "status", "reason_code", "source_hash", "repeated"] as const;
const chainHash = (prev: string, row: Record<string, unknown>) => createHash("sha256").update(prev).update("\n").update(JSON.stringify(FIELDS.map((f) => row[f] ?? null))).digest("hex");

export class AuditService {
  constructor(private readonly db: DatabaseSync, private readonly clock: Clock, private readonly hashKey: Buffer | null = null) {}

  /** Keyed when a data key exists: a plain hash of an IPv4 address is reversible by trying all of them. */
  sourceHash(address: string | undefined): string | null {
    if (!address) return null;
    const h = this.hashKey ? createHmac("sha256", this.hashKey).update(address) : createHash("sha256").update(address);
    return h.digest("hex").slice(0, 16);
  }

  /** Throws when the row cannot be stored: callers that gate money on the record must fail closed. */
  record(e: AuditEntry): AuditRow {
    const row: Record<string, unknown> = {
      at: iso(this.clock.now()), action: e.action, outcome: e.outcome, actor: e.actor,
      credential_id: text(e.credentialId, 80), credential_source: text(e.credentialSource, 20), tenant_id: text(e.tenantId, 80),
      route: text(e.route, 160), resource_id: text(e.resourceId, 120),
      idempotency_key_hash: e.idempotencyKey ? createHash("sha256").update(e.idempotencyKey).digest("hex") : null,
      amount: text(e.amount, 40), asset: text(e.asset, 120), destination: text(e.destination, 80), receipt_id: text(e.receiptId, 120),
      status: e.status ?? null, reason_code: text(e.reasonCode, 60), source_hash: e.source ?? null, repeated: e.repeated ?? 0,
    };
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const prev = (this.db.prepare("SELECT hash FROM audit_log ORDER BY seq DESC LIMIT 1").get() as { hash: string } | undefined)?.hash ?? GENESIS;
      const hash = chainHash(prev, row);
      this.db.prepare(`INSERT INTO audit_log (${FIELDS.join(",")}, prev_hash, hash) VALUES (${FIELDS.map(() => "?").join(",")}, ?, ?)`).run(...FIELDS.map((f) => row[f] as never), prev, hash);
      const stored = this.db.prepare("SELECT * FROM audit_log WHERE hash = ?").get(hash) as Record<string, unknown>;
      this.db.exec("COMMIT");
      return toRow(stored);
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  list(opts: { after?: number; limit?: number; action?: string } = {}): AuditRow[] {
    const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
    const rows = opts.action
      ? this.db.prepare("SELECT * FROM audit_log WHERE seq > ? AND action = ? ORDER BY seq LIMIT ?").all(opts.after ?? 0, opts.action, limit)
      : this.db.prepare("SELECT * FROM audit_log WHERE seq > ? ORDER BY seq LIMIT ?").all(opts.after ?? 0, limit);
    return (rows as Record<string, unknown>[]).map(toRow);
  }

  head(): { seq: number; hash: string } | null {
    const r = this.db.prepare("SELECT seq, hash FROM audit_log ORDER BY seq DESC LIMIT 1").get() as { seq: number; hash: string } | undefined;
    return r ? { seq: Number(r.seq), hash: r.hash } : null;
  }

  /** Walks the whole chain. `brokenAt` is the first seq whose content or link does not match. */
  verify(): { ok: boolean; checked: number; brokenAt?: number } {
    let prev = GENESIS;
    let checked = 0;
    for (const r of this.db.prepare("SELECT * FROM audit_log ORDER BY seq").iterate() as Iterable<Record<string, unknown>>) {
      if (r.prev_hash !== prev || r.hash !== chainHash(prev, r)) return { ok: false, checked, brokenAt: Number(r.seq) };
      prev = r.hash as string;
      checked++;
    }
    return { ok: true, checked };
  }
}

function toRow(r: Record<string, unknown>): AuditRow {
  return {
    seq: Number(r.seq), at: r.at as string, action: r.action as string, outcome: r.outcome as AuditOutcome, actor: r.actor as string,
    credentialId: r.credential_id as string | null, credentialSource: r.credential_source as string | null, tenantId: r.tenant_id as string | null,
    route: r.route as string | null, resourceId: r.resource_id as string | null, idempotencyKeyHash: r.idempotency_key_hash as string | null,
    amount: r.amount as string | null, asset: r.asset as string | null, destination: r.destination as string | null, receiptId: r.receipt_id as string | null,
    status: r.status === null ? null : Number(r.status), reasonCode: r.reason_code as string | null, sourceHash: r.source_hash as string | null,
    repeated: Number(r.repeated), prevHash: r.prev_hash as string, hash: r.hash as string,
  };
}
