import argparse
from copy import deepcopy
from datetime import datetime
from decimal import Decimal, ROUND_FLOOR
from hashlib import sha256
from importlib.metadata import distributions
import json
from pathlib import Path

from pyshacl import validate
from rdflib import Graph, Namespace, RDF, URIRef
from rdflib.compare import isomorphic


HERE = Path(__file__).resolve().parent
FIXTURE = HERE.parents[1] / "fixtures" / "ow-03"
EX = Namespace("https://ontowick.example.invalid/receiving/")
CONTEXT = {
    "@vocab": str(EX),
    "xsd": "http://www.w3.org/2001/XMLSchema#",
    "evidence": {"@type": "@id"},
    "action": {"@type": "@id"},
    "amount": {"@type": "xsd:decimal"},
    **{key: {"@type": "xsd:dateTime"} for key in ("validFrom", "validTo", "recordFrom", "recordTo")},
}
CALCULATION = {
    "unit": "percent", "base": "ordered_quantity", "aggregation": "order_cumulative",
    "comparison": "<=", "rounding": "floor", "quantityUnit": "piece",
}
DEFAULT_CASE = {
    "warehouse": "A", "warehouseType": "ordinary", "policy": "allow_overage",
    "on": "2026-12-12T10:00:00+08:00", "known": "2026-12-12T10:00:00+08:00",
    "ordered": 100, "cumulative": 105,
}


def json_text(value):
    return json.dumps(value, ensure_ascii=False, indent=2) + "\n"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def project(fixture):
    claim = next(row for row in fixture["records"] if row["kind"] == "claim")
    evidence = next(row for row in fixture["records"] if row["id"] == claim["evidence_ids"][0])
    rule = {
        "@id": str(EX[claim["id"]]), "@type": "OverageRule", "revision": claim["revision"],
        "action": str(EX[claim["subject"]]), "predicateId": claim["predicate"],
        "businessKey": claim["key"], "coreVersion": claim["model_versions"]["core"],
        "domainVersion": claim["model_versions"]["wms"],
        "warehouse": claim["conditions"]["warehouse"],
        "warehouseType": claim["conditions"]["warehouse_type"], "policy": claim["conditions"]["policy"],
        "supplierMode": claim["conditions"]["supplier"]["mode"],
        **claim["value"],
        "aggregation": claim["calculation"]["aggregation"],
        "comparison": claim["calculation"]["comparison"],
        "quantityUnit": claim["calculation"]["quantity_unit"],
        "rounding": claim["calculation"]["rounding"],
        "validFrom": claim["valid_time"]["from"], "validTo": claim["valid_time"]["to"],
        "recordFrom": claim["record_time"]["from"], "recordTo": claim["record_time"]["to"],
        "evidence": str(EX[evidence["id"]]),
    }
    source = {
        "@id": str(EX[evidence["id"]]), "@type": "Evidence", "revision": evidence["revision"],
        "sourceId": evidence["source_id"], "sourceVersion": evidence["source_version"],
        "sourcePath": evidence["path"], "locator": evidence["locator"], "sha256": evidence["sha256"],
    }
    return rule, source


def parse(document):
    # 入口只接收试验在本地组装的数据。拒绝替换上下文或在记录里嵌套远程上下文。
    require(document["@context"] == CONTEXT, "试验仅接受固定本地上下文")
    require(
        all((not key.startswith("@") or key in ("@id", "@type")) and not isinstance(value, (dict, list))
            for row in document["@graph"] for key, value in row.items()),
        "试验记录仅接受标量字段",
    )
    return Graph().parse(data=json_text(document), format="json-ld", version=1.1)


def text(graph, node, key):
    value = graph.value(node, EX[key], any=False)
    return str(value) if value is not None else None


def within(moment, start, end):
    value = datetime.fromisoformat(moment)
    return datetime.fromisoformat(start) <= value and (end is None or value < datetime.fromisoformat(end))


