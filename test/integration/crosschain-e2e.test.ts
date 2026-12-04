import { test } from "node:test";
import assert from "node:assert/strict";
import { createAppContext } from "../../src/app-context.ts";
import { loadEnv } from "../../src/config/env.ts";

test("beta does not compose the retired EVM to Stellar sender", () => {
  const ctx = createAppContext("test", loadEnv({ DATABASE_PATH: ":memory:", LOG_LEVEL: "fatal" }));
  try { assert.equal(ctx.crosschain, null); assert.deepEqual(ctx.vaults, {}); }
  finally { ctx.resources.stop(); ctx.db.close(); }
});
