# HappyClaw 权限矩阵

本文档描述当前授权边界。具体中间件和条件分支以代码为准：

- 会话（Cookie 或 Bearer）与 Permission Middleware：`src/middleware/auth.ts`
- 资源级工作区判断：`canAccessGroup()`、`canModifyGroup()`、`canDeleteGroup()`
- IM Owner 命令：`src/im-command-utils.ts`
- 渠道响应对象：`src/im-audience-policy.ts`
- 路由实现：`src/routes/` 与 `src/web.ts`

## 1. 权限层次

| 层次     | 代码入口                     | 含义                                   |
| -------- | ---------------------------- | -------------------------------------- |
| Public   | 无 `authMiddleware`          | 无需登录                               |
| Login    | `authMiddleware`             | 有效登录 Session                       |
| Access   | `canAccessGroup`             | 当前用户可以查看和使用工作区           |
| Modify   | `canModifyGroup`             | 当前用户是工作区 owner                 |
| Delete   | `canDeleteGroup`             | 当前用户是 owner 且不是 Home Workspace |
| Host     | `hasHostExecutionPermission` | admin 角色                             |
| System   | `systemConfigMiddleware`     | `manage_system_config`                 |
| Users    | `usersManageMiddleware`      | `manage_users`                         |
| Invites  | `inviteManageMiddleware`     | `manage_invites`                       |
| Audit    | `auditViewMiddleware`        | `view_audit_log`                       |
| Billing  | Billing Middleware           | `manage_billing`                       |
| IM Owner | `owner_im_id` 比对           | 当前渠道原生 sender 是记录的主人       |
| View     | `canViewGroup`               | Access，或访客持有该工作区的有效授权   |

核心原则：

- admin 不自动绕过工作区所有权。Home、Web Workspace 和 IM Chat 均按
  `created_by` 隔离。唯一的例外是额外挂载，见 4.2.1。
- Host 是额外边界：有工作区权限不代表可以执行 Host 操作。
- 非 owner 的用户即使拥有系统级 Permission，也不能读取或修改其他用户工作区中的
  Secret、环境变量和运行能力。
- 查不到资源和无权访问资源通常都返回 `404`，避免跨用户枚举。

## 2. Public 接口

| 路由                                 | 方法 | 附加条件               |
| ------------------------------------ | ---- | ---------------------- |
| `/api/auth/status`                   | GET  | 无                     |
| `/api/auth/setup`                    | POST | 仅用户表为空           |
| `/api/auth/login`                    | POST | 登录限流               |
| `/api/auth/login/2fa`                | POST | 有效 challenge、限流   |
| `/api/auth/passkey/login/options`    | POST | 页面来源可用           |
| `/api/auth/passkey/login`            | POST | 有效 challenge、签名   |
| `/api/auth/pair-codes/redeem`        | POST | 有效配对码             |
| `/api/auth/register/status`          | GET  | 无                     |
| `/api/auth/register`                 | POST | 注册策略、邀请码、限流 |
| `/api/auth/avatars/:filename`        | GET  | 仅允许受管头像路径     |
| `/api/config/appearance/public`      | GET  | 只返回公开外观         |
| `/api/config/brand-assets/:filename` | GET  | 仅允许受管品牌资源名   |
| `/api/health`                        | GET  | 不返回敏感运行详情     |
| `/api/build`                         | GET  | 只返回前端构建标识     |

`/ws` 不是 Public。Upgrade 时必须同时通过 Origin 校验与会话校验（Cookie 或
`Authorization: Bearer`）；Bearer 请求同样先查 Origin。

一个请求只代表一个身份：Bearer 签名有效时用它，否则用 Cookie，HTTP、`/ws` 与访客 Guard 共用
`verifySessionFromHeaders()`。浏览器请求（带 `Sec-Fetch-Site` 或 `Origin`）的响应体不含会话 token。

内嵌 ChatGPT/Codex 网关 `/gateway/chatgpt/v1/messages`（含 `/count_tokens`）不使用
Cookie Session，也不是 Public：只接受当前存活 Runner 或宿主机一次性查询的临时网关
token（Runner/查询退出即吊销），并拒绝带 `Forwarded`、`X-Forwarded-*`、`X-Real-IP`
或来自非回环、非私网地址的请求。Provider 落盘的网关标识不是可用凭据。

## 3. 当前用户资源

以下资源以登录用户 ID 为作用域，不接受客户端指定其他 owner：

| 路由族                                              | 权限                                                                              |
| --------------------------------------------------- | --------------------------------------------------------------------------------- |
| `/api/auth/me`、profile、password、sessions、avatar | Login，仅本人                                                                     |
| `/api/auth/2fa/*`                                   | Login，仅本人；访客 403；开启、关闭需当前密码                                     |
| `/api/auth/passkeys*`                               | Login，仅本人；访客 403；添加需当前密码（开了二次验证还要验证码），删除需当前密码 |
| `/api/auth/pair-codes`                              | Login，仅本人；访客 403；需当前密码（开了二次验证还要验证码）                     |
| `/api/agent-profiles/*`                             | Login，仅本人 Agent                                                               |
| `/api/channel-accounts/*`                           | Login，仅本人渠道账号                                                             |
| `/api/skills/*`                                     | Login，仅本人用户 Skills                                                          |
| 用户级 `/api/mcp-servers/*`                         | Login，仅本人配置                                                                 |
| Workspace Memory v2                                 | Login + Workspace owner ACL，见 4.5                                               |
| HappyClaw Owner Profile                             | Home actual owner + runtime exact-turn gate                                       |
| `/api/usage/*`                                      | Login；普通用户只见本人，管理视图再按角色过滤                                     |
| `/api/billing/my/*`                                 | Login，仅本人                                                                     |
| `/api/push/*`                                       | Login，仅本人订阅；访客 403                                                       |
| `/api/inbox/pending-questions`                      | Login；只列 `canViewGroup` 可见工作区的会话；Host 再加 admin 或访客授权           |

产品级 Agent 删除前必须先迁移其工作区（`migrate-and-delete` 一次性迁移并归档，
目标也必须是本人的 active Agent）。复制、导入不授予宿主机资源：非 admin 得到的
Agent 不含宿主机上下文与宿主机 Skills。渠道账号删除、登出或断开时必须清理/更新
自身连接和绑定，不能影响其他用户或其他账号。飞书扫码建应用的注册
（`/api/channel-accounts/feishu/registrations/*`）同样只对发起者可见，他人读取或
取消返回 404，成功后只为发起者建号。

