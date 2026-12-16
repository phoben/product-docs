import hashlib
import json
import subprocess
import sys
from pathlib import Path
from urllib.parse import quote

import frappe

from ow46_http import AUTH, BILLING_EXCEPTION, STOCK_EXCEPTION, connect, insert, request
from ow46_http_mixed import snapshot

RESULTS = Path("ow46-http-exception-receipts.jsonl")
CANCEL = "/api/method/frappe.desk.form.save.cancel"


def prepare(order, supplier_type):
    from erpnext.buying.doctype.purchase_order.purchase_order import make_purchase_invoice, make_purchase_receipt

    connect()
    purchase_order = frappe.get_doc("Purchase Order", order)
    names = {"order": order}
    if supplier_type == "internal":
        company = insert("Company", company_name="OW46 Counterparty", abbr="OWCP", country="United States",
                         default_currency="USD", chart_of_accounts="Standard", enable_perpetual_inventory=1)
        supplier = insert("Supplier", supplier_name="OW46 Synthetic Intercompany", supplier_type="Company",
                          supplier_group=frappe.db.get_value("Supplier Group", {"is_group": 0}),
                          default_currency="USD", is_internal_supplier=1, represents_company=company.name,
                          companies=[{"company": purchase_order.company}])
        row = purchase_order.items[0]
        purchase_order = insert("Purchase Order", supplier=supplier.name, company=purchase_order.company,
                                schedule_date=purchase_order.schedule_date, currency=purchase_order.currency,
                                conversion_rate=1, items=[{"item_code": row.item_code, "qty": row.qty, "rate": row.rate,
                                                            "warehouse": row.warehouse}]).submit()
        names["order"] = purchase_order.name
        receipt = make_purchase_receipt(purchase_order.name)
        receipt.items[0].update({"qty": 111, "received_qty": 111})
        receipt.insert()
        assert receipt.is_internal_supplier == 1
        names["receipt"] = receipt.name
    invoice = make_purchase_invoice(purchase_order.name)
    invoice.update_stock = 0
    invoice.items[0].rate = 56
    invoice.insert()
    assert invoice.is_internal_supplier == (supplier_type == "internal")
    assert invoice.grand_total == 5600 and invoice.items[0].po_detail == purchase_order.items[0].name
    names["invoice"] = invoice.name
    settings = frappe.get_single("Accounts Settings")
    item = frappe.get_doc("Item", purchase_order.items[0].item_code)
    assert settings.over_billing_allowance == 10 and settings.role_allowed_to_over_bill == BILLING_EXCEPTION
    assert not item.over_billing_allowance
    frappe.db.commit()
    print(json.dumps(names))
    frappe.destroy()


def child(action, *args):
    output = subprocess.check_output([sys.executable, __file__, action, *args], text=True)
    return json.loads(output.strip().splitlines()[-1])


