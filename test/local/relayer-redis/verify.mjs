import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const compose = readFileSync(new URL("../../../deploy/server/compose.yml", import.meta.url), "utf8");
const image = compose.match(/^    image: (redis:\S+@sha256:[a-f0-9]{64})\s*$/m)?.[1];
assert.ok(image, "use the Redis image pinned by the server Compose");
const entrypoint = fileURLToPath(new URL("../../../deploy/server/redis-entrypoint.sh", import.meta.url));
const prefix = `tilcai-sec11-${randomUUID().slice(0, 12)}`;
const password = randomBytes(32).toString("hex");
const storage = `${prefix}-storage`;
const outside = `${prefix}-outside`;
const subnet = `198.18.${randomBytes(1)[0]}`;
const data = `${prefix}-data`;
const restored = `${prefix}-restored`;
const backup = `${prefix}-backup`;
const damaged = `${prefix}-damaged`;
const primary = `${prefix}-primary`;
const replacement = `${prefix}-replacement`;
const rejectedRestore = `${prefix}-rejected-restore`;
const runEnv = { RELAYER_REDIS_PASSWORD: password, RELAYER_REDIS_MAXMEMORY: "32mb" };
const mountEntrypoint = `type=bind,src=${entrypoint},dst=/test/entrypoint.sh,readonly`;

function docker(args, env = {}) {
  const result = spawnSync("docker", args, { encoding: "utf8", env: { ...process.env, ...env }, timeout: 60_000 });
  if (result.error) throw result.error;
  return { status: result.status, output: `${result.stdout}${result.stderr}`.trim() };
}
function ok(args, env) {
  const result = docker(args, env);
  assert.equal(result.status, 0, result.output);
  return result.output;
}
const mountData = (volume) => `type=volume,src=${volume},dst=/data`;
function start(name, volume) {
  ok(["run", "-d", "--name", name, "--network", storage, "--mount", mountEntrypoint, "--mount", mountData(volume), "--tmpfs", "/run/tilcai-redis:mode=0700",
    "-e", "RELAYER_REDIS_PASSWORD", "-e", "RELAYER_REDIS_MAXMEMORY", "--entrypoint", "/bin/sh", image, "/test/entrypoint.sh"], runEnv);
}
function redis(name, args, auth = password) {
  return docker(["exec", "-e", "REDISCLI_AUTH", name, "redis-cli", "--no-auth-warning", "--raw", "-e", "--user", "relayer", ...args], { REDISCLI_AUTH: auth });
}
async function waitForRedis(name) {
  for (let attempt = 0; attempt < 30; attempt++) {
    const response = redis(name, ["PING"]);
    if (response.status === 0 && response.output === "PONG") return;
    await new Promise((done) => setTimeout(done, 500));
  }
  throw new Error(ok(["logs", name]));
}
const getStatus = (name) => redis(name, ["HGET", "relayer:tx:synthetic", "status"]);

try {
  for (const overrides of [{ RELAYER_REDIS_PASSWORD: "short" }, { RELAYER_REDIS_MAXMEMORY: "0" }]) {
    const rejected = docker(["run", "--rm", "--network", "none", "--mount", mountEntrypoint,
      "-e", "RELAYER_REDIS_PASSWORD", "-e", "RELAYER_REDIS_MAXMEMORY", "--entrypoint", "/bin/sh", image, "/test/entrypoint.sh"], { ...runEnv, ...overrides });
    assert.equal(rejected.status, 78, rejected.output);
  }

  ok(["network", "create", "--internal", "--subnet", `${subnet}.0/28`, storage]);
  ok(["network", "create", "--internal", "--subnet", `${subnet}.16/28`, outside]);
  for (const volume of [data, backup, restored, damaged]) ok(["volume", "create", volume]);
  start(primary, data);
  await waitForRedis(primary);
  const peer = docker(["run", "--rm", "--network", storage, "-e", "REDISCLI_AUTH", image,
    "redis-cli", "--no-auth-warning", "-e", "--user", "relayer", "-h", primary, "PING"], { REDISCLI_AUTH: password });
  assert.deepEqual(peer, { status: 0, output: "PONG" });
  assert.match(docker(["exec", primary, "redis-cli", "-e", "PING"]).output, /NOAUTH/);
  assert.match(redis(primary, ["PING"], "wrong").output, /WRONGPASS/);
  for (const command of [["CONFIG", "GET", "maxmemory"], ["ACL", "LIST"], ["SCRIPT", "FLUSH"]]) {
    assert.match(redis(primary, command).output, /NOPERM/);
  }
  const outsider = docker(["run", "--rm", "--network", outside, image, "redis-cli", "-h", primary, "PING"]);
  assert.notEqual(outsider.status, 0);
  assert.match(outsider.output, /could not connect|name or service not known|name resolution/i);

  assert.deepEqual(redis(primary, ["HSET", "relayer:tx:synthetic", "status", "queued"]), { status: 0, output: "1" });
  assert.deepEqual(redis(primary, ["RPUSH", "relayer:queue:synthetic", "synthetic"]), { status: 0, output: "1" });
  const updateStatus = "return redis.call('HSET', KEYS[1], 'status', ARGV[1])";
  assert.deepEqual(redis(primary, ["EVAL", updateStatus, "1", "relayer:tx:synthetic", "pending"]), { status: 0, output: "0" });
  assert.match(redis(primary, ["SCAN", "0", "MATCH", "relayer:tx:*"]).output, /relayer:tx:synthetic/);
  ok(["restart", primary]);
  await waitForRedis(primary);
  assert.deepEqual(getStatus(primary), { status: 0, output: "pending" });
  assert.deepEqual(redis(primary, ["LRANGE", "relayer:queue:synthetic", "0", "-1"]), { status: 0, output: "synthetic" });
  ok(["stop", primary]);

  for (const [source, destination] of [[data, backup], [backup, restored], [backup, damaged]]) {
    ok(["run", "--rm", "--network", "none", "--mount", `type=volume,src=${source},dst=/source,readonly`,
      "--mount", mountData(destination), "--entrypoint", "/bin/sh", image, "-ec", "cp -a /source/. /data/"]);
  }
  // Simulate an incomplete backup on a disposable copy of this test's AOF.
  ok(["run", "--rm", "--network", "none", "--mount", mountData(damaged), "--entrypoint", "/bin/sh", image, "-ec",
    "cd /data/appendonlydir && file=$(awk '$NF == \"i\" { print $2 }' appendonly.aof.manifest | tail -n 1) && test -s \"$file\" && truncate -s -1 \"$file\""]);
  start(rejectedRestore, damaged);
  assert.equal(ok(["wait", rejectedRestore]), "1");
  assert.match(ok(["logs", rejectedRestore]), /unexpected end of file/i);

  start(replacement, restored);
  await waitForRedis(replacement);
  assert.deepEqual(getStatus(replacement), { status: 0, output: "pending" });
  assert.deepEqual(redis(replacement, ["LRANGE", "relayer:queue:synthetic", "0", "-1"]), { status: 0, output: "synthetic" });
  console.log(`SEC-11 Redis ACL, isolation, restart, restore and truncated AOF rejection passed on ${image}`);
} finally {
  docker(["rm", "-f", primary, replacement, rejectedRestore]);
  docker(["network", "rm", storage, outside]);
  docker(["volume", "rm", data, backup, restored, damaged]);
}
