/** Canonical vault contracts are owned by Core; no local payment state machine. */
export type {
  VaultDisbursement,
  VaultIdentity,
  VaultEvent,
} from "tilcai-core/vault";
export { deriveVaultExecution } from "tilcai-core/vault";
