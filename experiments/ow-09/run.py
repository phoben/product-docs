"""OW-09 隔离对照入口。"""

import argparse
from copy import deepcopy
from decimal import Decimal
import json
from pathlib import Path
from time import perf_counter

from jsonschema import Draft202012Validator
from jsonschema.validators import validator_for
from linkml.generators.jsonschemagen import JsonSchemaGenerator
from linkml.generators.shaclgen import ShaclGenerator
from pyshacl import validate
from rdflib import BNode, Graph, Literal, Namespace, RDF, XSD
from referencing import Registry
from referencing.jsonschema import DRAFT202012

from samples import map_legacy, probe_cases, review_rules


HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
TRIAL = Namespace("https://example.invalid/ontowick/ow09/")
CLASS_BY_FIELD = {
    "rules": "Claim", "evidence": "Evidence", "authorizations": "Authorization",
    "value": "Ratio", "valid_time": "Interval",
}
DATATYPE_BY_FIELD = {field: XSD.date for field in ("valid_from", "valid_until_exclusive")}
DATATYPE_BY_FIELD.update({field: XSD.dateTime for field in ("from", "to", "revoked_at")})
SH = Namespace("http://www.w3.org/ns/shacl#")


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def generate(model, output):
    start = perf_counter()
    schema = JsonSchemaGenerator(str(model)).serialize()
    shapes = ShaclGenerator(str(model)).serialize()
    elapsed = perf_counter() - start
    (output / "generated.schema.json").write_text(schema, encoding="utf-8")
    (output / "generated.shacl.ttl").write_text(shapes, encoding="utf-8")
    return json.loads(schema), Graph().parse(data=shapes, format="turtle"), elapsed


def validator(schema, registry=Registry()):
    checker = validator_for(schema)
    checker.check_schema(schema)
    return checker(schema, registry=registry, format_checker=Draft202012Validator.FORMAT_CHECKER)


def handwritten_validator(schema):
    registry = Registry().with_resources([
        (f"urn:ontowick:knowledge:{name}", DRAFT202012.create_resource(
            read_json(ROOT / f"schemas/knowledge/{name}.schema.json")
        )) for name in ("project", "workflow")
    ])
    return validator(schema, registry)


def rdf_projection(sample):
    # 明确投影范围。多值关系展开为三元组，RDF 集合会折叠重复值，null 无对应事实。
    graph = Graph()

    def add_object(fields, class_name):
        node = BNode()
        if class_name:
            graph.add((node, RDF.type, TRIAL[class_name]))
        for field, raw in fields.items():
            for value in raw if isinstance(raw, list) else [raw]:
                if value is None:
                    continue
                if isinstance(value, dict):
                    term = add_object(value, CLASS_BY_FIELD.get(field))
                else:
                    datatype = DATATYPE_BY_FIELD.get(field) if isinstance(value, str) else None
                    term = Literal(value, datatype=datatype, normalize=False)
                graph.add((node, TRIAL[field], term))
        return node

    add_object(sample, "Dataset")
    return graph


def json_issues(checker, sample):
    return sorted({f"{error.json_path} ({error.validator})" for error in checker.iter_errors(sample)})


def shacl_issues(shapes, sample):
    conformant, report, _ = validate(rdf_projection(sample), shacl_graph=shapes, inference="none")
    issues = sorted({
        f"{str(report.value(item, SH.resultPath) or '-').rsplit('/', 1)[-1]} "
        f"({str(report.value(item, SH.sourceConstraintComponent)).rsplit('#', 1)[-1]})"
        for item in report.subjects(RDF.type, SH.ValidationResult)
    })
    assert conformant == (not issues), "SHACL 返回状态与诊断不一致"
    return issues


def compare(hand, generated, shapes, sample, expected):
    hand_issues = json_issues(hand, sample)
    generated_issues = json_issues(generated, sample)
    graph_issues = shacl_issues(shapes, sample)
    assert (not hand_issues) == expected, f"手写契约与预期不同：{hand_issues}"
    return {"expected_shape": expected, "handwritten_json": hand_issues,
            "generated_json": generated_issues, "generated_shacl": graph_issues}


