import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PAYMENT_STATES, PAYMENT_TRANSITIONS } from "tilcai-core/contracts";
import {
  ATTEMPT_TRANSITIONS,
  parseCapabilityPolicy,
  parsePaymentAsset,
  paymentOperationAllowed,
} from "tilcai-core/payments";
import { computeFee } from "tilcai-core/onramp";
import { parseVaultDisburseInput } from "tilcai-core/vault";
const read = (name: string) =>
  JSON.parse(
    readFileSync(
      new URL(`../fixtures/inf-00/${name}.json`, import.meta.url),
      "utf8",
    ),
  );

test("INF-00: Core 0.3 is the single contract; fixtures encode the actual independent graphs", () => {
  const f = read("uncertainty");
  assert.deepEqual(PAYMENT_STATES, ["PENDING", "SETTLED", "FAILED"]);
  assert.deepEqual(f.obligationTransitions, PAYMENT_TRANSITIONS);
  assert.deepEqual(f.attemptTransitions, ATTEMPT_TRANSITIONS);
  for (const e of f.forbidden)
    assert.ok(
      !(ATTEMPT_TRANSITIONS as Record<string, readonly string[]>)[
        e.from
      ]!.includes(e.to),
    );
});
test("INF-00: synthetic candidate capabilities remain disabled after legacy testnet inspection", () => {
  const f = read("capabilities");
  assert.equal(f.basis.instanceInspected, true);
  assert.match(f.basis.instanceInspectionEvidence, /issuecomment-7365080323$/);
  for (const n of f.networks) {
    parsePaymentAsset(n.asset);
    for (const [name, c] of Object.entries(n.capabilities) as [string, any][]) {
      if (name === "crosschain:stellar") continue;
      const { historicalEvidence, ...policy } = c;
      assert.ok(historicalEvidence.length > 0);
      const parsed = parseCapabilityPolicy(policy);
      for (const op of ["ADMIT", "SUBMIT", "RESUBMIT", "INSPECT"] as const)
        assert.equal(paymentOperationAllowed(parsed, op), false);
      if (["transfer", "onramp"].includes(name))
        assert.equal(parsed.implemented, false);
    }
  }
});
test("INF-00: only canonical v2 request and integer commission vectors", () => {
  const flows = read("flows");
  const policy = read("policy");
  parseVaultDisburseInput(flows.request);
  for (const v of policy.feeVectors)
    assert.equal(computeFee(v.gross, v.feeBps), v.fee);
  assert.equal(policy.productionFeeApproved, false);
  for (const name of ["flows", "policy", "capabilities", "uncertainty"]) {
    const f = read(name);
    assert.equal(f.status, "ACCEPTED");
    assert.equal(f.approval.by, "SaulChoque");
    assert.match(f.schema, /-v2$/);
  }
});

test("INF-00: complete obligation/reservation fixtures parse with published Core", async () => {
  const { parseVaultDisbursement, applyVaultEvent } = await import("tilcai-core/vault");
  const f = read("disbursements");
  assert.equal(f.status, "ACCEPTED");
  for (const snapshot of Object.values(f.valid)) parseVaultDisbursement(snapshot);
  const { pending, unknown, retry, failed, released, settled } = f.valid;
  assert.equal(retry.id, pending.id);
  assert.deepEqual(retry.attempts.map((a: { state: string }) => a.state), ["REJECTED", "DISPATCHING"]);
  assert.equal(failed.reservation.state, "HELD");
  assert.equal(released.reservation.state, "RELEASED");
  assert.equal(settled.reservation.state, "CONSUMED");
  assert.throws(() => applyVaultEvent(unknown, { type: "START_ATTEMPT", at: unknown.updatedAt, attemptId: "forbidden-retry" }));
  assert.throws(() => applyVaultEvent(unknown, { type: "DECLARE_FAILED", at: unknown.updatedAt, failureCode: "EXECUTION_EXHAUSTED", allSubmissionsClosed: true }));
  assert.throws(() => parseVaultDisbursement({ ...settled, evidence: null }));
  assert.throws(() => parseVaultDisbursement({ ...failed, reservation: { ...failed.reservation, state: "RELEASED" } }));
});
