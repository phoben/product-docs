# 命令行申请操作指南

本例使用 Python 标准库样例的员工角色，运行版本为 fixture-base。只覆盖提交与查询，审批尚未纳入本次指南。

<!-- product-docs:begin feature_intro -->
## 提交申请

员工可以通过命令行提交申请，再查询保存的状态。
<!-- product-docs:end feature_intro -->

<!-- product-docs:begin precondition -->
## 开始之前

进入导出的 Python 普通目录，确认可以执行 python。演示环境已重置为空数据，真实业务使用时不要执行重置。申请内容不能为空，员工无权审批。
<!-- product-docs:end precondition -->

<!-- product-docs:begin submit_step -->
## 发送申请

运行以下命令。

```powershell
python app.py submit --title '采购办公用品'
```

命令成功结束并输出 JSON，status 为 pending。
<!-- product-docs:end submit_step -->

<!-- product-docs:begin list_step -->
## 查询申请

运行 `python app.py list`，查找申请内容和状态。
<!-- product-docs:end list_step -->

<!-- product-docs:begin submit_result -->
## 操作结果

列表中出现“采购办公用品”，status 为 pending，表示已保存且等待主管审批。本次真实执行已检查提交命令退出码为 0、提交状态以及查询返回的内容与状态。
<!-- product-docs:end submit_result -->
