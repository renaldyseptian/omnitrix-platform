#!/usr/bin/env bash
# =============================================================================
# OMNITRIX — one-shot deploy: control plane (node1) + worker nodes (2,3,4)
#
#   ./scripts/omnitrix-deploy.sh all        # everything, in dependency order
#   ./scripts/omnitrix-deploy.sh workers    # only llm-node* containers
#   ./scripts/omnitrix-deploy.sh control    # only dashboard VM + docker stack
#   ./scripts/omnitrix-deploy.sh litellm    # only LiteLLM VM
#   ./scripts/omnitrix-deploy.sh verify     # only health checks
#
# Runs from any machine that can ssh to the nodes. Every step checks before it
# creates, so re-running is safe.
# =============================================================================
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck disable=SC1091
source "$HERE/deploy.env"
# local overrides (ignored by git) — copy deploy.env -> deploy.env.local
[[ -f "$HERE/deploy.env.local" ]] && source "$HERE/deploy.env.local"

SSH_OPTS=(-o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ConnectTimeout=12 -o LogLevel=ERROR)

ssh_x() {
  local ip="$1"; shift
  if [[ -n "${SSH_KEY:-}" && -f "${SSH_KEY:-}" ]]; then
    ssh "${SSH_OPTS[@]}" -i "$SSH_KEY" "$SSH_USER@$ip" "$@"
  else
    sshpass -p "$SSH_PASS" ssh "${SSH_OPTS[@]}" "$SSH_USER@$ip" "$@"
  fi
}

# run a script (stdin) as root on a host
on() {
  local ip="$1" body tmp
  body="$(cat)"
  tmp="/tmp/omx-$(date +%s)-$RANDOM.sh"
  printf '%s\n' "$body" | ssh_x "$ip" "cat > $tmp"
  ssh_x "$ip" "echo '$SSH_PASS' | sudo -S -p '' bash $tmp; rc=\$?; rm -f $tmp; exit \$rc"
}

say() { printf '\n===== %s =====\n' "$1"; }

# -----------------------------------------------------------------------------
# 1. LXD API on every node + one client certificate trusted everywhere
# -----------------------------------------------------------------------------
step_lxd_api() {
  say "1. LXD API :8443 + client certificate"

  on "$NODE1_IP" <<'EOS'
set -e
command -v lxc >/dev/null || { snap install lxd; }
lxc config set core.https_address :8443
mkdir -p /etc/omnitrix
if [ ! -f /etc/omnitrix/lxd-client.key ]; then
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
    -keyout /etc/omnitrix/lxd-client.key -out /etc/omnitrix/lxd-client.crt \
    -subj "/CN=omnitrix-api" >/dev/null 2>&1
fi
chmod 644 /etc/omnitrix/lxd-client.crt
chmod 600 /etc/omnitrix/lxd-client.key
EOS

  # restart so the listener binds, then trust the cert on each node
  local cert
  cert="$(ssh_x "$NODE1_IP" "cat /etc/omnitrix/lxd-client.crt")"
  for ip in "$NODE1_IP" "$NODE2_IP" "$NODE3_IP" "$NODE4_IP"; do
    echo "-- trust cert on $ip"
    printf '%s\n' "$cert" | ssh_x "$ip" "cat > /tmp/omx-client.crt"
    on "$ip" <<'EOS'
set -e
systemctl restart snap.lxd.daemon 2>/dev/null || snap restart lxd 2>/dev/null || true
sleep 2
lxc config trust list --format csv 2>/dev/null | grep -q 'omnitrix-api' || lxc config trust add /tmp/omx-client.crt
EOS
  done
}

