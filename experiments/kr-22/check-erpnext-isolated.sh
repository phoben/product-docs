#!/usr/bin/env bash
set -euo pipefail
umask 077

# 参数目录须是本轮解包的镜像和 Debian 用户态依赖所在目录。
run_root=$(realpath -e -- "${1:?请指定独占验收目录}")
public_repo=$(realpath -e -- "${2:?请指定 ERPNext 公开源码检出}")
revision=835041c951e2b8e33c6c8c7362a16b704d6232ec
rootfs="$run_root/image/rootfs"
packages="$run_root/packages"
site_run="$run_root/site-run"
bench_root="$rootfs/home/frappe/frappe-bench"
site=kr22.test

if [[ "${3:-}" != private ]]; then
  test "$(id -u)" -ne 0
  test "$(git -C "$public_repo" rev-parse HEAD)" = "$revision"
  test ! -e "$site_run" && test ! -e "$bench_root/sites/$site"
  for module in buying/doctype/purchase_order accounts/doctype/purchase_invoice stock/doctype/purchase_receipt; do
    name="${module##*/}"
    for path in "erpnext/$module/$name.py" "erpnext/$module/test_$name.py"; do
      expected=$(git -C "$public_repo" show "$revision:$path" | sha256sum | cut -d' ' -f1)
      actual=$(sha256sum "$bench_root/apps/erpnext/$path" | cut -d' ' -f1)
      test "$expected" = "$actual"
      printf '%s %s\n' "$path" "$actual"
    done
  done
  exec unshare --user --map-root-user --mount --propagation private --net -- bash "$0" \
    "$run_root" "$public_repo" private "$(readlink /proc/self/ns/net)"
fi

test "$(readlink /proc/self/ns/net)" != "${4:?缺少父网络命名空间身份}"
test -z "$(ip -o route show)"
ip link set lo up
mkdir -- "$site_run"
exec > >(tee "$site_run/run.log") 2>&1
printf 'private namespace=%s\n' "$(readlink /proc/self/ns/net)"
export LD_LIBRARY_PATH="$packages/usr/lib/x86_64-linux-gnu"
export PATH="$packages/usr/bin:$packages/usr/sbin:$PATH"

mounted=()
owned=()
cleanup() {
  local pid dev
  for pid in "${owned[@]}"; do kill "$pid" 2>/dev/null || true; done
  for pid in "${owned[@]}"; do wait "$pid" 2>/dev/null || true; done
  for dev in "${mounted[@]}"; do umount -- "$dev"; done
  for pid in "${owned[@]}"; do ! kill -0 "$pid" 2>/dev/null || return 1; done
  if ss -ltn | grep -E ':(13361|16381) '; then return 1; fi
  echo '独占进程已退出，两个私有监听端口已释放'
}
trap cleanup EXIT
for dev in null random urandom; do
  touch "$rootfs/dev/$dev"
  mount --bind "/dev/$dev" "$rootfs/dev/$dev"
  mounted+=("$rootfs/dev/$dev")
done

mkdir "$site_run/db" "$site_run/redis"
mariadb-install-db --no-defaults --basedir="$packages/usr" --datadir="$site_run/db" \
  --skip-test-db --auth-root-authentication-method=normal >"$site_run/db-init.log" 2>&1
mariadbd --no-defaults --user=root --basedir="$packages/usr" --datadir="$site_run/db" \
  --bind-address=127.0.0.1 --port=13361 --socket="$site_run/db.sock" --pid-file="$site_run/db.pid" \
  --log-error="$site_run/db.log" --character-set-server=utf8mb4 --collation-server=utf8mb4_unicode_ci &
db_pid=$!
owned+=("$db_pid")
redis-server --bind 127.0.0.1 --port 16381 --dir "$site_run/redis" --save '' --appendonly no >"$site_run/redis.log" 2>&1 &
redis_pid=$!
owned+=("$redis_pid")
maria=(mariadb --no-defaults --socket="$site_run/db.sock" --user=root)
for _ in $(seq 1 80); do
  if "${maria[@]}" -e 'SELECT 1' >/dev/null 2>&1 && redis-cli -p 16381 ping | grep -qx PONG; then break; fi
  sleep .25
done
"${maria[@]}" -e 'SELECT VERSION(), @@port, @@bind_address, @@datadir; SHOW DATABASES;'
redis-cli -p 16381 INFO server | grep -E '^(redis_version|process_id|tcp_port):'
test "$(redis-cli -p 16381 DBSIZE)" = 0
ss -ltnp | grep -E '127.0.0.1:(13361|16381)'
test "$(cat "$site_run/db.pid")" = "$db_pid"
test "$(redis-cli -p 16381 INFO server | tr -d '\r' | sed -n 's/^process_id://p')" = "$redis_pid"

