# RG-06 留出题独立评审封存格式

本文件只保留已冻结题目的编号、岗位、场景和问题摘要。留出题明文由独立评审保存在项目外，不进入仓库、公共包或回答模型可读范围。预期依据、必要条件、应澄清场景和禁止断言须由独立评审在检索前填写，并写入项目外评分文件。实施脚本不得读取评分内容，也不得在封存前对留出题做检索。

固定基线：`d62d37c87ff7162af45c4c1c09fae831b78aba7c`。
冻结摘要：`7d2055f1f3bdadd8b5e54be120dc5ed447d90f173fce732721daf1ab6a8fcfc7`。
冻结时间：`unknown`。

公开的 #136 回归题不在本单内。冻结后不得为提高成绩改写或剔除下列问题。

| 编号 | 岗位 | 场景 | 问题摘要 | 预期依据 | 必要条件 | 应澄清 | 禁止断言 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| rg06-h01 | 仓管员 | 整单确认 | ba63409e8b6510db9051ff98e91e51f2034e943cd4d3452ece7c388e13a5647b |  |  |  |  |
| rg06-h02 | 仓管员 | 明细签发 | 657ba14b34bcbd3f44e5114a967e8c138d1d301e7ace718151370170752f37a9 |  |  |  |  |
| rg06-h03 | 仓管员 | 入口不明 | d80f2a6bcb4e29bcbe1304fc482cf2f30938c4411a7a90c2cad9f3d575663eb3 |  |  |  |  |
| rg06-h04 | 仓管员 | 相近内容 | 2fc24e521434255d3873385f0b8bdc50fec8c743fd4a5fb6237c0490d254929b |  |  |  |  |
| rg06-h05 | 仓管员 | 无关问题 | 92a500bbad8fae664e7936e65baaae93d46a59d92fbfd938fb07fe78768c4299 |  |  |  |  |
| rg06-h06 | 仓管员 | 只读权限 | 2d6949f206d641ed4c6d924e29e6f88010684694da96164a67c5e9b0d27a2cf6 |  |  |  |  |
| rg06-h07 | 仓管员 | 跨岗位 | 76304dec17debf71a4497ad60f0148c3d1c27f7b69d4ab4c33cf15f80659d027 |  |  |  |  |
| rg06-h08 | 采购员 | 数量前置 | 1d6003b07d82e663bb0d06165ed8f901e5be515775004c0b63c31c19f08af097 |  |  |  |  |
| rg06-h09 | 采购员 | 缺配置 | 30d0d4a450a8a4d8d96b7151e181ceecdf294f026dde40e82d5f8fca8e975fad |  |  |  |  |
| rg06-h10 | 采购员 | 数量不一致 | 45d805536e3bb8fa83dc23bcf5f1cb250dd95a66ef8ea48287bb8bafcbd7f367 |  |  |  |  |
| rg06-h11 | 采购员 | 比例对调 | 42619f704814800290cef6f63ffb9453d5a8887946b8d00a29019ba8ef1f2176 |  |  |  |  |
| rg06-h12 | 采购员 | 相近内容 | b0cfbf3e6bd7f4f93819820d8bb20c7a1aab49ad1d6eda1d87f67c654e553880 |  |  |  |  |
| rg06-h13 | 采购员 | 跨岗位 | 42276dc9e2dfd62c2bde7f34050167a0019b54ddc9c75fcb0876394bdb90c54e |  |  |  |  |

封存 JSON 字段：`version` 为 1，`status` 为 `sealed`，以及 `baseline`、`freeze_digest`、`question_digests`、`reviewer`、`sealed_at`、`scoring_digest`、`index_digest`。`question_digests` 按上表顺序填写 13 个问题摘要。`scoring_digest` 是项目外评分文件的 SHA-256。`index_digest` 是现有索引摘要文件的 SHA-256。脚本只校验这些元数据，不读取评分内容。未封存前，留出题检索保持关闭。
