"""读取已冻结样例，并定义隔离试验的额外正反例。"""

from copy import deepcopy
from itertools import combinations


def map_legacy(sample, authorization):
    # 旧验收样例中，一个比例数字和一个证据编号映射为带单位的值和编号列表。
    rules = []
    for target in sample["targets"]:
        rule = {field: target[field] for field in (
            "key", "warehouse", "perspective", "valid_from", "valid_until_exclusive"
        ) if field in target}
        value = {"unit": "percent"}
        if "percent" in target:
            value["amount"] = str(target["percent"])
        if "basis" in target:
            value["base"] = target["basis"]
        if "type" in target:
            rule["kind"] = "claim" if target["type"] == "超收比例上限" else target["type"]
        if "evidence" in target:
            rule["evidence_ids"] = [target["evidence"]]
        rules.append({**rule, "value": value})
    return {
        "source_version": sample["source_version"],
        "rules": rules,
        "evidence": deepcopy(sample["evidence"]),
        "authorizations": [deepcopy(authorization)],
    }


def probe_cases(good, legacy):
    # 预期来自手写契约或明确的样例规则，独立于生成器。
    cases = [
        ("缺省撤销时间", "authorizations", [0, "revoked_at"], "omit", None, True),
        ("省略必填生命周期", "authorizations", [0, "lifecycle"], "omit", None, False),
        ("可空区间结束时间", "authorizations", [0, "valid_time", "to"], "set", None, True),
        ("可空字段缺省", "authorizations", [0, "valid_time", "to"], "omit", None, False),
        ("可选但不可空的撤销时间", "authorizations", [0, "revoked_at"], "set", None, False),
        ("非法比例单位", "rules", [0, "value", "unit"], "set", "piece", False),
        ("合法比例单位", "rules", [0, "value", "unit"], "set", "ratio", True),
        ("子类缺继承仓库", "authorizations", [0, "warehouse"], "omit", None, False),
        ("子类空仓库", "authorizations", [0, "warehouse"], "set", "", False),
        ("合法单动作", "authorizations", [0, "action_ids"], "set", good["authorizations"][0]["action_ids"][:1], True),
        ("多值空列表", "authorizations", [0, "action_ids"], "set", [], False),
        ("多值重复", "authorizations", [0, "action_ids"], "set", good["authorizations"][0]["action_ids"][:1] * 2, False),
        ("多值错传标量", "authorizations", [0, "action_ids"], "set", good["authorizations"][0]["action_ids"][0], False),
        ("单值错传两值", "rules", [0, "warehouse"], "set", ["A 仓", "B 仓"], False),
        ("允许附加字段", "authorizations", [0, "review_note"], "set", "临时补记", True),
        ("授权引用编号格式错误", "authorizations", [0, "role_id"], "set", "legacy-role", False),
    ]
    for name, group, path, operation, value, expected in cases:
        sample = deepcopy(good)
        parent = sample[group]
        for field in path[:-1]:
            parent = parent[field]
        if operation == "omit":
            parent.pop(path[-1], None)
        else:
            parent[path[-1]] = value
        yield name, sample, expected
    yield "旧验收格式直接送检", legacy, False


def review_rules(sample, required_targets):
    """复现冻结验收样例的业务断言，供结构检查之外的独立对照。"""
    rules = {rule["key"]: rule for rule in sample["rules"]}
    evidence = {item["id"]: item for item in sample["evidence"]}
    diagnostics = []
    eligible = []
    for key in required_targets:
        rule = rules.get(key)
        if rule is None:
            diagnostics.append({"code": "MISSING_TARGET", "target": key})
            continue
        if "kind" not in rule:
            diagnostics.append({"code": "MISSING_TYPE", "target": key})
            continue
        if "base" not in rule["value"]:
            diagnostics.append({"code": "MISSING_BASIS", "target": key})
            continue
        usable = True
        for reference in rule["evidence_ids"]:
            item = evidence.get(reference)
            if item is None:
                diagnostics.append({"code": "EVIDENCE_MISSING", "target": key, "evidence": reference})
                usable = False
            elif item["source_version"] != sample["source_version"]:
                diagnostics.append({
                    "code": "STALE_EVIDENCE", "target": key, "evidence": reference,
                    "required_version": sample["source_version"], "evidence_version": item["source_version"],
                })
                usable = False
        if usable:
            eligible.append(rule)

    for left, right in combinations(eligible, 2):
        start = max(left["valid_from"], right["valid_from"])
        end = min(left["valid_until_exclusive"], right["valid_until_exclusive"])
        same_scope = all(left[field] == right[field] for field in ("warehouse", "perspective"))
        if same_scope and start < end and left["value"] != right["value"]:
            diagnostics.append({
                "code": "RULE_CONFLICT", "targets": [left["key"], right["key"]],
                "intersection": {
                    "warehouse": left["warehouse"], "perspective": left["perspective"],
                    "valid_from": start, "valid_until_exclusive": end,
                },
            })
    return diagnostics, eligible