cd "$bench_root/sites"
cat >common_site_config.json <<'JSON'
{"db_host":"127.0.0.1","db_port":13361,"redis_cache":"redis://127.0.0.1:16381/0","redis_queue":"redis://127.0.0.1:16381/1","redis_socketio":"redis://127.0.0.1:16381/2","allow_tests":true,"developer_mode":1,"pause_scheduler":1}
JSON
printf 'frappe\nerpnext\n' >apps.txt
in_image() {
  env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin TZ=UTC LANG=C.UTF-8 /usr/sbin/chroot "$rootfs" /bin/bash -c \
    'cd /home/frappe/frappe-bench/sites; exec ../env/bin/python "$@"' isolated "$@"
}
bench() { in_image -m frappe.utils.bench_helper frappe "$@"; }
in_image -c 'import frappe, erpnext; print(frappe.__version__, erpnext.__version__); assert frappe.__version__ == "15.130.1" and erpnext.__version__ == "15.129.0"'

# 密码只用于新建的专用站点和数据库，不写入执行报告。
password=$(python3 -c 'import secrets; print(secrets.token_hex(20))')
"${maria[@]}" -e "ALTER USER 'root'@'localhost' IDENTIFIED BY '$password';"
bench new-site "$site" --db-name kr22_acceptance --db-host 127.0.0.1 --db-port 13361 \
  --db-root-username root --db-root-password "$password" --admin-password "$password" \
  --mariadb-user-host-login-scope 127.0.0.1 --install-app erpnext >"$site_run/site.log" 2>&1
bench --site "$site" list-apps

# 上游的历史物料申请夹具引用这个财年，新建站点只预置当年。
in_image - <<'PY'
import frappe

frappe.init(site="kr22.test", sites_path=".")
frappe.connect()
frappe.set_user("Administrator")
assert frappe.conf.db_name == "kr22_acceptance"
assert frappe.conf.db_host == "127.0.0.1" and int(frappe.conf.db_port) == 13361
print("数据库归属", frappe.db.sql("select database(), @@port, @@bind_address, @@datadir"))
baseline = (frappe.db.count("Purchase Order"), frappe.db.count("Stock Ledger Entry"))
assert baseline == (0, 0), baseline
print("初始采购订单和库存分录", baseline)
year = "_Test Fiscal Year 2013"
if not frappe.db.exists("Fiscal Year", year):
    frappe.get_doc({
        "doctype": "Fiscal Year", "year": year, "year_start_date": "2013-01-01", "year_end_date": "2013-12-31",
    }).insert(ignore_permissions=True)
frappe.db.commit()
print("历史测试财年", year)
frappe.destroy()
PY

failed=0
run_tests() {
  local module="$1" label="$2" status=0 testcase
  shift 2
  local args=()
  for testcase in "$@"; do args+=(--test "$testcase"); done
  printf 'bench --site %s run-tests --module %s' "$site" "$module"
  printf ' %q' "${args[@]}"
  printf '\n'
  bench --site "$site" run-tests --module "$module" "${args[@]}" >"$site_run/$label.log" 2>&1 || status=$?
  printf '%s exit=%s\n' "$label" "$status"
  tail -30 "$site_run/$label.log"
  if (( status != 0 )); then failed=1; fi
}
run_tests erpnext.buying.doctype.purchase_order.test_purchase_order purchase-order \
  test_update_qty test_return_against_purchase_order test_po_billed_amount_against_return_entry
run_tests erpnext.accounts.doctype.purchase_invoice.test_purchase_invoice purchase-invoice \
  test_update_stock_and_purchase_return test_stock_return_after_a_debit_note_without_update_stock_takes_back_its_own_qty
run_tests erpnext.stock.doctype.purchase_receipt.test_purchase_receipt purchase-receipt \
  test_receipt_progress_after_return_in_stock_uom test_cancel_blocked_by_submitted_invoice_rolls_back \
  test_order_invoice_after_a_cancelled_one_reverses_only_the_open_provision
in_image - <<'PY'
import frappe

frappe.init(site="kr22.test", sites_path=".")
frappe.connect()
assert frappe.conf.db_name == "kr22_acceptance"
for doctype in ("Purchase Order", "Purchase Invoice", "Purchase Receipt", "Stock Ledger Entry", "GL Entry"):
    print(f"测试后专库 {doctype}: {frappe.db.count(doctype)}")
frappe.destroy()
PY
exit "$failed"
