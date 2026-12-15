import hashlib
import json
import subprocess
import sys
from pathlib import Path
from urllib.parse import quote

import frappe

from ow46_http import AUTH, child as base_child, connect, insert, request
from ow46_http_mixed import snapshot

ORDER = "Purchase Order"
RECEIPT = "Purchase Receipt"
INVOICE = "Purchase Invoice"
CANCEL = "/api/method/frappe.desk.form.save.cancel"
EVIDENCE = Path("ow46-http-boundary-receipts.jsonl")


def prepare_direct_invoice(original_order):
    from erpnext.buying.doctype.purchase_order.purchase_order import make_purchase_invoice

    connect()
    original = frappe.get_doc(ORDER, original_order)
    line = original.items[0]
    original_item = frappe.get_doc("Item", line.item_code)
    item = insert("Item", item_code="OW46 Synthetic Quantity Item", item_group=original_item.item_group,
                  stock_uom=original_item.stock_uom, is_stock_item=1, over_delivery_receipt_allowance=0,
                  over_billing_allowance=20)
    order = insert(ORDER, supplier=original.supplier, company=original.company, schedule_date=original.schedule_date,
                   currency=original.currency, conversion_rate=1,
                   items=[{"item_code": item.name, "qty": 100, "rate": 50,
                           "warehouse": line.warehouse}]).submit()
    invoice = make_purchase_invoice(order.name)
    invoice.update_stock = 1
    # 订单和发票同价，物料允许的开票额高于两次试验金额，单独观察数量限制。
    invoice.items[0].update({"qty": 110, "received_qty": 110, "warehouse": line.warehouse})
    invoice.insert()
    assert invoice.grand_total == 5500 and not invoice.items[0].purchase_receipt
    frappe.db.commit()
    print(json.dumps({"order": order.name, "line": order.items[0].name, "invoice": invoice.name}))
    frappe.destroy()


def child(action, *args):
    result = subprocess.check_output([sys.executable, __file__, action, *args], text=True)
    return json.loads(result.strip().splitlines()[-1])


def resource(table, name):
    return f"/api/resource/{quote(table)}/{quote(name)}"


