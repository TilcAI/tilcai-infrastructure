import { randomUUID } from "node:crypto";
import { parseId } from "tilcai-core/contracts";
import {
  PAYMENT_API_SCHEMA,
  parseCapabilityPolicy,
  paymentOperationAllowed,
  sameAsset,
  sameAddress,
  hasUnresolvedAttempt,
  type Capability,
  type SettlementEvidence,
} from "tilcai-core/payments";
import {
  canonicalVaultRequest,
  parseVaultDisburseInput,
  parseVaultDisbursement,
  parseVaultIdentity,
  vaultPaymentTerms,
  type VaultDisburseInput,
  type VaultDisbursement,
  type VaultIdentity,
  type VaultEvent,
  type VaultCreationResult,
} from "tilcai-core/vault";
import { iso, type Clock } from "../../shared/clock.ts";
import { DomainError } from "../../shared/errors.ts";
import { sameHex } from "../../shared/hex.ts";
import type { Logger } from "../../shared/log.ts";
import { SubmissionRejected } from "../crosschain/ports.ts";
import type { EventSink } from "../monitor/domain.ts";
import type { DisbursedIndex } from "../indexer/ports.ts";
import { disbursementIdBytes32 } from "./disbursement-id.ts";
import type {
  VaultNetwork,
  VaultPort,
  VaultStatus,
  VaultSubmitter,
} from "./ports.ts";
import { ConcurrentUpdateError, type VaultRepository } from "./repository.ts";

export const DISABLED_VAULT_POLICY: Capability = {
  implemented: true,
  configured: false,
  verified: false,
  admissionEnabled: false,
  submissionEnabled: false,
  resubmissionEnabled: false,
  inspectionEnabled: false,
};
/** Mainnet networks of this runtime; everything else is a testnet. */
export const vaultEnvironment = (network: string): "mainnet" | "testnet" =>
  ["eip155:43114", "stellar:pubnet"].includes(network) ? "mainnet" : "testnet";

export interface VaultDeps {
  repo: VaultRepository;
  vault: VaultPort;
  submitter: VaultSubmitter;
  network: VaultNetwork;
  clock: Clock;
  log: Logger;
  events?: EventSink;
  /** Policy is explicitly provisioned after instance verification. Default is closed. */
  policy?: Capability;
  transactionsEnabled?: boolean;
  identity?: VaultIdentity;
  /** Set when the service belongs to one tenant's registry vault: it never admits or processes another tenant's payments. */
  tenantId?: string;
  /** INF-06: the durable chain index. A payout the node's search window no longer shows is found here first. */
  index?: DisbursedIndex;
  options: {
    pollMs: number;
    minConfirmations: number;
    maxAttempts?: number;
    leaseMs?: number;
  };
}