## 4. 工作区 ACL

### 4.1 Access

`canAccessGroup()` 对所有角色使用同一规则：

- Home Workspace：仅 `created_by`。
- Web Workspace：仅创建者。
- IM Chat：优先使用自身 `created_by`；旧记录没有 owner 时，只允许通过同 folder
  的 Home Workspace 解析 owner；解析失败默认拒绝。

需要 Access 的典型操作：

- 列表中的工作区投影
- 读取消息与文件，以及回合的思考摘要与执行轨迹
  （`GET /api/groups/:jid/turn-traces/:turnId`，主动模式工作区另按下述过程可见性过滤）
- 查看会话当前使用的模型配置与上下文占用（`GET /api/groups/:jid/context-usage`），
  以及还没有会话时可选的模型（`GET /api/groups/:jid/model-options`，Host 工作区另需
  Host 权限）
- 发送普通消息
- 查看 Runtime Session、绑定和项目能力
- 读取代码改动（`GET /api/groups/:jid/git/status|diff`）和 worktree 可用性
- 打开 Web 终端前的资源检查

Home 的 AgentProfile 归属也是系统不变量：只能绑定同一 owner 的 `is_default`
HappyClaw。路由在进入 Runtime quiesce 前拒绝迁移，数据库绑定函数再次校验；启动
backfill 会修复旧数据中的错误 Home 绑定。

Host Workspace 在 Access 之外还要求 admin。

文件读取（`GET /api/groups/:jid/files` 与 `files/{download,preview,office-preview,content}/:path`，
GET 与 HEAD）使用 View：Host 工作区另需 admin 或访客授权（`canViewHostGroup`），文件根随
`?agentId=` 解析，访客的隐藏规则见第 11 节。上传、保存、删除和建目录仍要求 Access，
Host 工作区要求 admin。Office 预览（`files/office-preview/:path`）与其他读取的授权完全
相同，校验后立即以 `O_NOFOLLOW|O_NONBLOCK` 打开文件，核对仍是校验过的那个普通文件，之后
只从这个描述符读取，排队期间把路径换成符号链接也读不到文件根以外的内容。它的 PDF 缓存
按源文件内容寻址、跨用户共享：能拿到相同内容的人可以从响应耗时推测出别人预览过这份
内容，这是接受的取舍（响应里没有直接标明命中与否的头）。配置了
`OFFICE_PREVIEW_SOFFICE_BIN` 时，任何能预览的人都能让宿主机上的 LibreOffice 以服务身份
解析工作区里的文档（Container 工作区也一样），因此该转换器只在运维显式设置时启用，见
`DEPLOYMENT.md`。

### 4.2 Modify

`canModifyGroup()` 是 owner-only。需要 Modify 的典型操作：

- 重命名、切换 Agent、修改执行方式
- 修改回复模式、过程可见性与工作方式（`PATCH /api/groups/:jid` 的 `interaction_mode`、
  `process_visibility`、`work_mode`，仅 `web:` 工作区；后两者不重启运行时，`work_mode`
  让暖 Runner 在本轮结束后退役）
- stop、interrupt、reset-session、clear-history
- 切换会话模型与推理档位（`PUT /api/groups/:jid/model-selection`）；其中高于 `max` 的
  推理档位（目前是 `ultra`）另需 `manage_system_config`
- 创建、修改、删除 Runtime Session；新会话带模型选择时按 `model-selection` 的规则校验
  （Host 工作区另需 Host 权限）
- 为新会话创建独立 worktree（另需 Host 权限）；删除会话、工作区或 clear-history 时
  移除 worktree、保留分支，有未提交改动须带 `force_worktree(s)=true` 确认
- 写入工作区 Skills/MCP
- 修改群聊绑定、激活方式、响应对象和 owner
- `/clear`、`/fresh` 的 HTTP 与 WebSocket 分支

Pin 是当前用户自己的偏好，只要求 Access，不修改共享工作区状态。

### 4.2.1 额外挂载

宿主机目录和存储源挂进容器工作区（`additional_mounts`）是部署级授权，由管理员设置，
工作区所有者决定能挂什么：

| 操作                                            | 有效的 admin           | member                         | 访客 |
| ----------------------------------------------- | ---------------------- | ------------------------------ | ---- |
| 创建工作区时带 `additional_mounts`              | 允许，仅自己的工作区   | 403                            | 403  |
| `PATCH /api/groups/:jid` 的 `additional_mounts` | 允许，任何人的工作区   | 自己的工作区 403，别人的 404   | 403  |
| 自己的容器工作区挂宿主机目录（每次启动判定）    | allowlist 任意根及其下 | 只有 `allowedUserIds` 列出的根 | —    |
| 自己的容器工作区挂存储源（每次启动判定）        | 允许                   | 拒绝                           | —    |
| `nonMainReadOnly: true` 时读写挂载              | 仅自己的 Home          | 拒绝，包括 Home                | —    |

- PATCH 的这个字段不经过 Modify，因此必须单独提交，不能借它改别人工作区的其他设置，响应也
  不返回工作区内容。
- 成员只能挂授权根本身，不能挂根下的子目录；根要按真实路径填写，挂载路径下不能有该成员
  无权使用或权限更低的根，也不能位于成员可写的另一个根之下。授权根的上级目录必须对成员
  不可写，这由管理员保证。原因与完整规则见 `docs/API.md`「工作区、消息和运行控制」。
- 成员工作区的挂载目标只能是 `/workspace/extra` 下的单级目录名，启动前该位置是符号链接时
  拒绝启动。
- 判定读取当时的数据库和 allowlist，不信任已保存的配置；工作区行的其他写入不改动已保存的
  挂载（`setRegisteredGroup` 的 `replaceContainerConfig`）。
- 停用或删除成员先写入、注销会话，再停掉其全部 Runner；停不下来返回 503
  （`persisted: true`），Runner 停下之前这些工作区不再启动。管理员失去有效 admin 身份时
  先停 Runner 再写入。收回授权的停止不等当前这一轮结束，包括正在安装 Skill 的 Runner。

### 4.3 Delete

Home Workspace 永远不可删除。其他工作区必须通过 Modify，删除过程会：

1. 暂停相关序列化键。
2. 停止工作区、Runtime Session 和虚拟任务 Runner。
3. 删除数据库、文件和绑定状态。
4. 仅在提交成功后丢弃被暂停的旧工作；失败则恢复。

