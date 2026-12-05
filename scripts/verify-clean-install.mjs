#!/usr/bin/env node
// SEC-16: install the committed HEAD from scratch, the way CI and the image do, and run lint, typecheck and tests on it.
// A developer's node_modules can hide what a clean install breaks (a tilcai-core linked to a local checkout, packages
// left over from another lockfile): this runs in a throwaway worktree, never in the current one.
//
//   NODE_AUTH_TOKEN=<token with read:packages> npm run verify:clean
//
// Uncommitted changes are not included on purpose: the result describes a commit.
import { execFileSync, spawnSync } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fail = (message) => {
  console.error(`verify:clean: ${message}`);
  process.exitCode = 1;
};

const repo = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
const nvmrc = readFileSync(join(repo, ".nvmrc"), "utf8").trim();
if (process.versions.node !== nvmrc) console.warn(`verify:clean: Node ${process.versions.node}, .nvmrc says ${nvmrc} (CI and the image use ${nvmrc})`);
if (!process.env.NODE_AUTH_TOKEN) {
  fail("NODE_AUTH_TOKEN is empty: @tilcai/core comes from GitHub Packages and needs a token with read:packages");
  process.exit();
}

const dir = mkdtempSync(join(tmpdir(), "tilcai-clean-"));
const tree = join(dir, "tilcai-infrastructure");
execFileSync("git", ["worktree", "add", "--detach", tree, head], { cwd: repo, stdio: "ignore" });
// npm on Windows is a .cmd script: it needs a shell there.
const run = (args) => spawnSync("npm", args, { cwd: tree, stdio: "inherit", shell: process.platform === "win32" }).status === 0;
try {
  console.log(`verify:clean: ${head.slice(0, 12)} in ${tree}`);
  if (!run(["ci", "--ignore-scripts", "--no-audit", "--no-fund"])) throw new Error("npm ci failed");

  // The published package, as the lockfile pins it: not a link to a sibling checkout.
  const core = join(tree, "node_modules", "tilcai-core");
  if (lstatSync(core).isSymbolicLink()) throw new Error("node_modules/tilcai-core is a link, not the published package");
  const installed = JSON.parse(readFileSync(join(core, "package.json"), "utf8"));
  const locked = JSON.parse(readFileSync(join(tree, "package-lock.json"), "utf8")).packages["node_modules/tilcai-core"];
  if (installed.name !== locked.name || installed.version !== locked.version) {
    throw new Error(`tilcai-core is ${installed.name}@${installed.version}, the lockfile pins ${locked.name}@${locked.version}`);
  }
  console.log(`verify:clean: ${installed.name}@${installed.version} installed from ${locked.resolved}`);

  for (const step of ["lint", "typecheck", "test"]) if (!run(["run", step])) fail(`npm run ${step} failed`);
} catch (e) {
  fail(e instanceof Error ? e.message : String(e));
} finally {
  execFileSync("git", ["worktree", "remove", "--force", tree], { cwd: repo, stdio: "ignore" });
  rmSync(dir, { recursive: true, force: true });
}
if (!process.exitCode) console.log("verify:clean: clean install, lint, typecheck and tests passed");
