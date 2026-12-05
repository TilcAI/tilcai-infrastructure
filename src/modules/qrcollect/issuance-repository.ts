import { randomBytes, randomInt } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { tx } from "../../db/sqlite.ts";
import { CollectionError, type Attempt, type Collection, type ProviderId } from "./domain.ts";
import { issuanceHash, normalizeIssuance, type CreateInput, type IssuanceClaim, type IssuanceDefaults, type IssuanceRepository, type IssuanceRequest } from "./issuance.ts";

export class SqliteIssuanceRepository implements IssuanceRepository {
  constructor(private readonly db: DatabaseSync, private readonly insertCollection: (c: Collection) => void) {}

  get(id: string): IssuanceRequest {
    const row = this.db.prepare("SELECT * FROM qr_issuance_requests WHERE id = ?").get(id);
    if (!row) throw new Error("issuance request missing");
    return map(row);
  }

  reserve(input: CreateInput, defaults: IssuanceDefaults, providers: ProviderId[], now: string): IssuanceRequest {
    return tx(this.db, () => {
      const row = input.reference === undefined ? undefined : this.db.prepare("SELECT * FROM qr_issuance_requests WHERE tenant_id = ? AND reference = ?").get(input.tenantId, input.reference);
      if (row) {
        const existing = map(row);
        // Validate even replays, before deciding whether their payload can be compared.
        const normalized = normalizeIssuance(input, existing.defaults ?? defaults);
        if (existing.state === "LEGACY") throw new CollectionError("LEGACY_REFERENCE", "historical reference has no verifiable request hash; consult the existing collection", [], existing.id, existing.collectionId!);
        if (issuanceHash(normalized) !== row.request_hash) throw new CollectionError("REFERENCE_CONFLICT", "reference belongs to a different request", [], existing.id);
        return existing;
      }
      const payload = normalizeIssuance(input, defaults);
      // Also protect collections inserted by an older writer after the migration. Mixed writers
      // are unsupported, but an already stored reference must never authorize a fresh issuance.
      const legacy = input.reference === undefined ? undefined : this.db.prepare("SELECT id FROM qr_collections WHERE tenant_id = ? AND reference = ?").get(input.tenantId, input.reference);
      if (legacy) throw new CollectionError("LEGACY_REFERENCE", "historical reference has no verifiable request hash; consult the existing collection", [], undefined, String(legacy.id));
      const id = `qri_${randomBytes(12).toString("hex")}`;
      this.db.prepare(`INSERT INTO qr_issuance_requests (id, tenant_id, reference, state, payload_json, defaults_json, request_hash, providers_json, created_at, updated_at)
        VALUES (?,?,?,'RESERVED',?,?,?,?,?,?)`).run(id, input.tenantId, input.reference ?? null, JSON.stringify(payload), JSON.stringify(defaults), issuanceHash(payload), JSON.stringify(providers), now, now);
      return this.get(id);
    });
  }

  private matches(request: IssuanceRequest, state: "RESERVED" | "IN_FLIGHT"): boolean {
    const current = this.get(request.id);
    return current.version === request.version && current.state === state;
  }

  skip(request: IssuanceRequest, provider: ProviderId, now: string): IssuanceRequest | undefined {
    return tx(this.db, () => {
      if (!this.matches(request, "RESERVED")) return undefined;
      this.checkProvider(request, provider);
      const attempts = [...request.attempts, { provider, ok: false, skipped: "not-configured", ms: 0 } satisfies Attempt];
      this.db.prepare("UPDATE qr_issuance_requests SET cursor = cursor + 1, version = version + 1, attempts_json = ?, updated_at = ? WHERE id = ? AND version = ? AND state = 'RESERVED'")
        .run(JSON.stringify(attempts), now, request.id, request.version);
      return this.get(request.id);
    });
  }

  claim(request: IssuanceRequest, provider: ProviderId, now: string): IssuanceClaim | undefined {
    return tx(this.db, () => {
      if (!this.matches(request, "RESERVED")) return undefined;
      this.checkProvider(request, provider);
      // Never reuse a correlation id, including when a previous attempt failed safely.
      let ref: string;
      do { ref = String(randomInt(100_000_000, 2_000_000_000)); }
      while (this.db.prepare("SELECT 1 FROM qr_issuance_attempts WHERE provider = ? AND provider_reference = ? UNION ALL SELECT 1 FROM qr_collections WHERE provider = ? AND provider_reference = ? LIMIT 1").get(provider, ref, provider, ref));
      const id = `qra_${randomBytes(12).toString("hex")}`;
      this.db.prepare("INSERT INTO qr_issuance_attempts (id, request_id, position, provider, provider_reference, state, started_at) VALUES (?,?,?,?,?,'IN_FLIGHT',?)").run(id, request.id, request.cursor, provider, ref, now);
      this.db.prepare("UPDATE qr_issuance_requests SET state = 'IN_FLIGHT', version = version + 1, updated_at = ? WHERE id = ? AND version = ? AND state = 'RESERVED'").run(now, request.id, request.version);
      return { request: this.get(request.id), provider, providerReference: ref, attemptId: id };
    });
  }

