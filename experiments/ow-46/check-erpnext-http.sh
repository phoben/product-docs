#!/usr/bin/env bash
set -euo pipefail
umask 077

# 只接受已解包的新试验目录。历史目录仅提供只读的用户态二进制。
root=$(realpath -e -- "${1:?请指定新试验目录}")
packages=$(realpath -e -- "${2:?请指定 MariaDB 和 Redis 解包目录}")
here=$(dirname -- "$(realpath -e -- "$0")")
rootfs="$root/rootfs"
bench_root="$rootfs/home/frappe/frappe-bench"
site=ow46-http.test
run="$root/ow46-run"
scenario=${OW46_HTTP_CASE:-cancel}
case "$scenario" in cancel|mixed|exceptions|returns|reverse|boundaries|precision|concurrent|serial-overflow) ;; *) exit 2 ;; esac
[[ "$root" == "$HOME"/.local/share/ow46-http.* && "$packages" != "$root" && -x "$rootfs/usr/local/bin/python3" ]]
test ! -e "$run" && test ! -e "$bench_root/sites/$site"

if [[ $# -eq 2 ]]; then
  test "$(id -u)" -ne 0
  # 这些固定摘要来自两份 KR-22 解包副本与已核对的同版应用树。
  (cd "$bench_root/apps/erpnext" && sha256sum -c - <<'SUMS'
b9eef1a25120c88959e7aa8bc0e38a53f831ab22bb5efbcc4c134e3e13ecbe04  erpnext/buying/doctype/purchase_order/purchase_order.py
4b4888aae2ef25be85184b7202d61ecf8396401ecb4afb0faf384400161ab322  erpnext/buying/doctype/purchase_order/test_purchase_order.py
e561c6f62e724c6cacd0ce8960e410fa78577a60f1184f983be865f216a01be2  erpnext/accounts/doctype/purchase_invoice/purchase_invoice.py
e268b7f33df6af6467984797775197a58c130a53ff812a7f89a11a7d4addbf99  erpnext/accounts/doctype/purchase_invoice/test_purchase_invoice.py
6118a82bcba08f4ff989b0e6d43602af23941dfa5d49149a4f2b62e4a2ac9c58  erpnext/stock/doctype/purchase_receipt/purchase_receipt.py
8350822b9a098cca5e24daef0d55e643f0b388865df214e34d53924c2e79d1d9  erpnext/stock/doctype/purchase_receipt/test_purchase_receipt.py
374ab1700e99dd11bb6f232c747e7abcfe3bcbce41424590064e607e4cc1ad1c  erpnext/controllers/status_updater.py
SUMS
  )
  exec unshare --user --map-root-user --mount --propagation private --net -- \
    bash "$0" "$root" "$packages" "$(readlink /proc/self/ns/net)"
fi

test "$(readlink /proc/self/ns/net)" != "$3"
test -z "$(ip -o route show)" && test "$(ip -o link show | wc -l)" -eq 1
ip link set lo up
mkdir "$run" "$run/db" "$run/redis"
exec > >(tee "$run/run.log") 2>&1
printf '独占网络 %s，路由为空，只有环回接口\n' "$(readlink /proc/self/ns/net)"
export LD_LIBRARY_PATH="$packages/usr/lib/x86_64-linux-gnu"
export PATH="$packages/usr/bin:$packages/usr/sbin:$PATH"

mounted=() owned=()
fixture="$bench_root/sites/ow46_http.py"
in_image=(env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin TZ=UTC LANG=C.UTF-8 /usr/sbin/chroot "$rootfs" /bin/bash -c
  'cd /home/frappe/frappe-bench/sites; exec ../env/bin/python "$@"' isolated)
cleanup() {
  local status=$? pid dev
  trap - EXIT
  if [[ -f "$bench_root/sites/ow46-http-auth.json" ]]; then
    "${in_image[@]}" ow46_http.py retire || status=1
    rm -f -- "$bench_root/sites/ow46-http-auth.json"
  fi
  for pid in "${owned[@]}"; do kill "$pid" 2>/dev/null || true; done
  for pid in "${owned[@]}"; do wait "$pid" 2>/dev/null || true; done
  for dev in "${mounted[@]}"; do umount -- "$dev" || status=1; done
  for pid in "${owned[@]}"; do if kill -0 "$pid" 2>/dev/null; then status=1; fi; done
  if ss -H -ltn | grep -E ':(13361|16381|18046)[[:space:]]'; then status=1; else
    printf '清理读回：已停止本轮专用进程，三个环回端口均无监听\n'
  fi
  exit "$status"
}
trap cleanup EXIT
for dev in null random urandom; do
  touch "$rootfs/dev/$dev"
  mount --bind "/dev/$dev" "$rootfs/dev/$dev"
  mounted+=("$rootfs/dev/$dev")
done

mariadb-install-db --no-defaults --basedir="$packages/usr" --datadir="$run/db" \
  --skip-test-db --auth-root-authentication-method=normal >"$run/db-init.log" 2>&1
mariadbd --no-defaults --user=root --basedir="$packages/usr" --datadir="$run/db" \
  --bind-address=127.0.0.1 --port=13361 --socket="$run/db.sock" --pid-file="$run/db.pid" \
  --log-error="$run/db.log" --character-set-server=utf8mb4 --collation-server=utf8mb4_unicode_ci &
db_pid=$!; owned+=("$db_pid")
redis-server --bind 127.0.0.1 --port 16381 --dir "$run/redis" --save '' --appendonly no >"$run/redis.log" 2>&1 &
redis_pid=$!; owned+=("$redis_pid")
maria=(mariadb --no-defaults --socket="$run/db.sock" --user=root)
for _ in $(seq 1 80); do
  if "${maria[@]}" -e 'SELECT 1' >/dev/null 2>&1 && redis-cli -p 16381 ping | grep -qx PONG; then break; fi
  sleep .25
done
test "$(cat "$run/db.pid")" = "$db_pid"
test "$(redis-cli -p 16381 INFO server | tr -d '\r' | sed -n 's/^process_id://p')" = "$redis_pid"
test "$(redis-cli -p 16381 DBSIZE)" = 0
"${maria[@]}" -e 'SELECT VERSION(), @@port, @@bind_address, @@datadir'
redis-cli -p 16381 INFO server | grep -E '^(redis_version|process_id|tcp_port):'

cd "$bench_root/sites"
cat >common_site_config.json <<'JSON'
{"db_host":"127.0.0.1","db_port":13361,"redis_cache":"redis://127.0.0.1:16381/0","redis_queue":"redis://127.0.0.1:16381/1","redis_socketio":"redis://127.0.0.1:16381/2","pause_scheduler":1}
JSON
printf 'frappe\nerpnext\n' >apps.txt
cp -- "$here/erpnext-http-case.py" "$fixture"
if [[ "$scenario" != cancel ]]; then
  cp -- "$here/erpnext-http-mixed.py" "$bench_root/sites/ow46_http_mixed.py"
fi
if [[ "$scenario" == exceptions ]]; then
  cp -- "$here/erpnext-http-exceptions.py" "$bench_root/sites/ow46_http_exceptions.py"
fi
if [[ "$scenario" == returns ]]; then
  cp -- "$here/erpnext-http-returns.py" "$bench_root/sites/ow46_http_returns.py"
fi
if [[ "$scenario" == reverse ]]; then
  cp -- "$here/erpnext-http-reverse.py" "$bench_root/sites/ow46_http_reverse.py"
fi
if [[ "$scenario" == boundaries ]]; then
  cp -- "$here/erpnext-http-boundaries.py" "$bench_root/sites/ow46_http_boundaries.py"
fi
if [[ "$scenario" == precision ]]; then
  cp -- "$here/erpnext-http-precision.py" "$bench_root/sites/ow46_http_precision.py"
fi
if [[ "$scenario" == concurrent || "$scenario" == serial-overflow ]]; then
  cp -- "$here/erpnext-http-concurrent.py" "$bench_root/sites/ow46_http_concurrent.py"
fi
"${in_image[@]}" -c 'import frappe, erpnext; print(frappe.__version__, erpnext.__version__); assert (frappe.__version__, erpnext.__version__) == ("15.130.1", "15.129.0")'

password=$(python3 -c 'import secrets; print(secrets.token_hex(24))')
"${maria[@]}" -e "ALTER USER 'root'@'localhost' IDENTIFIED BY '$password';"
"${in_image[@]}" -m frappe.utils.bench_helper frappe new-site "$site" --db-name ow46_http --db-host 127.0.0.1 --db-port 13361 \
  --db-root-username root --db-root-password "$password" --admin-password "$password" \
  --mariadb-user-host-login-scope 127.0.0.1 --install-app erpnext >"$run/site.log" 2>&1
unset password
if [[ "$scenario" == boundaries || "$scenario" == concurrent || "$scenario" == serial-overflow ]]; then
  "${in_image[@]}" ow46_http.py seed mixed
elif [[ "$scenario" != cancel ]]; then
  "${in_image[@]}" ow46_http.py seed "$scenario"
else
  "${in_image[@]}" ow46_http.py seed
fi
serve_mode=serial
if [[ "$scenario" == concurrent ]]; then serve_mode=threaded; fi
"${in_image[@]}" ow46_http.py serve "$serve_mode" >"$run/http.log" 2>&1 &
http_pid=$!; owned+=("$http_pid")
for _ in $(seq 1 80); do
  if curl --noproxy '*' --fail --silent -H "Host: $site" http://127.0.0.1:18046/api/method/ping >/dev/null; then break; fi
  sleep .25
done
listeners=$(ss -H -ltnp)
printf '%s\n' "$listeners"
for pair in "13361:$db_pid" "16381:$redis_pid" "18046:$http_pid"; do
  grep -E "127\.0\.0\.1:${pair%%:*}[[:space:]].*pid=${pair##*:}," <<< "$listeners"
done
test "$(wc -l <<< "$listeners")" -eq 3
case "$scenario" in
  mixed) "${in_image[@]}" ow46_http_mixed.py verify ;;
  exceptions) "${in_image[@]}" ow46_http_exceptions.py verify ;;
  returns) "${in_image[@]}" ow46_http_returns.py verify ;;
  reverse) "${in_image[@]}" ow46_http_reverse.py verify ;;
  boundaries) "${in_image[@]}" ow46_http_boundaries.py verify ;;
  precision) "${in_image[@]}" ow46_http_precision.py verify ;;
  concurrent) "${in_image[@]}" ow46_http_concurrent.py ;;
  serial-overflow) "${in_image[@]}" ow46_http_concurrent.py serial ;;
  cancel) "${in_image[@]}" ow46_http.py verify ;;
esac
