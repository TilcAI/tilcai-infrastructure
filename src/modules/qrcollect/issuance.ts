import { createHash } from "node:crypto";
import { amountToCents } from "../qrsimple/domain.ts";
import { CollectionError, type Attempt, type Collection, type ProviderId } from "./domain.ts";

export interface CreateInput {
  tenantId: string;
  amount: unknown;
  description: unknown;
  reference?: string;
  expiresInSeconds?: number;
  singleUse?: boolean;
  modifyAmount?: boolean;
  provider?: ProviderId;
}

export interface IssuanceDefaults { ttlSeconds: number; singleUse: boolean; modifyAmount: boolean }
export interface IssuancePayload {
  schema: 1;
  amountCents: number;
  currency: "BOB";
  description: string;
  ttlSeconds: number;
  singleUse: boolean;
  modifyAmount: boolean;
  provider: ProviderId | null;
}

export function normalizeIssuance(input: CreateInput, defaults: IssuanceDefaults): IssuancePayload {
  const amountCents = amountToCents(input.amount);
  if (amountCents === null || !Number.isSafeInteger(amountCents) || amountCents <= 0) throw new CollectionError("INVALID_INPUT", "amount must be a positive decimal with at most 2 decimals");
  const description = typeof input.description === "string" ? input.description.trim() : "";
  if (!description || description.length > 120) throw new CollectionError("INVALID_INPUT", "description must be 1 to 120 characters");
  const ttlSeconds = input.expiresInSeconds ?? defaults.ttlSeconds;
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 60 || ttlSeconds > 30 * 86_400) throw new CollectionError("INVALID_INPUT", "expiresInSeconds must be between 60 and 2592000");
  if (input.reference !== undefined && (typeof input.reference !== "string" || input.reference.length < 1 || input.reference.length > 100)) throw new CollectionError("INVALID_INPUT", "reference must be 1 to 100 characters");
  for (const flag of [input.singleUse, input.modifyAmount]) if (flag !== undefined && typeof flag !== "boolean") throw new CollectionError("INVALID_INPUT", "QR flags must be boolean");
  if (input.provider !== undefined && !["baneco", "atc-simple", "atc-mld", "mock"].includes(input.provider)) throw new CollectionError("INVALID_INPUT", "invalid provider");
  return { schema: 1, amountCents, currency: "BOB", description, ttlSeconds, singleUse: input.singleUse ?? defaults.singleUse, modifyAmount: input.modifyAmount ?? defaults.modifyAmount, provider: input.provider ?? null };
}

export const issuanceHash = (payload: IssuancePayload) => createHash("sha256").update(JSON.stringify(payload)).digest("hex");
export type IssuanceState = "RESERVED" | "IN_FLIGHT" | "SUCCEEDED" | "FAILED_SAFE" | "UNKNOWN" | "LEGACY";
export interface IssuanceRequest {
  id: string;
  tenantId: string;
  reference: string | null;
  state: IssuanceState;
  version: number;
  payload: IssuancePayload | null;
  defaults: IssuanceDefaults | null;
  providers: ProviderId[];
  cursor: number;
  attempts: Attempt[];
  collectionId: string | null;
  failureCode: "NO_PROVIDER" | "ALL_PROVIDERS_FAILED" | null;
  createdAt: string;
  updatedAt: string;
}

export interface IssuanceClaim { request: IssuanceRequest; provider: ProviderId; providerReference: string; attemptId: string }
export interface IssuanceRepository {
  reserve(input: CreateInput, defaults: IssuanceDefaults, providers: ProviderId[], nowIso: string): IssuanceRequest;
  get(id: string): IssuanceRequest;
  /** Both methods return undefined when the expected state/version lost a race. */
  skip(request: IssuanceRequest, provider: ProviderId, nowIso: string): IssuanceRequest | undefined;
  claim(request: IssuanceRequest, provider: ProviderId, nowIso: string): IssuanceClaim | undefined;
  failAttempt(claim: IssuanceClaim, summary: Attempt, nowIso: string): IssuanceRequest;
  uncertain(claim: IssuanceClaim, summary: Attempt, nowIso: string, providerRef?: string): void;
  complete(claim: IssuanceClaim, collection: Collection, summary: Attempt, nowIso: string): void;
  fail(request: IssuanceRequest, code: "NO_PROVIDER" | "ALL_PROVIDERS_FAILED", nowIso: string): IssuanceRequest | undefined;
}
