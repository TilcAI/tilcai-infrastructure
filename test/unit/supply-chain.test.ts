import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

// SEC-16: what gets installed, built and run is pinned in the repository, so a review describes what is deployed.
// These checks read the files only: they never pull an image or call a registry.
const root = new URL("../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8").replace(/\r\n/g, "\n");
const DIGEST = /@sha256:[0-9a-f]{64}$/;

const nvmrc = read(".nvmrc").trim();
const dockerfile = read("deploy/Dockerfile");
const workflow = read(".github/workflows/ci-cd.yml");

/** The default value of each `ARG NAME=value` of the Dockerfile. */
const dockerArgs = Object.fromEntries([...dockerfile.matchAll(/^ARG (\w+)=(\S+)$/gm)].map((m) => [m[1]!, m[2]!]));

test("supply chain: npm and package-lock.json are the only lockfile", () => {
  for (const other of ["pnpm-lock.yaml", "yarn.lock", "bun.lockb"]) assert.equal(existsSync(new URL(other, root)), false, `${other} next to package-lock.json`);
  assert.equal(JSON.parse(read("package-lock.json")).lockfileVersion, 3);
});

test("supply chain: direct dependencies are exact versions", () => {
  const pkg = JSON.parse(read("package.json"));
  for (const [name, spec] of Object.entries<string>({ ...pkg.dependencies, ...pkg.devDependencies })) {
    // An npm: alias pins the same way (tilcai-core: npm:@tilcai/core@x.y.z).
    assert.match(spec, /^(npm:@?[\w./-]+@)?\d+\.\d+\.\d+$/, `${name}: ${spec}`);
  }
});

test("supply chain: one exact Node version for .nvmrc, engines, CI and the image", () => {
  assert.match(nvmrc, /^\d+\.\d+\.\d+$/, ".nvmrc holds an exact version");
  const major = nvmrc.split(".")[0];
  assert.equal(JSON.parse(read("package.json")).engines.node, `>=${major}.0.0 <${Number(major) + 1}`);
  assert.match(dockerArgs.NODE_IMAGE ?? "", new RegExp(`^node:${nvmrc.replace(/\./g, "\\.")}-bookworm-slim@sha256:`));
  assert.match(workflow, /node-version-file: tilcai-infrastructure\/\.nvmrc/);
  assert.doesNotMatch(workflow, /^\s*node-version:/m, "a literal node-version drifts from .nvmrc");
});

test("supply chain: every base image of the API is pinned by digest", () => {
  const froms = [...dockerfile.matchAll(/^FROM (\S+)/gm)].map((m) => m[1]!);
  assert.ok(froms.length >= 2);
  for (const from of froms) {
    const image = from.replace(/^\$\{(\w+)\}$/, (_, name: string) => dockerArgs[name] ?? from);
    assert.match(image, DIGEST, `FROM ${from}`);
  }
});

test("supply chain: the image installs runtime dependencies only, without install scripts", () => {
  const install = dockerfile.match(/^RUN .*npm ci.*$/m)?.[0] ?? "";
  assert.match(install, /--omit=dev/);
  assert.match(install, /--ignore-scripts/);
  // The container starts with `node --import tsx` (deploy/entrypoint.sh): tsx is a runtime dependency.
  assert.match(read("deploy/entrypoint.sh"), /node --import tsx/);
  const pkg = JSON.parse(read("package.json"));
  assert.ok(pkg.dependencies.tsx, "tsx must be in dependencies");
  assert.equal(pkg.devDependencies.tsx, undefined);
});

test("supply chain: deployment manifests pin third-party images by digest", () => {
  const manifests = ["deploy/docker-compose.yml", "deploy/docker-compose.mainnet.yml", "deploy/server/compose.yml", "deploy/cloud-run/relayer.service.yaml", "deploy/cloud-run/tilcai.service.yaml"];
  let checked = 0;
  for (const path of manifests) {
    for (const [, image] of read(path).matchAll(/^\s*image:\s*(\S+)/gm)) {
      // Our own images are chosen per release (a variable or a placeholder the operator fills in): not third-party pins.
      if (image!.includes("${") || /^REGION-|\/tilcai\/(tilcai|relayer):/.test(image!)) continue;
      assert.match(image!, DIGEST, `${path}: ${image}`);
      checked++;
    }
  }
  assert.ok(checked >= 5, `only ${checked} third-party images found`);
});

test("supply chain: every GitHub Action is pinned to a commit", () => {
  const uses = [...workflow.matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)].map((m) => m[1]!);
  assert.ok(uses.length >= 3);
  for (const action of uses) assert.match(action, /@[0-9a-f]{40}$/, action);
});

test("supply chain: publication and deployment stay switched off", () => {
  // Re-enabling them is a separately approved release change, never a side effect of pinning.
  const off = (marker: string) => {
    const at = workflow.indexOf(marker);
    assert.ok(at >= 0, `${marker} not found`);
    assert.match(workflow.slice(at, at + 300), /if: \$\{\{ false \}\}/, `${marker} is not disabled`);
  };
  off("- uses: docker/login-action@");
  off("- name: Publish verified image");
  off("  deploy:\n");
});
