# 为两个已初始化的独立宿主项目生成同一份脱敏验收输入。
import datetime
import hashlib
import json
import pathlib
import sys
import uuid

if len(sys.argv) != 2:
    raise SystemExit("用法：python scripts/prepare-kr23-native-fixture.py <包含 codex 与 claude 的验收目录>")

base = pathlib.Path(sys.argv[1]).resolve(strict=True)
hosts = ("codex", "claude")
for host in hosts:
    project = (base / host).resolve(strict=True)
    inputs = project / ".product-docs" / "inputs"
    if project.parent != base or not inputs.is_dir():
        raise SystemExit(f"{host} 缺少独立安装，或者目录越界")
    for destination in (project / "contract.md", project / "observations.md", inputs / "knowledge.json"):
        if destination.exists() or destination.is_symlink() or project not in destination.resolve().parents:
            raise SystemExit(f"{host} 已有验收输入，或者目标路径越界：{destination.name}")

now = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")
contract = """# 仓储收货工作区的按明细签发
## 明细候选与签发校验
固定 ERP 构建 1eaf30774d84ff316450305196858c2017546648。按明细签发从原收货单读取每行可用数量，提交原单明细 ID 与数量。要求原收货单新增权限及原单数据范围。锁内重读本仓收货区的原单份额，扣减已执行、未结任务责任与越库。散件允许部分承接，完整容器组不允许拆开。超过当前可用数量拒绝，同请求号同内容重放首次任务。
## 并发占位与实际目标
签发冻结任务的本仓范围及选中明细的来源份额，不接收具体目标库位。存在未影响来源的单个被占存储位，单凭该库位被入库或预占不构成此次签发的拒绝条件。实际落位由后续作业按届时的库位、库存、预占与策略核对，本轮没有实测现场交付。旧精确选位整单确认是另一入口。
## 提交失败与事务回滚
创建任务、来源分配、根回执以及原单关联位于同一事务。已经进入写入阶段的失败须核对撤销，写前校验拒绝不能证明从写入回滚。
"""
observations = """# 脱敏的隔离运行观察
固定 ERP 构建 1eaf30774d84ff316450305196858c2017546648。本机独享实例、合成单仓库存和两名测试角色。
## 候选与成功
两条明细开始分别可用 3 件与 2 件。仓管员选首行 2 件，业务码 200，一张未领取任务关联原单及首行，冻结本仓和来源 2 件，目标库位未指定。首行剩余可用 1 件，第二行仍可用 2 件且无关联任务。相同请求重放原任务。换请求号索取首行 2 件时因可用仅 1 件而拒绝，数据未变。
## 两种并发占位
候选读取后，另一角色先将 4 件直接入到同仓的一个普通存储位，或在另一轮先用旧的独立签发入口建立 4 件目标预占。两次仓管员的新版按明细签发均业务码 200，只冻结本仓和选中来源。入库后的目标实存 4 件继续保留；预占轮中目标实存 0、他单预占 4 件继续保留。均未断言该位可供随后交付。
## 写后失败
事务内确认写了 1 张上架任务及 1 条来源分配、目标预占仍为零后，限定该单的故障注入使业务码为 500。失败后原单、明细、任务、来源分配、库存、流水和签发回执与提交前一致。此结果仅属当前合成隔离条件，现场交付和其他环境未实测。
"""


def record(kind, name):
    return dict(
        schema_version="2.0", kind=kind, id=f"{kind}_{uuid.uuid4()}",
        name=name, revision=1, lifecycle="active",
    )


features = [
    ("candidate", "明细候选与签发校验", True, "明细候选与签发校验", "候选与成功",
     ["可用数量", "签发校验", "明细候选", "选中明细"]),
    ("occupancy", "并发占位与实际目标", False, "并发占位与实际目标", "两种并发占位",
     ["并发占位", "并发入库", "并发预占", "目标库位"]),
    ("rollback", "写入后回滚", True, "提交失败与事务回滚", "写后失败",
     ["回滚", "写入后失败", "事务回滚"]),
]
for host in hosts:
    project = base / host
    digests = {}
    for path, content in (("contract.md", contract), ("observations.md", observations)):
        with (project / path).open("x", encoding="utf-8") as target:
            target.write(content)
        digests[path] = hashlib.sha256((project / path).read_bytes()).hexdigest()

    action = record("action", "按明细签发")
    records = [action]
    predicates = []
    inventory = []
    for key, name, value, contract_heading, observation_heading, aliases in features:
        predicates.append(dict(
            id=f"wms:{key}", subject_kind="action", range="boolean",
            cardinality={"min": 1, "max": 1}, qualifiers={},
        ))
        claim = record("claim", name)
        evidence = []
        for path, heading, perspective, method in (
            ("contract.md", contract_heading, "implemented", "sanitized_implementation_summary"),
            ("observations.md", observation_heading, "observed", "isolated_http_observation_summary"),
        ):
            entry = record("evidence", heading)
            entry.update(
                source_id=path, source_version="1eaf3077", path=path, locator=heading,
                sha256=digests[path], supports=[claim["id"]], collected_at=now,
                method=method, perspective=perspective,
            )
            evidence.append(entry)
        claim.update(
            key=key, subject=action["id"], predicate=f"wms:{key}",
            model_versions={"core": "1.0", "wms": "1.0"}, value=value, conditions={},
            perspective="implemented", valid_time={"state": "unknown"},
            record_time={"from": now, "to": None}, evidence_ids=[entry["id"] for entry in evidence],
            navigation={"domain": "wms", "aliases": [{"name": alias, "confirmed": True} for alias in aliases]},
        )
        inventory.append(dict(key=key, id=claim["id"], kind="claim"))
        records.extend(evidence)
        records.append(claim)

    data = dict(
        schema_version="2.0", project_id=f"project_{uuid.uuid4()}", base_digest=None,
        domains=[dict(namespace="wms", version="1.0", requires={"core": "1.0"}, predicates=predicates)],
        inventory=inventory, records=records,
    )
    with (project / ".product-docs/inputs/knowledge.json").open("x", encoding="utf-8") as target:
        json.dump(data, target, ensure_ascii=False)