def receive(graph, shapes, rule_id, source, source_bytes, case):
    conforms, _, _ = validate(graph, shacl_graph=shapes, inference="none")
    if not conforms:
        return "拒绝", "结构不符"
    if {str(node) for node in graph.subjects(RDF.type, EX.OverageRule)} != {rule_id}:
        return "通过", "目标清单不符"

    rule = URIRef(rule_id)
    evidence = graph.value(rule, EX.evidence, any=False)
    if str(evidence) != source["@id"] or any(
        text(graph, evidence, key) != str(value)
        for key, value in source.items() if not key.startswith("@") and key != "sha256"
    ):
        return "通过", "依据来源不符"
    if source_bytes is None:
        return "通过", "可信原件缺失"
    if text(graph, evidence, "sha256") != source["sha256"] or sha256(source_bytes).hexdigest() != source["sha256"]:
        return "通过", "依据摘要不符"

    for key in ("warehouse", "warehouseType", "policy"):
        if text(graph, rule, key) != case[key]:
            return "通过", "未匹配适用规则"
    if not (
        within(case["on"], text(graph, rule, "validFrom"), text(graph, rule, "validTo"))
        and within(case["known"], text(graph, rule, "recordFrom"), text(graph, rule, "recordTo"))
    ):
        return "通过", "未匹配适用规则"
    require(text(graph, rule, "supplierMode") == "any", "此试验仅覆盖所有供应商")
    require(all(text(graph, rule, key) == value for key, value in CALCULATION.items()), "计算口径不符")
    percent = Decimal(text(graph, rule, "amount"))
    limit = (Decimal(case["ordered"]) * (1 + percent / 100)).to_integral_value(rounding=ROUND_FLOOR)
    return "通过", "允许" if case["cumulative"] <= limit else "拦截"


