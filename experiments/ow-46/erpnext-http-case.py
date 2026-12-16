import hashlib
import json
import os
import secrets
import subprocess
import sys
from datetime import date
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import quote
from urllib.request import ProxyHandler, Request, build_opener

import frappe

SITE = "ow46-http.test"
AUTH = Path("ow46-http-auth.json")
ROLES = {"采购": "Purchase User", "库存": "Stock User", "财务": "Accounts User"}
STOCK_EXCEPTION = "OW46 Quantity Exception"
BILLING_EXCEPTION = "OW46 Amount Exception"
TABLES = ("Purchase Order", "Purchase Receipt", "Purchase Invoice", "Stock Ledger Entry", "GL Entry")
NO_PROXY = build_opener(ProxyHandler({}))


def connect():
    frappe.init(site=SITE, sites_path=".")
    frappe.connect()
    assert frappe.conf.db_name == "ow46_http"
    assert frappe.conf.db_host == "127.0.0.1" and int(frappe.conf.db_port) == 13361
    frappe.set_user("Administrator")


def insert(doctype, **fields):
    return frappe.get_doc({"doctype": doctype, **fields}).insert()


def seed(mixed=""):
    from erpnext.buying.doctype.purchase_order.purchase_order import make_purchase_receipt
    from erpnext.setup.setup_wizard.operations.install_fixtures import install
    from frappe.utils import add_days, nowdate

    connect()
    print("独占数据库", frappe.db.sql("SELECT DATABASE(), @@port, @@bind_address, @@datadir")[0])
    counts = {doctype: frappe.db.count(doctype) for doctype in TABLES}
    assert not any(counts.values()), counts
    print("空库校验", counts)
    # 刚装完应用的空站点尚未运行设置向导，先补标准基础资料。
    install(country="United States")
    company = insert("Company", company_name="OW46 Synthetic", abbr="OW46", country="United States",
                     default_currency="USD", chart_of_accounts="Standard", enable_perpetual_inventory=1)
    year = date.today().year
    if not frappe.db.exists("Fiscal Year", {"year_start_date": ("<=", nowdate()), "year_end_date": (">=", nowdate())}):
        insert("Fiscal Year", year=f"OW46 {year}", year_start_date=f"{year}-01-01", year_end_date=f"{year}-12-31")
    warehouse = frappe.db.get_value("Warehouse", {"company": company.name, "warehouse_name": "Stores"})
    assert warehouse
    supplier_group = frappe.db.get_value("Supplier Group", {"is_group": 0})
    item_group = frappe.db.get_value("Item Group", {"is_group": 0})
    supplier = insert("Supplier", supplier_name="OW46 Synthetic Supplier", supplier_group=supplier_group,
                      supplier_type="Company", default_currency="USD")
    item = insert("Item", item_code="OW46 Synthetic Item", item_group=item_group, stock_uom="Nos",
                  is_stock_item=1, over_delivery_receipt_allowance=0)
    line = {"item_code": item.name, "qty": 100 if mixed else 10, "rate": 50, "warehouse": warehouse}
    if mixed in ("returns", "reverse"):
        if not frappe.db.exists("UOM", "OW46 Box"):
            insert("UOM", uom_name="OW46 Box", must_be_whole_number=0)
        item.append("uoms", {"uom": "OW46 Box", "conversion_factor": 12})
        item.save()
        line.update({"qty": 2, "rate": 120, "uom": "OW46 Box", "conversion_factor": 12})
    if mixed:
        settings = frappe.get_single("Stock Settings")
        settings.over_delivery_receipt_allowance = 10
        settings.role_allowed_to_over_deliver_receive = "Stock Manager"
        if mixed in ("exceptions", "precision"):
            exception_roles = (STOCK_EXCEPTION, BILLING_EXCEPTION) if mixed == "exceptions" else (BILLING_EXCEPTION,)
            for role in exception_roles:
                insert("Role", role_name=role, desk_access=1)
            if mixed == "exceptions":
                settings.role_allowed_to_over_deliver_receive = STOCK_EXCEPTION
            accounts = frappe.get_single("Accounts Settings")
            accounts.update({"over_billing_allowance": 10, "role_allowed_to_over_bill": BILLING_EXCEPTION})
            accounts.save()
            buying = frappe.get_single("Buying Settings")
            buying.maintain_same_rate = 0
            if mixed == "precision":
                buying.set_landed_cost_based_on_purchase_invoice_rate = 0
            buying.save()
        settings.save()
    lines = [line, line.copy()] if mixed == "reverse" else [line]
    order = insert("Purchase Order", supplier=supplier.name, company=company.name, schedule_date=add_days(nowdate(), 1),
                   currency="USD", conversion_rate=1, items=lines).submit()
    receipt_args = {"filtered_children": [order.items[0].name]} if mixed == "reverse" else None
    receipt = make_purchase_receipt(order.name, args=receipt_args)
    quantity = {"exceptions": 111, "returns": 1, "reverse": 1, "precision": 6}.get(mixed, 4)
    receipt.items[0].update({"qty": quantity, "received_qty": quantity})
    receipt.insert()

    identities = {}
    role_sets = {label: [role] for label, role in ROLES.items()}
    if mixed == "exceptions":
        role_sets.update({"仅数量例外": [ROLES["库存"], ROLES["财务"], STOCK_EXCEPTION],
                          "仅金额例外": [ROLES["库存"], ROLES["财务"], BILLING_EXCEPTION]})
    if mixed == "precision":
        role_sets["金额例外"] = [ROLES["财务"], BILLING_EXCEPTION]
    for index, (label, assigned) in enumerate(role_sets.items(), start=1):
        user = insert("User", email=f"ow46-role-{index}@example.invalid", first_name=f"OW46 role {index}",
                      user_type="System User", send_welcome_email=0, roles=[{"role": role} for role in assigned],
                      api_key=secrets.token_hex(16), api_secret=secrets.token_hex(24))
        roles = set(frappe.get_roles(user.name))
        assert roles - {"All", "Desk User", "Guest"} == set(assigned), roles
        identities[label] = {"user": user.name, "roles": sorted(roles),
                             "token": user.api_key + ":" + user.get_password("api_secret")}
    os.umask(0o077)
    with AUTH.open("x", encoding="utf-8") as stream:
        json.dump({"identities": identities, "order": order.name, "receipt": receipt.name}, stream)
    frappe.db.commit()
    frappe.destroy()


