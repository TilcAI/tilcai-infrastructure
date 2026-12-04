import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadEnv } from "../../src/config/env.ts";
import { disbursementIdBytes32 } from "../../src/modules/vault/disbursement-id.ts";
import { BUYER, RELAYER, TENANT, vaultHarness, vaultRequest } from "../support/vault-fakes.ts";

// INF-00 · matriz T1-T11 de la revisión de JHAMILCALI (PR #13) como regresión del modelo de Core 0.3.0.
// Cada fila de transitions.json se conduce con el servicio real y dobles de cadena/relayer: sin red ni fondos.
const matrix = JSON.parse(readFileSync(new URL("../fixtures/inf-00/transitions.json", import.meta.url), "utf8"));
type H = ReturnType<typeof vaultHarness>;
const AMOUNT = 10_500_000n;
const MINUTE = 60_000;

const admit = async (h: H) => (await h.svc.create(vaultRequest(), TENANT)).disbursement;
const sub = (h: H, id: string) => h.svc.mustGet(id).attempts.at(-1)!.submissionId as string;
const txOf = (h: H, id: string) => (h.submitter.statuses.get(sub(h, id)) as { txHash: `0x${string}` }).txHash;
/** Deja el intento aceptado y minado, pero con un recibo sin el evento esperado. */
const mineWithoutEvent = (h: H, id: string) => {
  h.submitter.mine(sub(h, id));
  const tx = txOf(h, id);
  const mined = h.vault.txs.get(tx) as any;
  h.vault.txs.set(tx, { ...mined, disbursed: [] });
  return { tx, mined };
};

/** Cada función prepara el escenario y devuelve el id de la obligación. */
const drive: Record<string, (h: H) => Promise<string>> = {
  T1: async (h) => {
    h.submitter.autoMine = false;
    const d = await admit(h);
    await h.svc.step(d);
    return d.id;
  },
  T2: async (h) => {
    h.submitter.failNextSubmit = "ambiguous";
    const d = await admit(h);
    await h.svc.step(d);
    return d.id;
  },
  T3: async (h) => {
    const d = await admit(h);
    h.vault.execute(RELAYER, h.vault.encodeDisburse(disbursementIdBytes32(d.id), BUYER, AMOUNT));
    await h.svc.step(d);
    return d.id;
  },
  T4: async (h) => {
    h.submitter.failNextSubmit = "rejected";
    const d = await admit(h);
    await h.svc.step(d);
    return d.id;
  },
  T5: async (h) => {
    h.submitter.autoMine = false;
    const d = await admit(h);
    await h.svc.step(d);
    mineWithoutEvent(h, d.id);
    await h.svc.step(h.svc.mustGet(d.id));
    return d.id;
  },
  T6: async (h) => {
    const d = await admit(h);
    await h.drive(d.id);
    return d.id;
  },
  T7a: async (h) => {
    h.submitter.failNextSubmit = "rejected";
    const d = await admit(h);
    await h.svc.step(d);
    assert.equal(h.svc.mustGet(d.id).status, "PENDING", "un rechazo explícito no agota diez intentos");
    await h.drive(d.id);
    return d.id;
  },
  T7b: async (h) => {
    h.submitter.autoMine = false;
    const d = await admit(h);
    await h.svc.step(d);
    h.submitter.statuses.set(sub(h, d.id), { state: "failed", reason: "no autenticado" });
    await h.svc.step(h.svc.mustGet(d.id));
    return d.id;
  },
  T7c: async (h) => {
    h.submitter.autoMine = false;
    const d = await admit(h);
    await h.svc.step(d);
    h.vault.paused = true;
    h.submitter.mine(sub(h, d.id));
    await h.svc.step(h.svc.mustGet(d.id));
    h.vault.paused = false;
    h.submitter.autoMine = true;
    await h.drive(d.id);
    return d.id;
  },
  T8: async (h) => {
    h.submitter.failNextSubmit = "ambiguous";
    const d = await admit(h);
    await h.svc.step(d);
    for (const wait of [61_000, 10 * MINUTE, 10 * MINUTE]) {
      h.clock.advance(wait);
      await h.svc.step(h.svc.mustGet(d.id));
      await h.svc.processDue();
    }
    return d.id;
  },
  T9: async (h) => {
    h.submitter.failNextSubmit = "lost";
    const d = await admit(h);
    await h.svc.step(d);
    assert.equal(h.svc.mustGet(d.id).attempts[0]!.state, "UNKNOWN", "sin respuesta: el intento queda UNKNOWN antes de la evidencia");
    await h.svc.step(h.svc.mustGet(d.id));
    return d.id;
  },
  T10: async (h) => {
    h.submitter.autoMine = false;
    const d = await admit(h);
    await h.svc.step(d);
    const { tx, mined } = mineWithoutEvent(h, d.id);
    await h.svc.step(h.svc.mustGet(d.id));
    assert.equal(h.svc.mustGet(d.id).attempts[0]!.state, "UNKNOWN", "la discrepancia deja el intento UNKNOWN");
    h.vault.txs.set(tx, mined); // el evento esperado vuelve a verse
    await h.svc.step(h.svc.mustGet(d.id));
    return d.id;
  },
  T11: async (h) => {
    h.submitter.autoMine = false;
    const d = await admit(h);
    await h.svc.step(d);
    h.submitter.statuses.set(sub(h, d.id), { state: "failed", reason: "no autenticado" });
    for (let i = 0; i < 5; i++) {
      h.clock.advance(4 * MINUTE);
      await h.svc.step(h.svc.mustGet(d.id));
      await h.svc.processDue();
    }
    return d.id;
  },
};

