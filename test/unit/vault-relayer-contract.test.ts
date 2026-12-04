import test from "node:test";
import assert from "node:assert/strict";
import { RelayerEvmSubmitter } from "../../src/modules/crosschain/adapters/evm-relayer.ts";
import { RelayerStellarSubmitter } from "../../src/modules/stellar/relayer-submitter.ts";
import { RelayerClient } from "../../src/modules/relayer/client.ts";
import { SubmissionRejected } from "../../src/modules/crosschain/ports.ts";
import { networks } from "../../src/config/networks.ts";
import { loadEnv } from "../../src/config/env.ts";
import { VAULT } from "../support/vault-fakes.ts";
for (const code of [400, 401, 403, 404, 408, 409, 422, 429, 500, 503])
  test(`relayer HTTP ${code}: only definite pre-acceptance errors close an attempt`, async () => {
    const client = new RelayerClient(
      "http://relayer.test",
      "fixture",
      async () =>
        new Response(JSON.stringify({ error: "fixture error" }), {
          status: code,
        }),
    );
    const evm = new RelayerEvmSubmitter(client, "evm");
    const stellar = new RelayerStellarSubmitter(
      client,
      "stellar",
      networks(loadEnv({})).stellarTestnet,
    );
    for (const promise of [
      evm.submit(VAULT, "0x00"),
      stellar.invoke("fixture", "disburse", []),
    ]) {
      await assert.rejects(
        promise,
        (e: unknown) =>
          e instanceof SubmissionRejected ===
          [400, 401, 403, 404, 422].includes(code),
      );
    }
  });
