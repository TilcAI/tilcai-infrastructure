/**
 * QR collections: a bank QR that a customer pays from their banking app, issued by one of several
 * providers (Banco Económico, Red Enlace ATC QR Simple, ATC QR MLD) behind a single interface.
 *
 * Providers are tried in a configured order: the first is the principal, the rest are fallbacks that
 * take over when it fails. The mock (QR_MOCK_ENABLED) replaces the whole list and moves no money.
 */
export const COLLECTION_STATES = ["PENDING", "PAID", "CANCELLED", "EXPIRED", "ERROR"] as const;
export type CollectionState = (typeof COLLECTION_STATES)[number];

export type ProviderId = "baneco" | "atc-simple" | "atc-mld" | "mock";
export const REAL_PROVIDER_IDS = ["baneco", "atc-simple", "atc-mld"] as const;

/** What the gateway asks a provider to issue. Amounts are bolivianos in cents; never floats. */
export interface ProviderQrRequest {
  /** Numeric id (below 2^31: ATC parses it as an int) the provider echoes back as transaction / originator reference. */
  reference: string;
  amountCents: number;
  currency: "BOB";
  description: string;
  expiresAt: Date;
  singleUse: boolean;
  modifyAmount: boolean;
}

export interface ProviderQr {
  /** The provider's own id of the QR: what status and cancel are asked with. */
  providerRef: string;
  /** PNG, base64. */
  imageBase64: string;
  /** Effective expiry, when the provider says so (Baneco only takes a date). */
  expiresAt: Date | null;
}

export interface ProviderPayment {
  /** null when the provider sent no valid amount: such a payment is never counted. */
  amountCents: number | null;
  paidAt: string | null;
  payerName: string | null;
  payerBank: string | null;
  payerAccount: string | null;
  /** The bank's own id of this payment. It is what makes a payment countable once: without it the payment is not counted. */
  bankReference: string | null;
}

/** A payment the gateway can count: a bank reference and a positive amount. */
export type CountablePayment = ProviderPayment & { bankReference: string; amountCents: number };

export const isCountable = (p: ProviderPayment): p is CountablePayment =>
  typeof p.bankReference === "string" && p.bankReference.trim().length > 0 && p.bankReference === p.bankReference.trim()
  && p.amountCents !== null && Number.isSafeInteger(p.amountCents) && p.amountCents > 0;

export interface ProviderStatus {
  /** What the bank says about the QR. It is not proof of how much money arrived: see `reconcile`. */
  state: CollectionState;
  message: string | null;
  /** Every payment the bank lists for the QR (a multi-use QR has several). Empty when it lists none. */
  payments: ProviderPayment[];
}

export interface QrProvider {
  readonly id: ProviderId;
  /** Human name for logs and the providers listing. */
  readonly label: string;
  /** Whether it can be asked at all (credentials present). Unconfigured providers are skipped. */
  configured(): boolean;
  generate(req: ProviderQrRequest): Promise<ProviderQr>;
  status(providerRef: string): Promise<ProviderStatus>;
  /** Absent when the provider has no cancel operation. */
  cancel?(providerRef: string): Promise<void>;
}

export type ProviderFailureKind = "network" | "timeout" | "auth" | "http" | "rejected" | "invalid-response" | "unsupported";

/** A provider could not do what was asked. Never carries credentials or tokens. */
export class ProviderError extends Error {
  constructor(
    readonly provider: ProviderId,
    readonly kind: ProviderFailureKind,
    message: string,
    readonly httpStatus?: number,
    /** Only an adapter with evidence of no issuance may permit fallback. Defaults to uncertainty. */
    readonly issuanceEffect: "not-issued" | "unknown" = "unknown",
  ) {
    super(message);
  }
}

export interface Collection {
  id: string;
  /** Internal financial revision, independent of the polling timestamp. */
  version: number;
  tenantId: string;
  /** The caller's own reference (their order number), if any. */
  reference: string | null;
  provider: ProviderId;
  providerRef: string;
  /** What the provider was given as transaction / originator reference. */
  providerReference: string;
  amountCents: number;
  currency: "BOB";
  description: string;
  singleUse: boolean;
  modifyAmount: boolean;
  /** What the caller may act on: PAID only when `reconciliation` is COVERED (the counted payments reach the amount). */
  status: CollectionState;
  /** The state the issuing provider last reported, untouched. */
  bankStatus: CollectionState;
  reconciliation: Reconciliation;
  reconciliationNote: string | null;
  statusMessage: string | null;
  expiresAt: string;
  imageBase64: string;
  attempts: Attempt[];
  /** Exact sum of the payments counted for this QR (each bank reference once); null while none is. */
  paidAmountCents: number | null;
  /** Of the last newly recorded payment, as the bank wrote it. Never filled in by the gateway. */
  paidAt: string | null;
  payerName: string | null;
  payerBank: string | null;
  payerAccount: string | null;
  bankReference: string | null;
  createdAt: string;
  updatedAt: string;
  checkedAt: string | null;
}