自定义 AgentProfile 创建后默认不拥有 Workspace，因此也没有可访问的 Session 或
Workspace Memory。只有 owner 显式新建/迁移非 Home Workspace 才建立归属；迁移时
Memory 随 Workspace 保留，不跨 Workspace 复制。

### 4.3.1 过程可见性与回合轨迹

主动模式工作区的 `process_visibility` 同时约束实时广播和已存轨迹：

| 级别       | 实时 WebSocket 过程事件     | `turn-traces` 与 `has_trace`                              |
| ---------- | --------------------------- | --------------------------------------------------------- |
| `hidden`   | 运行生命周期与进展          | 只有进展步骤；没有进展的回合 404，其消息不带 `has_trace`  |
| `activity` | 再加工具、任务、todo 等结构 | 可读，`thinking` 为空，`steps` 中的思考步骤没有文本与标题 |
| `full`     | 再加推理摘要与过程说明      | 完整                                                      |

模型自己产出的文字（`text_delta`、工具结果文本、子 Agent 的提示词与回答）在任何级别
都不会广播，也不会写入轨迹。例外有两个。一是进展：Web 回合里 Agent 用
`send_message(delivery_role=progress)` 发给用户的话，作为带 `progress` 的
`commentary` 在每个级别广播并写入轨迹（IM 回合的进展是一条独立消息，不经过这里）。
二是 `full` 级别的过程说明（不带 `progress` 的 `commentary`）：主 Agent 在调用工具前
写下的那段话，仅在确有工具调用跟在后面时才由宿主放行，只广播给 Web、不写入轨迹；回合
结尾的文字、未发送的回复和紧接着 `send_message` 调用的文字不放行（宿主逐个调用判断，
不向前看，详见 `docs/API.md`）。
工具结果事件上的 `toolIsError`（SDK 的 `is_error`，布尔）在任何级别都放行；
`toolResultFacts`（工具做了什么的数字，如增删行数）只在 Assistant 模式下发，主动模式在
任何级别都剥掉。

过滤读取**当前**级别和**当前**模式，而不是回合运行时的：一个回合可能按 Assistant 契约
记录（工作区当时还是 Assistant 模式，或渠道挂载的 `interaction_mode_override` 为
`assistant` 的消息由 Assistant Runner 处理），之后在主动模式工作区里读取。所以主动模式
工作区读取 `turn-traces` 时，无论回合怎么记录，`steps` 都不含进展以外的 text 步骤、发言
工具 `send_message` 的步骤，tool/task 步骤也都没有 `resultPreview`（工具输出、子 Agent
的回答、权限拒绝的原因；工作区记忆写入工具的回执除外）和 `resultFacts`，只留下调用的
输入摘要和成败状态；`trace` 里“工具结果”“Task 启动”两类行没有 `detail`（工具输出、
子 Agent 的提示词）。Assistant
模式工作区与 fire-and-forget 的 Spawn Agent 不受该设置影响。轨迹的读取权限与消息
列表相同：只有能读取该聊天历史的用户可读；admin 没有跨 owner bypass，无权限与不存在
都返回 404。

### 4.3.2 后台任务观测

`GET /api/groups/:jid/agents/:agentId/background-tasks` 和
`GET /api/groups/:jid/agents/:agentId/background-tasks/:taskId/output` 仅限 Web 工作区主人，
Host 另需 admin。访客返回 403，非主人（含其他 admin）、无 Host 权限或会话不匹配均返回 404。
`background_tasks_updated` 只推送给主人，断线续传同样。主动模式沿用当前过程可见性，不返回原始输出。
访客仍能看到原有的工具、工作流和子代理活动；任务输出文件路径、控制请求标识和断点答复不进共享快照。

### 4.4 环境变量

`GET|PUT /api/groups/:jid/env`：

- 必须 Access。
- Host Workspace 必须 admin。
- 非 admin 必须同时是 owner 且拥有 `manage_group_env`。
- admin 仍需先通过工作区 Access，不能借 admin 角色读取其他用户工作区。

### 4.5 Workspace Memory v2

`/api/memory/workspaces/:workspaceJid/items*` 和 `/api/memory/workspaces/:workspaceJid/consolidate/*`
先要求 Login，再按 URL 中的 Workspace JID 执行资源级授权：

| 操作                                                                | 权限                                               |
| ------------------------------------------------------------------- | -------------------------------------------------- |
| GET 列表、搜索、详情、versions                                      | `canAccessGroup()`，当前用户必须是 Workspace owner |
| POST、PATCH、DELETE                                                 | `canModifyGroup()`，当前用户必须是 Workspace owner |
| POST `.../confirm`、`.../reject`                                    | `canModifyGroup()`，当前用户必须是 Workspace owner |
| GET `consolidate/recent`                                            | `canModifyGroup()`，仅有效工作区的主人，访客拒绝   |
| POST `consolidate/preview`、`consolidate/apply`、`consolidate/undo` | `canModifyGroup()`，仅有效工作区的主人，访客拒绝   |

整理仅限 `web:*` 工作区，Host 工作区的主人还须是 admin。仅处理 `active` 的普通记忆，不处理提议和系统保留项。预览另查计费权限；应用和撤销不调用模型。
最近操作列表和撤销仅认本工作区主人在本记忆库中应用整理时生成的服务端回执，不提供任意历史查询。
列表和撤销逐项核对全部来源版本及操作人，列表只返回仍可撤销的最近 12 项操作及原条目短标签，
不调用模型。撤销时在事务内重新核对，
不接受客户端提供的旧值、来源列表或自填 `provenance` 作为恢复依据。普通 `PATCH` 不可复活 `deleted`。

admin 没有跨 owner bypass。目标 Workspace/item 不存在或授权失败均返回 404，不能据此
枚举其他用户的 Workspace 或 Memory。客户端必须使用 `/api/workspaces` 返回的 JID，
不能用 `folder` 绕过资源解析。

Agent Runtime 的 Workspace Memory MCP 还叠加执行上下文策略：

