import hashlib
import json
import subprocess
import sys
from decimal import Decimal
from pathlib import Path
from urllib.parse import quote

import frappe

from ow46_http import AUTH, BILLING_EXCEPTION, connect, insert, request
from ow46_http_mixed import snapshot

ORDER = "Purchase Order"
RECEIPT = "Purchase Receipt"
INVOICE = "Purchase Invoice"
EVIDENCE = Path("ow46-http-precision-receipts.jsonl")


def prepare_quantity(source):
    from erpnext.buying.doctype.purchase_order.purchase_order import make_purchase_receipt

    connect()
    base = frappe.get_doc(ORDER, source)
    line = base.items[0]
    system = frappe.get_single("System Settings")
    system.update({"float_precision": "3", "currency_precision": "2",
                   "language": system.language or "en", "time_zone": system.time_zone or "UTC"})
    system.save()
    unit = insert("UOM", uom_name="OW46 Fraction", must_be_whole_number=0)
    item = insert("Item", item_code="OW46 Precision Item", item_group=frappe.db.get_value("Item", line.item_code, "item_group"),
                  stock_uom=unit.name, is_stock_item=1, over_delivery_receipt_allowance=5)
    order = insert(ORDER, supplier=base.supplier, company=base.company, schedule_date=base.schedule_date,
                   currency=base.currency, conversion_rate=1,
                   items=[{"item_code": item.name, "qty": 128, "rate": 10, "warehouse": line.warehouse}]).submit()
    receipt = make_purchase_receipt(order.name)
    receipt.items[0].update({"qty": 134.412, "received_qty": 134.412})
    receipt.insert()
    print(json.dumps({"order": order.name, "receipt": receipt.name}))
    frappe.db.commit()
    frappe.destroy()


def prepare_invoice(receipt, quantity, rate):
    from erpnext.stock.doctype.purchase_receipt.purchase_receipt import make_purchase_invoice

    connect()
    invoice = make_purchase_invoice(receipt)
    invoice.items[0].update({"qty": int(quantity), "rate": float(rate), "price_list_rate": float(rate)})
    invoice.insert()
    assert not invoice.update_stock and invoice.items[0].pr_detail
    print(json.dumps({"invoice": invoice.name, "amount_precision": invoice.items[0].precision("amount")}))
    frappe.db.commit()
    frappe.destroy()


