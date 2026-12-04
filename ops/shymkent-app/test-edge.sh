#!/usr/bin/env bash
# Disposable local Docker smoke. Uses a synthetic Go catalog and test TLS.
set -euo pipefail

repo=$(cd "$(dirname "$0")/../.." && pwd)
docker=(rtk proxy docker --host unix:///var/run/docker.sock)
tmp=$(mktemp -d)
project="shymkent-edge-test-${tmp##*.}"
network=$project
api=$project-api
nginx=$project-nginx
trusted=$project-edge
direct=$project-direct
cleanup() {
  "${docker[@]}" rm -f "$nginx" "$api" "$trusted" "$direct" >/dev/null 2>&1 || true
  "${docker[@]}" network rm "$network" >/dev/null 2>&1 || true
  if [[ -d "$tmp/socket" ]]; then
    "${docker[@]}" run --rm --network none -v "$tmp:/work" alpine:3.24 rm -rf /work/socket
  fi
  rm -r "$tmp"
}
trap cleanup EXIT
chmod 0755 "$tmp"
(cd "$repo/backend-go" && CGO_ENABLED=0 rtk proxy go test -c -o "$tmp/api.test" ./cmd/api)
"${docker[@]}" run --rm --network none -v "$tmp:/work" alpine:3.24 sh -ec '
  install -d -m 0710 -o 0 -g 33 /work/socket
  install -d -m 2750 -o 10001 -g 33 /work/socket/api
  test "$(stat -c "%u:%g %a" /work/socket)" = "0:33 710"
  test "$(stat -c "%u:%g %a" /work/socket/api)" = "10001:33 2750"'

openssl req -x509 -newkey rsa:2048 -nodes -keyout "$tmp/key" -out "$tmp/cert" -days 1   -subj /CN=edge-fixture -addext subjectAltName=DNS:edge-fixture >/dev/null 2>&1
# The test worker runs as the actual numeric Nginx UID/GID. Its throwaway TLS key
# is readable by that UID inside the harness and is never used outside it.
chmod 0444 "$tmp/key" "$tmp/cert"
cp "$repo/ops/shymkent-app/nginx/api-unix.conf" "$tmp/api-unix.conf"
"${docker[@]}" network create --internal "$network" >/dev/null
clients=node:24.10.0-bookworm-slim
for container in "$trusted" "$direct"; do
  "${docker[@]}" run -d --name "$container" --network "$network" --user 65534:65534     --cap-drop ALL --security-opt no-new-privileges -v "$tmp/cert:/cert:ro"     -e NODE_EXTRA_CA_CERTS=/cert "$clients" sleep infinity >/dev/null
done
trusted_ip=$("${docker[@]}" inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$trusted")
cat > "$tmp/nginx.conf" <<NGINX
pid /tmp/nginx.pid;
error_log stderr;
events {}
http {
    access_log off;
    client_body_temp_path /tmp/client;
    proxy_temp_path /tmp/proxy;
    fastcgi_temp_path /tmp/fastcgi;
    uwsgi_temp_path /tmp/uwsgi;
    scgi_temp_path /tmp/scgi;
    server {
        listen 8443 ssl;
        server_name edge-fixture;
        ssl_certificate /fixture/cert;
        ssl_certificate_key /fixture/key;
        set_real_ip_from $trusted_ip/32;
        real_ip_header CF-Connecting-IP;
        location /api/ { include /fixture/api-unix.conf; }
    }
}
NGINX
"${docker[@]}" run -d --name "$api" --network "$network" --network-alias shymkent-api   --user 10001:10001 --cap-drop ALL --read-only --security-opt no-new-privileges   -e SHYMKENT_EDGE_TEST_FIXTURE=1 -v "$tmp/api.test:/api.test:ro"   -v "$tmp/socket/api:/run/shymkent-proxy" alpine:3.24 /api.test -test.run '^TestProxyFixture$' >/dev/null
"${docker[@]}" run -d --name "$nginx" --network "$network" --network-alias edge-fixture   --user 33:33 --cap-drop ALL --security-opt no-new-privileges   -v "$tmp/nginx.conf:/fixture/nginx.conf:ro" -v "$tmp/cert:/fixture/cert:ro"   -v "$tmp/key:/fixture/key:ro" -v "$tmp/api-unix.conf:/fixture/api-unix.conf:ro"   -v "$tmp/socket:/var/lib/shymkent-proxy:ro" --entrypoint nginx nginx@sha256:8eb04fe3b385090e9aa02961f77398ad09b6bf33ab07f6669a5bb7acce22c0d3   -c /fixture/nginx.conf -g 'daemon off;' >/dev/null

ssr() {
  "${docker[@]}" exec "$direct" node -e '
    (async () => {
      for (const path of ["/health/live", "/health/ready", "/api/categories"]) {
        const result = await fetch("http://shymkent-api:8080" + path, {signal: AbortSignal.timeout(1500)});
        if (result.status !== 200) throw new Error(path + ": " + result.status);
      }
    })().catch(e => { console.error(e); process.exit(1); })'
}
edge() {
  "${docker[@]}" exec "$1" node -e '
    fetch("https://edge-fixture:8443/api/categories", {headers: {"CF-Connecting-IP": "2001:db8::20"}})
      .then(r => { if (r.status !== 200) process.exit(1); })
      .catch(() => process.exit(1));'
}
for _ in {1..30}; do if edge "$trusted"; then break; fi; sleep 1; done
test "$("${docker[@]}" exec "$api" stat -c '%u:%g %a' /run/shymkent-proxy/api.sock)" = '10001:33 660'
ssr
edge "$trusted"
"${docker[@]}" exec "$direct" test ! -e /run/shymkent-proxy/api.sock
"${docker[@]}" run --rm --network none --user 65534:65534 --cap-drop ALL   -v "$tmp:/fixture:ro" "$clients" node -e '
    require("node:net").connect("/fixture/socket/api/api.sock")
       .on("connect", () => process.exit(1))
       .on("error", e => process.exit(e.code === "EACCES" ? 0 : 1))'
"${docker[@]}" run --rm -i --network none --user 33:33 --cap-drop ALL \
  -v "$tmp/socket/api:/run/shymkent-proxy:ro" "$clients" node - <<'JS'
const assert = require('node:assert/strict')
const http = require('node:http')
async function send(headers) {
  return new Promise((resolve, reject) => {
    http.get({socketPath: '/run/shymkent-proxy/api.sock', path: '/api/categories', headers},
      response => { response.resume(); resolve(response.statusCode) }).on('error', reject)
  })
}
;(async () => {
  assert.equal(await send({'CF-Connecting-IP': '2001:db8::1'}), 400)
  assert.equal(await send({'X-Forwarded-For': '2001:db8::1, 192.0.2.1'}), 400)
  assert.equal(await send({'X-Forwarded-For': 'fe80::1%eth0'}), 400)
  assert.equal(await send({'X-Forwarded-For': ['2001:db8::1', '192.0.2.1']}), 400)
  assert.equal(await send({'X-Forwarded-For': '2001:db8::1'}), 200)
})().catch(e => { console.error(e); process.exit(1) })
JS
echo 'Unix strict XFF validation PASS'
"${docker[@]}" run --rm --network none --user 10001:10001 --cap-drop ALL \
  --security-opt no-new-privileges -v "$tmp:/fixture:ro" "$clients" node -e '
    if (process.getuid() !== 10001 || process.getgroups().includes(33)) process.exit(1);
    require("node:net").connect("/fixture/socket/api/api.sock")
       .on("connect", () => process.exit(1))
       .on("error", e => process.exit(e.code === "EACCES" ? 0 : 1))'
host_root=()
if sudo -n true 2>/dev/null; then
  host_root=(sudo -n)
elif [[ -n ${WSL_DISTRO_NAME:-} ]] && command -v wsl.exe >/dev/null; then
  host_root=(wsl.exe -d "$WSL_DISTRO_NAME" -u root --exec)
fi
if ((${#host_root[@]})); then
  "${host_root[@]}" setpriv --reuid=10001 --regid=10001 --clear-groups --no-new-privs python3 - "$tmp/socket/api/api.sock" <<'PYTHON'
import os, socket, sys
assert os.getuid() == 10001 and 33 not in os.getgroups()
with socket.socket(socket.AF_UNIX) as s:
    try:
        s.connect(sys.argv[1])
    except PermissionError:
        print("Host UID 10001 without Nginx supplementary GID receives EACCES")
    else:
        raise AssertionError("Unexpected host socket access")
PYTHON
else
  echo 'Host namespace UID probe NOT_RUN (local sudo unavailable)'
fi

echo 'Socket ownership, inaccessible to other containers and denied even with an accidental unprivileged mount PASS'
"${docker[@]}" exec -i "$trusted" node - <<'JS'
const assert = require('node:assert/strict')
const send = (ip, xff = '192.0.2.1') => fetch('https://edge-fixture:8443/api/categories', {
  headers: {'CF-Connecting-IP': ip, 'X-Forwarded-For': xff},
}).then(async r => { await r.arrayBuffer(); return r.status })
;(async () => {
  const statuses = await Promise.all(Array.from({length: 96}, (_, i) => send('2001:db8::a', '192.0.2.' + (1+i))))
  assert.ok(statuses.includes(200) && statuses.includes(429))
  assert.ok(statuses.every(s => [200,429].includes(s)))
  assert.equal(await send('198.51.100.30'), 200)
  const ssr = await fetch('http://shymkent-api:8080/api/categories')
  assert.equal(ssr.status, 200)
})().catch(e => { console.error(e); process.exit(1) })
JS
"${docker[@]}" exec -i "$direct" node - <<'JS'
const assert = require('node:assert/strict')
async function check(url) {
  const requests = Array.from({length: 96}, (_, i) => fetch(url, {headers: {
    'CF-Connecting-IP': '2001:db8::' + (1+i),
    'X-Forwarded-For': '198.51.100.' + (1+i),
  }}).then(async r => { await r.arrayBuffer(); return r.status }))
  const statuses = await Promise.all(requests)
  assert.ok(statuses.includes(200) && statuses.includes(429))
  assert.ok(statuses.every(s => [200,429].includes(s)))
}
;(async () => {
  await check('https://edge-fixture:8443/api/categories')
  await check('http://shymkent-api:8080/api/categories')
})().catch(e => { console.error(e); process.exit(1) })
JS
echo 'IPv4/IPv6 client buckets, SSR isolation and forged headers on TCP/direct HTTPS PASS'
"${docker[@]}" kill -s KILL "$api" >/dev/null
"${docker[@]}" run --rm --network none -v "$tmp/socket:/socket:ro" alpine:3.24 test -S /socket/api/api.sock
"${docker[@]}" start "$api" >/dev/null
for _ in {1..20}; do if ssr && edge "$trusted"; then break; fi; sleep 1; done
ssr
edge "$trusted"
"${docker[@]}" stop -t 12 "$api" >/dev/null
"${docker[@]}" run --rm --network none -v "$tmp/socket:/socket:ro" alpine:3.24 test ! -e /socket/api/api.sock
echo 'Crash recovery with stale socket, SSR, edge and graceful socket cleanup PASS'