/** One provider tried while issuing a QR: how the fallback went. */
export interface Attempt {
  provider: ProviderId;
  ok: boolean;
  /** Absent when the provider was skipped (not configured, cooling down). */
  skipped?: "not-configured" | "cooling-down";
  kind?: ProviderFailureKind;
  error?: string;
  ms: number;
}

export class CollectionError extends Error {
  constructor(
    readonly code: "NOT_FOUND" | "NO_PROVIDER" | "ALL_PROVIDERS_FAILED" | "INVALID_INPUT" | "UNSUPPORTED" | "PROVIDER_ERROR"
      | "REFERENCE_CONFLICT" | "LEGACY_REFERENCE" | "QR_ISSUANCE_IN_PROGRESS" | "QR_ISSUANCE_UNCERTAIN" | "STORAGE_ERROR",
    message: string,
    readonly attempts: Attempt[] = [],
    readonly operationId?: string,
    readonly collectionId?: string,
  ) {
    super(message);
  }
}

/**
 * How the money the bank reported compares with what the QR was issued for (SEC-06). It is kept apart from
 * the bank's own state: a bank saying PAID is not an amount.
 *   NONE        no payment, nothing odd
 *   PARTIAL     counted payments are below the amount
 *   COVERED     counted payments reach the amount (the surplus, if any, is received − amount)
 *   UNVERIFIED  the bank says paid, or lists payments, that cannot be counted or contradict each other
 *   LEGACY      paid before SEC-06: the amount and time may have been inferred, not read from the bank
 */
export const RECONCILIATIONS = ["NONE", "PARTIAL", "COVERED", "UNVERIFIED", "LEGACY"] as const;
export type Reconciliation = (typeof RECONCILIATIONS)[number];

export interface ReconcileInput {
  expectedCents: number;
  bankState: CollectionState;
  /** Sum of the payments counted so far, each bank reference once. */
  receivedCents: number;
  /** Payments the bank listed that cannot be counted (no bank reference, no amount, not a positive amount with 2 decimals). */
  unusable: number;
  /** Payments already counted that the bank now reports with another amount. */
  conflicts: number;
}

export function reconcile(i: ReconcileInput): { state: Reconciliation; note: string | null } {
  if (i.conflicts > 0) return { state: "UNVERIFIED", note: "the bank reports another amount for a payment already counted" };
  const skipped = i.unusable > 0 ? `${i.unusable} payment(s) listed by the bank were not counted (no bank reference or invalid amount)` : null;
  if (i.receivedCents >= i.expectedCents) {
    // A closed-without-payment bank state next to payments that cover the amount is a contradiction: do not deliver on it.
    if (i.bankState === "CANCELLED" || i.bankState === "ERROR" || i.bankState === "EXPIRED") {
      return { state: "UNVERIFIED", note: `the bank reports ${i.bankState} but also payments that cover the amount` };
    }
    return { state: "COVERED", note: skipped };
  }
  if (i.receivedCents > 0) return { state: "PARTIAL", note: skipped };
  if (i.bankState === "PAID") return { state: "UNVERIFIED", note: i.unusable > 0 ? "the bank reports PAID but no payment can be counted (no bank reference or invalid amount)" : "the bank reports PAID without payment detail" };
  return i.unusable > 0 ? { state: "UNVERIFIED", note: skipped } : { state: "NONE", note: null };
}

/** Dates sent to Baneco (`dueDate`) are yyyy-MM-dd in Bolivia time (UTC−4, no DST). */
export function boliviaDate(d: Date): string {
  return new Date(d.getTime() - 4 * 3_600_000).toISOString().slice(0, 10);
}
/** The last second of that Bolivian day, as an instant. */
export function endOfBoliviaDay(ymd: string): Date {
  return new Date(Date.parse(`${ymd}T23:59:59.000Z`) + 4 * 3_600_000);
}