def make_invoice(receipt):
    from erpnext.stock.doctype.purchase_receipt.purchase_receipt import make_purchase_invoice

    connect()
    invoice = make_purchase_invoice(receipt)
    assert invoice.items[0].purchase_receipt == receipt and invoice.items[0].purchase_order
    invoice.insert()
    frappe.db.commit()
    print(invoice.name)
    frappe.destroy()


def snapshot(order, receipt, invoice):
    connect()
    connection = frappe.db.sql("SELECT CONNECTION_ID()")[0][0]
    purchase_order = frappe.get_doc("Purchase Order", order)
    purchase_receipt = frappe.get_doc("Purchase Receipt", receipt)
    purchase_invoice = frappe.get_doc("Purchase Invoice", invoice)
    row = purchase_order.items[0]
    assert purchase_receipt.items[0].purchase_order == order and purchase_receipt.items[0].purchase_order_item == row.name
    assert purchase_invoice.items[0].purchase_receipt == receipt and purchase_invoice.items[0].purchase_order == order
    assert purchase_invoice.items[0].po_detail == row.name and purchase_invoice.items[0].pr_detail == purchase_receipt.items[0].name
    # 明细按持久化主键排序，保留全部字段用于前后逐行比较。
    ledgers = {table: frappe.get_all(table, filters={"voucher_no": ("in", [receipt, invoice])},
                                    fields=["*"], order_by="name") for table in TABLES[-2:]}
    state = {"order": [purchase_order.docstatus, purchase_order.status, row.received_qty, purchase_order.per_billed],
             "receipt": [purchase_receipt.docstatus, purchase_receipt.status],
             "invoice": [purchase_invoice.docstatus, purchase_invoice.status, purchase_invoice.update_stock],
             "ledgers": ledgers}
    print(json.dumps({"connection": connection, "state": state}, default=str))
    frappe.destroy()


def child(action, *args):
    return subprocess.check_output([sys.executable, __file__, action, *args], text=True).strip()


