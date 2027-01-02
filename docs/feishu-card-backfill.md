# 飞书卡片历史补录

`feishu_send_card` 的旧 Outbox 只保存 `happyclaw-synthetic:*` 回执，无法还原真实飞书消息 ID。工具可补录其初次发送内容，并固定显示“初次发送快照，最新状态未知”。原卡后来可能已更新或撤回，补录结果不代表飞书当前状态，也不能用于关联后续原卡更新。

先在数据库副本上检查。默认只读预演，必须显式指定数据库的绝对路径。工具不会读取 `.env`、初始化配置、迁移数据库或请求飞书。

```bash
npx tsx scripts/backfill-feishu-cards.ts --db /absolute/path/messages.db --dry-run
npx tsx scripts/backfill-feishu-cards.ts --db /absolute/path/messages.db --apply
```

输出只包含处理数量和跳过原因，不包含卡片正文、按钮数据、用户标识或凭据。`eligible` 是通过归属检查的数量，`inserted` 是实际新增数量。未传 `--apply` 时 `inserted` 始终为 0。两个模式不能同时指定。

补录限定于已确认送达的旧 `send_card`，并检查 Outbox 与 Turn 的账户、群、话题和原始路由完全一致。对应 Agent 必须仍然存在，且原输入必须仍在该 Agent 当前所属 Session 中。缺失 payload、真实回执、失败或送达不确定、会话迁移、原输入删除或撤回，以及无法确认归属的显式回复目标均跳过。旧路由缺少账户片段时，必须能从原输入的已存渠道上下文确认账户。

每张卡片使用 `feishu-card:legacy:<outbox id>` 作为稳定消息 ID，采用单条事务写入。重跑不会替换已存在的卡片，保留删除消息留下的序号记录也可防止补录复活已删除内容。单条失败会回滚该条，先前成功写入的记录保留，再次执行可安全继续。工具保留原 Outbox、轮次数据及所有现有消息。旧回执缺少真实消息 ID，无法证明两个不同 Outbox 行是否对应同一张飞书卡片，工具不会按内容相似度合并。

正文和附件使用与新卡片相同的白名单展示转换，按钮动作、nonce 和授权数据不会进入 Web。补录行使用现有 `sdk_send_message` 类型，并设置 `history_recovery_allowed = 0`，不重复注入模型上下文。旧轮次只知道原输入关联 ID，暖会话运行时的临时 deliveryId 无法重建。

数据库需已具备 `messages`、`message_ingest_sequences` 和现有消息序号触发器。工具发现缺少字段或触发器时停止，不自行升级。新卡片的真实回执与待写入记录由服务自身的恢复逻辑处理，不进入本工具。

历史行保留原送达时间戳。为保持现有分页和输入处理游标稳定，新补录行获得新的 ingest sequence，可能出现在 Chat 历史尾部，不能保证插入原历史分页位置。既有消息的时间和顺序不会被调整。工具不广播 WebSocket，完成后刷新 Chat 页面即可读取。

dry-run 用 SQLite 只读连接和 `query_only`，不会修改表、迁移 schema 或执行 checkpoint。读取 WAL 数据库时，SQLite 仍可能使用或创建 `-wal` / `-shm` 辅助文件及共享读标记。若要求源目录也完全不变，应对停止写入后的独立副本预演。生产数据的操作应在部署支持本功能的版本后另行安排，本次实现只对临时本地数据库验证。
