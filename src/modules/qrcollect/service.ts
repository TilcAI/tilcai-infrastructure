import { randomBytes } from "node:crypto";
import { iso, type Clock } from "../../shared/clock.ts";
import type { Logger } from "../../shared/log.ts";
import type { EventSink } from "../monitor/domain.ts";
import { centsToAmount } from "../qrsimple/domain.ts";
import { CollectionError, ProviderError, type Attempt, type Collection, type ProviderId, type ProviderQr, type ProviderStatus, type QrProvider } from "./domain.ts";
import type { CreateInput } from "./issuance.ts";
export type { CreateInput } from "./issuance.ts";
import type { CollectionRepository } from "./repository.ts";

export interface GatewayOptions {
  /** Consecutive failures that put a provider on cooldown. */
  breakerThreshold: number;
  /** How long a provider on cooldown is skipped (unless every provider is). */
  breakerCooldownMs: number;
  /** A pending QR is asked about at most this often by the worker. */
  pollIntervalMs: number;
  defaultTtlSeconds: number;
}

export const DEFAULT_GATEWAY_OPTIONS: GatewayOptions = { breakerThreshold: 3, breakerCooldownMs: 60_000, pollIntervalMs: 10_000, defaultTtlSeconds: 900 };


interface Breaker {
  failures: number;
  openUntil: number;
  lastError: string | null;
  lastOkAt: string | null;
  lastFailureAt: string | null;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);

/**
 * The QR collection gateway: issues a QR with the principal provider and, when it fails, with the
 * next one of the list. Status, cancel and payment confirmation always go to the provider that
 * issued the QR — a QR belongs to one bank.
 */
export class QrCollectionService {
  private readonly breakers = new Map<ProviderId, Breaker>();

  constructor(
    private readonly d: {
      repo: CollectionRepository;
      /** In order: first = principal, the rest = fallbacks. */
      providers: readonly QrProvider[];
      mode: "live" | "mock";
      clock: Clock;
      log: Logger;
      events: EventSink;
      options?: Partial<GatewayOptions>;
    },
  ) {}

  private get o(): GatewayOptions {
    return { ...DEFAULT_GATEWAY_OPTIONS, ...this.d.options };
  }

  get mode(): "live" | "mock" {
    return this.d.mode;
  }

  /** Providers in order with their configuration and breaker state: what the operator sees. */
  providers(): Array<{ id: ProviderId; label: string; role: "principal" | "fallback"; configured: boolean; coolingDown: boolean; failures: number; lastError: string | null; lastOkAt: string | null; lastFailureAt: string | null }> {
    const now = this.d.clock.now().getTime();
    return this.d.providers.map((p, i) => {
      const b = this.breaker(p.id);
      return { id: p.id, label: p.label, role: i === 0 ? "principal" : "fallback", configured: p.configured(), coolingDown: b.openUntil > now, failures: b.failures, lastError: b.lastError, lastOkAt: b.lastOkAt, lastFailureAt: b.lastFailureAt };
    });
  }

  private breaker(id: ProviderId): Breaker {
    let b = this.breakers.get(id);
    if (!b) {
      b = { failures: 0, openUntil: 0, lastError: null, lastOkAt: null, lastFailureAt: null };
      this.breakers.set(id, b);
    }
    return b;
  }

  private provider(id: ProviderId): QrProvider | undefined {
    return this.d.providers.find((p) => p.id === id);
  }

  // ── Issue ─────────────────────────────────────────────────────────────────

  private storage<T>(fn: () => T, operationId?: string): T {
    try { return fn(); }
    catch (e) {
      if (e instanceof CollectionError) throw e;
      this.d.log.error("QR storage operation failed", { operationId });
      throw new CollectionError("STORAGE_ERROR", "QR storage unavailable; retry with the same reference", [], operationId);
    }
  }