test("INF-00 T1-T11: cada fila de la matriz tiene su escenario y viceversa", () => {
  assert.deepEqual(Object.keys(drive).sort(), matrix.rows.map((r: any) => r.id).sort());
  assert.equal(new Set(matrix.rows.map((r: any) => r.id)).size, matrix.rows.length);
});

for (const row of matrix.rows as { id: string; scenario: string; legacy: string; expect: any }[]) {
  test(`INF-00 ${row.id} (${row.legacy}): ${row.scenario}`, async () => {
    const h = vaultHarness(row.id === "T4" ? { maxAttempts: 1 } : {});
    const id = await drive[row.id]!(h);
    const d = h.svc.mustGet(id);
    const e = row.expect;
    assert.equal(d.status, e.status, "estado de la obligación");
    assert.deepEqual(d.attempts.map((a) => a.state), e.attempts, "estados de los intentos");
    assert.deepEqual(d.attempts.map((a) => a.failureCode), e.failureCodes, "códigos de fallo");
    assert.deepEqual(d.attempts.map((a) => a.closure?.kind ?? null), e.closures, "cierres");
    assert.equal(h.submitter.submits.length, e.submits, "envíos al relayer");
    assert.equal(d.reservation.state, e.reservation, "reserva");
    if (e.submissionIdPresent !== undefined) assert.equal(d.attempts.at(-1)!.submissionId !== null, e.submissionIdPresent);
    if (e.obligationFailureCode) assert.equal(d.failureCode, e.obligationFailureCode);
    if (e.sameObligationId) assert.equal(d.id, id);
    if (e.evidence) {
      assert.equal(d.evidence?.eventIndex, e.evidence.eventIndex);
      assert.equal(d.evidence?.finalized, e.evidence.finalized);
    }
    if (d.status !== "SETTLED") assert.equal(d.evidence, null, "sin liquidación no hay evidencia");
  });
}

test("INF-00 T8/T11: mientras persiste la incertidumbre no hay otro intento ni un fallo definitivo, ni siquiera agotando maxAttempts", async () => {
  const h = vaultHarness({ maxAttempts: 1 });
  h.submitter.failNextSubmit = "ambiguous";
  const d = await admit(h);
  await h.svc.step(d);
  for (let i = 0; i < 4; i++) {
    h.clock.advance(15 * MINUTE);
    await h.svc.step(h.svc.mustGet(d.id));
    await h.svc.processDue();
  }
  const after = h.svc.mustGet(d.id);
  assert.equal(after.status, "PENDING", "UNKNOWN bloquea DECLARE_FAILED");
  assert.equal(after.attempts.length, 1, "UNKNOWN bloquea START_ATTEMPT");
  assert.equal(h.submitter.submits.length, 0);
  assert.equal(after.reservation.state, "HELD");
});

test("INF-00 finalidad: por debajo del mínimo de confirmaciones no se liquida", async () => {
  const h = vaultHarness(); // minConfirmations = 1 en el arnés
  h.submitter.autoMine = false;
  const d = await admit(h);
  await h.svc.step(d);
  h.submitter.mine(sub(h, d.id));
  const tx = txOf(h, d.id);
  const mined = h.vault.txs.get(tx) as any;
  h.vault.txs.set(tx, { ...mined, confirmations: 0n });
  const early = await h.svc.step(h.svc.mustGet(d.id));
  assert.equal(early.status, "PENDING");
  assert.equal(early.evidence, null);
  assert.equal(early.attempts[0]!.state, "ACCEPTED");
  h.vault.txs.set(tx, { ...mined, confirmations: 1n });
  const final = await h.svc.step(h.svc.mustGet(d.id));
  assert.equal(final.status, "SETTLED");
  assert.equal(final.evidence?.finalized, true);
});

test("INF-00 finalidad: una reversión tampoco cierra el intento antes del mínimo de confirmaciones", async () => {
  const h = vaultHarness();
  h.submitter.autoMine = false;
  const d = await admit(h);
  await h.svc.step(d);
  h.vault.paused = true;
  h.submitter.mine(sub(h, d.id));
  const tx = txOf(h, d.id);
  const reverted = h.vault.txs.get(tx) as any;
  assert.equal(reverted.kind, "reverted");
  h.vault.txs.set(tx, { ...reverted, confirmations: 0n });
  assert.equal((await h.svc.step(h.svc.mustGet(d.id))).attempts[0]!.state, "ACCEPTED", "sin confirmaciones no se cierra");
  h.vault.txs.set(tx, { ...reverted, confirmations: 1n });
  assert.equal((await h.svc.step(h.svc.mustGet(d.id))).attempts[0]!.state, "REVERTED");
});

test("INF-00 finalidad: el criterio documentado coincide con la configuración por defecto", () => {
  const f = matrix.finality;
  const env = loadEnv({});
  assert.equal(env.EVM_MIN_CONFIRMATIONS, f.evm.default);
  assert.equal(env.EVM_MIN_CONFIRMATIONS_MAINNET, f.evm.default);
  const example = readFileSync(new URL("../../.env.example", import.meta.url), "utf8");
  for (const name of f.evm.variables) assert.match(example, new RegExp(`^${name}=${f.evm.default}$`, "m"), `${name} en .env.example`);
  // Stellar is archived and is not composed by the beta runtime.
  assert.equal(f.verifiedOnInstance, false, "la instancia real no se ha leído");
});