| 执行上下文                                       | 读取 | 创建、更新、忘记                   |
| ------------------------------------------------ | ---- | ---------------------------------- |
| 顶层 Runtime Session，全部是可直写的 owner 输入  | 允许 | 按 Workspace ACL                   |
| 开启群聊记忆审批，批次含群聊或未知类型的 IM 输入 | 允许 | 只能创建/修改/忘记 `proposed` 条目 |
| 顶层 Runtime Session，含非 owner 输入            | 允许 | 只能创建/修改/忘记 `proposed` 条目 |
| 自动化运行的轮次                                 | 允许 | 只能创建/修改/忘记 `proposed` 条目 |
| Spawn/Task 会话、SDK Task Sub-Agent              | 允许 | 拒绝                               |

工作区的 `requireGroupMemoryApproval` 默认关闭。开启后，owner 只有通过 Web 或宿主
确认的私聊才能直接写入记忆。群话题和普通群聊一样需要审批，其他工具的 owner 权限不变。

owner 输入的判定在宿主（`src/workspace-owner-identity.ts`）：Web 输入的 sender 等于
owner 用户 id；IM 输入的来源聊天必须是工作区主人（`created_by`）自己的注册，发送者 IM id
必须等于主人**登记在 Home 工作区或当前工作区**的聊天注册中由宿主记录的 owner（claim source 为
`configured`、`trusted_direct` 或 `auto_feishu`）。也就是「发送者是工作区主人自己的可信 IM
身份」，与聊天绑定到哪个工作区的会话无关：发现和配对把聊天登记在账号的默认工作区（未设置时为
Home），绑定只改目标会话，所以主人自己的配对私聊绑到非 Home 工作区的会话时，在那里同样是主人。
账号默认工作区设为 W 时登记在 W 的身份只在 W 算主人，不在 Home 和其他工作区算。比较按
provider、跨主人的各个渠道账号进行：sender 由平台给出、不可伪造，飞书 open_id、QQ openid 这类
按应用区分的 id 跨应用不会撞值；企业微信 userid、钉钉 staffId/senderId 只在一个企业或应用内
唯一，只在同一渠道账号内比较；不同 provider 的相同值不算同一人；其他用户的注册与身份永远不算；群成员按自己的 sender 判定，不因所在的群而成为主人。自动化运行、
`work_item_input` 等宿主合成的输入永远不算主人亲自发起。`install_skill`、自动化的 owner 轮次、
`work_delegate` 与 `session_list` 的主人轮次、HappyClaw Owner Profile 用同一判定。

被停止或插话打断的一轮不再是当前轮次。只有对 `inputTurnId` 签过名的请求（写工作区记忆、
Owner Profile）按它指明的那一轮精确判定，之后的一轮因此只看自己的输入。其他工具请求里的
`inputTurnId` 是 Runner 自报的，没有签名，不能用来排除被打断的那一轮：自动化、派发、会话查询、
`install_skill`、`uninstall_skill`、`agent_profile_*`、`fresh_window` 仍把它算在内，直到其后
有一轮完成；被打断的是主人自己的一轮时不受影响。

写入一律要求 Runner 的 HMAC 写能力。owner 可在 Web 确认提议，或在有直写权限的轮次更新提议使其生效。
Sub-Agent 的只读限制由 PreToolUse hook 与主进程
IPC broker 共同执行，不能由模型参数扩大权限。

### 4.6 HappyClaw Owner Profile

`GET|PATCH /api/workspaces/:jid/owner-profile` 只接受当前登录用户自己的 Home
Workspace，且目标必须绑定内置默认 HappyClaw。admin 不具有跨 owner bypass。

Runtime 的权限更严格：

| 上下文                                       | 投影                | 修改                  |
| -------------------------------------------- | ------------------- | --------------------- |
| Home 内置 HappyClaw + actual owner turn      | 允许                | 当前 active turn 允许 |
| Home 内置 HappyClaw + 非 owner 群成员 turn   | 拒绝                | 拒绝                  |
| Home 内置 HappyClaw 普通 Runtime Session     | actual owner 时允许 | 当前 active turn 允许 |
| 自定义 AgentProfile / Scheduled / Task/Spawn | 拒绝                | 拒绝                  |
| SDK Sub-Agent                                | 拒绝                | 拒绝                  |

read-only 投影按 host-issued turn ID 精确匹配当前或已接纳的 queued batch；queued owner
身份不能为其他 turn 授权。set/clear/skip 必须匹配当前 active batch。Web sender 必须
等于内部 owner user ID；IM sender 还必须通过强 owner claim 与 provider 原生 ID
规范化比对。称呼和 onboarding 状态不会注入非 owner turn。

旧 `/api/memory/sources`、`/api/memory/search`、`/api/memory/file` 和
`/api/memory/global` 只要求有效登录，但无论角色均返回 410；它们不提供旧文件读取
或兼容写入能力。

### 4.7 团队模式与多任务模式

`src/routes/work-items.ts` 只服务工作区主人：URL 中的工作区（或工作项所属工作区）
必须是 `web:*` 并通过 `canModifyGroup()`（`created_by` 等于当前用户）；Host 工作区另需
admin。admin 没有跨 owner bypass，不存在与无权限都返回 404。

| 操作                                                           | 主人                         | 其他用户与 admin | 访客 |
| -------------------------------------------------------------- | ---------------------------- | ---------------- | ---- |
| `GET /api/workspaces/:jid/team-mounts`                         | 允许                         | 404              | 拒绝 |
| `PUT /api/workspaces/:jid/team-mounts/:channelJid`             | 允许，群必须是该工作区的绑定 | 404              | 拒绝 |
| `GET /api/workspaces/:jid/work-items`、`work-decisions`        | 允许                         | 404              | 拒绝 |
| `GET /api/work-items?needs=me`                                 | 只含自己工作区的工作项       | 只含自己的       | 拒绝 |
| `GET /api/work-items/:id`、`POST .../stop`、`POST .../approve` | 允许                         | 404              | 拒绝 |

访客拒绝是 403：guest guard 的放行清单不含这些路由，处理器也再拒绝一次。工作项事件
`work_item_updated` 只推给工作区主人。多任务模式的派发型工作项（`origin='delegated'`）
走同一组路由和同一张表，访客同样看不到，也不能停止。会话列表中的 `work_item_origin` 也按上述
主人和 Host 权限返回；获授权的访客能看到会话类型 `source_kind='work_item'`，不返回工作项来源。