  async create(input: CreateInput): Promise<Collection> {
    const stamp = () => iso(this.d.clock.now());
    let chain = this.d.providers.filter((p) => !input.provider || p.id === input.provider);
    const nowMs = this.d.clock.now().getTime();
    if (!input.provider) chain = [...chain.filter((p) => this.breaker(p.id).openUntil <= nowMs), ...chain.filter((p) => this.breaker(p.id).openUntil > nowMs)];
    const repo = this.d.repo.issuance;
    let request = this.storage(() => repo.reserve(input, { ttlSeconds: this.o.defaultTtlSeconds, singleUse: true, modifyAmount: false }, chain.map((p) => p.id), stamp()));
    for (;;) {
      if (request.state === "SUCCEEDED") {
        return this.storage(() => {
          const c = this.d.repo.get(request.collectionId!);
          if (!c || c.tenantId !== input.tenantId) throw new Error("saved issuance collection missing");
          return c;
        }, request.id);
      }
      if (request.state === "IN_FLIGHT" || request.state === "UNKNOWN") {
        // Age changes only the explanation, never the authority to send again. An active owner
        // can still commit its response; a crashed owner requires manual bank reconciliation.
        const uncertain = request.state === "UNKNOWN" || this.d.clock.now().getTime() - Date.parse(request.updatedAt) > 300_000;
        throw new CollectionError(uncertain ? "QR_ISSUANCE_UNCERTAIN" : "QR_ISSUANCE_IN_PROGRESS",
          uncertain ? "issuance may have occurred; reconcile this operation before issuing another QR" : "issuance is in progress; retry with the same reference",
          request.attempts, request.id);
      }
      if (request.state === "LEGACY") throw new CollectionError("LEGACY_REFERENCE", "historical request cannot be compared; consult its collection", [], request.id, request.collectionId!);
      if (request.state === "FAILED_SAFE") throw new CollectionError(request.failureCode!, request.failureCode === "NO_PROVIDER" ? "no QR provider is enabled for this request" : "no provider could issue the QR", request.attempts, request.id);
      const providerId = request.providers[request.cursor];
      if (!providerId) {
        const failed = this.storage(() => repo.fail(request, request.providers.length ? "ALL_PROVIDERS_FAILED" : "NO_PROVIDER", stamp()), request.id);
        if (failed) {
          request = failed;
          try {
            this.d.events.emit({ type: "qr.provider_failed", source: "qr-simple", severity: "error", subject: "qr:gateway", summary: "Ningún proveedor pudo emitir el QR", data: { operationId: request.id, attempts: request.attempts } });
          } catch { this.d.log.error("QR failure notification could not be recorded", { operationId: request.id }); }
        } else request = this.storage(() => repo.get(request.id), request.id);
        continue;
      }
      const p = this.provider(providerId);
      if (!p?.configured()) {
        request = this.storage(() => repo.skip(request, providerId, stamp()) ?? repo.get(request.id), request.id);
        continue;
      }
      const claim = this.storage(() => repo.claim(request, providerId, stamp()), request.id);
      if (!claim) { request = this.storage(() => repo.get(request.id), request.id); continue; }
      request = claim.request;
      const payload = request.payload!;
      const expiresAt = new Date(Date.parse(request.createdAt) + payload.ttlSeconds * 1000);
      const t0 = Date.now();
      let qr: ProviderQr;
      try {
        if (expiresAt.getTime() <= this.d.clock.now().getTime()) throw new ProviderError(p.id, "rejected", "request expired before issuance", undefined, "not-issued");
        qr = await p.generate({ reference: claim.providerReference, amountCents: payload.amountCents, currency: payload.currency, description: payload.description, expiresAt, singleUse: payload.singleUse, modifyAmount: payload.modifyAmount });
        if (!qr || typeof qr.providerRef !== "string" || !qr.providerRef.trim() || typeof qr.imageBase64 !== "string" || !qr.imageBase64.trim() || (qr.expiresAt !== null && (!(qr.expiresAt instanceof Date) || !Number.isFinite(qr.expiresAt.getTime())))) throw new ProviderError(p.id, "invalid-response", "invalid issuance result");
      } catch (e) {
        const safe = e instanceof ProviderError && e.issuanceEffect === "not-issued";
        const kind = e instanceof ProviderError ? e.kind : "invalid-response";
        // Raw provider messages can contain echoed payload or credentials. Persist and expose
        // only the classification and a fixed message, never e.message.
        const summary: Attempt = { provider: p.id, ok: false, kind, error: safe ? "issuance did not occur" : "issuance outcome unknown", ms: Date.now() - t0 };
        this.failed(p.id, summary.error!);
        if (safe) { request = this.storage(() => repo.failAttempt(claim, summary, stamp()), request.id); continue; }
        this.storage(() => repo.uncertain(claim, summary, stamp()), request.id);
        throw new CollectionError("QR_ISSUANCE_UNCERTAIN", "issuance may have occurred; reconcile this operation before issuing another QR", [...request.attempts, summary], request.id);
      }
      this.succeeded(p.id);
      const summary: Attempt = { provider: p.id, ok: true, ms: Date.now() - t0 };
      const at = stamp();
      const c: Collection = {
        id: `qrc_${randomBytes(10).toString("hex")}`, version: 0, tenantId: request.tenantId, reference: request.reference,
        provider: p.id, providerRef: qr.providerRef, providerReference: claim.providerReference,
        amountCents: payload.amountCents, currency: payload.currency, description: payload.description,
        singleUse: payload.singleUse, modifyAmount: payload.modifyAmount, status: "PENDING", bankStatus: "PENDING",
        reconciliation: "NONE", reconciliationNote: null, statusMessage: null, expiresAt: iso(qr.expiresAt ?? expiresAt),
        imageBase64: qr.imageBase64, attempts: [...request.attempts, summary], paidAmountCents: null, paidAt: null,
        payerName: null, payerBank: null, payerAccount: null, bankReference: null, createdAt: at, updatedAt: at, checkedAt: null,
      };
      try { this.storage(() => repo.complete(claim, c, summary, at), request.id); }
      catch (e) {
        // Completion rolls back atomically. If the store can still write, retain the bank id
        // for manual recovery. Otherwise the durable IN_FLIGHT claim still prevents reissuance.
        try { repo.uncertain(claim, { provider: p.id, ok: false, kind: "invalid-response", error: "storage failed after issuance", ms: summary.ms }, stamp(), qr.providerRef); } catch { /* Keep the existing durable claim. */ }
        throw e;
      }
      const fellBack = c.attempts.some((a) => !a.ok && !a.skipped);
      try {
        this.d.events.emit({
          type: "qr.collection_created", source: "qr-simple", severity: fellBack ? "warning" : "info", subject: `qrc:${c.id}`,
          summary: `QR de cobro ${c.id} por Bs ${centsToAmount(c.amountCents)} emitido por ${p.id}${fellBack ? " tras un fallo sin emisión" : ""}`,
          data: { id: c.id, provider: p.id, providerRef: c.providerRef, amount: centsToAmount(c.amountCents), currency: "BOB", attempts: c.attempts },
        });
      } catch { this.d.log.error("QR created but notification could not be recorded", { operationId: request.id, collectionId: c.id }); }
      return c;
    }
  }

