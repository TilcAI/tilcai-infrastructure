import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const config = fileURLToPath(new URL("../../../deploy/server/nginx", import.meta.url));
const image = "nginx:1.28.3-alpine@sha256:a8b39bd9cf0f83869a2162827a0caf6137ddf759d50a171451b335cecc87d236";
const script = String.raw`
set -eu
mkdir -p /etc/nginx/snippets
cp /fixture/tilcai-proxy.conf /etc/nginx/snippets/
# Load the log format before the virtual host, as on the server with sites-enabled.
cp /fixture/tilcai-logging.conf /etc/nginx/conf.d/00-tilcai-logging.conf
cp /fixture/tilcai-local.conf /etc/nginx/conf.d/10-tilcai-local.conf
cat > /etc/nginx/conf.d/synthetic-upstream.conf <<'CONF'
server {
    listen 127.0.0.1:8787;
    access_log off;
    location = /v1/qr/webhooks/baneco {
        if ($http_x_forwarded_proto != https) { return 400; }
        if ($arg_key = fixture-valid-credential) { return 204; }
        return 444;
    }
    location / { return 444; }
}
CONF
nginx -v
nginx -t
nginx
trap 'nginx -s quit' EXIT
wget -qO /dev/null --post-data='{}' 'http://127.0.0.1:8880/v1/qr/webhooks/baneco?key=fixture-valid-credential'
if wget -qO /dev/null --post-data='{}' 'http://127.0.0.1:8880/v1/qr/webhooks/baneco?key=fixture-credential-upstream-error'; then exit 1; fi
if wget -qO /dev/null 'http://127.0.0.1:8880/health'; then exit 1; fi
grep -Eq 'POST /v1/qr/webhooks/baneco HTTP/[0-9.]+" 204' /var/log/nginx/tilcai.access.log
grep -Eq 'POST /v1/qr/webhooks/baneco HTTP/[0-9.]+" 502' /var/log/nginx/tilcai.access.log
grep -q '/health' /var/log/nginx/tilcai.error.log
if grep -Eq 'fixture-(valid-credential|credential-upstream-error)|/v1/qr/webhooks/baneco' /var/log/nginx/tilcai.error.log; then exit 1; fi
if grep -Eq 'fixture-(valid-credential|credential-upstream-error)|[?]key=' /var/log/nginx/tilcai.access.log; then exit 1; fi
echo 'Baneco query forwarding, redacted 204/502 access logs, and ordinary upstream error logging: PASS'
`;

const result = spawnSync("docker", ["run", "--rm", "-i", "--pull=never", "--network=none",
  "--mount", `type=bind,src=${config},dst=/fixture,readonly`, "--entrypoint", "/bin/sh", image, "-s"],
{ input: script, encoding: "utf8", timeout: 30_000 });
if (result.error) throw result.error;
assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
process.stdout.write(result.stdout);
