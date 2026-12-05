import { scrubText } from "../../shared/scrub.ts";

/**
 * What each event type may carry. A key that is not listed is dropped, so a new field or a nested secret never reaches the
 * dashboard by default: whoever adds it must say so here. "all" is for types whose payload is operational and has no person
 * in it (host snapshot, relayer webhook); they still pass the secret filters below.
 * Personal data does not belong here: `qr.paid` keeps the payer's bank, not the payer's name.
 */
const ALLOWED: Record<string, readonly string[] | "all"> = {
  "system.started": "all",
  "system.stopping": ["role", "pid", "signal"],
  "resources.snapshot": "all",
  "alert.raised": ["code"],
  "alert.cleared": ["code", "since"],
  "api.request_rejected": ["route", "status", "code", "detail", "repeatedSinceLast"],
  "monitor.gap": ["sink", "fromSeq", "toSeq", "count", "pendingMaxDays"],
  "crosschain.payment.transition": ["paymentId", "from", "to", "paymentState", "note", "mode", "orderId", "payer", "burnTxHash", "mintTxHash", "attempts", "failureCode", "lastError"],
  "crosschain.payment.uncertain": ["paymentId", "state", "error", "attempts"],
  "vault.disbursement.transition": ["disbursementId", "from", "to", "note", "recipient", "amount", "reference", "submissionId", "txHash", "explorer", "attempts", "failureCode", "lastError"],
  "vault.disbursement.uncertain": ["disbursementId", "state", "error", "attempts"],
  "vault.disbursement.rejected": ["disbursementId", "code", "reason", "amount", "recipient", "reference"],
  "account.transition": ["accountId", "tenantId", "network", "address", "from", "to", "note", "deployTxHash"],
  "account.deploy_delayed": ["accountId", "tenantId", "network", "address", "attempts", "lastError"],
  "relayer.transaction_update": "all",
  "relayer.state_update": "all",
  "relayer.notification": "all",
  "qr.token_issued": ["tokenId", "name", "expiresAt"],
  "qr.created": ["qrId", "amount", "currency", "description", "deviceId", "modifyAmount", "multiUse", "expiresAt"],
  "qr.paid": ["qrId", "paymentId", "amount", "currency", "payerBank", "description"],
  "qr.expired": ["qrId", "amount", "description", "expiresAt"],
  "qr.callback_delivered": ["qrId", "paymentId", "attempts", "url"],
  "qr.callback_failed": ["qrId", "paymentId", "attempts", "final", "error", "url"],
  "qr.collection_created": ["id", "provider", "providerRef", "amount", "currency", "attempts"],
  "qr.collection_paid": ["id", "provider", "providerRef", "status", "amount", "paidAmount", "reference", "bankStatus", "reconciliation", "note"],
  "qr.collection_closed": ["id", "provider", "providerRef", "status", "amount", "paidAmount", "reference", "bankStatus", "reconciliation", "note"],
  "qr.provider_failed": ["attempts", "operationId"],
};
/** Keys whose value is free text from a provider, a library or a person. Only these may drop a long hex run too. */
const FREE_TEXT = new Set(["error", "lastError", "note", "detail", "reason", "message", "summary"]);
const SECRET_NAME = /(secret|password|private|authorization|api[_-]?key|token|signature)$/i;

/** The data of an event reduced to what its type allows, with secrets by name or shape removed. JSON-safe. */
export function allowData(type: string, data: Record<string, unknown>): Record<string, unknown> {
  const rule = ALLOWED[type];
  const kept: Record<string, unknown> = {};
  if (rule === "all") Object.assign(kept, data);
  else if (rule) for (const k of rule) if (k in data) kept[k] = data[k];
  return JSON.parse(
    JSON.stringify(kept, (key, value) => {
      if (typeof value === "bigint") return value.toString();
      if (SECRET_NAME.test(key) && typeof value === "string") return "[redacted]";
      if (typeof value === "string") return scrubText(value, { hex: FREE_TEXT.has(key) });
      return value;
    }),
  ) as Record<string, unknown>;
}