派发由 Agent 工具发起，不经过 HTTP，宿主在 IPC 侧把关：`work_delegate` 只接受多任务
工作区里普通会话（不是团队路由或执行会话，也不是 spawn 或独立 worktree 会话）中由工作区
主人亲自发起的轮次，判定与 `install_skill` 相同（执行中和已排队的每条输入都必须是主人本人
的人工输入；处理回报的 `work_item_input` 轮次和自动化轮次都不算），请求还必须用
`inputTurnId` 指明这一轮，过期的请求不借用当前轮次。派发受计费闸门和三组上限约束：

- 活跃任务：默认每个派出会话 3 个、每个工作区 5 个；`DELEGATED_OPEN_PER_SESSION`（1–20）
  和 `DELEGATED_OPEN_PER_WORKSPACE`（1–50）可覆盖。工作区未指定有效值时取 5 和会话上限的较大值，
  显式设置可低于会话上限。`blocked` 等待回答不计入，恢复前必须同时取得两级名额。
- 未结束任务：分别为对应活跃上限的两倍，默认每会话 6 个、每工作区 10 个，含 `blocked`。
- 主人一条输入累计 10 个，含已结束的任务。给同一个 Worker 跟进不算新派发。

`work_delegate` 对处理 Worker 回报的轮次有一个例外，其他同闸门的能力（`install_skill`、
Workspace Memory 直写、自动化、Agent Builder、Owner Profile、`work_stop`、`work_followup`）
没有。Runner 手里的每条输入必须是主人本人的人工输入或本会话派出任务的回报，出现群成员或自动化
的输入即拒绝；然后只看 `inputTurnId` 指明的那一批：

- 有主人本人的输入：按主人亲自发起，来源和深度以那条输入为准；它之后已有回报交给 Runner 时拒绝。
- 全是回报：每个任务在这一批里的最后一条都必须是 `ready`，任务的 `outcome` 为 `completed`，派出时
  的来源是 Web 或私聊（会话类型未知按群聊处理），派出会话没有绑定群聊、也不是话题会话；被停止的轮次
  不能再派。连续续派的深度取全部在途回报的最大值加一，不超过 `DELEGATED_MAX_CHAIN_DEPTH`（默认 4，
  0 关闭）。
- 请求到此为止：主人显式停止（`/break`、停止按钮）原输入那一轮或处理它回报的一轮，撤回原消息
  （那一轮早已结束也算），或 `/break` 时它的回报正在排队，之后同一请求的回报都不能再续派，也不带
  `chain`，但照常转述，已派出的 Worker 不受影响。原输入在库里已取消或被删除时同样拒绝。`/steer` 和
  「发送」的中断不算停止。

`work_stop`、`work_followup` 只能作用于本会话派出的工作项，
并且同样只接受主人亲自发起的轮次；只读的 `work_delegations` 不受此限。工作区切回单任务
后，有过派发的会话仍可用这三个工具跟进已派出的任务，只是不能再派新的。团队会话调用这四个
工具一律被拒绝；派发型 Worker 被收走的工具与团队执行会话相同。

## 5. 工作区与 Session 渠道绑定

写操作统一要求目标工作区 Modify，同时校验 IM Chat 属于同一用户、同一渠道账号，
并验证会话类型：

| 绑定                  | 允许目标     | 路由                                              |
| --------------------- | ------------ | ------------------------------------------------- |
| Workspace Mount       | 原生话题群   | `/api/groups/:jid/im-binding`                     |
| Runtime Session Mount | 私聊、普通群 | `/api/groups/:jid/sessions/:sessionId/im-binding` |
| `/agents` 兼容 Mount  | 私聊、普通群 | `/api/groups/:jid/agents/:agentId/im-binding`     |

附加规则：

- `channel_account_id` 必须属于当前用户。
- 账号编码在 JID 中时，必须与数据库记录一致。
- 原生话题容器使用 `thread_map`，不能绑定到一个固定 Session 后吞并所有话题。
- Unbind 真正移除投递关系，聊天变为未绑定，不恢复默认工作区，也不改投到任何会话。

## 6. 系统和管理权限

| 路由族/操作                                             | 权限                                                |
| ------------------------------------------------------- | --------------------------------------------------- |
| Provider、系统容量、Host 集成、注册策略、系统外观       | `manage_system_config`                              |
| Plugin Catalog 手动扫描                                 | admin / `manage_system_config` 路径中的 admin 检查  |
| 系统 MCP 写入                                           | admin                                               |
| 用户创建、禁用、恢复、角色与权限                        | `manage_users`                                      |
| 重置他人二次验证 `DELETE /api/admin/users/:id/2fa`      | `manage_users`，不能是自己，admin 只能由 admin 重置 |
| 撤销他人通行密钥 `DELETE /api/admin/users/:id/passkeys` | `manage_users`，不能是自己，admin 只能由 admin 撤销 |
| 邀请码                                                  | `manage_invites`                                    |
| 审计日志和导出                                          | `view_audit_log`                                    |
| `/api/billing/admin/*`                                  | `manage_billing`                                    |
| `/api/docker/pull`、运行监控页面                        | `manage_system_config`                              |
| `GET /api/status`、`GET /api/status/groups`             | 已登录的非访客，按下述规则返回                      |
| `/api/status/channel-outbox/*` 人工裁决                 | `manage_system_config`                              |
| 系统外观读写（`GET/PUT /api/config/appearance`）        | `manage_system_config`                              |
| 品牌资源上传/删除（图标、横幅头像文件写入）             | admin（`adminRoleMiddleware`）                      |
| 存储源（`/api/config/storage-sources*`）                | admin（`adminRoleMiddleware`）；密码只写不读        |
| `POST /api/groups/:jid/reset-owner`                     | admin break-glass，同时仍验证目标资源               |

两个状态接口都拒绝访客（403），即使已获工作区查看授权。成员只看到自己可访问的容器工作区，
进程和排队统计也只计这个范围。admin 可查看全局排障状态，包括会话 JID、账号、执行模式、
进程标识和模型连接。`GET /api/status` 展示名称和提供跳转仍需 `canAccessGroup` 通过，
Host 工作区还要求 admin。对他人或已失效的工作区，`workspaceName`、`workspaceFolder`、
`groupFolder`、`sessionId` 和 `sessionName` 均为 `null`，进程标识里的目录段也会隐藏。
轻量接口 `/api/status/groups` 不带名称和目录。

系统 MCP 默认仅 admin 可用；只有显式设置为 shared 后，普通成员的 Agent 才能进入
有效能力清单。API 不回传 Secret 明文。

