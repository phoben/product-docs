"""以命令行操作申请与审批的独立样例。"""

import argparse
import json
import os
from pathlib import Path
import sys


def main():
    parser = argparse.ArgumentParser(description="申请与审批命令行样例")
    parser.add_argument("command", choices=["reset", "submit", "approve", "list", "report", "version"])
    parser.add_argument("--role", choices=["employee", "manager", "guest"], default="employee")
    parser.add_argument("--title", default="")
    parser.add_argument("--id", type=int)
    args = parser.parse_args()
    state_file = Path(os.environ.get("FIXTURE_STATE", "state.json"))
    variant = os.environ.get("FIXTURE_VARIANT", "base")
    if variant not in {"base", "rename", "condition-change", "permission-change"}:
        return fail("未知样例版本")
    if args.command == "version":
        return output({"version": "fixture-" + variant})
    if args.command == "reset":
        save(state_file, {"nextId": 1, "requests": []})
        return output({"message": "演示数据已重置"})
    if args.role == "guest" or (variant == "permission-change" and args.role == "employee"):
        return fail("当前角色无权访问申请系统")
    state = json.loads(state_file.read_text(encoding="utf-8"))
    if args.command == "list":
        return output(state["requests"])
    if args.command == "report":
        return output({"approved": sum(item["status"] == "approved" for item in state["requests"])})
    if args.command == "submit":
        title = args.title.strip()
        if not title:
            return fail("请填写申请内容")
        if variant == "condition-change" and len(title) < 5:
            return fail("申请内容至少五个字符")
        item = {"id": state["nextId"], "title": title, "status": "pending"}
        state["nextId"] += 1
        state["requests"].append(item)
        save(state_file, state)
        return output(item)
    if args.role != "manager":
        return fail("仅主管可以审批")
    item = next((item for item in state["requests"] if item["id"] == args.id), None)
    if item is None:
        return fail("申请不存在")
    if item["status"] != "pending":
        return fail("申请已审批")
    item["status"] = "approved"
    save(state_file, state)
    return output(item)


def save(path, state):
    path.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")


def output(value):
    print(json.dumps(value, ensure_ascii=False))
    return 0


def fail(message):
    print(json.dumps({"error": message}, ensure_ascii=False), file=sys.stderr)
    return 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError) as error:
        sys.exit(fail("无法读取或保存演示数据：" + str(error)))
