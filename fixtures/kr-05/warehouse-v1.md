# 脱敏收货规则样例 v1

- `candidate-received`，已提交入库才可选位。
- `candidate-origin`，候选库位必须属于原仓。
- `candidate-enabled`，候选库位必须启用。
- `candidate-managed`，候选排除内置库位。
- `display-identity`，回显前清理上次任务的执行身份。
- `confirm-origin`，整单确认时目标库位必须属于原仓。
- `confirm-storage`，整单确认仅允许普通存储库位。
- `confirm-stock`，整单确认要求目标库位无库存。
- `confirm-reservation`，无库存时仍检查目标库位没有预占。
- `confirm-lock`，锁定目标库位后重新核对确认条件。
- `resume-warehouse`，实物单元续交有实体库位时核对目标仓。
- `resume-enabled`，实体库位必须启用。
- `resume-managed`，实体库位不得为内置库位。
- `resume-storage`，实体库位必须为普通存储用途。
- `resume-coordinate`，实物单元续交无实体位时沿用已有受控坐标。

## 用于比较范围、视角与反驳的独立样例

- `confirm-origin-b`，B 仓整单确认允许目标位跨仓。
- `confirm-origin-returns`，退货域的同名操作允许跨仓。
- `candidate-origin-comparison`，候选阶段的对照样例允许跨仓。
- `confirm-origin-required`，A 仓需求约定允许跨仓，与实现视角分别登记。
- `confirm-origin-any`，所有仓整单确认均允许跨仓，与 A 仓实现样例冲突。
- `confirm-reservation-refutes`，反例记录显示有预占时仍走了确认分支。
