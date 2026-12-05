import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, unlinkSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../../src/db/sqlite.ts";

interface Message { type: string; code?: string; id?: string; reference?: string }
function message(child: ChildProcess, type: string): Promise<Message> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error(`child did not send ${type}`)); }, 15_000);
    const receive = (value: Message) => { if (value.type === type) { cleanup(); resolve(value); } };
    const exited = () => { cleanup(); reject(new Error(`child exited before ${type}`)); };
    function cleanup() { clearTimeout(timer); child.off("message", receive); child.off("exit", exited); }
    child.on("message", receive); child.once("exit", exited);
  });
}
async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "tilcai-sec12-"));
  const path = join(dir, "qr.sqlite");
  const children: ChildProcess[] = [];
  openDatabase(path).close();
  t.after(async () => {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) {
      const ended = once(child, "exit"); child.kill(); await ended;
    }
    // Delete only these known files, never recurse through a computed directory.
    for (const file of [path, `${path}-wal`, `${path}-shm`]) if (existsSync(file)) unlinkSync(file);
    rmdirSync(dir);
  });
  const start = async (offset = 0) => {
    const child = fork(new URL("../support/qr-issuance-child.ts", import.meta.url), [path, String(offset)], { execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "pipe", "ipc"] });
    children.push(child);
    let stderr = "";
    child.stderr!.on("data", (chunk) => { stderr += String(chunk); });
    try { await message(child, "ready"); } catch (e) { throw new Error(`${e}: ${stderr}`); }
    return child;
  };
  return { path, start };
}

test("SEC-12: independent API processes share one issuance claim and replay the same collection", { timeout: 30_000 }, async (t) => {
  const f = await fixture(t);
  const first = await f.start(); const second = await f.start();
  const generated = message(first, "generate"); first.send({ type: "start" });
  const correlation = await generated;
  const otherResult = message(second, "result"); let secondGenerations = 0;
  second.on("message", (m: Message) => { if (m.type === "generate") secondGenerations++; });
  second.send({ type: "start" });
  assert.equal((await otherResult).code, "QR_ISSUANCE_IN_PROGRESS");
  assert.equal(secondGenerations, 0);
  const firstResult = message(first, "result"); first.send({ type: "finish" });
  const saved = await firstResult; assert.ok(saved.id);
  const replay = message(second, "result"); second.send({ type: "start" });
  assert.equal((await replay).id, saved.id); assert.equal(secondGenerations, 0);
  const db = openDatabase(f.path);
  try {
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM qr_collections").get()!.n, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM qr_issuance_attempts").get()!.n, 1);
    assert.equal(db.prepare("SELECT provider_reference FROM qr_issuance_attempts").get()!.provider_reference, correlation.reference);
  } finally { db.close(); }
});

test("SEC-12: a killed sender stays reserved after restart instead of generating again", { timeout: 30_000 }, async (t) => {
  const f = await fixture(t); const first = await f.start();
  const generated = message(first, "generate"); first.send({ type: "start" }); await generated;
  const ended = once(first, "exit"); first.kill(); await ended;
  const restarted = await f.start(600_000); let generations = 0;
  restarted.on("message", (m: Message) => { if (m.type === "generate") generations++; });
  const result = message(restarted, "result"); restarted.send({ type: "start" });
  assert.equal((await result).code, "QR_ISSUANCE_UNCERTAIN"); assert.equal(generations, 0);
  const db = openDatabase(f.path);
  try {
    assert.equal(db.prepare("SELECT state FROM qr_issuance_requests").get()!.state, "IN_FLIGHT");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM qr_collections").get()!.n, 0);
  } finally { db.close(); }
});
