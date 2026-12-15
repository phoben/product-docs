import hashlib
import json
import subprocess
import sys
from pathlib import Path
from urllib.parse import quote

import frappe

from ow46_http import AUTH, connect, request
from ow46_http_mixed import snapshot

RECEIPT = "Purchase Receipt"
INVOICE = "Purchase Invoice"
EVIDENCE = Path("ow46-http-return-receipts.jsonl")


def prepare(kind, source):
    from erpnext.accounts.doctype.purchase_invoice.purchase_invoice import make_debit_note
    from erpnext.buying.doctype.purchase_order.purchase_order import make_purchase_invoice
    from erpnext.stock.doctype.purchase_receipt.purchase_receipt import make_purchase_return

    connect()
    if kind == "invoice":
        document = make_purchase_invoice(source)
        document.update_stock = 1
        document.items[0].warehouse = frappe.get_doc("Purchase Order", source).items[0].warehouse
        fields = {"qty": 0.5, "received_qty": 0.5, "stock_qty": 6}
    elif kind == "receipt-return":
        document = make_purchase_return(source)
        fields = {"qty": -6, "received_qty": -6, "stock_qty": -6}
    else:
        document = make_debit_note(source)
        assert document.update_stock == 1
        fields = {"qty": -3, "received_qty": -3, "stock_qty": -3}
    # 正向凭证沿用订单单位，退货按库存单位填写，保持每件单价一致。
    if kind != "invoice":
        fields.update({"conversion_factor": 1, "uom": "Nos", "rate": 10, "price_list_rate": 10})
    document.items[0].update(fields)
    document.insert()
    frappe.db.commit()
    print(json.dumps({"name": document.name}))
    frappe.destroy()


def child(action, *args):
    result = subprocess.check_output([sys.executable, __file__, action, *args], text=True)
    return json.loads(result.strip().splitlines()[-1])