  private succeeded(id: ProviderId): void {
    const b = this.breaker(id);
    b.failures = 0;
    b.openUntil = 0;
    b.lastOkAt = iso(this.d.clock.now());
  }

  private failed(id: ProviderId, error: string): void {
    const b = this.breaker(id);
    b.failures++;
    b.lastError = error;
    b.lastFailureAt = iso(this.d.clock.now());
    if (b.failures >= this.o.breakerThreshold) b.openUntil = this.d.clock.now().getTime() + this.o.breakerCooldownMs;
  }

  // ── Read / refresh ────────────────────────────────────────────────────────

  find(tenantId: string, id: string): Collection {
    const c = this.d.repo.get(id);
    if (!c || c.tenantId !== tenantId) throw new CollectionError("NOT_FOUND", "collection not found");
    return c;
  }

  list(tenantId: string, limit = 50): Collection[] {
    return this.d.repo.list(tenantId, Math.min(Math.max(limit, 1), 200));
  }

  /** The collection as the issuing provider sees it now. A provider outage keeps the stored state. */
  async get(tenantId: string, id: string): Promise<Collection> {
    return this.refresh(this.find(tenantId, id));
  }

  async refresh(c: Collection): Promise<Collection> {
    c = this.d.repo.get(c.id)!;
    if (c.status !== "PENDING") return c;
    const p = this.provider(c.provider);
    if (!p) return c;
    let s: ProviderStatus;
    try {
      s = await p.status(c.providerRef);
    } catch (e) {
      this.failed(p.id, errText(e));
      this.d.log.warn("qr provider status failed", { provider: p.id, id: c.id, error: errText(e) });
      return this.d.repo.markChecked(c.id, iso(this.d.clock.now()));
    }
    this.succeeded(p.id);
    // Storage and event failures must propagate; they are not provider outages and cannot overwrite newer state.
    const { previous, collection: next } = this.d.repo.settle(c.id, s, iso(this.d.clock.now()));
    if (next.status !== previous.status) this.announce(next);
    else if (next.reconciliation !== previous.reconciliation) {
      this.d.log.warn("qr collection not reconciled", { id: c.id, provider: p.id, reconciliation: next.reconciliation, note: next.reconciliationNote });
    }
    return next;
  }