模型连接只由 `manage_system_config` 管理，没有个人连接：增改删、凭据、
`POST /api/config/claude/providers/test`、`POST /api/config/claude/providers/discover-models`、
`POST /api/config/claude/providers/:id/catalog/sync`、`GET /api/config/claude/providers/:id/usage`
（magpie 连接读 `/v1/magpie/quotas`）和 `GET /api/config/claude/providers/:id/impact` 都在该
权限下。测试、获取模型列表与需要请求上游的目录同步共用每个用户每分钟 10 次的上游请求限额；
草稿里的凭据只用于这一次请求，不落盘，上游错误摘录脱敏后返回，日志只记上游 origin。普通成员通过会话模型选择和智能体绑定使用已有连接，看不到凭据。
仍被智能体绑定或被任何自动化（含暂停、已完成的）选为模型的连接不能删除，要先改掉这些引用。

## 7. WebSocket

连接建立时把认证用户 ID、角色和 Permission 固定到 Session；每个操作仍重新检查
目标资源。

| 操作                                   | 权限                               |
| -------------------------------------- | ---------------------------------- |
| `send_message`                         | Access；Host 再加 Host             |
| `send_message` 中的 `/clear`、`/fresh` | Modify；Host 再加 Host             |
| Runtime Session 消息                   | Access + Session 属于该 Workspace  |
| `terminal_start`                       | Access；只支持 Container Workspace |
| `terminal_input` / resize / stop       | 必须是当前 WebSocket 已拥有的终端  |
| `presence`                             | 仅记在本连接上；访客连接忽略       |
| Docker Build 流                        | 对应系统管理权限                   |

不能仅依赖 `terminal_start` 的历史授权；终端 owner 映射和连接关闭清理是协议的一部分。

断线续传（`/ws?resume=1`，见 `docs/API.md`「断线恢复」）补发的每一帧都按**当前**的角色、工作区归属和
访客授权重新判断，规则与实时广播是同一个函数：帧按用户分流保存，记着它显示在哪个工作区、是否只给
owner。访客授权被撤回、工作区换了主人或 admin 被降级之后，之前的帧不会补发，ack 以 `gap: true` 告知
有帧没补上；停用的账号和它的访客在升级连接时就被拒绝（401）。访客流里只有访客版本的帧（没有
token 用量、worktree、前置检查输出和工作项）。已删除、撤回或因降低过程可见性而不再显示的内容，从所有
用户的缓冲里丢掉，不会补发。

## 8. IM 响应对象与激活

渠道消息先执行响应对象检查，再执行 @/话题激活：

| 策略                             | 行为                             |
| -------------------------------- | -------------------------------- |
| `audience_mode=everyone`         | 所有允许成员可以触发             |
| `audience_mode=owner_only`       | 只有 `owner_im_id` 可以触发      |
| `activation_mode=always`         | 无需 @                           |
| `activation_mode=when_mentioned` | 需要首次 @，原生话题激活后可继续 |
| `activation_mode=disabled`       | DM 和群聊都停止响应              |

响应对象和激活方式是独立维度。Legacy `owner_mentioned` 读取时会规范化为
`audience_mode=owner_only + activation_mode=when_mentioned`。

Owner Claim：

- 可信的 1:1 私聊可以从第一条持久化人类消息学习 owner。
- 配对（`/pair`）或绑定后学习到的私聊发送者在机器人里等同主人本人：IM 命令可以 `/list`
  主人的全部工作区，`/bind` 到其中任意一个（包括宿主机工作区）。配对登记在 Home，所以配对私聊
  的发送者在主人任意工作区里都按主人轮次判定（见 4.5）。配对页和渠道引导提示只给主人自己的
  账号配对。
- 未认领群聊不会让“第一个发命令的人”自动成为 owner。
- 群聊用 `/owner_mention` 显式认领。
- `/release_owner` 清除 owner 与 allowlist，并把 legacy `owner_mentioned` 降级。
- admin 的 `reset-owner` 是 owner 离群/换号后的 break-glass。

## 9. IM 命令

命令由主进程 `handleCommand()` 处理，不经过 Web Middleware，但使用渠道 sender ID
执行独立 Owner Gate。

| 命令                                           | 权限                                                                          |
| ---------------------------------------------- | ----------------------------------------------------------------------------- |
| `/status`、`/where`                            | 只读，只描述本聊天自己的绑定                                                  |
| `/list`、`/ls`                                 | 私聊只读；群聊仅 IM Owner（列出 owner 全部工作区和会话）                      |
| `/recall`、`/rc`                               | 私聊只读；群聊仅 IM Owner；带节流；只读取本条消息路由到的 Session             |
| `/allowlist`                                   | 只读                                                                          |
| `/clear`、`/fresh`、`/bind`、`/unbind`、`/new` | IM Owner                                                                      |
| `/model`（含不带参数的查看）                   | IM Owner；列出并按工作区主人的权限校验 owner 的连接与模型                     |
| `/sw`、`/spawn`                                | IM Owner                                                                      |
| `/release_owner`                               | IM Owner                                                                      |
| `/owner_mention`                               | 未认领群的 bootstrap，不可被 Owner Gate 锁死                                  |
| `/allow`、`/disallow`                          | Handler 内检查 IM Owner                                                       |
| `/require_mention`                             | Handler 内按当前 owner/策略检查                                               |
| `/steer <消息>`、`/break`（全部 IM 渠道）      | 群聊必须有渠道结构证明的真实 @Bot，并通过当前 audience/激活策略；不要求 owner |
| 飞书 `/clear`、`/fresh [备注]`（运行时控制）   | 群聊必须结构化真实 @Bot 且为 IM Owner（与斜杠 `/clear`、`/fresh` 同一边界）   |
| MCP `fresh_window`                             | 当前会话 Agent 可调用；不走斜杠 owner gate                                    |

私聊里 `/list`、`/recall` 不受限、私聊发送者可以通过 owner-required 命令，是因为配对或绑定后
私聊的对方就是主人本人；把别人的私聊配对或绑定进来，等于把这些权限（包括 `/bind` 到宿主机
工作区）交给对方。

飞书群聊中由 `handleCommand()` 处理的通用斜杠命令同样必须结构化真实 @Bot，并通过 audience
检查；它们不受激活闸门（`activation_mode`、`when_mentioned`、`disabled`）约束，
`/require_mention`、`/owner_mention` 还豁免激活与 owner 认领阻断，保证 IM 侧可以
恢复。群里不带 @Bot 的斜杠文本按普通消息处理。