def run_cases(hand, generated, shapes, alternatives):
    original = read_json(ROOT / "fixtures/ow-01/validation-inputs.json")
    expected = read_json(ROOT / "fixtures/ow-01/validation-expected.json")
    inbound = read_json(ROOT / "fixtures/ow-04/inbound.json")
    authorization = next(record for record in inbound["records"] if record["kind"] == "authorization")
    mapped = {case: map_legacy(sample, authorization) for case, sample in original.items()}
    result = {}
    for case, sample in mapped.items():
        sample_expected = expected[case]
        required = sample_expected["required_targets"]
        outcome = compare(hand, generated, shapes, sample, case not in {"V02", "V05"})
        diagnostics, eligible = review_rules(sample, required)
        assert diagnostics == sample_expected["diagnostics"], f"{case} 业务诊断：{diagnostics}"
        present = len(set(required) & {rule["key"] for rule in sample["rules"]})
        outcome.update(present=present, denominator=len(required), business=diagnostics)
        for query in sample_expected.get("queries", []):
            matches = [rule for rule in eligible if rule["warehouse"] == query["warehouse"]
                       and rule["valid_from"] <= query["date"] < rule["valid_until_exclusive"]]
            assert [rule["key"] for rule in matches] == query["matches"], case
            assert Decimal(matches[0]["value"]["amount"]) == query["percent"], case
        if case == "V07":
            outcome["verified_queries"] = sample_expected["queries"]
        if case == "V01":
            claim = eligible[0]
            matched = next(item for item in sample["evidence"] if item["id"] in claim["evidence_ids"])
            assert matched["id"] == "agreement-A-2" and matched["source_version"] == "2"
            outcome["verified_reference"] = matched
        result[case] = outcome

    for name, sample, anticipated in probe_cases(mapped["V01"], original["V01"]):
        result[name] = compare(hand, generated, shapes, sample, anticipated)
        if name in {"旧验收格式直接送检", "允许附加字段", "可选但不可空的撤销时间", "可空区间结束时间"}:
            strict_json, open_shacl = alternatives
            result[name]["root_closed_no_optional_null_json"] = json_issues(strict_json, sample)
            result[name]["open_shacl"] = shacl_issues(open_shacl, sample)
    return result, mapped["V01"]


def measure_change(output, hand_schema, good):
    # 用同一项变更比较手写定义和生成定义，仅编辑临时副本。
    changed = output / "maintenance"
    changed.mkdir()
    changed_hand = deepcopy(hand_schema)
    changed_hand["$defs"]["claim"]["properties"]["evidence_ids"]["minItems"] = 2
    text = (HERE / "model.yaml").read_text(encoding="utf-8")
    old = "      evidence_ids:\n        multivalued: true\n        required: true\n        minimum_cardinality: 1"
    assert text.count(old) == 1, "找不到唯一的维护试验位置"
    model = changed / "model.yaml"
    model.write_text(text.replace(old, old.replace("minimum_cardinality: 1", "minimum_cardinality: 2")),
                     encoding="utf-8")
    schema, shapes, elapsed = generate(model, changed)
    hand = handwritten_validator(changed_hand)
    generated = validator(schema)
    rejected = compare(hand, generated, shapes, good, False)
    assert all(rejected[key] for key in ("handwritten_json", "generated_json", "generated_shacl")), rejected
    two_references = deepcopy(good)
    corroboration = {**good["evidence"][0], "id": "other-reference", "locator": "收货约定 v2 / 补充依据"}
    two_references["rules"][0]["evidence_ids"].append(corroboration["id"])
    two_references["evidence"].append(corroboration)
    accepted = compare(hand, generated, shapes, two_references, True)
    assert not any(accepted[key] for key in ("handwritten_json", "generated_json", "generated_shacl")), accepted
    return {"单依据": rejected, "双依据": accepted}, elapsed


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="尚不存在的输出目录")
    parser.add_argument("--compare-with", type=Path, help="比对先前的结果 JSON，发现变化时失败")
    args = parser.parse_args()
    args.output.mkdir()
    model = HERE / "model.yaml"
    schema, shapes, elapsed = generate(model, args.output)
    generated = validator(schema)
    assert generated.is_valid({"source_version": "2"}), "无规则时仍可以检查独立清单"
    assert not generated.is_valid({}), "缺来源版本须拒绝"
    hand_schema = read_json(HERE / "handwritten.schema.json")
    strict_json = validator(json.loads(JsonSchemaGenerator(str(model), not_closed=False, include_null=False).serialize()))
    open_shacl = Graph().parse(data=ShaclGenerator(str(model), closed=False).serialize(), format="turtle")
    results, good = run_cases(handwritten_validator(hand_schema), generated, shapes, (strict_json, open_shacl))
    change, change_elapsed = measure_change(args.output, hand_schema, good)
    results = {"cases": results, "maintenance": change}
    report = args.output / "results.json"
    report.write_text(json.dumps(results, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    if args.compare_with:
        assert read_json(args.compare_with) == results, f"本次结果与 {args.compare_with} 不同，详见 {report}"
    print(f"生成耗时 {elapsed:.3f}s，维护变更重生成 {change_elapsed:.3f}s，完成 {len(results['cases'])} 组对照")


if __name__ == "__main__":
    main()
