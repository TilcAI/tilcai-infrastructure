import assert from "node:assert/strict";
import test from "node:test";
import { parseVaultDisburseInput } from "tilcai-core/vault";
import { vaultRequest } from "../support/vault-fakes.ts";
test("Core consumer uses the current canonical payment schema and rejects replaced wire fields", () => {
  const input = vaultRequest();
  assert.equal(parseVaultDisburseInput(input).amountAtomic, "10500000");
  for (const legacy of [
    { schema: "tilcai-payments-v1" },
    { network: "eip155:43113" },
    { amount: "10.5" },
    { reference: "old" },
    { tenantId: "spoof" },
  ]) {
    assert.throws(() => parseVaultDisburseInput({ ...input, ...legacy }));
  }
});