def verify():
    seed = json.loads(AUTH.read_text())
    order, receipt, identities = seed["order"], seed["receipt"], seed["identities"]
    EVIDENCE.touch(mode=0o600, exist_ok=False)

    def save(data):
        with EVIDENCE.open("a", encoding="utf-8") as stream:
            stream.write(json.dumps(data, ensure_ascii=False) + "\n")

    def call(label, role, path, method="GET", data=None):
        status, response = request(identities[role], path, method, data)
        save({"试次": label, "身份": role, "方法": method, "入口": path, "请求字段": data, "HTTP": status,
              "异常": response.get("exc_type"), "提示": response.get("_server_messages")})
        print("HTTP", label, role, status, response.get("exc_type", ""), flush=True)
        return status, response

    def captured(label, order_name):
        sample = child("snapshot", order_name)
        save({"试次": label, "独立读回": sample})
        digest = hashlib.sha256(json.dumps(sample["state"], sort_keys=True).encode()).hexdigest()
        print("独立读回", label, "连接", sample["connection"], "摘要", digest, flush=True)
        return sample

    def blocked(label, role, order_name, path, method, data, exception, *messages):
        before = captured(label + "前", order_name)
        status, response = call(label, role, path, method, data)
        after = captured(label + "后", order_name)
        detail = response.get("_server_messages", "")
        assert status == 417 and response.get("exc_type") == exception, (status, detail)
        assert all(message in detail for message in messages), detail
        assert before["connection"] != after["connection"] and before["state"] == after["state"]
        return after["state"]

    def submit(label, role, table, name):
        status, response = call(label, role, resource(table, name), "PUT", {"docstatus": 1})
        assert status == 200 and response["data"]["docstatus"] == 1, (status, response.get("_server_messages"))
        return response["data"]

    def row(table, state, name):
        result, = [entry for entry in state[table] if entry["name"] == name]
        return result

    def posting(state, voucher, inventory, accounting):
        stock = sorted((r["actual_qty"], r["stock_value_difference"], r["is_cancelled"])
                       for r in state["Stock Ledger Entry"] if r["voucher_no"] == voucher)
        gl = sorted((r["account"].removesuffix(" - OW46"), r["debit"], r["credit"], r["is_cancelled"])
                    for r in state["GL Entry"] if r["voucher_no"] == voucher)
        print("凭证分录", voucher, "库存", stock, "总账", gl, flush=True)
        assert stock == inventory and gl == sorted(accounting)

    def order_values(state, name, quantity, amount):
        order_line, = [r for r in state[ORDER + " Item"] if r["parent"] == name]
        assert row(ORDER, state, name)["docstatus"] == 1
        assert (order_line["received_qty"], order_line["returned_qty"], order_line["billed_amt"]) == (quantity, 0, amount)
        print("订单累计", name, "收货", quantity, "退货 0，开票", amount)

    for role, identity in identities.items():
        status, result = call("身份读回", role, "/api/method/frappe.auth.get_logged_user")
        assert status == 200 and result["message"] == identity["user"]
        print("有效角色", role, identity["roles"])
    submit("普通收货四件", "库存", RECEIPT, receipt)
    state = blocked("有已提交收货时取消采购订单", "采购", order, CANCEL, "POST",
                    {"doctype": ORDER, "name": order}, "LinkExistsError", receipt)
    assert row(RECEIPT, state, receipt)["docstatus"] == 1
    order_values(state, order, 4, 0)
    posting(state, receipt, [(4, 200, 0)], [("Stock In Hand", 200, 0, 0), ("Stock Received But Not Billed", 0, 200, 0)])

    linked_invoice = base_child("invoice", receipt).splitlines()[-1]
    state = blocked("引用已收货明细时尝试更新库存", "财务", order, resource(INVOICE, linked_invoice), "PUT",
                    {"docstatus": 1, "update_stock": 1}, "ValidationError", "Stock Update Not Allowed", receipt)
    linked_line, = [r for r in state[INVOICE + " Item"] if r["parent"] == linked_invoice]
    receipt_line, = [r for r in state[RECEIPT + " Item"] if r["parent"] == receipt]
    assert linked_line["purchase_receipt"] == receipt and linked_line["pr_detail"] == receipt_line["name"]
    assert row(INVOICE, state, linked_invoice)["docstatus"] == row(INVOICE, state, linked_invoice)["update_stock"] == 0
    accepted = submit("同张发票关闭库存更新后提交", "财务", INVOICE, linked_invoice)
    assert accepted["update_stock"] == 0
    state = captured("引用明细的普通发票提交后", order)["state"]
    order_values(state, order, 4, 200)
    posting(state, linked_invoice, [], [("Stock Received But Not Billed", 200, 0, 0), ("Creditors", 0, 200, 0)])

    direct = child("prepare", order)
    path = resource(INVOICE, direct["invoice"])
    status, draft = call("直接发票草稿", "财务", path)
    assert status == 200 and draft["data"]["grand_total"] == 5500
    items = draft["data"]["items"]
    items[0].update({"qty": 111, "received_qty": 111})
    state = blocked("库存发票尝试入库 111 件", "财务", direct["order"], path, "PUT",
                    {"docstatus": 1, "items": items}, "OverAllowanceError", "Over Receipt/Delivery Allowance")
    assert row(INVOICE, state, direct["invoice"])["docstatus"] == 0
    order_values(state, direct["order"], 0, 0)
    accepted = submit("同张库存发票按 110 件提交", "财务", INVOICE, direct["invoice"])
    assert accepted["update_stock"] == 1 and accepted["items"][0]["qty"] == 110
    state = captured("库存发票 110 件提交后", direct["order"])["state"]
    order_values(state, direct["order"], 110, 5500)
    posting(state, direct["invoice"], [(110, 5500, 0)], [("Stock In Hand", 5500, 0, 0), ("Creditors", 0, 5500, 0)])
    state = blocked("有已提交库存发票时取消采购订单", "采购", direct["order"], CANCEL, "POST",
                    {"doctype": ORDER, "name": direct["order"]}, "LinkExistsError", direct["invoice"])
    assert row(INVOICE, state, direct["invoice"])["docstatus"] == 1
    order_values(state, direct["order"], 110, 5500)


if __name__ == "__main__":
    {"verify": verify, "prepare": prepare_direct_invoice, "snapshot": snapshot}[sys.argv[1]](*sys.argv[2:])
