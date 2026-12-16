import hashlib
import json
import subprocess
import sys
from pathlib import Path
from urllib.parse import quote

import frappe

from ow46_http import AUTH, TABLES, child, connect, request

RESULTS = Path("ow46-http-mixed-receipts.jsonl")


def prepare(kind, order, quantity):
    from erpnext.buying.doctype.purchase_order.purchase_order import make_purchase_invoice, make_purchase_receipt

    connect()
    if kind == "invoice":
        document = make_purchase_invoice(order)
        document.update_stock = 1
        document.items[0].qty = int(quantity)
        document.items[0].warehouse = frappe.get_doc("Purchase Order", order).items[0].warehouse
    else:
        document = make_purchase_receipt(order)
        document.items[0].update({"qty": int(quantity), "received_qty": int(quantity)})
    document.insert()
    frappe.db.commit()
    print(document.name)
    frappe.destroy()


def snapshot(order):
    connect()
    connection = frappe.db.sql("SELECT CONNECTION_ID()")[0][0]
    row = frappe.get_doc("Purchase Order", order).items[0]
    state = {table: frappe.get_all(table, fields=["*"], order_by="name") for table in (
        *TABLES, "Purchase Order Item", "Purchase Receipt Item", "Purchase Invoice Item", "Bin")}
    settings = {
        "item": frappe.db.get_value("Item", row.item_code, "over_delivery_receipt_allowance"),
        "stock": frappe.db.get_single_value("Stock Settings", "over_delivery_receipt_allowance"),
        "exception_role": frappe.db.get_single_value("Stock Settings", "role_allowed_to_over_deliver_receive"),
    }
    print(json.dumps({"connection": connection, "state": state, "settings": settings}, default=str))
    frappe.destroy()