群聊判定：飞书 JID 不编码会话类型。优先采用连接器随消息传入的 `chatType`，首次
收到私聊时持久化 `feishu_chat_mode=p2p`；否则按持久化的 `feishu_chat_mode` 判断，
未知时按群聊处理（fail closed）。私聊中的 owner-required 命令在 owner 未知时认领
发送者；群聊永不自动认领。运行时控制在群聊路由失败时回复目标不存在，只有私聊才由
绑定解析目标，绝不回退到工作区的其他会话；未绑定的聊天没有目标，`/clear`、`/fresh`、
`/recall`、`/model` 回复「本聊天未绑定会话。」且不做任何操作。`/recall` 在话题群中只读取当前话题的
Session，缺少话题元数据时拒绝，不回退到工作区的其他会话。

不同 Provider 的原生 sender ID namespace 不得混用。例如 QQ C2C 与 Group 使用不同
ID 空间；owner 比对必须使用渠道适配器传入的规范化 ID。

## 10. MCP 与 Agent 侧操作

Agent MCP 调用没有 Cookie，但必须携带由主进程创建的运行上下文：

- `ownerUserId`
- Workspace/Session 身份
- IPC 目录
- 当前 `ChannelTurnContext`
- Agent Profile 和能力 Manifest

消息、图片和文件工具必须限制在授权的 Session 或当前 Turn 路由。跨工作区操作必须
经过主进程 owner 检查；不能根据 Agent 文本参数自行扩大范围。

自动化：

- 每次运行都是真实会话里的一轮：绑定已有会话（默认当前会话）、每次新建或持续会话。
- 自动化的模型（每次新建、持续会话的 Agent 自动化）只能在 Web 设置，按创建者当前的权限校验
  （已停用的创建者没有任何权限），与会话选择同一套规则；只写入自动化自己建的会话，不会改动
  用户已有会话的选择；访客看不到它，Agent 工具不能设置或修改它。
- 脚本和前置检查仅允许 admin 的 Host Workspace。
- `adminHostOnlyMode` 仅允许 admin 配置；开启后 active admin 拥有的 Workspace
  强制使用 Host，所有 Container 写入入口都会拒绝。member 始终保留 Container 隔离。
- `deploymentMode`、`workspaceRoot` 仅允许 admin 配置（`/api/config/host-integration`）。
  单人宿主机模式等同管理员纯宿主机生效，并由后端拒绝：注册（403）、建用户、建邀请码、
  重新启用用户或提升为 admin、建访客或重新启用访客、`POST /api/docker/pull`（409
  `SINGLE_USER_HOST`）。读取、停用、删除不受影响；界面隐藏这些入口只是展示层面。

自动化的 Agent 工具（`automation_*`）不接收任何 JID。主进程从 IPC 目录和正在执行的
批次推出调用者（`src/automation-runtime.ts` 的 `deriveAutomationActor`），**admin
不提供全局旁路**：

- 批次是某次自动化运行的输入：只能暂停、完成、删除、通知或静默它自己的自动化。
- 批次完全来自工作区主人（与 `install_skill` 同一条主人轮次规则）：可以创建和修改，
  新建的自动化绑定当前会话和这条输入的来源路由（例如飞书话题）。
- 其他轮次（群成员、混合批次）只能列出。
- 旧的 `schedule_task` 等请求一律返回错误，提示改用自动化工具。

会话查询（`session_list`、`session_get`）是只读的 Agent 工具，不经过 HTTP，权限全部由宿主在 IPC
侧（`src/session-inspect-service.ts`）判定，Runner 的参数裁剪只是少给模型看不该用的参数：

- 调用者只由请求文件所在的 IPC 目录（工作区 folder 加会话 id）确定，请求体里的身份字段一律
  忽略。团队路由会话、团队执行会话和派发 Worker 不注册这两个工具，宿主也拒绝它们的请求
  （`TEAM_LANE_POLICY.withheldTools`）。
- 可见范围永远是调用者所在工作区的主人（`created_by`）自己的工作区，不能查看其他用户的
  工作区。非 Home 工作区只能查看本工作区；Home 工作区可以查看主人的全部工作区，但必须
  写明工作区（`workspace` 参数或 `<工作区>/<会话>` 寻址），裸会话 id 不会跨工作区搜索。
  Host 工作区与 Web 读取（`canViewHostGroup`）一致，只在主人仍是 admin 时可见：主人不是
  admin 时它不出现在列表里、寻址返回 `not_found`，Host 工作区自己的会话也不能使用这两个
  工具。工作区不存在、不属于主人、会话不存在或无权查看，一律返回同一条 `not_found`，
  不泄露存在性。
- 本轮必须是工作区主人亲自发起的（判定与 `install_skill` 相同，用请求里的 `inputTurnId`
  指明这一轮，过期的不借用当前轮次），才能跨工作区、读取消息正文、读取执行轨迹和
  工具入参。群成员轮次、自动化运行、`work_item_input` 回报轮只得到本工作区会话的运行
  状态字段（不含最新消息预览、消息、轨迹、工具入参和进展文本），跨工作区请求返回
  `owner_turn_required`，不做任何查找。
- 已取消的输入（飞书撤回、`/break`，即 `is_from_me=0` 且 `delivery_status='cancelled'`）
  与 Web 时间线一样不出现在最新消息预览和 `session_get` 的消息里；IM `/recall` 的摘要同样
  跳过它们。
- 返回的会话内容经 `untrusted_session_data` 围栏作为不可信数据交给模型，「匹配到多个会话」
  的候选会话名也放在围栏里，不进错误文本。按 Runner 打印出的字节计，`session_get` 的消息
  和轨迹合计最多 32 KiB，从最新的往旧的取、遇到第一条放不下的就停，并用 `truncated` 标明
  省略了多少；`session_list` 的会话条目最多 24 KiB，超出的同样省略并标明。没有新增数据库
  列，也没有界面开关。

## 11. 访客（只读）

访客（`role=guest`）属于一个 owner（`users.guest_owner_id`），只能查看 owner 在
`guest_workspace_grants` 中授权的、owner 自己的工作区。owner 必须 active，并且能持有
访客（`canOwnGuests`）：admin 总是可以，member 只在系统设置 `allowMemberGuests`
开启时可以（默认关闭）。每个 owner 最多 20 个未删除的访客。实现见
`src/guest-access.ts` 与 `src/middleware/guest-guard.ts`。

