import json
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Barrier
from time import monotonic_ns
from urllib.parse import quote

from ow46_http import AUTH, request


def mixed(*args):
    return subprocess.check_output([sys.executable, "ow46_http_mixed.py", *args], text=True)


def verify(parallel=True):
    seed = json.loads(AUTH.read_text())
    order, identities = seed["order"], seed["identities"]
    contenders = [
        ("库存", "Purchase Receipt", mixed("prepare", "receipt", order, "60").strip().splitlines()[-1]),
        ("财务", "Purchase Invoice", mixed("prepare", "invoice", order, "60").strip().splitlines()[-1]),
    ]
    for role, _, _ in contenders:
        status, body = request(identities[role], "/api/method/frappe.auth.get_logged_user")
        assert status == 200 and body["message"] == identities[role]["user"]
        assert "Stock Manager" not in identities[role]["roles"]

    def capture():
        return json.loads(mixed("snapshot", order))

    initial = capture()
    assert initial["settings"]["item"] == 0 and initial["settings"]["stock"] == 10
    assert initial["state"]["Purchase Order Item"][0]["received_qty"] == 0
    start = Barrier(len(contenders))

    def submit(contender, gate=None):
        role, table, name = contender
        if gate:
            gate.wait(timeout=10)
        sent = monotonic_ns()
        status, body = request(identities[role], f"/api/resource/{quote(table)}/{quote(name)}", "PUT", {"docstatus": 1})
        return {"role": role, "table": table, "name": name, "started_ns": sent, "ended_ns": monotonic_ns(),
                "status": status, "error": body.get("exc_type")}

    if parallel:
        with ThreadPoolExecutor(max_workers=len(contenders)) as executor:
            futures = [executor.submit(submit, item, start) for item in contenders]
            outcomes = [future.result() for future in futures]
    else:
        outcomes = [submit(item) for item in contenders]
    overlap = max(row["started_ns"] for row in outcomes) < min(row["ended_ns"] for row in outcomes)
    settled = capture()
    successful = [row for row in outcomes if row["status"] == 200]
    retry = final = None
    # 竞争结果可能先返回数据库事务冲突；原失败草稿单独提交后应进入数量上限校验。
    if len(successful) == 1:
        loser = next(item for item in contenders if item[2] != successful[0]["name"])
        retry = submit(loser)
        final = capture()

    evidence = {"overlap": overlap, "initial": initial, "outcomes": outcomes, "settled": settled,
                "retry": retry, "final": final}
    with Path("ow46-http-concurrent-receipt.json").open("x", encoding="utf-8") as stream:
        json.dump(evidence, stream, ensure_ascii=False, indent=2)
    print(json.dumps({"overlap": overlap, "outcomes": outcomes, "retry": retry}, ensure_ascii=False), flush=True)

    assert overlap == parallel and len(successful) == 1, outcomes
    if not parallel:
        assert [item["status"] for item in outcomes] == [200, 417], outcomes
    state = settled["state"]
    winner = successful[0]
    assert int(state["Purchase Order Item"][0]["received_qty"]) == 60
    for _, table, name in contenders:
        row = next(record for record in state[table] if record["name"] == name)
        assert row["docstatus"] == (1 if name == winner["name"] else 0)
    assert [(row["voucher_no"], float(row["actual_qty"])) for row in state["Stock Ledger Entry"]] == [(winner["name"], 60)]
    assert len(state["GL Entry"]) == 2 and all(row["voucher_no"] == winner["name"] for row in state["GL Entry"])
    assert retry["status"] == 417 and retry["error"] == "OverAllowanceError"
    assert final["connection"] != settled["connection"] and final["state"] == state


if __name__ == "__main__":
    assert sys.argv[1:] in ([], ["serial"])
    verify(parallel=len(sys.argv) == 1)