def verify():
    seed = json.loads(AUTH.read_text())
    identities = seed["identities"]
    order, receipt = seed["order"], seed["receipt"]
    RESULTS.touch(mode=0o600, exist_ok=False)

    def save(record):
        with RESULTS.open("a", encoding="utf-8") as stream:
            stream.write(json.dumps(record, ensure_ascii=False) + "\n")

    def check(label, role, path, expected=200, method="GET", data=None, exception=None):
        status, result = request(identities[role], path, method, data)
        # 留存请求业务字段和结果，不采集认证头、用户凭据或堆栈。
        detail = {key: result[key] for key in ("exc_type", "_server_messages") if key in result}
        save({"label": label, "role": role, "path": path, "method": method, "request": data,
              "status": status, "result": detail})
        print("HTTP", label, role, method, status, detail.get("exc_type", ""), flush=True)
        assert status == expected and (exception is None or detail.get("exc_type") == exception), detail
        return result

    def resource(table, name):
        return f"/api/resource/{quote(table)}/{quote(name)}"

    def captured(label, quantity):
        body = subprocess.check_output([sys.executable, __file__, "snapshot", order], text=True)
        sample = json.loads(body)
        state = sample["state"]
        save({"label": label, "snapshot": sample})
        assert sample["settings"] == {"item": 0.0, "stock": 10.0, "exception_role": "Stock Manager"}
        assert len(state["Purchase Order"]) == len(state["Purchase Order Item"]) == 1
        row = state["Purchase Order Item"][0]
        assert row["parent"] == order and row["qty"] == 100 and row["received_qty"] == quantity, row["received_qty"]
        assert all(line["purchase_order"] == order and line["purchase_order_item"] == row["name"]
                   for line in state["Purchase Receipt Item"])
        assert all(line["purchase_order"] == order and line["po_detail"] == row["name"]
                   for line in state["Purchase Invoice Item"])
        assert sum(float(line["actual_qty"]) for line in state["Stock Ledger Entry"] if not line["is_cancelled"]) == quantity
        digest = hashlib.sha256(json.dumps(state, sort_keys=True).encode()).hexdigest()
        print("独立读回", label, "连接", sample["connection"], "累计", quantity, "整表摘要", digest)
        return sample

    def ledger(sample, voucher, stock, general):
        state = sample["state"]
        inventory = sorted((float(row["actual_qty"]), float(row["stock_value_difference"]))
                           for row in state["Stock Ledger Entry"] if row["voucher_no"] == voucher)
        accounting = sorted((row["account"].removesuffix(" - OW46"), float(row["debit"]), float(row["credit"]))
                            for row in state["GL Entry"] if row["voucher_no"] == voucher and not row["is_cancelled"])
        print("凭证明细", voucher, "库存", inventory, "总账", accounting, flush=True)
        assert inventory == stock and accounting == sorted(general), (inventory, accounting)

    for role, identity in identities.items():
        result = check("身份回读", role, "/api/method/frappe.auth.get_logged_user")
        assert result["message"] == identity["user"] and "Stock Manager" not in identity["roles"]
        print("有效角色", role, identity["roles"])
    order_path = resource("Purchase Order", order)
    assert check("订单原始数量", "采购", order_path)["data"]["items"][0]["received_qty"] == 0
    captured("初始", 0)

    result = check("普通收货 4", "库存", resource("Purchase Receipt", receipt), method="PUT", data={"docstatus": 1})
    assert result["data"]["docstatus"] == 1
    ledger(captured("普通收货", 4), receipt, [(4, 200)],
           [("Stock In Hand", 200, 0), ("Stock Received But Not Billed", 0, 200)])

    ordinary = child("invoice", receipt).splitlines()[-1]
    result = check("发票关闭更新库存", "财务", resource("Purchase Invoice", ordinary), method="PUT", data={"docstatus": 1})
    assert result["data"]["docstatus"] == 1 and result["data"]["update_stock"] == 0
    ledger(captured("不开库存发票", 4), ordinary, [],
           [("Stock Received But Not Billed", 200, 0), ("Creditors", 0, 200)])

    stocked = subprocess.check_output([sys.executable, __file__, "prepare", "invoice", order, "6"], text=True).strip().splitlines()[-1]
    result = check("发票开启更新库存 6", "财务", resource("Purchase Invoice", stocked), method="PUT", data={"docstatus": 1})
    assert result["data"]["docstatus"] == result["data"]["update_stock"] == 1
    against_order = captured("开库存发票", 10)
    ledger(against_order, stocked, [(6, 300)], [("Stock In Hand", 300, 0), ("Creditors", 0, 300)])

    edge = subprocess.check_output([sys.executable, __file__, "prepare", "receipt", order, "100"], text=True).strip().splitlines()[-1]
    path = resource("Purchase Receipt", edge)
    draft = check("边界草稿", "库存", path)["data"]
    assert draft["docstatus"] == 0 and draft["items"][0]["qty"] == 100
    before = captured("越限请求前", 10)
    items = draft["items"]
    items[0].update({"qty": 101, "received_qty": 101})
    result = check("尝试累计 111", "库存", path, 417, "PUT", {"docstatus": 1, "items": items}, "OverAllowanceError")
    assert "Limit Crossed" in result["_server_messages"]
    after = captured("越限请求后", 10)
    assert before["connection"] != after["connection"] and before["state"] == after["state"]
    print("累计 111 被拒绝，订单、所有单据及逐行分录状态一致")

    result = check("提交累计 110", "库存", path, method="PUT", data={"docstatus": 1})
    assert result["data"]["docstatus"] == 1 and result["data"]["items"][0]["qty"] == 100
    ledger(captured("累计 110", 110), edge, [(100, 5000)],
           [("Stock In Hand", 5000, 0), ("Stock Received But Not Billed", 0, 5000)])


if __name__ == "__main__":
    {"verify": verify, "prepare": prepare, "snapshot": snapshot}[sys.argv[1]](*sys.argv[2:])