- `canAccessGroup`、`canModifyGroup`、`canDeleteGroup` 对访客永远为 false，语义
  不变。读取路径单独使用 `canViewGroup` = Access ∨ 有效授权。有效授权要求：授权行
  存在；访客 active；owner active 且能持有访客；工作区 `created_by` 仍是授权 owner。
  IM 行与 `#agent:` 虚拟 JID 先解析到所属 `web:*` 工作区再判断。
- 全局 Guard 挂在 `/api/*` 所有路由之前（`authMiddleware` 再查一次，Cookie 与 Bearer 会话
  相同）：访客请求只放行
  `GUEST_ROUTE_ALLOWLIST` 中的 (方法, 路径)，其余一律 403
  `Guest accounts are read-only`，新路由默认拒绝。每次访客请求都重新读取 owner
  状态，owner 被禁用/删除或 `allowMemberGuests` 关闭（member owner）后立即 403，
  登录也失败；owner 被禁用/删除时同时注销其访客的会话。
- 放行清单：Public 登录相关接口（含 `POST /api/auth/login/2fa`、`POST /api/auth/passkey/login[/options]`、`POST /api/auth/pair-codes/redeem`）、`GET /api/auth/me`、`POST /api/auth/logout`、
  `PUT /api/auth/password`、`GET/DELETE /api/auth/sessions[/:id]`；
  `GET /api/groups`、`GET /api/groups/:jid/{messages,agents,sessions}`、消息附件原图、
  `GET /api/inbox/pending-questions`（只含已授权工作区）、
  `GET /api/groups/:jid/turn-traces/:turnId`、`GET /api/follow-ups`、
  `GET /api/workspaces[/:jid]`；`GET /api/groups/:jid/files` 与
  `files/{download,preview,office-preview,content}/:path`；Workspace Memory 的列表、搜索、条目和版本；
  `GET /api/automations[/:id[/runs]]`。放行的处理器仍按 `canViewGroup` 判断，
  未授权返回 404。
- 有意不放行的读取：`/api/groups/:jid/git/*`（diff 可能包含被隐藏的点文件）、
  `model-selection` 与 `model-options`（owner 的模型连接）、
  `context-usage`（token 用量，只服务于输入框）、`env`、`mcp`、`im-groups`、
  `delete-impact`、工作区的渠道与运行会话挂载、`/api/automations/for-session`、
  `/api/status*`、用量与计费。
- Host：访客对已授权的 Host 工作区（典型是 admin Home）只有读取例外
  （`canViewHostGroup`）；所有执行路径仍要求 admin。Host 工作区的授权只在 owner
  当前仍是 active 的 admin 时有效（条件写在统一的授权 SQL 里，REST、文件和广播共用），
  owner 被降为 member 后立即失效。
- 文件：访客看不到、也无法列出或读取任意层级中以 `.` 开头的条目（`.git`、`.ssh`、
  `.aws`、`.env*`、`.npmrc`、`.claude` 等）、`*.pem`/`*.key`/`*.p12`/`*.pfx`/
  `*.keystore`、`id_rsa*`/`id_dsa*`/`id_ecdsa*`/`id_ed25519*`、`credentials.json`，
  以及 `logs`、`conversations`。名称比较不区分大小写；符号链接按真实路径判断，
  指向文件根之外的一律隐藏；文件根随 `?agentId=` 解析（独立 worktree 会话为其
  worktree）。列表不返回绝对路径。`send_file` 发出的文件路径或文件名命中这些名称时，
  消息历史与 `new_message` 里不带它的文件名、路径和大小；工作区与会话列表的最新消息预览
  一律不写所发文件的名字。owner 不受影响。
- 自动化：访客在服务里是 `viewer` 调用者，只列出已授权工作区的自动化及其运行记录，
  前置检查命令、脚本命令和前置检查输出一律去掉（REST 与 WebSocket 相同）；所有写
  操作（包括标记已读）403。
- Memory：读取用 `canViewGroup`，写入仍是 Modify。
- WebSocket：访客连接只接收。除 `ping`（回 `pong`）和被忽略的 `presence` 外，任何入站消息（`send_message`、
  `terminal_*` 及未来类型）都在分发前以 `ws_error` 拒绝。广播受众
  （`getGroupAllowedUserIds`）包含持有有效授权的访客，包括 Host 工作区事件、流式思考
  与工具调用、重连快照和自动化事件；访客看到的过程信息与 owner 相同。REST 不给访客
  的数据在广播里也不给：`context_usage` 只发 owner，流式 `usage` 事件（token 与
  费用）不发访客，`new_message` 去掉 `token_usage`/`cost_usd`，`agent_status` 去掉
  `worktree`；REST 的消息历史与会话列表同样去掉这些字段。
- 访客没有 Home、Agent Profile、钱包或订阅；计费管理不能给访客分配套餐或调整余额。
  访客不能创建工作区、会话、自动化、Skills、MCP、Plugins、渠道账号或访客，访客没有
  能触发的轮次，因此也不会写 Workspace Memory。
- 管理员用户管理能禁用、删除、重置访客，但不能把访客改成其他角色或反之；邀请码和
  注册不会产生访客。被用户管理禁用的访客（`disable_reason` 不是
  `disabled_by_owner`），owner 只能查看和删除，`PATCH /api/guests/:id` 返回 403。删除工作区会删除其授权；删除访客会删除授权与置顶。

## 12. 修改 ACL 的验证要求

任何 ACL 修改至少补充以下测试维度：

1. owner 成功。
2. 非 owner 被拒绝。
3. admin 是否应该绕过必须显式测试；默认不绕过。
4. Host/Container 分支。
5. 资源不存在与跨用户资源的返回值。
6. 多渠道账号不能串用凭据或绑定。
7. HTTP、WebSocket、IM、MCP 的同一动作保持一致。
8. 失败路径不留下半写绑定、陈旧 Runner 或已推进游标。

相关现有测试集中在：

- `tests/routes-*-acl.test.ts`
- `tests/owner-gate.test.ts`
- `tests/im-owner-gate.test.ts`
- `tests/im-audience-policy.test.ts`
- `tests/channel-binding-rest-contract.test.ts`
- `tests/channel-account-*.test.ts`
- `tests/mcp-runtime-secret-boundary.test.ts`
- `tests/host-execution-policy.test.ts`
