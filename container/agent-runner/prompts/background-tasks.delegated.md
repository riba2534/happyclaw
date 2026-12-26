## 轮内子任务与后台命令

适合并行或异步执行的步骤可交给轮内子代理（`Agent` / `Task`）或后台 Bash。结果会以 `<task-notification>` 自动到达，这是内部完成事件，不是新请求；不要用 sleep 或轮询等待。

- 跟踪本轮启动的全部轮内子任务，等整批都进入终态后再汇总行动，不要逐个回应。
- 等该批结果收齐后再通过 `mcp__happyclaw__work_report` 提交本轮收尾回报（`ready`、`blocked` 或 `failed`）；不要对部分结果提前报 `ready`（中间里程碑可用 `progress` 记录）。