  private checkProvider(request: IssuanceRequest, provider: ProviderId): void {
    if (request.providers[request.cursor] !== provider) throw new Error("issuance provider does not match the stored plan");
  }

  private checkClaim(claim: IssuanceClaim): void {
    const a = this.db.prepare("SELECT * FROM qr_issuance_attempts WHERE id = ?").get(claim.attemptId);
    if (!this.matches(claim.request, "IN_FLIGHT") || !a || a.state !== "IN_FLIGHT" || a.request_id !== claim.request.id || a.provider !== claim.provider || a.provider_reference !== claim.providerReference || a.position !== claim.request.cursor) throw new Error("issuance claim is no longer current");
  }

  private finish(claim: IssuanceClaim, state: "SUCCEEDED" | "FAILED_SAFE" | "UNKNOWN", summary: Attempt, now: string, providerRef: string | null = null): void {
    if (summary.provider !== claim.provider || summary.ok !== (state === "SUCCEEDED")) throw new Error("invalid issuance result");
    this.db.prepare("UPDATE qr_issuance_attempts SET state = ?, error_kind = ?, provider_ref = ?, finished_at = ? WHERE id = ? AND state = 'IN_FLIGHT'")
      .run(state, summary.kind ?? null, providerRef, now, claim.attemptId);
    this.db.prepare("UPDATE qr_issuance_requests SET state = ?, cursor = cursor + 1, version = version + 1, attempts_json = ?, updated_at = ? WHERE id = ? AND version = ? AND state = 'IN_FLIGHT'")
      .run(state === "FAILED_SAFE" ? "RESERVED" : state, JSON.stringify([...claim.request.attempts, summary]), now, claim.request.id, claim.request.version);
  }

  failAttempt(claim: IssuanceClaim, summary: Attempt, now: string): IssuanceRequest {
    return tx(this.db, () => { this.checkClaim(claim); this.finish(claim, "FAILED_SAFE", summary, now); return this.get(claim.request.id); });
  }

  uncertain(claim: IssuanceClaim, summary: Attempt, now: string, providerRef?: string): void {
    tx(this.db, () => { this.checkClaim(claim); this.finish(claim, "UNKNOWN", summary, now, providerRef ?? null); });
  }

  complete(claim: IssuanceClaim, c: Collection, summary: Attempt, now: string): void {
    tx(this.db, () => {
      this.checkClaim(claim);
      const r = claim.request;
      const p = r.payload!;
      if (c.tenantId !== r.tenantId || c.reference !== r.reference || c.provider !== claim.provider || c.providerReference !== claim.providerReference || c.amountCents !== p.amountCents || c.currency !== p.currency || c.description !== p.description || c.singleUse !== p.singleUse || c.modifyAmount !== p.modifyAmount || c.status !== "PENDING") throw new Error("collection does not match the reserved request");
      this.insertCollection(c);
      // Set the foreign key before entering SUCCEEDED (the schema enforces its presence).
      this.db.prepare("UPDATE qr_issuance_requests SET collection_id = ? WHERE id = ?").run(c.id, r.id);
      this.finish(claim, "SUCCEEDED", summary, now, c.providerRef);
    });
  }

  fail(request: IssuanceRequest, code: "NO_PROVIDER" | "ALL_PROVIDERS_FAILED", now: string): IssuanceRequest | undefined {
    return tx(this.db, () => {
      if (!this.matches(request, "RESERVED")) return undefined;
      if (request.cursor !== request.providers.length) throw new Error("issuance providers have not been exhausted");
      this.db.prepare("UPDATE qr_issuance_requests SET state = 'FAILED_SAFE', failure_code = ?, version = version + 1, updated_at = ? WHERE id = ? AND version = ? AND state = 'RESERVED'").run(code, now, request.id, request.version);
      return this.get(request.id);
    });
  }
}

function map(row: Record<string, unknown>): IssuanceRequest {
  return { id: String(row.id), tenantId: String(row.tenant_id), reference: row.reference as string | null, state: row.state as IssuanceRequest["state"], version: Number(row.version), payload: row.payload_json ? JSON.parse(String(row.payload_json)) : null, defaults: row.defaults_json ? JSON.parse(String(row.defaults_json)) : null, providers: JSON.parse(String(row.providers_json)), cursor: Number(row.cursor), attempts: JSON.parse(String(row.attempts_json)), collectionId: row.collection_id as string | null, failureCode: row.failure_code as IssuanceRequest["failureCode"], createdAt: String(row.created_at), updatedAt: String(row.updated_at) };
}