# -----------------------------------------------------------------------------
# 2. worker node: container + Vulkan llama.cpp + local model + systemd unit
# -----------------------------------------------------------------------------
deploy_worker() {
  local host_ip="$1" ct="$2" ct_ip="$3" parent="$4" mac="$5"
  say "worker $ct  @ $host_ip  ->  $ct_ip  (macvlan $parent)"

  on "$host_ip" <<EOF
set -e
export DEBIAN_FRONTEND=noninteractive
command -v lxc >/dev/null || { snap install lxd; }
lxc network show mvl0 >/dev/null 2>&1 || lxc network create mvl0 --type=macvlan parent=$parent
if ! lxc info $ct >/dev/null 2>&1; then
  lxc launch ubuntu:24.04 $ct
fi
lxc config device get $ct eth0 network >/dev/null 2>&1 || \
  lxc config device add $ct eth0 nic network=mvl0 hwaddr=00:16:3e:$mac
lxc config device get $ct gpu gpu >/dev/null 2>&1 || lxc config device add $ct gpu gpu
lxc start $ct 2>/dev/null || true
sleep 3

lxc exec $ct -- bash -c 'mkdir -p /etc/netplan && cat > /etc/netplan/60-lan.yaml <<EON
network:
  version: 2
  ethernets:
    eth0:
      dhcp4: false
      addresses: [$ct_ip/24]
      routes:
        - to: default
          via: $GATEWAY
      nameservers:
        addresses: [$GATEWAY, 1.1.1.1]
EON
chmod 600 /etc/netplan/60-lan.yaml; netplan apply'

echo "-- packages"
lxc exec $ct -- bash -c 'if ! command -v cmake >/dev/null; then
  apt-get update -qq
  apt-get install -y -qq build-essential cmake git libvulkan-dev vulkan-tools curl >/dev/null
fi'

echo "-- llama.cpp (Vulkan; ROCm segfaults on gfx1151)"
lxc exec $ct -- bash -c 'set -e
  [ -d /opt/llama.cpp/.git ] || git clone --depth 1 https://github.com/ggml-org/llama.cpp /opt/llama.cpp
  if [ ! -x /opt/llama.cpp/build/bin/llama-server ]; then
    cmake -S /opt/llama.cpp -B /opt/llama.cpp/build -DGGML_VULKAN=ON -DCMAKE_BUILD_TYPE=Release >/dev/null
    cmake --build /opt/llama.cpp/build -j16 >/dev/null
  fi'

echo "-- model to local disk (never read 36 GB over NFS at load time)"
lxc config device show $ct 2>/dev/null | grep -q '^models:' || \
  lxc config device add $ct models disk path=/models source=/mnt/models 2>/dev/null || true
lxc exec $ct -- bash -c "set -e
  mkdir -p $MODEL_DIR
  if [ ! -f $MODEL_DIR/$MODEL_FILE ]; then
    if [ -d $MODEL_SRC ]; then
      cp $MODEL_SRC/*.gguf $MODEL_DIR/
    else
      for f in $MODEL_FILE $MODEL_FILE2; do
        echo "  unduh \$f"; curl -fsSL --retry 3 -o $MODEL_DIR/\$f $MODEL_HF_BASE/\$f
      done
    fi
  fi
  ls -l $MODEL_DIR | awk 'NR>1{printf \"  %-46s %.2f GB\n\", \\\$9, \\\$5/1e9}'"

echo "-- systemd unit"
lxc exec $ct -- bash -c "cat > /etc/systemd/system/llama-server.service" <<'UNIT'
[Unit]
Description=llama-server Qwen4-35B-A3B (Vulkan)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/opt/llama.cpp/build/bin/llama-server \
  -m /opt/models/qwen4-35b-a3b/Qwen4-35B-A3B-UD-Q4_K_M-00001-of-00002.gguf \
  --mmproj /opt/models/qwen4-35b-a3b/mmproj-F16.gguf \
  --alias qwen4 --host 0.0.0.0 --port 8080 \
  --ctx-size 256000 --parallel 4 --cont-batching \
  -fa on --cache-type-k q8_0 --cache-type-v q8_0 \
  --batch-size 2048 --ubatch-size 512 \
  --threads 16 --threads-http 16 --n-gpu-layers 99 \
  --jinja --timeout 600
Restart=on-failure
RestartSec=10
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
UNIT
lxc exec $ct -- systemctl daemon-reload
lxc exec $ct -- systemctl enable --now llama-server
EOF

  echo "-- wait for /health on $ct_ip"
  local i
  for i in $(seq 1 60); do
    if curl -sf -m 4 "http://$ct_ip:$PORT/health" >/dev/null 2>&1; then
      echo "   SIAP setelah $((i*5))s"; return 0
    fi
    sleep 5
  done
  echo "   BELUM siap — cek: lxc exec $ct -- journalctl -u llama-server -n 20"; return 1
}

step_workers() {
  deploy_worker "$NODE2_IP" llm-node2 "$LLM_N2_IP" "$MVL_PARENT_N2" "22:00:22" || true
  deploy_worker "$NODE3_IP" llm-node3 "$LLM_N3_IP" "$MVL_PARENT_N3" "23:00:23" || true
  deploy_worker "$NODE4_IP" llm-node4 "$LLM_N4_IP" "$MVL_PARENT_N4" "24:00:24" || true
}

# -----------------------------------------------------------------------------
# 3. control plane: dashboard VM + Docker stack (traefik/web/api/postgres)
# -----------------------------------------------------------------------------
step_control() {
  say "3. control plane VM (omnitrix-dashboard @ $DASH_IP) + docker stack"

  on "$NODE1_IP" <<EOF
set -e
export DEBIAN_FRONTEND=noninteractive
lxc project show Omnitrix >/dev/null 2>&1 || lxc project create Omnitrix
lxc profile show omnitrix-vm --project Omnitrix >/dev/null 2>&1 || lxc profile create omnitrix-vm --project Omnitrix
lxc profile device add omnitrix-vm root disk pool=default size=$DASH_DISK path=/ --project Omnitrix 2>/dev/null || true
lxc profile device add omnitrix-vm eth0 nic network=mvl0 hwaddr=00:16:3e:25:00:25 --project Omnitrix 2>/dev/null || true

if ! lxc info omnitrix-dashboard --project Omnitrix >/dev/null 2>&1; then
  lxc launch ubuntu:24.04 omnitrix-dashboard --vm --project Omnitrix -p omnitrix-vm
fi
lxc config set omnitrix-dashboard limits.cpu $DASH_CPU --project Omnitrix
lxc config set omnitrix-dashboard limits.memory $DASH_MEM --project Omnitrix
lxc config device override omnitrix-dashboard root size=$DASH_DISK --project Omnitrix 2>/dev/null || true
lxc config device get omnitrix-dashboard eth0 network --project Omnitrix >/dev/null 2>&1 || \
  lxc config device add omnitrix-dashboard eth0 nic network=mvl0 hwaddr=00:16:3e:25:00:25 --project Omnitrix

lxc config set omnitrix-dashboard cloud-init.network-config - --project Omnitrix <<'NETEOF'
version: 2
ethernets:
  lan:
    match: {name: "en*"}
    set-name: eth0
    dhcp4: false
    addresses: [$DASH_IP/24]
    routes: [{to: default, via: $GATEWAY}]
    nameservers: {addresses: [$GATEWAY, 1.1.1.1]}
NETEOF

lxc config set omnitrix-dashboard cloud-init.user-data - --project Omnitrix <<'USEREOF'
#cloud-config
hostname: omnitrix-dashboard
manage_etc_hosts: true
users:
  - name: ubuntu
    sudo: ALL=(ALL) NOPASSWD:ALL
    shell: /bin/bash
    lock_passwd: false
    ssh_authorized_keys: ["$SSH_PUBKEY"]
chpasswd: {expire: false, users: [{name: ubuntu, password: "$SSH_PASS", type: text}]}
ssh_pwauth: true
package_update: true
packages: [ca-certificates, curl, git, make]
USEREOF

lxc start omnitrix-dashboard --project Omnitrix 2>/dev/null || true
sleep 8; lxc exec omnitrix-dashboard --project Omnitrix -- netplan apply 2>/dev/null || true
echo "-- wait cloud-init / ssh"
for i in \$(seq 1 60); do
  lxc exec omnitrix-dashboard --project Omnitrix -- test -f /var/lib/cloud/instance/boot-finished 2>/dev/null && break
  sleep 5
done

echo "-- docker engine (official repo, NOT snap)"
lxc exec omnitrix-dashboard --project Omnitrix -- bash -c \
  'command -v docker >/dev/null || (curl -fsSL https://get.docker.com | sh >/dev/null 2>&1); docker compose version'

echo "-- tls listener on traefik placeholder + repo clone"
lxc exec omnitrix-dashboard --project Omnitrix -- bash -c "set -e
  [ -d /opt/omnitrix-platform/.git ] || git clone $REPO_URL /opt/omnitrix-platform
  cd /opt/omnitrix-platform && git pull --ff-only 2>/dev/null || true
"
EOF

  echo "-- secrets: lxd client cert/key + .env"
  on "$NODE1_IP" <<EOF
set -e
P="--project Omnitrix"
lxc file push /etc/omnitrix/lxd-client.crt omnitrix-dashboard/opt/omnitrix-platform/secrets/lxd/lxd-client.crt \$P 2>/dev/null || {
  lxc exec omnitrix-dashboard \$P -- mkdir -p /opt/omnitrix-platform/secrets/lxd
  lxc file push /etc/omnitrix/lxd-client.crt omnitrix-dashboard/opt/omnitrix-platform/secrets/lxd/lxd-client.crt \$P
  lxc file push /etc/omnitrix/lxd-client.key omnitrix-dashboard/opt/omnitrix-platform/secrets/lxd/lxd-client.key \$P
}
lxc exec omnitrix-dashboard \$P -- bash -c 'set -e
  cd /opt/omnitrix-platform
  chown -R 1000:1000 /opt/omnitrix-platform 2>/dev/null || true
  chmod 700 secrets/lxd && chown -R 1000:1000 secrets/lxd && chmod 640 secrets/lxd/*
  if [ ! -f .env ]; then
    cp .env.example .env
    PG=\$(openssl rand -hex 16); JWT=\$(openssl rand -base64 48)
    sed -i "s|^POSTGRES_PASSWORD=.*|POSTGRES_PASSWORD=\$PG|" .env
    sed -i "s|^DATABASE_URL=.*|DATABASE_URL=postgres://omnitrix:\$PG@postgres:5432/omnitrix_platform|" .env
    sed -i "s|^JWT_SECRET=.*|JWT_SECRET=\$JWT|" .env
    sed -i "s|^NEXTAUTH_SECRET=.*|NEXTAUTH_SECRET=\$JWT|" .env
    sed -i "s|^LITELLM_MASTER_KEY=.*|LITELLM_MASTER_KEY=$LITELLM_MASTER_KEY|" .env
    sed -i "s|^LITELLM_URL=.*|LITELLM_URL=http://$LITELLM_IP:4000|" .env
    sed -i "s|^CORS_ORIGIN=.*|CORS_ORIGIN=http://$DASH_IP:8081|" .env
    sed -i "s|^PROMETHEUS_URL=.*|PROMETHEUS_URL=http://$DASH_IP:9090|" .env
    chmod 600 .env
  fi
  docker compose config --quiet && echo "   compose VALID"
  docker compose build 2>&1 | tail -3
  docker compose up -d
  docker rm -f prometheus >/dev/null 2>&1 || true
  docker run -d --name prometheus --restart unless-stopped -p 9090:9090 prom/prometheus >/dev/null
  sleep 15
  docker compose ps --format "   {{.Name}} {{.Status}}"
  docker compose run --rm --no-deps -e NODE_ENV=development -v "\$PWD/db:/db" -w /db --entrypoint sh api -c \
    "npm install --no-audit --no-fund --silent && npm run db:migrate" 2>&1 | tail -3
  docker compose run --rm --no-deps -e NODE_ENV=development -v "\$PWD/db:/db" -w /db --entrypoint sh api -c \
    "SEED_ADMIN_PASSWORD=$SEED_ADMIN_PASSWORD npm run seed" 2>&1 | tail -3
'
EOF
}

# -----------------------------------------------------------------------------
# 4. LiteLLM VM: postgres + litellm + pool of the workers
# -----------------------------------------------------------------------------
step_litellm() {
  say "4. LiteLLM VM (litellm-vm @ $LITELLM_IP) + pool"

  on "$NODE1_IP" <<EOF
set -e
export DEBIAN_FRONTEND=noninteractive
if ! lxc info litellm-vm >/dev/null 2>&1; then
  lxc launch ubuntu:24.04 litellm-vm --vm
  lxc config device add litellm-vm eth0 nic network=mvl0 hwaddr=00:16:3e:20:00:20
  lxc config set litellm-vm limits.cpu 4
  lxc config set litellm-vm limits.memory 6GiB
  lxc config set litellm-vm cloud-init.network-config - <<'NETEOF'
version: 2
ethernets:
  lan:
    match: {name: "en*"}
    set-name: eth0
    dhcp4: false
    addresses: [$LITELLM_IP/24]
    routes: [{to: default, via: $GATEWAY}]
    nameservers: {addresses: [$GATEWAY, 1.1.1.1]}
NETEOF
  lxc start litellm-vm
fi
sleep 5
lxc exec litellm-vm -- bash -c 'set -e
  command -v psql >/dev/null || (apt-get update -qq && apt-get install -y -qq postgresql python3-venv python3-pip git curl >/dev/null)
  systemctl enable --now postgresql
  sudo -u postgres psql -tAc "SELECT 1 FROM pg_roles WHERE rolname='"'"'litellm'"'"'" | grep -q 1 || \
    sudo -u postgres psql -c "CREATE USER litellm WITH PASSWORD '"'"'litellm2026'"'"';"
  sudo -u postgres psql -tAc "SELECT 1 FROM pg_database WHERE datname='"'"'litellm'"'"'" | grep -q 1 || \
    sudo -u postgres psql -c "CREATE DATABASE litellm OWNER litellm;"
'
EOF

  echo "-- litellm config + venv"
  on "$NODE1_IP" <<EOF
set -e
lxc exec litellm-vm -- bash -c 'set -e
  [ -x /opt/litellm-venv/bin/litellm ] || (python3 -m venv /opt/litellm-venv && /opt/litellm-venv/bin/pip install -q "litellm[extra_proxy]" "litellm[proxy]" prometheus_client prisma)
  mkdir -p /etc/litellm
'
lxc exec litellm-vm -- bash -c "cat > /etc/litellm/config.yaml" <<'YAML'
model_list:
- model_name: qwen4
  litellm_params: {model: openai/qwen4, api_base: http://192.168.1.22:8080/v1, api_key: none}
- model_name: qwen4
  litellm_params: {model: openai/qwen4, api_base: http://192.168.1.23:8080/v1, api_key: none}
- model_name: qwen4
  litellm_params: {model: openai/qwen4, api_base: http://192.168.1.24:8080/v1, api_key: none}
router_settings:
  routing_strategy: simple-shuffle
  num_retries: 2
general_settings:
  database_url: postgresql://litellm:litellm2026@127.0.0.1:5432/litellm
  store_model_in_db: true
  master_key: $LITELLM_MASTER_KEY
litellm_settings:
  callbacks: [prometheus]
  drop_params: true
YAML
lxc exec litellm-vm -- bash -c "cat > /etc/systemd/system/litellm.service" <<'UNIT'
[Unit]
Description=LiteLLM proxy
After=network-online.target postgresql.service
Wants=postgresql.service

[Service]
Type=simple
ExecStart=/opt/litellm-venv/bin/litellm --config /etc/litellm/config.yaml --host 0.0.0.0 --port 4000
Restart=on-failure
RestartSec=5
TimeoutStartSec=300

[Install]
WantedBy=multi-user.target
UNIT
lxc exec litellm-vm -- systemctl daemon-reload
lxc exec litellm-vm -- systemctl enable --now litellm
EOF

  echo "-- wait readiness"
  local i
  for i in $(seq 1 40); do
    if curl -sf -m 4 "http://$LITELLM_IP:4000/health/readiness" >/dev/null 2>&1; then
      echo "   LiteLLM siap"; return 0
    fi
    sleep 3
  done
  echo "   LiteLLM belum siap — cek: lxc exec litellm-vm -- journalctl -u litellm -n 30"; return 1
}

# -----------------------------------------------------------------------------
# 5. verification
# -----------------------------------------------------------------------------
step_verify() {
  say "5. verifikasi"
  local ip
  for ip in "$LLM_N2_IP" "$LLM_N3_IP" "$LLM_N4_IP"; do
    printf "  llama %-16s " "$ip:$PORT"
    curl -s -m 6 -o /dev/null -w "%{http_code}\n" "http://$ip:$PORT/health" || echo "GAGAL"
  done
  printf "  litellm %-14s " "$LITELLM_IP:4000"
  curl -s -m 6 -o /dev/null -w "%{http_code}\n" "http://$LITELLM_IP:4000/health/readiness" || echo "GAGAL"
  printf "  dashboard %-12s " "$DASH_IP:8081"
  curl -s -m 6 -o /dev/null -w "%{http_code}\n" "http://$DASH_IP:8081/api/health" || echo "GAGAL"

  echo ""
  echo "-- model terdaftar di gateway:"
  curl -s -m 10 -H "Authorization: Bearer $LITELLM_MASTER_KEY" \
    "http://$LITELLM_IP:4000/v1/models" 2>/dev/null \
    | python3 -c "import sys,json;[print('   -',m['id']) for m in json.load(sys.stdin).get('data',[])]" 2>/dev/null \
    || echo "   (gagal baca; cek LITELLM_MASTER_KEY di deploy.env)"

  echo ""
  echo "-- uji generate qwen4:"
  curl -s -m 180 -X POST "http://$LITELLM_IP:4000/v1/chat/completions" \
    -H "Authorization: Bearer $LITELLM_MASTER_KEY" -H 'Content-Type: application/json' \
    -d '{"model":"qwen4","messages":[{"role":"user","content":"What is 6+7? Answer with just the number."}],"max_tokens":200}' \
    | python3 -c "
import sys,json
try:
    d=json.load(sys.stdin); t=d.get('timings',{})
    print('   jawaban:', repr((d['choices'][0]['message'].get('content') or '').strip()[:20]),
          '| tok/s:', round(t.get('predicted_per_second',0),1))
except Exception as e: print('   GAGAL:', e)
" 2>/dev/null || echo "   GAGAL"
}

# -----------------------------------------------------------------------------
case "${1:-all}" in
  all)     step_lxd_api; step_workers; step_control; step_litellm; step_verify ;;
  workers) step_lxd_api; step_workers; step_verify ;;
  control) step_control ;;
  litellm) step_litellm ;;
  verify)  step_verify ;;
  *) echo "pemakaian: $0 [all|workers|control|litellm|verify]"; exit 1 ;;
esac