def verify():
    seed = json.loads(AUTH.read_text())
    identities = seed["identities"]
    order, receipt = seed["order"], seed["receipt"]
    RESULTS.touch(mode=0o600, exist_ok=False)

    def save(data):
        with RESULTS.open("a", encoding="utf-8") as stream:
            stream.write(json.dumps(data, ensure_ascii=False) + "\n")

    def check(label, role, method, path, data=None, code=200, exception=None, message=None):
        status, result = request(identities[role], path, method, data)
        messages = result.get("_server_messages", "")
        save({"试次": label, "身份": role, "方法": method, "入口": path, "请求字段": data,
              "HTTP": status, "异常": result.get("exc_type"), "提示": messages})
        print("HTTP", label, role, status, result.get("exc_type", ""), flush=True)
        assert status == code and (exception is None or result.get("exc_type") == exception), (status, messages)
        if message:
            assert message in messages, messages
            print("提示已核对", message)
        return result

    def resource(table, name):
        return f"/api/resource/{quote(table)}/{quote(name)}"

    def captured(label, order_name, quantity, amount):
        result = child("snapshot", order_name)
        state = result["state"]
        order_line, = [row for row in state["Purchase Order Item"] if row["parent"] == order_name]
        assert order_line["qty"] == 100 and order_line["amount"] == 5000
        assert (order_line["received_qty"], order_line["billed_amt"]) == (quantity, amount)
        assert result["settings"] == {"item": 0, "stock": 10, "exception_role": STOCK_EXCEPTION}
        save({"试次": label, "独立读回": result})
        digest = hashlib.sha256(json.dumps(state, sort_keys=True).encode()).hexdigest()
        print("独立读回", label, "连接", result["connection"], "累计数量与金额", quantity, amount, "摘要", digest)
        return result

    def blocked(label, role, table, draft, order_name, quantity, amount, message):
        before = captured(label + "前", order_name, quantity, amount)
        check(label, role, "PUT", resource(table, draft), {"docstatus": 1}, 417, "OverAllowanceError", message)
        after = captured(label + "后", order_name, quantity, amount)
        assert before["connection"] != after["connection"] and before["state"] == after["state"]
        document, = [row for row in after["state"][table] if row["name"] == draft]
        assert document["docstatus"] == 0

    def entries(sample, voucher):
        state = sample["state"]
        stock = [(row["actual_qty"], row["stock_value_difference"], row["is_cancelled"])
                 for row in state["Stock Ledger Entry"] if row["voucher_no"] == voucher]
        gl = [(row["account"], row["debit"], row["credit"], row["is_cancelled"])
              for row in state["GL Entry"] if row["voucher_no"] == voucher]
        print("分录", voucher, "库存", stock, "总账", gl)
        return stock, gl

    for role, identity in identities.items():
        result = check("身份回读", role, "GET", "/api/method/frappe.auth.get_logged_user")
        assert result["message"] == identity["user"]
        print("有效角色", role, identity["roles"])
    assert check("采购读原单", "采购", "GET", resource("Purchase Order", order))["data"]["items"][0]["received_qty"] == 0
    blocked("金额例外岗尝试超收 111", "仅金额例外", "Purchase Receipt", receipt, order, 0, 0, "Over Receipt/Delivery Allowance")
    accepted = check("数量例外岗提交同张收货 111", "仅数量例外", "PUT", resource("Purchase Receipt", receipt),
                     {"docstatus": 1}, message=STOCK_EXCEPTION)
    assert accepted["data"]["docstatus"] == 1
    stock, gl = entries(captured("收货已提交", order, 111, 0), receipt)
    assert stock == [(111, 5550, 0)] and sum(row[1] for row in gl) == sum(row[2] for row in gl) == 5550

    args = {"doctype": "Purchase Receipt", "name": receipt}
    check("尚无发票时取消已提交收货", "库存", "POST", CANCEL, args)
    restored = captured("取消成功", order, 0, 0)
    document, = [row for row in restored["state"]["Purchase Receipt"] if row["name"] == receipt]
    assert document["docstatus"] == 2 and all(row["actual_qty"] == 0 for row in restored["state"]["Bin"])
    stock, gl = entries(restored, receipt)
    # 固定版本将库存两条流水都标为取消；余额从 Bin 读回，总账另核对借贷冲销。
    assert sorted(stock) == [(-111, 0, 1), (111, 5550, 1)]
    assert len(gl) == 4 and sum(row[1] for row in gl) == sum(row[2] for row in gl) == 11100
    assert all(sum(row[1] - row[2] for row in gl if row[0] == account) == 0 for account in {row[0] for row in gl})

    external = child("prepare", order, "external")
    invoice_path = resource("Purchase Invoice", external["invoice"])
    blocked("数量例外岗尝试开票 5600", "仅数量例外", "Purchase Invoice", external["invoice"], order, 0, 0, "Over Billing Allowance")
    accepted = check("金额例外岗提交同张发票 5600", "仅金额例外", "PUT", invoice_path,
                     {"docstatus": 1}, message=BILLING_EXCEPTION)
    assert accepted["data"]["docstatus"] == 1 and accepted["data"]["grand_total"] == 5600
    stock, gl = entries(captured("外部供应商发票已提交", order, 0, 5600), external["invoice"])
    assert not stock and sum(row[1] for row in gl) == sum(row[2] for row in gl) == 5600

    internal = child("prepare", order, "internal")
    blocked("普通库存岗尝试内部供应商超收 111", "库存", "Purchase Receipt", internal["receipt"], internal["order"],
            0, 0, "Over Receipt/Delivery Allowance")
    accepted = check("普通财务岗提交内部供应商发票 5600", "财务", "PUT", resource("Purchase Invoice", internal["invoice"]),
                     {"docstatus": 1})
    assert accepted["data"]["docstatus"] == accepted["data"]["is_internal_supplier"] == 1
    assert accepted["data"]["grand_total"] == 5600
    stock, gl = entries(captured("内部供应商发票已提交", internal["order"], 0, 5600), internal["invoice"])
    assert not stock and sum(row[1] for row in gl) == sum(row[2] for row in gl) == 5600


if __name__ == "__main__":
    {"verify": verify, "prepare": prepare, "snapshot": snapshot}[sys.argv[1]](*sys.argv[2:])