def verify():
    seed = json.loads(AUTH.read_text())
    identities = seed["identities"]
    order, receipt = seed["order"], seed["receipt"]
    EVIDENCE.touch(mode=0o600, exist_ok=False)

    def save(record):
        with EVIDENCE.open("a", encoding="utf-8") as stream:
            stream.write(json.dumps(record, ensure_ascii=False) + "\n")

    def call(label, role, path, method="GET", data=None):
        status, result = request(identities[role], path, method, data)
        save({"试次": label, "身份": role, "方法": method, "入口": path, "HTTP": status,
              "异常": result.get("exc_type"), "提示": result.get("_server_messages")})
        print("HTTP", label, role, status, result.get("exc_type", ""), flush=True)
        return status, result

    def captured(label, received, returned, bin_quantity):
        sample = child("snapshot", order)
        state = sample["state"]
        save({"试次": label, "独立读回": sample})
        assert len(state["Purchase Order Item"]) == 1
        line = state["Purchase Order Item"][0]
        assert line["parent"] == order and line["uom"] == "OW46 Box"
        assert (line["qty"], line["conversion_factor"], line["rate"]) == (2, 12, 120)
        assert (line["received_qty"], line["returned_qty"]) == (received, returned), line
        assert all(row["purchase_order"] == order and row["purchase_order_item"] == line["name"]
                   for row in state["Purchase Receipt Item"])
        assert all(row["purchase_order"] == order and row["po_detail"] == line["name"]
                   for row in state["Purchase Invoice Item"])
        assert sum(row["actual_qty"] for row in state["Bin"]) == bin_quantity
        assert sum(row["actual_qty"] for row in state["Stock Ledger Entry"] if not row["is_cancelled"]) == bin_quantity
        digest = hashlib.sha256(json.dumps(state, sort_keys=True).encode()).hexdigest()
        print("独立读回", label, "连接", sample["connection"], "累计箱", received, "退货箱", returned,
              "可用件数", bin_quantity, "摘要", digest, flush=True)
        return sample

    def submit(label, role, table, draft):
        status, result = call(label, role, f"/api/resource/{quote(table)}/{quote(draft)}", "PUT", {"docstatus": 1})
        assert status == 200, (status, result.get("_server_messages"))
        assert result["data"]["docstatus"] == 1

    def verify_posting(sample, table, voucher, source, quantity, value, counterparty):
        state = sample["state"]
        document, = [row for row in state[table] if row["name"] == voucher]
        line, = [row for row in state[table + " Item"] if row["parent"] == voucher]
        assert document["docstatus"] == 1
        if table == INVOICE:
            assert document["update_stock"] == 1
        if source:
            assert document["return_against"] == source and document["is_return"] == 1
            link = "purchase_receipt_item" if table == RECEIPT else "purchase_invoice_item"
            assert any(row["name"] == line[link] and row["parent"] == source for row in state[table + " Item"])
        else:
            assert not document["is_return"]
        expected_unit = "Nos" if source else "OW46 Box"
        assert line["uom"] == expected_unit and line["qty"] * line["conversion_factor"] == quantity
        stock_rows = [(row["actual_qty"], row["stock_value_difference"]) for row in state["Stock Ledger Entry"]
                      if row["voucher_no"] == voucher and not row["is_cancelled"]]
        ledger_rows = sorted((row["account"].removesuffix(" - OW46"), row["debit"], row["credit"])
                             for row in state["GL Entry"] if row["voucher_no"] == voucher and not row["is_cancelled"])
        print("凭证逐行", voucher, "来源", source, "单位", line["uom"], "原单位数量", line["qty"],
              "库存", stock_rows, "总账", ledger_rows, flush=True)
        assert stock_rows == [(quantity, value)]
        assert ledger_rows == sorted([("Stock In Hand", max(value, 0), max(-value, 0)),
                                      (counterparty, max(-value, 0), max(value, 0))])

    for role, identity in identities.items():
        status, result = call("身份读回", role, "/api/method/frappe.auth.get_logged_user")
        assert status == 200 and result["message"] == identity["user"]
        print("有效角色", role, identity["roles"])
    status, result = call("采购读原单", "采购", f"/api/resource/{quote('Purchase Order')}/{quote(order)}")
    assert status == 200 and result["data"]["items"][0]["received_qty"] == 0
    captured("原订单", 0, 0, 0)

    submit("普通收货一箱", "库存", RECEIPT, receipt)
    verify_posting(captured("收货后", 1, 0, 12), RECEIPT, receipt, None, 12, 120, "Stock Received But Not Billed")
    invoice = child("prepare", "invoice", order)["name"]
    submit("直接更新库存发票半箱", "财务", INVOICE, invoice)
    verify_posting(captured("库存发票后", 1.5, 0, 18), INVOICE, invoice, None, 6, 60, "Creditors")

    receipt_return = child("prepare", "receipt-return", receipt)["name"]
    submit("收货单部分退六件", "库存", RECEIPT, receipt_return)
    verify_posting(captured("收货退货后", 1, 0.5, 12), RECEIPT, receipt_return, receipt, -6, -60,
                   "Stock Received But Not Billed")
    invoice_return = child("prepare", "invoice-return", invoice)["name"]
    submit("更新库存发票部分退三件", "财务", INVOICE, invoice_return)
    verify_posting(captured("发票退货后", 0.75, 0.75, 9), INVOICE, invoice_return, invoice, -3, -30, "Creditors")

    # 补一条混合退货后的取消对照，收货退货保持有效。
    status, outcome = call("取消发票退货", "财务", "/api/method/frappe.desk.form.save.cancel", "POST",
                           {"doctype": INVOICE, "name": invoice_return})
    assert status == 200, (status, outcome.get("_server_messages"))
    restored = captured("取消发票退货后", 1, 0.5, 12)["state"]
    cancelled, = [row for row in restored[INVOICE] if row["name"] == invoice_return]
    kept, = [row for row in restored[RECEIPT] if row["name"] == receipt_return]
    assert cancelled["docstatus"] == 2 and kept["docstatus"] == 1
    stock = sorted((row["actual_qty"], row["is_cancelled"]) for row in restored["Stock Ledger Entry"]
                   if row["voucher_no"] == invoice_return)
    gl = sorted((row["account"], row["debit"], row["credit"], row["is_cancelled"])
                for row in restored["GL Entry"] if row["voucher_no"] == invoice_return)
    print("取消逐行", "库存", stock, "总账", gl)
    assert stock == [(-3, 1), (3, 1)]
    assert len(gl) == 4 and all(row[3] for row in gl)
    assert all(sum(row[1] - row[2] for row in gl if row[0] == account) == 0 for account in {row[0] for row in gl})


if __name__ == "__main__":
    {"verify": verify, "prepare": prepare, "snapshot": snapshot}[sys.argv[1]](*sys.argv[2:])