  private announce(c: Collection): void {
    const paid = c.status === "PAID";
    const received = c.paidAmountCents ?? 0;
    const odd = c.reconciliation === "PARTIAL" || c.reconciliation === "UNVERIFIED" || (paid && received > c.amountCents);
    this.d.events.emit({
      type: paid ? "qr.collection_paid" : "qr.collection_closed",
      source: "qr-simple",
      severity: c.status === "ERROR" ? "error" : odd ? "warning" : "info",
      subject: `qrc:${c.id}`,
      summary: paid
        ? `QR de cobro ${c.id} pagado: Bs ${centsToAmount(received)} de Bs ${centsToAmount(c.amountCents)} vía ${c.provider}`
        : `QR de cobro ${c.id} (${c.provider}) pasó a ${c.status}${c.reconciliation === "PARTIAL" || c.reconciliation === "UNVERIFIED" ? ` con conciliación ${c.reconciliation}` : ""}`,
      data: {
        id: c.id,
        provider: c.provider,
        providerRef: c.providerRef,
        status: c.status,
        bankStatus: c.bankStatus,
        reconciliation: c.reconciliation,
        reconciliationNote: c.reconciliationNote,
        amount: centsToAmount(c.amountCents),
        paidAmount: c.paidAmountCents === null ? null : centsToAmount(c.paidAmountCents),
        reference: c.reference,
      },
    });
  }

  async cancel(tenantId: string, id: string): Promise<Collection> {
    const c = this.find(tenantId, id);
    if (c.status !== "PENDING") throw new CollectionError("INVALID_INPUT", `a ${c.status} collection cannot be cancelled`);
    const p = this.provider(c.provider);
    if (!p?.cancel) throw new CollectionError("UNSUPPORTED", `${c.provider} has no cancel operation: the QR lapses at ${c.expiresAt}`);
    try {
      await p.cancel(c.providerRef);
    } catch (e) {
      throw new CollectionError("PROVIDER_ERROR", errText(e));
    }
    const { previous, collection: next } = this.d.repo.cancel(c.id, iso(this.d.clock.now()));
    if (next.status !== previous.status) this.announce(next);
    return next;
  }

  /** A provider's payment notification. Only a hint: the state is confirmed by asking the provider. */
  async onNotification(provider: ProviderId, providerRef: string): Promise<Collection | null> {
    const c = this.d.repo.byProviderRef(provider, providerRef);
    return c ? this.refresh(c) : null;
  }

  /** Worker: asks the provider about every pending QR that has not been looked at recently. */
  async processDue(limit = 20): Promise<number> {
    const before = iso(new Date(this.d.clock.now().getTime() - this.o.pollIntervalMs));
    const due = this.d.repo.due(before, limit);
    for (const c of due) await this.refresh(c);
    return due.length;
  }

  /** Mock mode only: pays the QR as a bank app would. */
  provider_(id: ProviderId): QrProvider | undefined {
    return this.provider(id);
  }
}
