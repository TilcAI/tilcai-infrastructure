import type { VaultSubmissionStatus, VaultSubmitter } from "./ports.ts";

/**
 * Stands in for the relayer when a runtime has none for a network: it lets GET and inspection read the chain through
 * the vault adapter. It can never send, and it knows nothing about a submission, so an accepted attempt stays as it
 * is. Services built with it also have ADMIT/SUBMIT/RESUBMIT closed, so no code path reaches `submit`.
 */
export class ReadOnlyVaultSubmitter implements VaultSubmitter {
  readonly name = "read-only";
  async sender(): Promise<string> {
    throw new Error("read-only vault service has no relayer");
  }
  async submit(): Promise<{ submissionId: string }> {
    throw new Error("read-only vault service cannot submit");
  }
  async status(): Promise<VaultSubmissionStatus> {
    return { state: "pending" };
  }
}
