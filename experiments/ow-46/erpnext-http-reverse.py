import hashlib
import json
import subprocess
import sys
from pathlib import Path
from urllib.parse import quote

import frappe

from ow46_http import AUTH, connect, insert, request
from ow46_http_mixed import snapshot

INVOICE = "Purchase Invoice"
RECEIPT = "Purchase Receipt"
ORDER = "Purchase Order"
EVIDENCE = Path("ow46-http-reverse-receipts.jsonl")


def prepare(order, isolated=""):
    from erpnext.buying.doctype.purchase_order.purchase_order import make_purchase_invoice

    connect()
    source = frappe.get_doc(ORDER, order)
    row = source.items[0]
    if isolated:
        source = insert(ORDER, supplier=source.supplier, company=source.company, schedule_date=source.schedule_date,
                        currency=source.currency, conversion_rate=1,
                        items=[{"item_code": row.item_code, "rate": row.rate, "uom": row.uom,
                                "conversion_factor": row.conversion_factor, "warehouse": row.warehouse, "qty": 2}]).submit()
        row = source.items[0]
    invoice = make_purchase_invoice(source.name, args={"filtered_children": [row.name]})
    invoice.update_stock = 1
    line, = invoice.items
    assert line.po_detail == row.name
    line.update({"qty": 0.5, "received_qty": 0.5, "stock_qty": 6, "warehouse": row.warehouse})
    invoice.insert()
    frappe.db.commit()
    print(json.dumps({"order": source.name, "line": row.name, "invoice": invoice.name}))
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

    def save(row):
        with EVIDENCE.open("a", encoding="utf-8") as stream:
            stream.write(json.dumps(row, ensure_ascii=False) + "\n")

    def check(label, role, path, method="GET", data=None):
        status, response = request(identities[role], path, method, data)
        save({"试次": label, "身份": role, "方法": method, "入口": path, "请求": data, "HTTP": status,
              "异常": response.get("exc_type"), "提示": response.get("_server_messages")})
        print("HTTP", label, role, status, response.get("exc_type", ""), flush=True)
        assert status == 200, (status, response.get("_server_messages"))
        return response

    def captured(label, quantity, value):
        sample = child("snapshot", order)
        state = sample["state"]
        save({"试次": label, "独立读回": sample})
        active = [row for row in state["Stock Ledger Entry"] if not row["is_cancelled"]]
        assert sum(row["actual_qty"] for row in active) == quantity
        assert sum(row["stock_value_difference"] for row in active) == value
        assert sum(row["actual_qty"] for row in state["Bin"]) == quantity
        digest = hashlib.sha256(json.dumps(state, sort_keys=True).encode()).hexdigest()
        print("独立读回", label, "连接", sample["connection"], "库存", quantity, value, "摘要", digest, flush=True)
        return state

    def order_line(state, parent, index):
        line, = [r for r in state["Purchase Order Item"] if r["parent"] == parent and r["idx"] == index]
        assert (line["qty"], line["uom"], line["conversion_factor"], line["rate"]) == (2, "OW46 Box", 12, 120)
        return line

    def focus(state, quantity, billed, side):
        line = order_line(state, order, 1)
        assert (line["received_qty"], line["returned_qty"], line["billed_amt"]) == (quantity, 0, billed)
        assert order_line(state, order, 2) == side
        header, = [r for r in state[ORDER] if r["name"] == order]
        assert header["per_received"] == quantity / 4 * 100
        print("原单目标与旁路", quantity, side["received_qty"], "整单进度", header["per_received"], flush=True)
        return line["name"]

    def submit(label, role, table, name):
        assert check(label, role, resource(table, name), "PUT", {"docstatus": 1})["data"]["docstatus"] == 1

    def entries(state, voucher):
        stock = sorted((row["actual_qty"], row["stock_value_difference"], row["is_cancelled"])
                       for row in state["Stock Ledger Entry"] if row["voucher_no"] == voucher)
        gl = sorted((row["account"].removesuffix(" - OW46"), row["debit"], row["credit"], row["is_cancelled"])
                    for row in state["GL Entry"] if row["voucher_no"] == voucher)
        print("凭证逐行", voucher, "库存", stock, "总账", gl, flush=True)
        return stock, gl

    def verify_posting(state, table, voucher, target, quantity, value, counterparty):
        item, = [row for row in state[table + " Item"] if row["parent"] == voucher]
        link = "po_detail" if table == INVOICE else "purchase_order_item"
        assert item[link] == target and item["uom"] == "OW46 Box" and item["conversion_factor"] == 12
        assert item["qty"] * 12 == quantity
        if table == INVOICE:
            invoice, = [row for row in state[INVOICE] if row["name"] == voucher]
            assert invoice["update_stock"] == 1 and not invoice["is_return"]
        stock, gl = entries(state, voucher)
        assert stock == [(quantity, value, 0)]
        assert gl == sorted([("Stock In Hand", value, 0, 0), (counterparty, 0, value, 0)])

    for role, identity in identities.items():
        assert check("身份读回", role, "/api/method/frappe.auth.get_logged_user")["message"] == identity["user"]
        print("有效角色", role, identity["roles"])
    rows = check("采购读原单两行", "采购", resource(ORDER, order))["data"]["items"]
    assert len(rows) == 2 and rows[0]["item_code"] == rows[1]["item_code"]
    initial = captured("初始", 0, 0)
    side = order_line(initial, order, 2)
    assert (side["received_qty"], side["returned_qty"], side["billed_amt"]) == (0, 0, 0)
    focus(initial, 0, 0, side)

    first = child("prepare", order)
    submit("先提交库存发票半箱", "财务", INVOICE, first["invoice"])
    after_invoice = captured("库存发票先入库", 6, 60)
    target = focus(after_invoice, 0.5, 60, side)
    verify_posting(after_invoice, INVOICE, first["invoice"], target, 6, 60, "Creditors")
    submit("再提交普通收货一箱", "库存", RECEIPT, receipt)
    after_receipt = captured("普通收货后", 18, 180)
    assert focus(after_receipt, 1.5, 60, side) == target
    verify_posting(after_receipt, RECEIPT, receipt, target, 12, 120, "Stock Received But Not Billed")

    isolated = child("prepare", order, "isolated")
    invoice = isolated["invoice"]
    submit("独立订单的正向库存发票", "财务", INVOICE, invoice)
    before_cancel = captured("独立发票取消前", 24, 240)
    focus(before_cancel, 1.5, 60, side)
    own_line = order_line(before_cancel, isolated["order"], 1)
    assert (own_line["received_qty"], own_line["returned_qty"], own_line["billed_amt"]) == (0.5, 0, 60)
    assert not any(row["return_against"] == invoice for row in before_cancel[INVOICE])
    assert not any(row["purchase_order"] == isolated["order"] for row in before_cancel[RECEIPT + " Item"])
    verify_posting(before_cancel, INVOICE, invoice, own_line["name"], 6, 60, "Creditors")
    check("取消未被引用的正向库存发票", "财务", "/api/method/frappe.desk.form.save.cancel", "POST",
          {"doctype": INVOICE, "name": invoice})
    after_cancel = captured("独立发票取消后", 18, 180)
    focus(after_cancel, 1.5, 60, side)
    own_line = order_line(after_cancel, isolated["order"], 1)
    assert (own_line["received_qty"], own_line["returned_qty"], own_line["billed_amt"]) == (0, 0, 0)
    cancelled, = [row for row in after_cancel[INVOICE] if row["name"] == invoice]
    assert cancelled["docstatus"] == 2
    stock, gl = entries(after_cancel, invoice)
    assert [row[0] for row in stock] == [-6, 6] and all(row[2] for row in stock)
    assert gl == sorted([("Stock In Hand", 60, 0, 1), ("Creditors", 0, 60, 1),
                        ("Stock In Hand", 0, 60, 1), ("Creditors", 60, 0, 1)])
    for table in ("Stock Ledger Entry", "GL Entry"):
        assert [r for r in before_cancel[table] if r["voucher_no"] != invoice] == [
            r for r in after_cancel[table] if r["voucher_no"] != invoice]


if __name__ == "__main__":
    {"verify": verify, "prepare": prepare, "snapshot": snapshot}[sys.argv[1]](*sys.argv[2:])