/** Durable obligations and attempt history use Core's only payment reducer. */
export class VaultDisbursementService {
  readonly identity: VaultIdentity;
  readonly policy: Capability;
  constructor(private readonly d: VaultDeps) {
    if (
      !Number.isSafeInteger(d.options.minConfirmations) ||
      d.options.minConfirmations < 1
    )
      throw new Error("minConfirmations must be a positive integer");
    const network = d.network.id;
    const environment = vaultEnvironment(network);
    const asset = network.startsWith("eip155:")
      ? {
          family: "evm",
          network,
          contract: d.network.usdc.address,
          decimals: d.network.usdc.decimals,
        }
      : {
          family: "stellar",
          network,
          contract: d.network.usdc.sac,
          decimals: d.network.usdc.decimals,
        };
    this.identity = parseVaultIdentity(
      d.identity ?? {
        vaultId: `vault_${network.replace(":", "_")}_usdc`,
        version: 1,
        environment,
        asset,
        address: d.vault.address(),
      },
    );
    // Never construct a service whose registry and adapter disagree.
    if (
      this.identity.asset.network !== network ||
      !sameAddress(
        this.identity.address,
        d.vault.address(),
        this.identity.asset.family,
      ) ||
      !sameAddress(
        this.identity.asset.contract,
        asset.contract!,
        this.identity.asset.family,
      ) ||
      this.identity.asset.decimals !== asset.decimals
    )
      throw new Error("vault registry/adapter mismatch");
    this.policy = parseCapabilityPolicy(d.policy ?? DISABLED_VAULT_POLICY);
  }
  private now() {
    return iso(this.d.clock.now());
  }
  private allow(operation: "ADMIT" | "SUBMIT" | "RESUBMIT" | "INSPECT") {
    if (
      operation !== "INSPECT" &&
      this.identity.environment === "mainnet" &&
      !this.d.transactionsEnabled
    )
      throw new DomainError(
        "SERVICE_UNAVAILABLE",
        "mainnet transactions disabled",
      );
    if (!paymentOperationAllowed(this.policy, operation))
      throw new DomainError(
        "SERVICE_UNAVAILABLE",
        `vault ${operation} disabled`,
      );
  }
  async status(allowMissingSender = false): Promise<
    VaultStatus & {
      relayer: string | null;
      operatorIsRelayer: boolean;
      pendingAtomic: bigint;
    }
  > {
    const [status, relayer] = await Promise.all([
      this.d.vault.status(),
      this.d.submitter.sender().catch((error: unknown) => {
        if (!allowMissingSender) throw error;
        return null;
      }),
    ]);
    return {
      ...status,
      relayer,
      operatorIsRelayer: relayer !== null && sameAddress(
        status.operator,
        relayer,
        this.identity.asset.family,
      ),
      pendingAtomic: this.d.repo.pendingAtomic(
        this.identity.address,
        this.identity.asset.network,
        this.identity.asset,
      ),
    };
  }
  async inspectStatus() {
    this.allow("INSPECT");
    return this.status(true);
  }
  /** Identity and tenant come from the registry and authenticated caller, never from JSON. */
  async create(value: unknown, tenantId: string): Promise<VaultCreationResult> {
    if (this.d.tenantId !== undefined && tenantId !== this.d.tenantId)
      throw new DomainError("FORBIDDEN", "vault belongs to another tenant");
    let input: VaultDisburseInput;
    try {
      input = parseVaultDisburseInput(value);
    } catch {
      throw new DomainError("INVALID_INPUT");
    }
    // Replay survives disabled admission and vault rotation. Compare the frozen logical vault ID.
    const replay = (d: VaultDisbursement): VaultCreationResult => {
      if (
        canonicalVaultRequest(input) !==
        canonicalVaultRequest({
          schema: d.schema,
          vaultId: d.vault.vaultId,
          asset: d.vault.asset,
          to: d.to,
          amountAtomic: d.amountAtomic,
          externalRef: d.externalRef,
          idempotencyKey: d.idempotencyKey,
        })
      )
        throw new DomainError("IDEMPOTENCY_CONFLICT");
      return { httpStatus: 200, replayed: true, disbursement: d };
    };
    const existing = this.d.repo.getByIdempotencyKey(
      tenantId,
      this.identity.environment,
      input.idempotencyKey,
    );
    if (existing) return replay(existing);
    if (
      input.vaultId !== this.identity.vaultId ||
      !sameAsset(input.asset, this.identity.asset)
    )
      throw new DomainError("INVALID_INPUT", "vault/asset not registered");
    try {
      this.d.vault.parseRecipient(input.to);
    } catch {
      throw new DomainError("INVALID_INPUT");
    }
    this.allow("ADMIT");
    const capacity = this.d.repo.capacityRevision(
      this.identity.asset.network,
      this.identity.address,
      this.identity.asset,
    );
    const observedAt = this.d.clock.now().getTime();
    let snapshot: [
      Awaited<ReturnType<VaultDisbursementService["status"]>>,
      bigint,
    ];
    try {
      snapshot = await Promise.all([this.status(), this.d.vault.blockNumber()]);
    } catch {
      const concurrent = this.d.repo.getByIdempotencyKey(
        tenantId,
        this.identity.environment,
        input.idempotencyKey,
      );
      if (concurrent) return replay(concurrent);
      throw new DomainError("SERVICE_UNAVAILABLE");
    }
    const [status, head] = snapshot;
    const at = this.now(),
      amount = BigInt(input.amountAtomic);
    const d = parseVaultDisbursement({
      schema: PAYMENT_API_SCHEMA,
      id: parseId("vaultDisbursement", `vault_disbursement_${randomUUID()}`),
      tenantId,
      vault: this.identity,
      to: this.d.vault.parseRecipient(input.to),
      amountAtomic: input.amountAtomic,
      externalRef: input.externalRef,
      idempotencyKey: input.idempotencyKey,
      status: "PENDING",
      reservation: {
        id: `vault_reservation_${randomUUID()}`,
        amountAtomic: input.amountAtomic,
        state: "HELD",
        release: null,
      },
      attempts: [],
      evidence: null,
      failureCode: null,
      createdAt: at,
      updatedAt: at,
      revision: 0,
    });
    try {
      const concurrent = this.d.repo.insert(d, head, (pending) => {
        const now = this.d.clock.now().getTime();
        if (
          capacity !==
            this.d.repo.capacityRevision(
              this.identity.asset.network,
              this.identity.address,
              this.identity.asset,
            ) ||
          now - observedAt > 30_000 ||
          Math.floor(now / 86_400_000) !== Math.floor(observedAt / 86_400_000)
        )
          throw new DomainError(
            "SERVICE_UNAVAILABLE",
            "stale vault capacity snapshot",
          );
        if (!status.operatorIsRelayer)
          throw new DomainError("SERVICE_UNAVAILABLE");
        if (status.paused) throw new DomainError("PAUSED");
        if (
          amount > status.maxPerDisbursementAtomic ||
          amount + pending > status.availableTodayAtomic
        )
          throw new DomainError("PAYMENT_LIMIT");
        if (amount + pending > status.balanceAtomic)
          throw new DomainError("BUDGET");
      });
      if (concurrent) return replay(concurrent);
    } catch (e) {
      if (String(e).includes("UNIQUE")) {
        const concurrent = this.d.repo.getByIdempotencyKey(
          tenantId,
          this.identity.environment,
          input.idempotencyKey,
        );
        if (concurrent) return replay(concurrent);
        throw new DomainError(
          "DUPLICATE",
          "business reference already reserved",
        );
      }
      if (e instanceof DomainError)
        this.d.events?.emit({
          type: "vault.disbursement.rejected",
          severity: "warning",
          subject: input.externalRef,
          summary: `Vault admission rejected: ${e.contract.code}`,
          data: { code: e.contract.code },
        });
      throw e;
    }
    this.d.events?.emit({
      type: "vault.disbursement.transition",
      severity: "info",
      subject: d.id,
      summary: "Vault ADMITTED: PENDING",
      data: { disbursementId: d.id, status: d.status, revision: 0 },
    });
    return { httpStatus: 201, replayed: false, disbursement: d };
  }
  async processDue(limit = 20): Promise<number> {
    // Only this vault's frozen obligations: after a rotation the previous vault's work is not ours.
    const due = this.d.repo.listDue(
      this.now(),
      limit,
      this.identity.asset.network,
      {
        address: this.identity.address,
        asset: this.identity.asset,
        vaultId: this.identity.vaultId,
        version: this.identity.version,
        ...(this.d.tenantId !== undefined ? { tenantId: this.d.tenantId } : {}),
      },
    );
    for (const work of due) {
      try {
        await this.step(work.disbursement);
      } catch (e) {
        if (!(e instanceof ConcurrentUpdateError))
          this.d.log.error("vault reconciliation failed", {
            disbursementId: work.disbursement.id,
          });
      }
    }
    return due.length;
  }
  /** Reconciliation is leased. Expired DISPATCHING is UNKNOWN, never sent again on a timer. */
  async step(
    value: VaultDisbursement,
    inspectionOnly = false,
    onSubmission?: () => void,
  ): Promise<VaultDisbursement> {
    let d = this.mustGet(value.id, value.tenantId);
    if (d.status !== "PENDING") return d;
    this.assertAdapter(d);
    this.allow("INSPECT");
    const token = randomUUID(),
      at = this.now();
    if (
      !this.d.repo.claim(
        d.id,
        d.revision,
        at,
        iso(
          new Date(
            this.d.clock.now().getTime() + (this.d.options.leaseMs ?? 60_000),
          ),
        ),
        token,
      )
    )
      return d;
    try {
      if (d.attempts.at(-1)?.state === "DISPATCHING") {
        d = this.observe(d, "UNKNOWN", "RELAYER_TIMEOUT");
      }
      const paid = await this.d.vault.paidAmount(disbursementIdBytes32(d.id));
      if (paid > 0n) return await this.recover(d);
      const attempt = d.attempts.at(-1);
      if (attempt && ["ACCEPTED", "UNKNOWN"].includes(attempt.state)) {
        if (!attempt.submissionId) return d; // absence of a provider ID is no proof of no payment
        const status = await this.d.submitter.status(attempt.submissionId);
        // A generic provider "failed" is not authenticated proof that it cannot land.
        if (status.state === "failed")
          return attempt.state === "UNKNOWN"
            ? d
            : this.observe(d, "UNKNOWN", "EVIDENCE_UNAVAILABLE");
        if (status.state === "pending") return d;
        const receipt = await this.d.vault.inspect(status.txHash);
        if (receipt.kind === "not_found") return d;
        if (receipt.confirmations < BigInt(this.d.options.minConfirmations))
          return d;
        if (receipt.kind === "reverted") {
          d = this.observe(d, "REVERTED", "SUBMISSION_REVERTED", {
            kind: "REVERTED_ON_CHAIN",
            reference: status.txHash,
            observedAt: this.now(),
          });
          return this.failIfExhausted(d);
        }
        return this.settleReceipt(d, status.txHash, receipt);
      }
      if (inspectionOnly) return d;
      if (hasUnresolvedAttempt(d.attempts)) return d;
      if (d.attempts.length >= (this.d.options.maxAttempts ?? 10))
        return this.failIfExhausted(d);
      this.allow(d.attempts.length ? "RESUBMIT" : "SUBMIT");
      const id32 = disbursementIdBytes32(d.id);
      const sim = await this.d.vault.simulate(
        await this.d.submitter.sender(),
        id32,
        d.to,
        BigInt(d.amountAtomic),
      );
      if (!sim.ok)
        return sim.reason === "AlreadyDisbursed" ? await this.recover(d) : d;
      d = this.apply(
        d,
        { type: "START_ATTEMPT", attemptId: randomUUID(), at: this.now() },
        token,
      );
      try {
        onSubmission?.();
        const ack = await this.d.submitter.submit(
          d.vault.address,
          this.d.vault.encodeDisburse(id32, d.to, BigInt(d.amountAtomic)),
        );
        return this.observe(d, "ACCEPTED", null, null, ack.submissionId);
      } catch (e) {
        // Only the adapter's explicit, definite pre-acceptance rejection can close this call.
        if (e instanceof SubmissionRejected) {
          d = this.observe(d, "REJECTED", "SUBMISSION_REJECTED", {
            kind: "REJECTED_BY_PROVIDER",
            reference: `rejection:${d.attempts.at(-1)!.id}`,
            observedAt: this.now(),
          });
          return this.failIfExhausted(d);
        }
        return this.observe(d, "UNKNOWN", "RELAYER_TIMEOUT");
      }
    } finally {
      this.d.repo.finish(
        d.id,
        token,
        iso(new Date(this.d.clock.now().getTime() + this.d.options.pollMs)),
      );
    }
  }
  private async recover(d: VaultDisbursement): Promise<VaultDisbursement> {
    const id32 = disbursementIdBytes32(d.id);
    // The index is not proof by itself: whatever it names still has to match the receipt below. A miss falls back to
    // the bounded node search, and no evidence at all keeps the reservation uncertain as before.
    const indexed = this.d.index?.findDisbursed({
      network: this.identity.asset.network,
      vault: this.identity.address,
      asset: this.identity.asset.contract,
      disbursementId: id32,
    });
    const found =
      indexed ?? (await this.d.vault.findDisbursed(id32, this.d.repo.work(d.id).fromBlock));
    if (!found?.txHash || found.blockNumber === null) return d;
    const receipt = await this.d.vault.inspect(found.txHash);
    if (
      receipt.kind !== "mined" ||
      receipt.blockNumber !== found.blockNumber ||
      receipt.confirmations < BigInt(this.d.options.minConfirmations)
    )
      return d;
    return this.settleReceipt(d, found.txHash, receipt);
  }
  private settleReceipt(
    d: VaultDisbursement,
    transactionId: string,
    receipt: Extract<
      Awaited<ReturnType<VaultPort["inspect"]>>,
      { kind: "mined" }
    >,
  ): VaultDisbursement {
    const event = receipt.disbursed.find((e) =>
      sameHex(e.disbursementId, disbursementIdBytes32(d.id)),
    );
    if (
      !event ||
      !sameAddress(event.to, d.to, d.vault.asset.family) ||
      event.amount !== BigInt(d.amountAtomic)
    ) {
      return d.attempts.at(-1)?.state === "ACCEPTED"
        ? this.observe(d, "UNKNOWN", "RECEIPT_MISMATCH")
        : d;
    }
    const evidence: SettlementEvidence = {
      terms: vaultPaymentTerms(d),
      transactionId,
      position:
        receipt.blockNumber.toString() as SettlementEvidence["position"],
      eventIndex: event.eventIndex,
      finalized: true,
      observedAt: this.now(),
    };
    const unresolved = d.attempts.find((a) =>
      ["DISPATCHING", "ACCEPTED", "UNKNOWN"].includes(a.state),
    );
    return this.apply(d, {
      type: "SETTLE",
      at: this.now(),
      attemptId: unresolved?.id ?? null,
      evidence,
    });
  }
  private observe(
    d: VaultDisbursement,
    state: "ACCEPTED" | "UNKNOWN" | "REJECTED" | "REVERTED",
    failureCode: VaultDisbursement["attempts"][number]["failureCode"],
    closure: VaultDisbursement["attempts"][number]["closure"] = null,
    submissionId = d.attempts.at(-1)!.submissionId,
  ): VaultDisbursement {
    return this.apply(d, {
      type: "OBSERVE_ATTEMPT",
      at: this.now(),
      attemptId: d.attempts.at(-1)!.id,
      state,
      failureCode,
      closure,
      submissionId,
    });
  }
  private failIfExhausted(d: VaultDisbursement): VaultDisbursement {
    return d.attempts.length >= (this.d.options.maxAttempts ?? 10) &&
      !hasUnresolvedAttempt(d.attempts)
      ? this.apply(d, {
          type: "DECLARE_FAILED",
          at: this.now(),
          failureCode: "EXECUTION_EXHAUSTED",
          allSubmissionsClosed: true,
        })
      : d;
  }
  private apply(
    d: VaultDisbursement,
    event: VaultEvent,
    leaseToken?: string,
  ): VaultDisbursement {
    const next = this.d.repo.apply(d, event, leaseToken);
    this.d.events?.emit({
      type: "vault.disbursement.transition",
      severity: next.status === "FAILED" ? "error" : "info",
      subject: next.id,
      summary: `Vault ${event.type}: ${next.status}`,
      data: {
        disbursementId: next.id,
        status: next.status,
        revision: next.revision,
      },
    });
    return next;
  }
  private assertAdapter(d: VaultDisbursement) {
    // Frozen payments from a previous address require their original adapter; never submit through the new vault.
    // The logical vault, its version and the tenant must match as well: the same address can be registered again.
    if (
      d.vault.vaultId !== this.identity.vaultId ||
      d.vault.version !== this.identity.version ||
      (this.d.tenantId !== undefined && d.tenantId !== this.d.tenantId) ||
      !sameAddress(
        d.vault.address,
        this.identity.address,
        d.vault.asset.family,
      ) ||
      !sameAsset(d.vault.asset, this.identity.asset)
    )
      throw new DomainError(
        "SERVICE_UNAVAILABLE",
        "original vault adapter unavailable",
      );
  }
  /**
   * Explicit, verified release of a FAILED obligation's HELD reservation. Only NO_LIABILITY is verifiable
   * here: the chain must show the id unpaid at this moment. REFUND_CONFIRMED needs a trusted refund adapter and
   * is not offered. Operator-side only (no route: INF-02 authorizes). The commercial reference stays used, so a
   * released obligation never allows a second payout for it.
   */
  async releaseReservation(
    id: string,
    reference: string,
    tenantId?: string,
  ): Promise<VaultDisbursement> {
    if (
      typeof reference !== "string" ||
      reference.trim() !== reference ||
      reference.length < 1 ||
      reference.length > 256
    )
      throw new DomainError("INVALID_INPUT", "release reference is required");
    const d = this.mustGet(id, tenantId);
    if (
      d.status !== "FAILED" ||
      d.reservation.state !== "HELD" ||
      hasUnresolvedAttempt(d.attempts)
    )
      throw new DomainError(
        "INVALID_STATE_TRANSITION",
        "only a FAILED obligation with a HELD reservation can be released",
      );
    this.assertAdapter(d);
    this.allow("INSPECT");
    if ((await this.d.vault.paidAmount(disbursementIdBytes32(d.id))) > 0n)
      throw new DomainError(
        "INVALID_STATE_TRANSITION",
        "the payout exists on chain: reconcile it, do not release",
      );
    try {
      return this.apply(d, {
        type: "RELEASE_RESERVATION",
        at: this.now(),
        reason: "NO_LIABILITY",
        reference,
      });
    } catch (e) {
      if (e instanceof ConcurrentUpdateError)
        throw new DomainError("SERVICE_UNAVAILABLE", "disbursement changed concurrently");
      throw e;
    }
  }
  view(id: string, tenantId?: string) {
    const d = this.mustGet(id, tenantId);
    return {
      disbursement: d,
      links: {
        tx: d.evidence
          ? `${this.d.network.explorer}/tx/${d.evidence.transactionId}`
          : null,
      },
      events: this.d.repo.events(d.id),
    };
  }
  mustGet(id: string, tenantId?: string): VaultDisbursement {
    try {
      parseId("vaultDisbursement", id);
    } catch {
      throw new DomainError("INVALID_INPUT");
    }
    const d = this.d.repo.get(id);
    if (!d || (tenantId !== undefined && d.tenantId !== tenantId))
      throw new DomainError("NOT_FOUND");
    return d;
  }
}