def read_precision(order, receipt):
    connect()
    order_line = frappe.get_doc(ORDER, order).items[0]
    receipt_line = frappe.get_doc(RECEIPT, receipt).items[0]
    result = {
        "订单累计收货精度": order_line.precision("received_qty"),
        "收货数量精度": receipt_line.precision("qty"),
        "收货金额精度": receipt_line.precision("amount"),
        "全局数量容差": frappe.db.get_single_value("Stock Settings", "over_delivery_receipt_allowance"),
        "物料数量容差": frappe.db.get_value("Item", order_line.item_code, "over_delivery_receipt_allowance"),
        "允许小数": not frappe.db.get_value("UOM", receipt_line.uom, "must_be_whole_number"),
        "全局开票容差": frappe.db.get_single_value("Accounts Settings", "over_billing_allowance"),
        "财务例外": frappe.db.get_single_value("Accounts Settings", "role_allowed_to_over_bill"),
        "调整入库价": frappe.db.get_single_value("Buying Settings", "set_landed_cost_based_on_purchase_invoice_rate"),
    }
    print(json.dumps(result, ensure_ascii=False))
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

    def save(record):
        with EVIDENCE.open("a", encoding="utf-8") as stream:
            stream.write(json.dumps(record, ensure_ascii=False) + "\n")

    def call(label, role, path, method="GET", data=None):
        status, response = request(identities[role], path, method, data)
        save({"试次": label, "身份": role, "方法": method, "HTTP": status, "请求": data,
              "异常": response.get("exc_type"), "提示": response.get("_server_messages")})
        print("HTTP", label, role, status, response.get("exc_type", ""), flush=True)
        return status, response

    def captured(label, target_order):
        sample = child("snapshot", target_order)
        save({"试次": label, "独立读回": sample})
        digest = hashlib.sha256(json.dumps(sample["state"], sort_keys=True).encode()).hexdigest()
        print("独立读回", label, "连接", sample["connection"], "摘要", digest, flush=True)
        return sample

    def denied(label, role, target_order, path, data, exception, message):
        before = captured(label + "前", target_order)
        status, response = call(label, role, path, "PUT", data)
        after = captured(label + "后", target_order)
        assert status == 417 and response.get("exc_type") == exception, (status, response.get("_server_messages"))
        assert message in response.get("_server_messages", ""), response.get("_server_messages")
        assert before["connection"] != after["connection"] and before["state"] == after["state"]
        return after["state"]

    def submit(label, role, table, name, data=None):
        status, response = call(label, role, resource(table, name), "PUT", {"docstatus": 1, **(data or {})})
        assert status == 200 and response["data"]["docstatus"] == 1, (status, response.get("_server_messages"))
        return response["data"]

    def entries(state, voucher):
        stock = [(row["actual_qty"], row["stock_value_difference"]) for row in state["Stock Ledger Entry"]
                 if row["voucher_no"] == voucher and not row["is_cancelled"]]
        gl = sorted((row["account"].removesuffix(" - OW46"), row["debit"], row["credit"])
                    for row in state["GL Entry"] if row["voucher_no"] == voucher and not row["is_cancelled"])
        print("逐笔分录", voucher, "库存", stock, "总账", gl, flush=True)
        return stock, gl

    for role, identity in identities.items():
        status, response = call("身份读回", role, "/api/method/frappe.auth.get_logged_user")
        assert status == 200 and response["message"] == identity["user"]
        print("有效角色", role, identity["roles"])
    assert BILLING_EXCEPTION in identities["金额例外"]["roles"] and BILLING_EXCEPTION not in identities["财务"]["roles"]

    quantity = child("quantity", order)
    settings = child("precision", quantity["order"], quantity["receipt"])
    save({"精度与配置": settings})
    print("精度与配置", settings, flush=True)
    assert settings == {"订单累计收货精度": 3, "收货数量精度": 3, "收货金额精度": 2,
                        "全局数量容差": 10, "物料数量容差": 5, "允许小数": True,
                        "全局开票容差": 10, "财务例外": BILLING_EXCEPTION, "调整入库价": 0}
    status, draft = call("读取数量草稿", "库存", resource(RECEIPT, quantity["receipt"]))
    assert status == 200 and draft["data"]["items"][0]["qty"] == 134.412
    items = draft["data"]["items"]
    items[0].update({"qty": 134.413, "received_qty": 134.413})
    denied("超收 134.413", "库存", quantity["order"], resource(RECEIPT, quantity["receipt"]),
           {"docstatus": 1, "items": items}, "OverAllowanceError", "Over Receipt/Delivery Allowance")
    submit("超收 134.412", "库存", RECEIPT, quantity["receipt"])
    state = captured("数量边界成功后", quantity["order"])["state"]
    line, = [row for row in state[ORDER + " Item"] if row["parent"] == quantity["order"]]
    assert (line["qty"], line["received_qty"]) == (128, 134.412)
    stock, gl = entries(state, quantity["receipt"])
    assert stock == [(134.412, 1344.12)]
    assert gl == [("Stock In Hand", 1344.12, 0), ("Stock Received But Not Billed", 0, 1344.12)]

    submit("关联金额样例先收货 6 件", "库存", RECEIPT, receipt)
    state = captured("关联金额样例收货后", order)["state"]
    stock, gl = entries(state, receipt)
    assert stock == [(6, 300)] and gl == [("Stock In Hand", 300, 0), ("Stock Received But Not Billed", 0, 300)]
    receipt_line, = [row for row in state[RECEIPT + " Item"] if row["parent"] == receipt]
    assert receipt_line["amount"] == 300

    def invoice_draft(units, rate):
        result = child("invoice", receipt, units, rate)
        assert result["amount_precision"] == 2
        return result["invoice"]

    def billed(label, invoice, invoice_amount, cumulative):
        state = captured(label, order)["state"]
        line, = [row for row in state[RECEIPT + " Item"] if row["name"] == receipt_line["name"]]
        invoice_row, = [row for row in state[INVOICE + " Item"] if row["parent"] == invoice]
        assert line["billed_amt"] == cumulative and invoice_row["amount"] == invoice_amount
        assert invoice_row["pr_detail"] == line["name"] and invoice_row["purchase_receipt"] == receipt
        stock, gl = entries(state, invoice)
        assert not stock
        assert sum(Decimal(str(row[1])) for row in gl) == sum(Decimal(str(row[2])) for row in gl) == Decimal(str(invoice_amount))
        print("同一收货明细累计开票", cumulative, flush=True)

    first = invoice_draft("5", "50")
    submit("首张关联发票开票 250", "财务", INVOICE, first)
    billed("首张发票后", first, 250, 250)
    within = invoice_draft("1", "80.01")
    submit("普通财务累计开票 330.01", "财务", INVOICE, within)
    billed("金额内侧通过", within, 80.01, 330.01)
    status, response = call("取消第二张发票以恢复对照基线", "财务", "/api/method/frappe.desk.form.save.cancel",
                            "POST", {"doctype": INVOICE, "name": within})
    assert status == 200, response.get("_server_messages")
    state = captured("对照恢复累计 250", order)["state"]
    line, = [row for row in state[RECEIPT + " Item"] if row["name"] == receipt_line["name"]]
    assert line["billed_amt"] == 250
    outside = invoice_draft("1", "80.02")
    denied("普通财务累计开票 330.02", "财务", order, resource(INVOICE, outside), {"docstatus": 1},
           "ValidationError", "Over Billing Allowance exceeded for Purchase Receipt Item")
    submit("金额例外岗提交同张超额发票", "金额例外", INVOICE, outside)
    billed("金额外侧授权通过", outside, 80.02, 330.02)


if __name__ == "__main__":
    {"verify": verify, "snapshot": snapshot, "quantity": prepare_quantity,
     "precision": read_precision, "invoice": prepare_invoice}[sys.argv[1]](*sys.argv[2:])