def request(identity, path, method="GET", data=None):
    body = json.dumps(data).encode() if data is not None else None
    req = Request("http://127.0.0.1:18046" + path, body, method=method, headers={
        "Host": SITE, "Authorization": "token " + identity["token"], "Content-Type": "application/json"})
    try:
        with NO_PROXY.open(req, timeout=30) as response:
            return response.status, json.load(response)
    except HTTPError as error:
        with error:
            return error.code, json.load(error)


def verify():
    seed_data = json.loads(AUTH.read_text())
    identities = seed_data["identities"]
    order, receipt = seed_data["order"], seed_data["receipt"]

    def check(role, path, expected, method="GET", data=None, exception=None):
        status, response = request(identities[role], path, method, data)
        print("HTTP", role, method, path, status, response.get("exc_type", ""), flush=True)
        assert status == expected and (exception is None or response.get("exc_type") == exception), (
            status, response.get("exc_type"), response.get("_server_messages"))
        return response

    def resource(doctype, name):
        return f"/api/resource/{quote(doctype)}/{quote(name)}"

    for role, identity in identities.items():
        outcome = check(role, "/api/method/frappe.auth.get_logged_user", 200)
        assert outcome["message"] == identity["user"]
        print("有效角色", role, identity["roles"])

    assert check("采购", resource("Purchase Order", order), 200)["data"]["items"][0]["received_qty"] == 0
    result = check("库存", resource("Purchase Receipt", receipt), 200, "PUT", {"docstatus": 1})
    assert result["data"]["docstatus"] == 1
    invoice = child("invoice", receipt).splitlines()[-1]
    invoice_path = resource("Purchase Invoice", invoice)
    check("采购", invoice_path, 403, "PUT", {"docstatus": 1}, "PermissionError")
    assert check("财务", invoice_path, 200)["data"]["docstatus"] == 0
    assert check("财务", invoice_path, 200, "PUT", {"docstatus": 1})["data"]["docstatus"] == 1

    before = json.loads(child("snapshot", order, receipt, invoice))
    assert before["state"]["order"][0] == before["state"]["receipt"][0] == before["state"]["invoice"][0] == 1
    assert before["state"]["order"][2] == 4
    assert before["state"]["invoice"][2] == 0
    assert all(before["state"]["ledgers"].values())
    cancel = "/api/method/frappe.desk.form.save.cancel"
    data = {"doctype": "Purchase Receipt", "name": receipt}
    check("财务", cancel, 403, "POST", data, "PermissionError")
    outcome = check("库存", cancel, 417, "POST", data, "LinkExistsError")
    assert invoice in json.dumps(outcome), "收货取消的阻断信息缺少关联发票"
    after = json.loads(child("snapshot", order, receipt, invoice))
    assert after["connection"] != before["connection"] and after["state"] == before["state"]
    print("独立数据库连接", before["connection"], after["connection"])
    print("前后状态相同", {key: before["state"][key] for key in ("order", "receipt", "invoice")})
    for label, sample in (("前", before), ("后", after)):
        digest = hashlib.sha256(json.dumps(sample["state"], sort_keys=True).encode()).hexdigest()
        print("业务状态与完整分录摘要", label, digest)
    for table, rows in after["state"]["ledgers"].items():
        columns = ("voucher_type", "actual_qty", "stock_value_difference") if table == "Stock Ledger Entry" else (
            "voucher_type", "account", "debit", "credit", "is_cancelled")
        print("逐行一致", table, len(rows), [{col: row[col] for col in columns} for row in rows])


def retire():
    connect()
    identities = json.loads(AUTH.read_text())["identities"]
    for identity in identities.values():
        user = frappe.get_doc("User", identity["user"])
        user.update({"enabled": 0, "api_key": None, "api_secret": None})
        user.save()
    frappe.db.commit()
    for identity in identities.values():
        user = frappe.get_doc("User", identity["user"])
        assert not user.enabled and not user.api_key
    print(f"{len(identities)} 个合成身份已禁用，API Key 已移除")
    frappe.destroy()


def serve(mode="serial"):
    from frappe.app import application
    from werkzeug.serving import run_simple

    run_simple("127.0.0.1", 18046, application, use_reloader=False, use_debugger=False, threaded=mode == "threaded")


if __name__ == "__main__":
    actions = {"seed": seed, "serve": serve, "verify": verify, "invoice": make_invoice,
               "snapshot": snapshot, "retire": retire}
    actions[sys.argv[1]](*sys.argv[2:])