def run():
    fixture = json.loads((FIXTURE / "warehouse.json").read_text(encoding="utf-8"))
    rule, source = project(fixture)
    expected_id, = [row["id"] for row in fixture["inventory"] if row["key"] == "warehouse-A-overage"]
    expected_id = str(EX[expected_id])
    # 永远从本地可信样例读取原件，交换包里的路径只参与比对。
    source_bytes = (FIXTURE / "agreement.md").read_bytes()
    require(source["sourcePath"] == "agreement.md" and sha256(source_bytes).hexdigest() == source["sha256"],
            "原件路径或摘要与固定样例不一致")
    packet = {"@context": CONTEXT, "@graph": [rule, source]}
    shapes = Graph().parse(data=(HERE / "constraints.ttl").read_text(encoding="utf-8"), format="turtle")
    graph = parse(packet)
    returned = graph.serialize(format="json-ld")
    received = Graph().parse(data=returned, format="json-ld", version=1.1)
    require(isomorphic(graph, received), "往返后 RDF 图不同")
    for row in (rule, source):
        node = URIRef(row["@id"])
        require((node, RDF.type, EX[row["@type"]]) in received, f"缺少预期的编号或类型：{node}")
        for key, expected in row.items():
            if not key.startswith("@"):
                require(text(received, node, key) == (str(expected) if expected is not None else None),
                        f"往返字段不同：{key}")

    results = []

    def check(name, candidate, expected, overrides=None, original=source_bytes):
        actual = receive(candidate, shapes, expected_id, source, original, DEFAULT_CASE | (overrides or {}))
        require(actual == expected, f"{name}：预期 {expected}，实际 {actual}")
        results.append({"场景": name, "预期": list(expected), "实际": list(actual)})

    for name, overrides, outcome in (
        ("A 仓累计 105 件", {}, "允许"),
        ("A 仓累计 106 件", {"cumulative": 106}, "拦截"),
        ("订购 119 件累计 124 件", {"ordered": 119, "cumulative": 124}, "允许"),
        ("订购 119 件累计 125 件", {"ordered": 119, "cumulative": 125}, "拦截"),
        ("B 仓同样收到 105 件", {"warehouse": "B"}, "未匹配适用规则"),
        ("直送同样收到 105 件", {"warehouseType": "direct"}, "未匹配适用规则"),
        ("未启用超收策略", {"policy": "no_overage"}, "未匹配适用规则"),
        ("当时尚未录入", {"known": "2026-12-03T10:00:00+08:00"}, "未匹配适用规则"),
        ("恰好达到业务失效时点", {"on": "2027-01-01T00:00:00+08:00"}, "未匹配适用规则"),
        ("恰好达到业务生效及录入时点",
         {"on": "2026-12-01T00:00:00+08:00", "known": "2026-12-05T09:00:00+08:00"}, "允许"),
    ):
        check(name, received, ("通过", outcome), overrides)

    for name, rows, expected in (
        ("缺计算基数", [{k: v for k, v in rule.items() if k != "base"}, source], ("拒绝", "结构不符")),
        ("依据节点缺失", [rule], ("拒绝", "结构不符")),
        ("整条目标消失", [source], ("通过", "目标清单不符")),
        ("规则稳定编号被替换", [rule | {"@id": str(EX.other_rule)}, source], ("通过", "目标清单不符")),
        ("独立目标之外增加同仓异值结论",
         [rule, source, rule | {"@id": str(EX.other_rule), "amount": "10"}],
         ("通过", "目标清单不符")),
        ("来源版本错误但摘要正确", [rule, source | {"sourceVersion": "1"}], ("通过", "依据来源不符")),
        ("来源路径错误但摘要正确", [rule, source | {"sourcePath": "other.md"}], ("通过", "依据来源不符")),
        ("依据编号错误但摘要正确",
         [rule | {"evidence": str(EX.other_evidence)}, source | {"@id": str(EX.other_evidence)}],
         ("通过", "依据来源不符")),
        ("字段齐全但摘要错误", [rule, source | {"sha256": "0" * 64}], ("通过", "依据摘要不符")),
    ):
        check(name, parse({"@context": CONTEXT, "@graph": rows}), expected)

    closed = deepcopy(packet)
    closed["@graph"][0]["recordTo"] = DEFAULT_CASE["known"]
    closed_graph = parse(closed)
    closed_return = Graph().parse(data=closed_graph.serialize(format="json-ld"), format="json-ld", version=1.1)
    require(isomorphic(closed_graph, closed_return), "记录时间有结束时往返后 RDF 图不同")
    check("恰好达到记录结束时点", closed_return, ("通过", "未匹配适用规则"))
    check("记录结束前一秒", closed_return, ("通过", "允许"), {"known": "2026-12-12T09:59:59+08:00"})

    no_end = deepcopy(packet)
    del no_end["@graph"][0]["recordTo"]
    require(isomorphic(graph, parse(no_end)), "应观察到 JSON null 与缺省的 RDF 投影相同")
    check("可信原件字节变化", received, ("通过", "依据摘要不符"), original=b"changed")
    check("可信原件缺失", received, ("通过", "可信原件缺失"), original=None)
    check("恢复可信原件后复验", received, ("通过", "允许"))

    dep_metadata = sorted(
        (dist.metadata["Name"], {"版本": dist.version,
                                 "许可": dist.metadata.get("License-Expression") or
                                 next((item.removeprefix("License :: OSI Approved :: ") for item in
                                       dist.metadata.get_all("Classifier", []) if item.startswith("License :: OSI Approved :: ")),
                                      dist.metadata.get("License"))})
        for dist in distributions()
    )
    return {
        "试验": "模拟仓储培训平台（脱敏）",
        "通过": len(results),
        "往返验证": "身份、限定条件、双时间、依据链一致",
        "时间映射": "结束时间的 null 与缺省均无 RDF 三元组，本试验约定缺省为无上限",
        "规则": rule, "依据": source,
        "依赖": dict(dep_metadata), "结果": results,
    }, packet, returned


def main():
    parser = argparse.ArgumentParser(description="在独立目录运行 OW-42 仓储培训交换试验")
    parser.add_argument("output", type=Path, help="尚不存在的试验输出目录")
    parser.add_argument("--compare-with", type=Path, help="对照已验收的结果 JSON")
    args = parser.parse_args()
    if args.output.exists():
        parser.error("输出目录已存在，原证据保留")
    report, packet, returned = run()
    if args.compare_with:
        require(report == json.loads(args.compare_with.read_text(encoding="utf-8")),
                "本轮结果与已验收结果不同")
    args.output.mkdir()
    for name, contents in {
        "rules.jsonld": json_text(packet),
        "roundtrip.jsonld": returned,
        "result.json": json_text(report),
    }.items():
        (args.output / name).write_text(contents, encoding="utf-8", newline="\n")
    print(f"通过 {report['通过']} 个对照；{report['往返验证']}")


if __name__ == "__main__":
    main()
