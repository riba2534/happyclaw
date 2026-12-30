# HappyClaw Web API

本文档记录当前公开路由族和主要端点。请求/响应 Schema 以对应的
`src/routes/*.ts`、`src/schemas.ts` 和前端 API 调用为准。

## 约定

- API 默认前缀为 `/api`，WebSocket 为 `/ws`。
- 除明确标记 Public 的接口外，均需要有效的 HappyClaw 会话：Cookie，或原生客户端的
  `Authorization: Bearer`（见「认证」末尾）。
- 资源接口还会执行 owner、角色、Permission、Host 执行权限等检查，见
  [ACL 权限矩阵](ACL-MATRIX.md)。
- 其他用户的资源通常以 `404` 返回，避免泄漏资源是否存在。
- Secret 写入后加密保存；读取 API 只返回脱敏值或“是否已配置”状态。

## 路由模块

| 前缀                               | 实现                             | 用途                          |
| ---------------------------------- | -------------------------------- | ----------------------------- |
| `/api/auth`                        | `src/routes/auth.ts`             | 初始化、登录、账户、设备      |
| `/api/groups`                      | `src/routes/groups.ts`           | 工作区兼容模型、消息和环境    |
| `/api/groups`                      | `src/routes/files.ts`            | 工作区文件                    |
| `/api/groups`                      | `src/routes/agents.ts`           | Runtime Session 与渠道绑定    |
| `/api/inbox`                       | `src/routes/inbox.ts`            | 跨工作区的待处理事项          |
| `/api/groups`                      | `src/routes/turn-traces.ts`      | 回合的思考摘要与执行轨迹      |
| `/api/groups`                      | `src/routes/workspace-config.ts` | 项目 Skills/MCP               |
| `/api/groups`                      | `src/routes/git-review.ts`       | 代码改动与会话 worktree       |
| `/api/workspaces`                  | `src/routes/workspaces.ts`       | Agent-first 工作区投影        |
| `/api/agent-profiles`              | `src/routes/agent-profiles.ts`   | 产品级 Agent                  |
| `/api/channel-accounts`            | `src/routes/channel-accounts.ts` | 多渠道账号                    |
| `/api/config`                      | `src/routes/config.ts`           | Provider、系统与兼容渠道配置  |
| `/api/config`                      | `src/routes/brand-assets.ts`     | 品牌资源上传、删除与公开读取  |
| `/api/automations`                 | `src/routes/automations.ts`      | 自动化和运行记录              |
| `/api`                             | `src/routes/work-items.ts`       | 团队模式与多任务模式：工作项  |
| `/api/tasks`                       | `src/routes/tasks.ts`            | 已废弃，一律 410              |
| `/api/memory`                      | `src/routes/memory.ts`           | Workspace Memory v2           |
| `/api/skills`                      | `src/routes/skills.ts`           | 用户 Skills                   |
| `/api/mcp-servers`                 | `src/routes/mcp-servers.ts`      | 用户/系统 MCP                 |
| `/api/plugins`                     | `src/routes/plugins.ts`          | Plugin Catalog 与用户启用状态 |
| `/api/push`                        | `src/routes/push.ts`             | Web Push 订阅与测试           |
| `/api/usage`                       | `src/routes/usage.ts`            | Token 用量                    |
| `/api/billing`                     | `src/routes/billing.ts`          | 订阅、余额和计费管理          |
| `/api/admin`                       | `src/routes/admin.ts`            | 用户、邀请和审计              |
| `/api/guests`                      | `src/routes/guests.ts`           | 只读访客账号与工作区授权      |
| `/api/bug-report`                  | `src/routes/bug-report.ts`       | 脱敏问题报告                  |
| `/api/browse`                      | `src/routes/browse.ts`           | Host 目录选择                 |
| `/api`                             | `src/routes/monitor.ts`          | 健康、状态和 Docker 构建      |
| `/api/messages`、`/api/follow-ups` | `src/web.ts`                     | 消息发送和 Follow-up          |

## 认证

Public：

- `GET /api/auth/status`：`{ initialized, deploymentMode, deploymentModeSource }`，
  `deploymentModeSource` 为 `settings|env|default`；初始化向导据此预选环境变量给出的方式，
  不改选就不提交
- `POST /api/auth/setup`，仅用户表为空时可用；可带
  `deployment_mode: "multi_user" | "single_user_host"`，在创建管理员的 Home 工作区之前保存。
  只写入这一项，其他系统设置仍按环境变量生效；不带时什么也不存
- `POST /api/auth/login`：开启了二次验证的账号密码正确时不下发会话，返回
  `{ mfa_required: true, challenge }`
- `POST /api/auth/login/2fa`：`{ challenge, code }`，`code` 为验证器的 6 位验证码或一个恢复码；
  成功后下发会话。challenge 只在内存中，绑定用户，5 分钟过期，最多试 5 次，用过即作废；
  失败返回 400（`code: MFA_INVALID`，过期或用尽为 `MFA_EXPIRED`），并与密码失败共用登录限流。
  密码正确时只退还这一次计数、不清除用户名+IP 桶里已有的失败，第二步成功才清除，所以重新输入
  密码不会重置验证码的猜测次数。challenge 绑定发出时的密码与二次验证设置：之后改了密码（本人、
  管理员或 `reset:admin`）、关闭或重置二次验证（即使重新开启）、账号被停用（即使再启用）或删除，
  都返回 `MFA_EXPIRED`。验证器密钥无法解密（加密密钥被替换）时返回 500
  `MFA_SECRET_UNREADABLE`，不计失败、challenge 保留，可改用恢复码
- `POST /api/auth/passkey/login/options`：无用户名登录（可发现凭据）的 WebAuthn 选项。每个客户端
  （IPv4 地址或 IPv6 /64）最多保留 50 个未用的登录 challenge，超出时丢弃它自己最早的那个；
  loopback 与未知地址分不出客户端，共用一个同样上限的名额（反向代理后要设 `TRUST_PROXY`）。
  登录 challenge 与注册 challenge 分开存放，刷登录选项挤不掉进行中的注册
- `POST /api/auth/passkey/login`：`{ response }`（`navigator.credentials.get` 的 JSON），成功即下发
  会话，视同已过二次验证。challenge 过期、用过或不存在返回 400 `PASSKEY_EXPIRED`（重新取选项
  再试）；凭据未登记、属于别的主机、`userHandle` 不是凭据所属用户、签名或用户验证不通过，以及
  停用账号和访客，返回 400 `PASSKEY_INVALID`
- `GET /api/auth/register/status`：单人宿主机模式下恒为关闭
- `POST /api/auth/register`：单人宿主机模式下 403
- `GET /api/auth/avatars/:filename`

登录后：

- `POST /api/auth/logout`
- `GET /api/auth/me`：顶层带 `deploymentMode`（生效值）
- `PUT /api/auth/profile`
- `PUT /api/auth/password`：当前密码错误返回 400 `CURRENT_PASSWORD_INCORRECT`，与登录共用限流
- `GET /api/auth/sessions`
- `DELETE /api/auth/sessions/:id`
- `POST /api/auth/avatar`
- `GET /api/auth/2fa`：`{ enabled, recovery_codes_remaining }`
- `POST /api/auth/2fa/setup`：生成待确认的 TOTP 密钥（RFC 6238，SHA-1、6 位、30 秒），返回
  `{ secret, otpauth_uri, qr_data_url }`；已开启时 409 `MFA_ALREADY_ENABLED`
- `POST /api/auth/2fa/enable`：`{ password, code }`，当前密码和第一个验证码都对才开启，返回
  `{ success, recovery_codes, sessions_revoked }`：10 个恢复码只此一次（库里只存逐条加盐的哈希），
  同时注销该账号除当前会话外的全部会话（写进审计 `mfa_enabled` 的 `details`）
- `POST /api/auth/2fa/disable`：`{ password, code }`，`code` 可以是恢复码；未开启时 409
  `MFA_NOT_ENABLED`
- `POST /api/auth/2fa/recovery-codes`：`{ code }`（只接受验证器验证码），重新生成恢复码

改密码、二次验证和通行密钥的接口重新核对当前密码与验证码时（开启二次验证时的第一个验证码也算），
先占用一次登录限流计数再校验，错误的密码和验证码与登录失败共用同一组桶（用户名小写 + 客户端 IP）；
核对通过只退还这一次计数，不清除已有的失败，只有真正登录成功才清除。超限返回 429（带
`Retry-After` 头）
`{ code: "TOO_MANY_ATTEMPTS", retry_after_seconds }`。错误一律返回 400 而不是 401（Web 客户端
把 401 当作登录失效），并带 `code`：请求体无效 `INVALID_REQUEST`、当前密码错误
`CURRENT_PASSWORD_INCORRECT`、验证码错误 `MFA_INVALID`、需要验证码却没给 `MFA_REQUIRED`、
验证器密钥无法解密 `MFA_SECRET_UNREADABLE`（500）。同一个 30 秒步长的验证码只接受一次。访客没有
二次验证，这些接口不在访客放行清单里。

通行密钥（WebAuthn，`src/passkeys.ts`、`src/routes/passkeys.ts`）：

- `GET /api/auth/passkeys`：`{ passkeys: [{ id, name, rp_id, created_at, last_used_at }], rp_id,
unavailable_reason, two_factor_enabled }`，`unavailable_reason` 说明当前页面地址为什么不能用通行
  密钥，`two_factor_enabled` 为真时添加还要验证码
- `POST /api/auth/passkeys/options`：`{ password, code? }`，先重新验证本人：当前密码，开了二次
  验证时还要验证码（可以是恢复码），失败计入登录限流（见上文的错误码）；通过后返回注册选项
  （要求可发现凭据与用户验证，attestation `none`，算法 EdDSA、ES256、RS256）。每人最多 20 个，
  超出 409 `PASSKEY_LIMIT_REACHED`
- `POST /api/auth/passkeys`：`{ response, name? }`，用上一步的 challenge 验证后保存，写审计
  `passkey_added`；保存前再查一次上限（409 `PASSKEY_LIMIT_REACHED`）
- `PATCH /api/auth/passkeys/:id`：`{ name }`，只能改自己的，否则 404
- `POST /api/auth/passkeys/:id/delete`：`{ password }`，密码错误 400 `CURRENT_PASSWORD_INCORRECT`
  并计入登录限流，写审计 `passkey_removed`

没有配置的公网地址，仪式的 origin 取请求的 `Origin` 头，只在它与 `Host` 同源、是 localhost
（`CORS_ALLOW_LOCALHOST=false` 时除外）或列在 `CORS_ALLOWED_ORIGINS`（`*` 不算）时接受，且必须
是 HTTPS（localhost 可用 HTTP）；否则 400，`code` 为 `PASSKEY_NO_ORIGIN`、`PASSKEY_INSECURE` 或
`PASSKEY_NOT_ALLOWED`。RP ID 是该 origin 的主机名，必须是域名：IP 地址（含 `127.0.0.1` 与 IPv6
地址）返回 400 `PASSKEY_IP_HOST`。RP ID 随凭据保存，登录时只接受同一 RP ID 的凭据。challenge
存在内存里，绑定用途、用户、origin 和 RP ID，5 分钟过期，只能用一次。改密码和管理员重置二次验证
都不删除通行密钥，撤销用 `DELETE /api/admin/users/:id/passkeys`；删除用户时一并删除。访客没有
通行密钥：管理接口返回 403，访客的凭据不能登录。

扫码配对（`src/auth-pair-codes.ts`）让原生客户端不输密码登录：网页端生成二维码，客户端兑换成自己的
会话。

- `POST /api/auth/pair-codes`：`{ password, code?, base_path? }`，与添加通行密钥一样先核对当前密码，
  开了二次验证还要验证码（可以是恢复码），失败计入登录限流（错误码见上文）。返回
  `{ code, pair_url, qr_data_url, expires_at, ttl_seconds }`，`pair_url` 为
  `happyclaw://pair?server=<地址>&code=<配对码>`；写审计 `pair_code_issued`。访客返回 403
- `POST /api/auth/pair-codes/redeem`（Public）：`{ code, device_name? }`，返回
  `{ success, session_token, user }`，不设置 Cookie；写审计 `login_success`
  （`details.method` 为 `qr_pair_code`）

配对码 192 位随机，120 秒过期，只能用一次，每个用户同时只有一个（新的顶掉旧的），内存里只存摘要。
它绑定生成时的密码、二次验证设置和生成它的会话：之后改了密码（本人、管理员或 `reset:admin`）、开启、
关闭或重置二次验证、退出登录（任一设备）、生成它的会话被撤销、账号停用（即使再启用）或删除，都立即
作废。兑换失败不分原因，一律返回 400 `PAIR_CODE_INVALID`，原因只写进审计；浏览器发出的兑换请求
（判断同下文的 `session_token`）也这样拒绝，且不消耗配对码。兑换不限次数：192 位随机码猜不中，而限流
会让别人的坏请求挡住有效的码；只限制审计，不存在的码每小时最多记 20 条（全站合计）。二维码显示在页面
上，能在页面里执行脚本的人（XSS）在有效期内也能读到它。

二维码里的地址取请求的 `Origin` 头，只在它与 `Host` 同源、是 localhost（`CORS_ALLOW_LOCALHOST=false`
时除外）或列在 `CORS_ALLOWED_ORIGINS`（`*` 不算）时接受，否则返回 400 `PAIR_ORIGIN_NOT_ALLOWED`；
`X-Forwarded-Host` 不参与。HTTP 和 IP 地址可以用。站点部署在子路径下时由 `base_path` 补上路径。

`POST /api/auth/login` 的失败次数按三个桶计数，任一超限返回 429（与 `/login/2fa` 及上面的复核
接口同形：`{ error, code: "TOO_MANY_ATTEMPTS", retry_after_seconds }`，带 `Retry-After` 头）：用户名+IP
（`maxLoginAttempts`/`loginLockoutMinutes`）、用户名（4 倍/1 小时）、客户端 IP
（6 倍/同一窗口，IPv6 按 /64 合并；loopback 与未知地址不计）。客户端 IP 取自
`getClientIp`，部署在反向代理后需设置 `TRUST_PROXY=true`。用户名超过 64 字符直接按无效凭据返回 401。

`POST /api/auth/avatar` 接受 jpg、png、gif、webp（≤3MB），以文件头识别真实格式；
服务端按最长边 256px 缩小（不放大）、按 EXIF 校正方向、去除元数据，统一存为 WebP。
动图缩放后不超过 512KB 时保留动画，否则取首帧。无法解码或超过 4000 万像素的内容返回 400。
每次上传生成新文件名，`GET /api/auth/avatars/:filename` 以 `immutable` 缓存返回；
此前上传的头像按原文件提供，所有者下次上传时才会被替换。

会话 Cookie 在 HTTPS 下名为 `__Host-happyclaw_session`，HTTP 下名为
`happyclaw_session`；每次下发会话都会同时让另一个名称过期。`POST /api/auth/logout`
让两个名称都过期，并删除该请求在两个名称下及 `Authorization: Bearer` 中携带、且属于
同一用户的全部会话；其他设备的会话不受影响。以 Bearer 认证的退出不改动 Cookie。

原生客户端（iOS / macOS / Android）在调用 `/api/auth/setup`、`/api/auth/login`、
`/api/auth/login/2fa` 或 `/api/auth/register` 时携带请求头
`X-HappyClaw-Client: ios`（也接受 `native`、`macos`、`android`），响应体将附带
HMAC 签名的 `session_token`（响应带 `Cache-Control: private, no-store`）。浏览器发出的请求
一律不返回它，会话只在 HttpOnly Cookie 里：带 `Sec-Fetch-Site` 或 `Origin` 就视为浏览器，原生
客户端不要带这两个头。`/api/auth/passkey/login` 本身要求 `Origin`，所以从不返回 `session_token`。

后续 HTTP 请求和 `/ws` 握手可使用 `Authorization: Bearer <session_token>` 认证；Bearer 方式只
接受有效签名的 token，不接受未签名的历史 token。请求同时带 Bearer 和 Cookie 时，Bearer 签名有效
就只用 Bearer（会话已结束时返回 401，不改用 Cookie），否则（包括重复的 `Authorization` 头）用 Cookie；HTTP、`/ws` 和访客 Guard
用同一个判断。会话过期、吊销、停用账号、强制改密和登录限流与 Cookie 会话相同。以 Bearer 认证的
改密码（`PUT /api/auth/password`，以及管理员用 `PATCH /api/admin/users/:id` 改自己的密码）在响应体
返回替换后的 `session_token`，旧 token 随即失效，且不设置 Cookie。

## 访客账号

active 的 admin 可以为自己创建只读访客（`role=guest`），并授权其查看自己拥有的部分
`web:*` 工作区（含 Home）；member 只有在系统设置 `allowMemberGuests` 开启时可以
创建。所有路由只作用于调用者自己的访客；其他用户的访客和不属于调用者的工作区 JID
一律按不存在处理。访客自身调用这些路由返回 403。

- `GET /api/guests`：`{ guests, grantable_workspaces, can_create, max_guests }`。
  每个访客含 `id`、`username`、`display_name`、`status`（`active`/`disabled`）、
  `created_at`、`last_login_at` 和已授权的 `workspaces[{ jid, name, is_home }]`；
  `grantable_workspaces` 是调用者自己的工作区；`can_create` 表示调用者现在能否新建。
- `POST /api/guests`：`{ username, password, display_name?, workspace_jids[] }`，
  用户名/密码规则与普通账号相同；成功 201 `{ guest }`，工作区无效 400，
  member 未开放 403，已有 `max_guests`（20）个未删除的访客或用户名已存在 409。
- `PATCH /api/guests/:id`：`display_name`、`status`、`workspace_jids`（整体替换）、
  `password` 任选；授权变更对下一次请求立即生效，状态或密码变更同时注销访客的会话。
  被管理员通过用户管理禁用的访客（列表里 `disabled_by_admin: true`）返回 403，
  owner 只能删除它。
- `DELETE /api/guests/:id`：标记删除并清除授权、置顶和会话。

`allowMemberGuests` 关闭后，member 仍可列出、编辑和删除自己的访客，但这些访客无法
登录、请求或接收广播。

访客能看什么、能调用哪些路由见 [ACL 权限矩阵](ACL-MATRIX.md) 的“访客”一节。
管理员用户管理（`/api/admin/users`）能列出、禁用、删除和重置访客（列表带
`guest_owner_username`，支持 `role=guest` 过滤），但不能创建访客或改变访客角色；
邀请码和注册永远不会产生访客。

## 工作区、消息和运行控制

- `GET|POST /api/groups`；`custom_cwd` 可以与同一用户的其他宿主机工作区相同。`GET` 另带
  `workspace_root`：没有自定义目录的新宿主机工作区建在它下面的同名子目录；只返回给 admin，
  其他角色为 `null`。工作区根目录和备用目录都不可用时也为 `null`，新工作区放在
  `data/groups/{folder}`
- `PATCH|DELETE /api/groups/:jid`
- `PATCH /api/groups/:jid/agent-profile`
- `POST /api/groups/:jid/stop`
- `POST /api/groups/:jid/interrupt`
- `POST /api/groups/:jid/reset-session`，与 `/clear` 同一重置（停止该会话的 Runner、结束它排队的自动化运行、
  排队中的派发回报排到重置之后），只接受普通会话（`kind='conversation'`），其他会话 404
- `GET|PUT /api/groups/:jid/model-selection`，聊天输入框的会话级模型与推理档位选择
- `GET /api/groups/:jid/model-options`，还没有会话时可选的模型（新建会话、自动化表单）
- `GET /api/groups/:jid/context-usage`，会话当前的上下文占用（输入框旁的圆环）
- `POST /api/groups/:jid/clear-history`，重建工作区内容：永久清除聊天、
  Runtime Session、工作区目录（工作区根目录下记录的目录，否则 `data/groups/{folder}`）、
  会话 worktree 目录及 Workspace Memory（含版本历史和 Home Owner Profile）；自动化保留，
  重建期间暂停，排队或运行中的运行记为已终止，绑定已删会话的自动化保持暂停；保留工作区外壳、
  `data/extra/`、自动化运行历史、worktree 分支和宿主机模式的自定义工作目录
- `DELETE /api/groups/:jid` 和 `clear-history` 删除或移走有记录的工作区目录之前先做安全检查
  （目录必须正是记录的根目录下的同名子目录、自身不是链接、不与安装目录重叠、不包含其他工作区
  的目录或自定义目录；根目录被移走后用链接接回原位、真实位置仍带 `.happyclaw-workspace-root`
  标记时按真实位置检查）。不通过时返回 409 `{ error, code: "WORKSPACE_DIR_UNSAFE", reason }`，
  不删除任何文件
- `POST /api/groups/:jid/reset-owner`，admin break-glass
- `GET /api/groups/:jid/messages`，必传 `agentId`，`limit` 默认 50，最大 200。
  - 首次加载或用 `beforeSequence` / `before` 向前翻页时返回 `{ messages, hasMore }`。
  - 用 `afterSequence`（入库序号，优先）或 `after`（时间戳）增量查询时，按对应游标升序
    返回 `{ messages, hasMoreAfter }`。`hasMoreAfter` 为 `true` 表示还有更新的消息，
    建议用本页最大的 `ingest_sequence` 作为下一页的 `afterSequence`。
    增量响应必须省略 `hasMore`，旧版 iOS 据此识别增量接口。
- `GET /api/groups/:jid/turn-traces/:turnId`，已结算回合的思考摘要、执行轨迹与有序步骤
- `DELETE /api/groups/:jid/messages/:messageId`
- `GET /api/groups/:jid/messages/:messageId/attachments/:index/original`
- `GET|PUT /api/groups/:jid/env`
- `GET|PUT /api/groups/:jid/mcp`，仅兼容旧客户端
- `POST /api/messages`
- `GET /api/follow-ups`
- `POST /api/follow-ups/:messageId/action`

当一次运行可用的全部连接都撞了用量上限、且上游给出了重置时刻时，输入不会失败：
该会话（lane）待处理的输入被放回 durable 队列（`delivery_status: 'queued'`，照常可
编辑、排序、取消），在重置时刻后 60 秒加 0–30 秒抖动自动继续。同一会话最多连续等待
3 次、单次不超过 7 天，超出则按原方式失败；新消息、`send_now`（`promote`）立即结束
等待并与排队输入合批，`/break`、取消最后一条排队输入、停止、`/clear`、`/fresh`、删除
工作区或会话取消等待。来源是 IM 的输入在开始等待时收到一条说明（同一输入只发一次）。
自动化的输入与其他输入一样留在队列里等待，运行保持 `queued`。

`model-selection` 以 `agentId`（GET 查询参数、PUT 请求体）指定 Runtime Session，必填，
缺失时 400 `{ "code": "session_required" }`；`context-usage`、`messages`、`reset-session`
同样必须带会话。GET 返回当前选择、默认值的解析来源和全部已保存模型配置（不含凭据）；
`default.source` 按与运行时相同的函数解析，取值 `agent`（智能体自己的绑定）、
`workspace_env`（工作区自带 Provider 环境变量）、`owner_main`（工作区所有者的主智能体）、
`system_main`（系统主 HappyClaw：最早创建的 admin 的主智能体）、`none`；未设置的一步
跳过，已设置但连接已删除或没有凭据时 `default.connectionMissing` 为 true，本轮失败并提示
重新选择（不改用别的连接）；`none` 时同样失败，提示为主 HappyClaw 选择模型。`default.model` 是不选择时实际运行的模型（不带 `[1m]`；
`workspace_env`、`none` 与直通中转为 `null`），`default.effort` 是不选择时运行的推理
等级（该模型不支持档位时为 `null`）。
PUT 的 `modelConfigId` 为 `null` 时恢复默认。会话选择的（配置, 模型）优先于智能体
绑定；切换后该会话的暖 Runner 在当前轮次结束后退出，下一条消息使用新选择。

每个配置都可以在配置内选择具体模型。选项带 `usable`（有凭据才可选）；ChatGPT 订阅以外
的选项带 `models[]`：`id`、`displayName`（上游列表给的名称，没有为 `null`）、
`efforts`（已知支持的档位）、`defaultEffort`
（不选档位时运行的档位：智能体显式档位且该模型支持时用它，否则模型默认档位，没有则
`null`）、`contextWindow`（未知为 `null`）、`effortsSource`（`declared` 连接里声明、
`registry` 能力表、`family` 同系列推断、`none` 未知）、`maxOutputTokens`、`vendor`、
`upstreamMissingSince`（没有为 `null`）。`efforts` 为空且 `effortsSource` 为 `declared`
表示声明不支持档位，不能选；`effortsSource` 为 `none` 表示档位未知，五个档位都可以选，
按所选原样下发（Web 标「未验证」）。全部模型都会列出。直通中转没有默认
模型时 `model` 为空字符串。

ChatGPT 订阅配置（`kind: "codex"`）不带 `models`，而是带 `codex`，并且还能选择推理
档位：`defaultModel`（配置自己的模型）、`defaultEffort`（不选档位时实际使用的档位，
Agent 显式档位优先，其次是配置档位，按模型目录钳制）、`source`（`live` 为该账号自己
的目录，其余为兜底目录）、`needsReauth`，以及
`models[]`（`value`、`label`、`efforts`、`defaultEffort`）。`codex.models` 来自该账号
的实时目录并按套餐过滤，同步读取、后台刷新，不等待网络；`efforts` 按 low 到 ultra
排序，只含当前用户可以选择的档位。

响应顶层另有 `selectedModel` 与 `selectedEffort`（所有类型）：已存的模型若已不在配置
的模型列表（ChatGPT 为账号目录）中，或档位不被所运行的模型（ChatGPT 为目录或当前用户
权限）支持，按未选择返回，与 Runner 启动时的处理一致。

PUT 可以携带 `model`、`effort`，请求整体替换该会话的选择：只写 `modelConfigId`
会清掉之前的模型和档位，换配置也不会继承旧配置的模型。`model` 最长 200 个字符，
必须在所选配置的模型列表内，ChatGPT 订阅则必须在该账号当前目录内；`effort` 必须在
（所选或配置默认的）模型的 `efforts` 内（档位未知的模型接受任何档位，声明不支持档位的
模型不接受），否则 ChatGPT 以外返回 `EFFORT_NOT_SUPPORTED`；
两者都要同时给出 `modelConfigId`。否则返回 400 与 `code`：
`MODEL_NOT_IN_CONNECTION`、`EFFORT_NOT_SUPPORTED`、`MODEL_UNAVAILABLE`、
`EFFORT_UNSUPPORTED`、`EFFORT_RESTRICTED`、`MODEL_CONFIG_REQUIRED`、
`MODEL_CONFIG_NO_CREDENTIALS`（配置缺少凭据）；配置不存在时 404
`MODEL_CONFIG_NOT_FOUND`。推理等级按会话
档位 → 智能体显式档位 → 模型默认档位解析，只取所运行模型支持的档位；档位未知的模型取
第一个合法的档位原样下发，都没有就不传；声明不支持档位的模型不传档位，同时声明不推理
（`thinks: false`）时本轮关闭思考；不传时不写 `CLAUDE_CODE_EFFORT_LEVEL`；没有默认 `max`。会话档位写入
`CLAUDE_CODE_EFFORT_LEVEL`（Claude Code 让它优先于 Runner 为智能体传的 SDK `effort`），
不改动交给 Runner 的智能体配置。ChatGPT 以外只改档位时退出暖 Runner（下一条消息
重启），但保留 SDK 会话。高于 `max` 的档位（目前是
`ultra`）只允许具备 `manage_system_config` 的用户选择，GET 不列出，PUT 返回
`EFFORT_RESTRICTED`，Runner 启动时若选择者已失去该权限则回到默认档；放宽只需改
`CODEX_SESSION_EFFORT_CEILING`。响应附带 `drained`（被退出的暖 Runner 数）与
`liveUpdated`（被就地改档的存活网关授权数）。

`model-options` 不需要会话，返回 `{ default, options }`，与 `model-selection` 响应里
的同名字段相同；访问检查同 `model-selection` 的 GET。

由一个会话派生出的会话从它的选择开始：多任务派发的 Worker 复制派出会话当时的选择，
团队模式的路由会话复制群绑定会话的选择，执行会话复制路由会话的选择。复制的是记录本身
（含选择者），之后各自独立；启动时照常校验，失效则回到默认。`work_delegate` 带 `model`、
`effort` 时 Worker 改用它们：模型只能取派出会话实际生效的连接里的，校验同 PUT，不通过时
不建工作项。只给 `effort` 时 Worker 用派出会话实际运行的模型（手选的或跟随智能体、
主智能体得到的）；只给 `model` 且就是当前模型时按不填处理，沿用派出会话的档位；换了模型
则按智能体显式档位、模型默认的顺序取。会话用工作区自带的 Provider 环境变量时没有可选的
连接，指定别的模型或档位会被拒绝。`work_delegations` 列出每个 Worker 实际运行的模型和档位。

`context-usage` 以 `agentId` 查询参数区分 Runtime Session，访问检查同
`model-selection` 的 GET，返回
`{ usedTokens, contextWindow, percentage, model, updatedAt }`，没运行过、刚清除
（`/clear`、`/fresh`、重置会话）或刚压缩上下文时全部为 `null`。数据在宿主侧从会话
当前 SDK 会话的 transcript 读取：`usedTokens` 是最后一次主线程请求的 input + cache
read + cache creation（不含子代理请求），`model` 是该请求的上游模型，`updatedAt` 是
那次回复写入的时间；`contextWindow` 依次取 Claude Code 本进程上报的窗口（同一模型）、
模型条目的上下文长度（声明、能力表或同系列推断）、官方连接下模型自己的窗口，
其余为 200K；用量超过该窗口时改用模型窗口，仍超过则
`percentage` 记为 100。`percentage` 保留一位小数。
每个回合完成后，以及会话被清除时，工作区的 Web 会话收到 WebSocket 消息
`{ type: 'context_usage', chatJid, agentId?, usedTokens, contextWindow, percentage, model, updatedAt }`。

Runner 启动时，选中的模型取代配置的默认模型成为 `ANTHROPIC_MODEL`。第三方端点的模型
环境由 `buildConnectionModelEnv` 按本轮模型生成：上下文长度大于 200K 时模型名加 `[1m]`
（Claude Code 的开关，请求前剥掉，只把上下文上限抬到 1M），小于 1M 且不等于 200K 时
写 `CLAUDE_CODE_AUTO_COMPACT_WINDOW` 压回实际长度，未知时两者都不写；opus/sonnet/haiku
档与 `CLAUDE_CODE_SUBAGENT_MODEL` 取连接的 `roles`，未设置时跟随本轮模型（智能体设置了
默认子代理模型时以它为准，见 Agent Profile 的 `runtime_policy.subagents`）。官方连接只在
模型条目声明了大于 200K 的上下文时加 `[1m]`（可能按长上下文计费）。已选模型被移出列表
后，按配置默认模型运行并记录告警，不让本轮失败。

换配置或换模型（包括取消选择回到默认模型）会让下一条消息在新的底层会话上开始，并带
上最近的对话记录：每种配置都记录会话运行的模型，一个底层会话只在一个模型上运行；
记录这一信息之前就存在的会话视为运行在配置默认模型上。只改档位或只改上下文长度不会
重置，存活 Runner 的下一个上游请求就使用新档位。
选择的（配置, 模型, 档位）都没变时不退出任何 Runner，按名字选中配置的默认模型也不算
变化；已经在所选配置上运行的暖 Runner 只在不涉及模型时保留，即新旧选择都没有指定
模型，且之前未选择时也没有运行智能体绑定的模型。

`POST /api/messages` 可以携带 Web 附件和 Runtime Session 标识。`/clear` 与
`/fresh` 会进入与 `reset-session` 相同的 owner 级破坏性检查。`/fresh` 会开启
新的 SDK 窗口并写入零摘要交接说明，不删除库中的旧历史，也不关闭 auto-compact。

请求体是 JSON，按 `src/schemas.ts` 的 `MessageCreateSchema` 校验，不通过时返回 400
`{ "error": "Invalid request body", "details": … }`：

| 字段               | 约束                                                                                                                                                   |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `chatJid`          | 工作区 JID，必填                                                                                                                                       |
| `agentId`          | 会话 id（UUID）；缺少时返回 400 `{ "code": "session_required" }`，不入库                                                                               |
| `content`          | 最多 65,536 个字符；带附件时可以为空                                                                                                                   |
| `attachments`      | 最多 10 项，每项 `{ "type": "image", "data": "<base64>", "mimeType": "image/…" }`，`mimeType` 可省略；`data` 不超过 6,990,506 个字符，原图须小于 5 MiB |
| `followUpBehavior` | `queue`（默认）或 `steer`                                                                                                                              |
| `clientMessageId`  | 可选 UUID，见下文的去重                                                                                                                                |

这条 HTTP 路由不受 WebSocket 单帧上限约束，一条消息可以带满 10 张图片，带图片的消息
都应从这里发送：

```bash
curl https://<host>/api/messages \
  -H 'Content-Type: application/json' \
  -b '__Host-happyclaw_session=<会话 Cookie>' \
  --data @message.json
```

```json
{
  "chatJid": "web:<folder>",
  "agentId": "<会话 id>",
  "content": "对比这两张截图",
  "attachments": [
    { "type": "image", "mimeType": "image/png", "data": "<base64>" },
    { "type": "image", "mimeType": "image/jpeg", "data": "<base64>" }
  ],
  "clientMessageId": "<UUID>"
}
```

Web 客户端每次发送带一个 `clientMessageId`（UUID）；超时或网关错误后重发同一内容时
沿用它。服务端按 `(用户, chatJid, clientMessageId)` 去重 24 小时：同一 id 且内容、
附件、目标会话和 `followUpBehavior` 都相同的重复请求返回第一次的结果并带
`deduplicated: true`，不再入库、入队或计费；同一 id 内容不同返回 409。消息落库后
处理失败时返回 500 并带 `stored: true` 与 `messageId`。新消息的 WS 广播带上
`client_message_id`，客户端据此确认送达。不带 id 的请求行为不变。

`GET /api/groups/:jid/messages` 返回的图片附件是降采样缩略图，并带
`hasOriginal` 标记；原图由
`GET /api/groups/:jid/messages/:messageId/attachments/:index/original`
按需返回，`:index` 是附件在存储数组中的下标。存储的附件本身不变，Agent 仍然
接收原分辨率图片。图片文件已丢失时，该附件没有 `data`，带 `"unavailable": true`，原图
路由返回 404。两个路由共用同一套工作区访问与 Host 执行权限检查，Runtime
Session 消息使用 `{workspaceJid}#agent:{sessionId}` 作为 `:jid`。

Agent 用 `send_file` 发的文件是消息上的 `file` 附件，只存引用，不存内容（消息正文为
`[文件: <name>]`）；`POST /api/messages` 不接受这种附件：

```json
{
  "type": "file",
  "path": "output/report.pdf",
  "name": "report.pdf",
  "size": 18423,
  "agentId": "<会话 id>"
}
```

`path` 是相对文件根的路径，`size` 是发送时的字节数；`agentId` 只在文件位于会话的独立
worktree 时出现。内容用下文的文件读取接口取，`agentId` 作为查询参数带上，取到的是文件
当前的内容。文件对访客隐藏时，访客收到的附件是 `{ "type": "file", "hidden": true }`，
正文为 `[文件: 已隐藏]`。

`POST /api/groups` 和 `PATCH /api/groups/:jid` 接受 `interaction_mode`
（`assistant` 或 `proactive`），两者的响应体都会回显当前值。该字段存放在
Workspace↔AgentProfile 绑定行上，因此：仅 `web:` 前缀工作区可修改，否则 403；
工作区没有 AgentProfile 绑定时返回 409 `WORKSPACE_AGENT_PROFILE_MISSING`。
它与 `execution_mode` 共享同一道 quiesce 边界，暖 Runner 只能观察到旧契约或新
契约；停机失败返回 503 并带 `persisted` 标记。

`requireGroupMemoryApproval`（布尔值，默认 `false`）决定群聊中 owner 的记忆写入是否也进入
[待确认列表](#待确认的记忆)。`GET /api/groups` 的 `web:` 工作区和 `GET /api/workspaces/:jid`
返回当前值。仅 owner 能通过 `PATCH /api/groups/:jid` 修改，响应回显保存值。没有绑定行时
读取为 `false`，修改返回 409 `WORKSPACE_AGENT_PROFILE_MISSING`。宿主在每次记忆写入时
读取该设置，切换无需重启 Runner。

`work_mode`（`single` 或 `multi`）是工作区的工作方式，存放在同一条绑定行上。
`GET /api/groups` 的每个 `web:` 工作区和 `GET /api/workspaces/:jid` 都带它（没有绑定行
时为 `single`）；`POST /api/groups` 可在创建时指定，缺省 `single`；`PATCH /api/groups/:jid`
同样接受它，响应回显当前值。权限与 `interaction_mode` 相同（仅 `web:` 前缀工作区、仅
owner，没有绑定行时 409 `WORKSPACE_AGENT_PROFILE_MISSING`）。切换不经过 quiesce，不中断
正在运行的回合，也不重置 SDK 会话：该工作区的每个暖 Runner 在本轮结束后退役，空闲的
立即关闭，下一轮由新的 Runner 按新值决定工具和提示词。`multi` 下，普通会话可以把大任务
派给 Worker 会话（见「团队模式与多任务模式」）。切回 `single` 后不再派新任务，已派出的
任务照常完成并回报，派出它们的会话在还有未结束的任务时保留跟进和停止的工具。

`process_visibility`（`hidden`、`activity` 或 `full`）决定主动模式工作区的 Web
能看到一个回合的多少过程，存放在同一条绑定行上。`GET /api/groups` 的每个 `web:`
工作区都带解析后的有效值（没有绑定行时为 `hidden`）；`POST /api/groups` 可在创建时
指定，缺省 `activity`，此前已存在的工作区保持 `hidden`；`PATCH /api/groups/:jid`
同样接受它，响应回显当前值。权限与 `interaction_mode` 相同（仅 `web:` 前缀工作区、
仅 owner，没有绑定行时 409 `WORKSPACE_AGENT_PROFILE_MISSING`），但它只改变展示：
不经过 quiesce、不重启运行时，正在运行的回合从下一个事件起按新值投影。Assistant
模式的工作区始终展示完整过程，该字段可以设置但没有效果。三个级别对 Web 的投影：

| 级别       | 广播给 Web 的 Runner 事件                                                                                                                               |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hidden`   | 仅运行生命周期 `status`（`requesting`、`idle`、`interrupted`），即转圈，以及进展（见下）                                                                |
| `activity` | 再加工具、子 Agent 任务、todo、hook、权限拒绝、上下文压缩和其余阶段状态，以及不含文本的 `thinking_start`/`thinking_end`；进展以外不含任何模型产出的文字 |
| `full`     | `activity` 加上主 Agent 与子 Agent 的 `thinking_delta`（推理摘要），以及主 Agent 调用工具前写下的过程说明 `commentary`                                  |

`commentary` 由宿主合成，Runner 不会发这个事件：主 Agent 的文字先被扣住，只有紧接着
调用了工具才作为一条完整的 `commentary`（先于该次调用，带该调用的 `queryRunId`）放行；
没有工具跟在后面的文字（回合结尾、未发送的回复）、紧接着 `send_message` 调用的文字
（即回复本身）、子 Agent 的文字都不会放行。宿主逐个调用判断、不向前看：同一条消息里
夹在文字与 `send_message` 之间的其它工具调用，会让这段文字在那个调用处放行。只有从
消息开头读起的文字才会被扣住，所以中途调高级别时，正在写的那句话的后半截不放行。
它只广播给 Web，不进入 IM 渠道，也不写入 `turn_traces`；重连快照不含它。

进展是主动模式 Agent 用 `send_message(delivery_role=progress)` 发给用户的话，按本轮输入
的来源渠道（绑定回合时记录）分流。IM 回合的进展是一条独立消息，与 `final` 一样经 Turn
Outbox 发出并写入消息；IM 回合的回复路由已不可用（输入被撤回、地址缺少渠道账号）时直接
失败，告诉 Agent 没有送达，不改投 Web。来源未知（没有 `inputTurnId` 或回合已解绑）时按
独立消息投递。Web 回合的进展不成为消息，而是一条带 `progress: true` 的 `commentary`，只由
宿主合成（Runner 事件上的 `progress` 标记会被去掉），在每个级别都广播，并作为 `progress`
步骤写入 `turn_traces`，最终回复送达后由 Web 折叠进该回复的处理过程。重连快照
`stream_snapshot.snapshot.progress` 按顺序带上本轮已发的进展（`{ at, text }`），中途加入的
标签页据此在每个级别重建进展步骤。Web 回合发过进展却没有回复就最终结束（被停止、被引导
转向、出错终止，或因缺少 `final` 被拒绝结单且不再重试）时，宿主写一条简短的结束说明
（`interrupt_partial`）作为本轮回复，进展随本轮轨迹挂在它上面。会重试的失败不写说明，
进展留给下一次尝试：重试发出 `final` 就挂在 `final` 上，否则由最终那一条结束说明带上所有
尝试的进展。

任何级别都不会发送 `text_delta`（含子 Agent 文本）、`usage`、`memory_recall`、
`prompt_suggestion`、`raw_sdk_event`、`notification` 和未知事件类型；`tool_result`
只保留 `toolUseId` 与布尔值 `toolIsError`（调用是否失败；工作区记忆写入工具的回执
另外保留结果文本，按 `toolUseId` 对应到该调用的 `tool_use_start` 识别），工具的 `toolInput`、
`toolResultFacts`（见下）、子 Agent 的提示词与 Workflow 的预览文本都会被剥离。过程事件永远不会进入 IM 渠道的流式卡片。`context_audit` 从不发给 Web，但
在所有模式下都会记录到宿主的运行上下文快照。`activity` 及以上还会广播子 Agent 任务的
`agent_status`，使 Task 标签与任务事件一致。

回合结算时，宿主把该回合的思考摘要、思考耗时、执行轨迹和有序步骤写入 `turn_traces`
（Assistant 模式总是写；主动模式在 `hidden` 级只写进展步骤，没有进展就不写，
`activity` 级不保存思考文本，步骤里的思考也不带文本与标题；思考文本最多 64KB，保留
尾部并以 `…` 开头标记被截断，轨迹最多 200 条，步骤最多 100 条）。`GET /api/groups/:jid/messages` 返回的消息带 `has_trace: true`
表示它是所属回合最后一条 agent 消息且该回合有轨迹，WebSocket `new_message` 在写入
轨迹的同时也带这个标记。主动模式的回复在回合中途发出（`sdk_send_message`），那时轨迹
还没有写入，所以回合结算写入轨迹之后，宿主再广播一条
`{ "type": "message_trace", "chatJid", "messageChatJid", "messageId", "turnId", "agentId"? }`，
告诉客户端哪条消息现在带轨迹（即回合最后一条 agent 消息），客户端据此补上
`has_trace`，无需刷新。轨迹超过保留天数被清理后，消息不再带 `has_trace`，下面的路由返回
404；含进展步骤的轨迹只裁剪不删除，消息仍带 `has_trace`，路由在任何级别都只返回进展步骤。`GET /api/groups/:jid/turn-traces/:turnId` 返回：

```json
{
  "turn_id": "…",
  "thinking": "…",
  "thinking_duration_ms": 12400,
  "trace": [
    { "id": "…", "timestamp": 0, "kind": "tool", "title": "工具 Bash" }
  ],
  "steps": [
    {
      "id": "thinking-0",
      "kind": "thinking",
      "at": 1791832926838,
      "endedAt": 1791832927208,
      "status": "done",
      "durationMs": 370,
      "title": "Planning the demo",
      "text": "**Planning the demo**\n\nI will run one shell command first."
    },
    {
      "id": "tool-toolu_bash_1-1",
      "kind": "tool",
      "at": 1791832927520,
      "endedAt": 1791832929663,
      "status": "done",
      "toolUseId": "toolu_bash_1",
      "toolName": "Bash",
      "summary": "command: sleep 2; echo stub-demo-ok",
      "resultPreview": "stub-demo-ok"
    }
  ],
  "steps_dropped": 0,
  "created_at": "2026-01-01T00:00:00.000Z"
}
```

`trace` 的行与 Web 实时累积的一致（标题格式相同；工具进度不逐帧追加，只把输入摘要、
技能名更新到该工具自己的“工具 X”行）。

`steps` 是回合内各步骤按发生顺序排成的时间线，每项是 `shared/stream-steps.ts` 的
`StreamingStep`（`kind` 为 `thinking`、`tool`、`task`、`text`；`at`、`endedAt` 为毫秒
时间戳；结算后没有 `running`）。宿主用与 Web 同一套归并器从回合的流事件重建它，所以
结算后的时间线与流式时一致；`tests/turn-steps-web-parity.test.ts` 把同一串事件喂给
Web store 和宿主记录器并逐项比对。只记录主 Agent 的顶层步骤：子 Agent 自己的工具与
文字属于它的 `task` 步骤，不单独成行。回合最后一个工具之后的文字是回复本身，不是步骤；
`text` 步骤是 Assistant 模式里调用工具前写下的说明。思考文本合计超过 64KB 时从最早的
步骤开始截（保留标题与时间），被截掉的文本换成“（已省略较早的思考）”标记，不会读成
一段没有内容的思考；步骤超过 100 条时丢弃最早的，被丢弃的条数写在`steps_dropped`。
`title`、`summary`、`toolName`、`skillName` 等字符串分别限制在 200、400、120、120 个
字符以内，超出的以 `…` 结尾。一个回合若分成多段（后台任务让回复被扣住，后续各段共用第一段
的 turn id），各段的步骤按先后接在一起；后台子 Agent 在前一段启动、后一段才收到
`task_notification` 时仍是同一个步骤。该字段加入之前结算的回合读作 `steps: []`、
`steps_dropped: 0`（不回填），`steps_json` 损坏同样读作空，不会让请求失败。

主 Agent 顶层工具的 `tool_result` 事件除结果文本外还带两个可选字段：`toolIsError`
是 SDK 的 `is_error`（失败但没有任何输出的调用也会发出该事件），`toolResultFacts`
是从 SDK 结构化的 `tool_use_result` 读出的数字与布尔（Read 的行数与总行数，Edit 与
Write 增删的行数及是否新建，Glob 与 Grep 的文件数与匹配数，失败 Bash 的退出码，
WebFetch 的状态码与字节数，WebSearch 的搜索次数，子 Agent 的工具、token 与耗时合计），
从不含路径、文件内容、命令输出等任何字符串；旧版 Runner 不发这两个字段，字段缺失时
按原有的结果文本判断失败。`toolResultFacts` 记在 `steps` 里对应工具步骤的
`resultFacts` 上，`toolIsError` 决定该步骤的 `status` 是否为 `error`。主动模式工作区
不放行工具结果文本，因此 `toolResultFacts` 在任何级别都被剥离、`resultFacts` 不会出现，
`toolIsError` 照常保留。

访问检查与消息列表相同（Runtime Session 的 `:jid` 为
`{workspaceJid}#agent:{sessionId}`）；主动模式工作区按**当前**可见性过滤：`hidden`
返回 404 且消息不带 `has_trace`，`activity` 返回空的 `thinking`，且 `steps` 里的思考
步骤只留状态与时间（无 `text`、`title`），`full` 返回思考步骤全文。主动模式的 `steps`
在任何级别都不含 `text` 步骤（模型的文字，包括 `commentary`，不写入 `turn_traces`），
也不含发言工具 `mcp__happyclaw__send_message` 的步骤（它调用的就是回复本身），tool 与
task 步骤上没有 `resultPreview` 和 `resultFacts`，`trace` 里“工具结果”“Task 启动”行没有
`detail`（工具输出与子 Agent 的提示词）；这些是读取时按**当前**模式去掉的，所以曾按
Assistant 契约记录的回合（工作区后来改成主动模式，或渠道挂载的
`interaction_mode_override` 为 `assistant`）在主动模式工作区里读取时同样没有它们。
Assistant 模式和 fire-and-forget 的 Spawn Agent 不受该设置影响，发言工具在其中与
其他工具一样是一个工具步骤。消息、聊天或工作区被删除时对应的轨迹一并清除，服务启动时
清理孤儿轨迹。

Home Workspace 固定归属当前用户的内置 HappyClaw。尝试通过
`PATCH /api/groups/:jid/agent-profile` 将 Home 迁移到自定义 Agent 时返回：

```json
{
  "error": "Home Workspace 始终属于内置 HappyClaw，不能迁移到自定义智能体",
  "code": "HOME_WORKSPACE_AGENT_IMMUTABLE"
}
```

HTTP 状态为 409；请求不会停止现有 Runner，也不会修改绑定。

创建 Docker 工作区时，当前有效的管理员可以在 `POST /api/groups` 中提交
`additional_mounts`（最多 8 项）：

```json
{
  "name": "数据分析",
  "execution_mode": "container",
  "additional_mounts": [
    {
      "host_path": "/srv/datasets",
      "container_path": "datasets",
      "readonly": true
    }
  ]
}
```

`host_path` 是 HappyClaw/Docker 守护进程所在服务器上的绝对目录，不是浏览器
所在设备的目录；`container_path` 是 `/workspace/extra/` 下的相对路径。来源目录
必须通过挂载白名单（allowlist，默认 `config/mount-allowlist.json`），目标不能重复、
嵌套、穿越或覆盖运行时保留目录。普通用户、停用管理员和 host 模式请求都会被拒绝。权限、allowlist、
真实路径与目录类型会在每次容器启动前重新校验，因此管理员被降权、目录被删除、
符号链接被替换或策略收紧后，旧配置不会继续生效。管理界面使用
`GET /api/browse/directories?purpose=mount` 浏览服务器目录；未配置有效 allowlist
时该入口 fail-closed。

环境变量 `MOUNT_ALLOWLIST_PATH` 把 allowlist 换到别的位置，例如仓库外的
`/etc/happyclaw/mount-allowlist.json`，本机的授权就不会混进 Git 工作树。改动后重启服务生效。

- 只接受绝对路径。相对路径会在启动时告警并忽略，仍用默认文件：相对哪个目录并不明确，
  猜错就等于换了一份授权。
- 指向的文件不存在或无法解析时，宿主机目录一律不能挂，不会退回默认文件。管理员的
  `custom_cwd` 和 `init_source_path` 则相反：没有可用的 allowlist 就不限制根目录。
- 文件不能放在任何成员可写的授权根里，否则成员可以给自己授权。
- `make backup` 只备份 `data/`，不含默认位置的 `config/mount-allowlist.json`，也不含
  `data/` 以外的自定义位置，需要单独备份；放在 `data/config/` 下则会一起备份。

普通成员的工作区默认不能挂宿主机目录。allowlist 的根目录列出成员的用户 ID
（`allowedUserIds`）后，该成员拥有的容器工作区可以挂这个根：

```json
{
  "allowedRoots": [
    {
      "path": "/srv/nas/members/alice",
      "allowReadWrite": true,
      "allowedUserIds": ["<alice 的用户 ID>"]
    }
  ],
  "blockedPatterns": [],
  "nonMainReadOnly": false
}
```

成员工作区比管理员工作区多这些限制，任何一项不满足，整次启动失败：

- 只能挂根本身，不能挂根下的子目录。成员能在一个容器里把子目录换成符号链接，另一个容器
  启动时 Docker 就会挂到链接指向的任意目录；要分开授权就给每个目录单独写一个根。
- 根必须按真实路径填写：`path` 自身或上级是符号链接时，成员挂不上（管理员不受影响）。
- 根的上级目录对成员不可写，这一条由管理员保证：成员经 SMB、SSH 等途径能改上级目录时，
  可以在校验之后把根换掉。服务只能检查 allowlist 里的部分：根的上级是另一个可读写、且
  列了成员的根时拒绝。
- 挂载路径下还有别的根时，每个都要列出该成员；读写挂载还要求它们都是
  `allowReadWrite: true`。同一目录写了多个条目时同样按最严的算。
- `nonMainReadOnly: true` 时只能只读挂载，成员的 Home 也一样：只有所有者是管理员的
  Home 才算主工作区。
- 不能用存储源。
- `container_path` 只能是单级目录名（`nas`，不能是 `a/nas`）。`/workspace/extra` 对成员可写，
  Docker 会跟随那里的符号链接：成员把 `nas` 换成指向 `/app` 的链接，下次启动文件就会盖在
  镜像自己的文件上。每次启动前该位置已是符号链接时拒绝启动，管理员换一个 `container_path`
  或在服务器的 `data/extra/<folder>/` 下删掉链接后恢复。

成员工作区的挂载由管理员设置，成员自己不能设置。管理员用
`PATCH /api/groups/:jid` 整体替换某个容器工作区的额外挂载，自己的和别人的工作区都可以，
空数组表示清空：

```bash
curl -X PATCH "$BASE/api/groups/web%3A<工作区 id>" \
  -H 'Content-Type: application/json' -b "$ADMIN_COOKIE" \
  -d '{"additional_mounts":[{"host_path":"/srv/nas/members/alice","container_path":"nas","readonly":false}]}'
```

- 字段格式与创建时相同，并且必须是请求里唯一的字段。工作区 JID 是成员自己
  `GET /api/groups` 返回的键，用户 ID 见 `GET /api/admin/users`。
- 按工作区所有者的规则校验，不按发请求的管理员。写入前后各停一次该工作区的全部 Runner，
  排队的消息保留，会话上下文不变。
- 成员提交这个字段返回 403（`HOST_MOUNT_ADMIN_REQUIRED`），别人的工作区返回 404；host
  模式或非 `web:` 工作区返回 400（`HOST_MOUNT_CONTAINER_ONLY`）；校验不通过返回 400
  （`INVALID_ADDITIONAL_MOUNTS`）或 409（`HOST_MOUNT_TARGET_CONFLICT`）；Runner 停不下来
  返回 503，`persisted` 表示是否已写入，可以重试同一请求。

授权在每次容器启动时按当前的 allowlist 和所有者重新校验，之后的启动按新身份判定：

- 停用或删除成员立即生效：先写入并注销会话，再停掉其全部运行中的容器。停不下来返回 503，
  `persisted: true`，账号已经停用或删除，这些工作区在容器停下之前不会再启动；重试同一请求会
  再停一次。重新启用账号时如果还有没停下的容器，先停下它们再启用。停用时正在执行、
  还没回答的输入作废；仍在排队的消息，以及容器名额已满时交回队列的输入不作废，停用期间不执行，
  重新启用后在该会话下次空闲时执行。
- 有效的管理员被降级、停用或删除时顺序相反：先停容器再写入，停不下来时账号可能没有改动，
  看 `persisted`；已写入但没停干净时，重试同一请求或重新启用账号都会再停一次。
- 只改 allowlist 不会停掉运行中的容器，要立即收回，就再用上面的接口清空该工作区的挂载。
- 从 allowlist 删掉一个父根、改为授权它下面的子目录之前，先清空仍挂着父根的工作区，并确认
  接口返回 200（容器已停）。还挂着父根的容器能把子目录换成符号链接，而删掉父根后服务已经
  看不出子目录在它的可写范围内。

位于宿主机 NFS 挂载之下的目录默认仍按普通绑定挂进容器。allowlist 的根目录设置
`nfsDirectMount: true` 后，该根下位于 NFS 上的目录改由 Docker 直接挂同一个导出
子目录（`local` 卷驱动）。宿主机重挂 NFS（NAS 重启、断网恢复）因此不会让运行中的
容器拿到失效的挂载；Docker Desktop 与 OrbStack 的 VM 没有挂载传播，绑定的旧挂载会
一直报 `EBADF`。授权不变：仍按宿主机路径校验 allowlist，开关取匹配到的最具体的根；
根下不在 NFS 上的目录照常绑定。

```json
{
  "allowedRoots": [
    { "path": "/Volumes/nas", "allowReadWrite": true, "nfsDirectMount": true }
  ]
}
```

- 协议跟随宿主机挂载：NFSv4 仍用 v4（含次版本）和宿主机挂载的原路径（包括 v4
  伪根下的路径），NFSv3 仍用 v3，选项为 `proto=tcp,hard`。macOS 的版本取自
  `nfsstat -m`，Linux 取自挂载表。
- 只有 NFSv3 且守护进程用不了 NLM 时才加 `nolock`：Docker Desktop 与 OrbStack 的
  VM 不跑 rpc.statd，v3 加锁会报 `ENOLCK`，加 `nolock` 后锁只在容器内生效；Linux
  上守护进程与宿主机共用内核的 lockd 和 rpc.statd，跟随宿主机挂载是否 `nolock`。
  NFSv4 的锁在协议内完成，不加 `nolock`。
- 无法按宿主机挂载重建时容器启动失败并说明原因，不会悄悄退回绑定：宿主机挂载用了
  Kerberos（`sec=krb5*`）、版本不是 3 或 4.x、读不到挂载表或版本。把该根的
  `nfsDirectMount` 去掉即恢复绑定。
- 挂载由守护进程完成，需要：守护进程能直接连到 NAS（NFS 端口，v3 还需要 rpcbind
  与 mountd）；rootless Docker 不能挂 NFS，不要开启；导出要求特权源端口（Linux
  knfsd 默认的 `secure`、群晖默认设置）时，经用户态 NAT 出网的 Docker Desktop 与
  OrbStack 可能被拒。NAS 看到的 uid 是容器内进程的 uid：Linux 上与服务用户一致，
  Docker Desktop 与 OrbStack 下是容器内 `node` 的 1000，而不是 Mac 用户的 uid，
  NAS 没有 `all_squash` 一类映射时请先确认文件权限。

网络存储也可以作为存储源直接挂载。管理员在 allowlist 的 `storageSources` 中声明
服务器与凭据，工作区只按 `id` 选择来源、来源内的子目录和是否只读：

```json
{
  "storageSources": [
    {
      "id": "nas-nfs",
      "type": "nfs",
      "server": "nas.lan",
      "exportPath": "/volume1/shared",
      "nfsVersion": "3",
      "allowReadWrite": true
    },
    {
      "id": "nas-smb",
      "type": "cifs",
      "server": "nas.lan",
      "share": "team",
      "username": "happyclaw-agent",
      "passwordFile": "config/secrets/nas-smb",
      "smbVersion": "3.0",
      "allowReadWrite": false
    }
  ]
}
```

```json
{
  "additional_mounts": [
    {
      "source": "nas-nfs",
      "sub_path": "projects/alpha",
      "container_path": "alpha",
      "readonly": false
    }
  ]
}
```

- `type` 为 `nfs` 或 `cifs`（SMB）。挂载由 Docker 守护进程的内核完成，容器不需要
  额外权限；子目录不存在时容器启动失败。`sub_path` 和宿主机目录一样不能命中
  `blockedPatterns`（`.ssh`、`credentials` 等）。
- SMB 密码只放在 `passwordFile`（绝对路径或相对项目根，必须是服务用户所有的 600
  普通文件，单行、不含逗号；示例里的密码目录已被 `.gitignore` 忽略），不进
  allowlist、数据库、docker 命令行或日志：
  启动时经 Docker Engine API 的请求体建一个命名卷
  （`happyclaw-storage-<id>-<摘要>-<凭据版本>`，标签 `io.happyclaw.storage-source`），
  容器按名字挂载。凭据版本是用服务端密钥（`WEB_SESSION_SECRET`）对密码做 HMAC 后取
  的 8 位十六进制：改密码后新启动的容器用新卷，仍在运行的容器继续用旧卷，旧卷不会被
  删除。Docker 自己会把卷参数（含密码）存在守护进程的数据目录里，
  `docker volume inspect` 也能看到，所以请给 HappyClaw 用一个只有所需权限的专用
  SMB 账号。只支持本机 unix socket 的 Docker 上下文；每次启动都按当前 Docker 上下文
  建卷，与随后的 `docker run` 落在同一个守护进程。同名卷的参数不对（例如卷缺失时
  `docker run` 自动建出的空本地卷）时，空闲则重建，在用则启动失败，不会把它当成共享
  挂进容器。
- 不再使用的 SMB 卷（改密码、改来源或删除工作区之后）目前不会自动回收，参数里仍有
  旧密码。可以用 `docker volume ls --filter label=io.happyclaw.storage-source`
  列出，确认没有容器在用后 `docker volume rm` 删除。
- NFS 使用 AUTH_SYS 认证，NAS 只按来源 IP 和请求里自报的 uid 判断权限。容器出网与
  守护进程主机共用同一个 IP，容器里的 Agent 可以自己连上导出，绕过 `sub_path` 和
  只读限制。NAS 上只导出工作区可以看到的内容：按子目录单独导出，只读的就只读导出，
  并设置 `all_squash`。宿主机目录的 `nfsDirectMount` 同样如此。
- 没有 Unix 扩展的 SMB 共享没有可映射的属主，挂载按 `file_mode=0777,dir_mode=0777`
  对容器内所有用户开放，实际权限由 SMB 账号在服务器上的权限决定。
- 管理员也可以在 Web「设置 → 存储源」里添加存储源（见
  `/api/config/storage-sources`），新建 Container 工作区时在挂载编辑器里选择。Web 添加的
  存储源存在 `data/config/storage-sources.json`，密码在 `data/config/secrets/`，都在
  `data/` 下，不进 Git 工作树、随 `make backup` 备份；服务从不改写
  allowlist 文件。运行时把两份列表合并：allowlist 文件里的来源排在前面，
  同一个 `id` 以 allowlist 文件为准，Web 那份被忽略并记一条告警；下次经 Web 保存或
  删除任意存储源时，这份旧条目从 `storage-sources.json` 删除，连同它在
  `data/config/secrets/` 下的密码文件（allowlist 文件里的来源正用着这个文件时保留）。
  没有 allowlist 文件时 Web 添加的存储源照样可用，此时不授权任何宿主机目录，
  `nonMainReadOnly` 按 `true`。allowlist 文件无法解析时全部挂载 fail-closed；
  `storage-sources.json` 无法解析时只有其中的来源不能挂载。
- 读写同时受来源的 `allowReadWrite` 与 `nonMainReadOnly` 约束；每次容器启动前都会
  按当前 allowlist 重新校验，来源被删除后旧工作区无法启动；关闭 `allowReadWrite` 后，
  以读写方式挂载它的工作区同样无法启动（不会自动降为只读）。

## 文件

- `GET|POST /api/groups/:jid/files`
- `POST /api/groups/:jid/files/open-directory`
- `GET /api/groups/:jid/files/download/:path`
- `GET /api/groups/:jid/files/preview/:path`
- `GET|HEAD /api/groups/:jid/files/office-preview/:path`
- `GET|PUT /api/groups/:jid/files/content/:path`
- `DELETE /api/groups/:jid/files/:path`
- `POST /api/groups/:jid/directories`

路径必须位于目标工作区允许范围内；系统目录、路径穿越和不安全符号链接会被拒绝。

文件根与该会话运行时的工作目录一致：宿主机模式的自定义目录、否则
`data/groups/{folder}`。以上接口都接受查询参数 `agentId`（Runtime Session ID）；缺省时以
工作区目录为根，会话有独立 worktree 时以 worktree 为根。`agentId` 不属于该工作区时
返回 404。

读取接口（列表、`download`、`preview`、`office-preview`、`content`）对 owner 和持有有效
授权的访客开放，访客看不到隐藏路径（返回 404），见 `docs/ACL-MATRIX.md`；写入接口只对
owner 开放。`:path` 是工作区相对路径的 base64url。`content` 只读文本类扩展名（其他 400），
超过 10 MB 返回 413 `FILE_TOO_LARGE`。`preview` 带 `ETag` 与
`Last-Modified`，`Cache-Control: private, no-cache`，`If-None-Match` 命中时回 304。

`office-preview` 把 doc/docx/xls/xlsx/ppt/pptx/odt/ods/odp 转成 PDF 返回
（`Content-Type: application/pdf`，`Content-Security-Policy: default-src 'none'; sandbox`）。
转换结果按源文件内容的 sha256 缓存在 `data/cache/office-preview/`；`ETag` 是这个哈希
（强 ETag），`Cache-Control: private, no-cache`，`If-None-Match` 命中时直接回 304，不做
转换。`HEAD` 同样执行转换并返回状态与头，不带正文，前端用它预检后再让 iframe 加载同一
地址。没有配置转换器时直接回 501，不打开文件（缓存里已有的 PDF 也不再提供）。文件在
校验后立即打开（末级不跟随符号链接、不阻塞），之后的哈希与转换只读这个描述符，同一份
内容的请求各自拿到由自己的字节转换出的 PDF。同时最多 2 个转换、8 个排队。转换器与上限由
`OFFICE_PREVIEW_*` 环境变量配置，见 `DEPLOYMENT.md`。错误返回 `{"error", "code"}`：

| 状态 | `code`             | 含义                                                                                                                               |
| ---- | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| 400  | `UNSUPPORTED_TYPE` | 不是上面列出的扩展名（目录也是 400，但没有 `code`）                                                                                |
| 403  | 无                 | 宿主机工作区，调用者既不是 admin 也没有访客授权                                                                                    |
| 404  | 无                 | 文件不存在、对访客隐藏、工作区不可见或 `agentId` 不属于它；末级是符号链接、不是普通文件（如 FIFO），或打开时已不是校验过的那个文件 |
| 413  | `FILE_TOO_LARGE`   | 源文件超过 `OFFICE_PREVIEW_MAX_MB`，或转换结果超过它的 4 倍                                                                        |
| 501  | `NOT_CONFIGURED`   | 没有配置转换器，或 Stirling 的密钥文件读不到                                                                                       |
| 502  | `CONVERT_FAILED`   | 转换器出错、不可用或没有返回 PDF                                                                                                   |
| 503  | `BUSY`             | 转换名额与排队都已满，稍后重试                                                                                                     |
| 504  | `TIMEOUT`          | 超过 `OFFICE_PREVIEW_TIMEOUT_MS`                                                                                                   |

## 代码改动与会话 worktree

- `GET /api/groups/:jid/git/status?agentId=&scope=working|branch`
- `GET /api/groups/:jid/git/diff?agentId=&path=&orig_path=&scope=working|branch`
- `GET /api/groups/:jid/git/worktree-support`

访问检查与文件接口相同：看不到的工作区返回 404，宿主机工作区需要宿主机执行权限
（403）。git 只对宿主机模式的工作区执行，命令使用参数数组、有超时与输出上限。宿主机上的
只读 git 调用（这里的 status、diff，删除 worktree 前的改动检查，`/fresh` 的工作区快照）
一律关闭 fsmonitor、hooks、textconv、外部 diff 和仓库配置的 filter（clean、smudge、
process），也不取可选锁：Docker 工作区的 `.git/config` 由容器内的 Agent 控制，读取时不
执行其中配置的任何命令。只有用户发起的 `worktree add` 保持 git 默认行为（运行仓库自己的
hook）。HappyClaw 本身不访问网络，但 LFS 或 partial clone 仓库在 `worktree add` 和 diff
时可能按需访问远端。

`git/status` 读取会话的 worktree，或工作目录所在的仓库（`data/groups/{folder}` 只认它
自己的仓库），返回 200：

```json
{
  "state": "ok",
  "root": "/srv/repo",
  "worktree": null,
  "branch": "main",
  "head": "3f2c…",
  "upstream": "origin/main",
  "ahead": 1,
  "behind": 0,
  "files": [
    {
      "path": "src/app.ts",
      "status": "modified",
      "index_status": ".",
      "worktree_status": "M",
      "additions": 12,
      "deletions": 3,
      "binary": false
    },
    {
      "path": "new.txt",
      "orig_path": "old.txt",
      "status": "renamed",
      "index_status": "R",
      "worktree_status": ".",
      "additions": 0,
      "deletions": 0,
      "binary": false
    }
  ],
  "total_files": 2,
  "truncated": false
}
```

`status` 取值 `modified`、`added`、`deleted`、`renamed`、`copied`、`type_changed`、
`untracked`、`conflicted`；`scope` 默认为 `working`（相对 HEAD 的暂存与未暂存合计），
会话拥有独立 worktree 时支持 `scope=branch`（相对审阅基底展示已提交与未提交改动，
并额外返回该基底 `baseCommit` 与领先它的提交数 `baseAhead`）。审阅基底是 worktree 的 `base_commit`
与 HEAD 和默认分支（本地及 `origin`，当前所在分支除外）各 tip 的 merge-base 中最新的一个，
会话分支合入或变基到更新的默认分支后，上游提交不算作会话的改动。未跟踪文件按
行数计入新增，二进制或过大时为 `null`。最多返回 1000 个文件，原始输出上限 2 MB，超出时
`truncated: true`。无法读取时同样返回 200：`{"state": "unavailable", "reason":
"container_mode" | "worktree_broken", "message": "…"}`、`{"state": "not_git_repo",
"message": "工作目录不是 git 仓库"}` 或 `{"state": "error", "error": "…"}`，都带
`worktree`。

`git/diff` 返回单个文件相对 HEAD（或 `scope=branch` 下相对审阅基底）的 unified diff，未跟踪文件与 `/dev/null` 比较：
`{"state": "ok", "path": "src/app.ts", "diff": "diff --git …", "binary": false,
"truncated": false, "untracked": false}`。输出上限 512 KB（`truncated: true`）；二进制
文件 `binary: true`。`path`、`orig_path`（重命名的原路径）必须是仓库内的相对路径：
绝对路径、`..`、NUL 和经符号链接逃出仓库的路径返回 400。

`git/worktree-support` 返回 `{"available": true}`，或
`{"available": false, "reason": "container_mode" | "directory_missing" |
"not_git_repo" | "repo_has_no_commits", "message": "…"}`。

## Runtime Session 与渠道绑定

推荐使用 `/sessions` 语义：

- `GET|POST /api/groups/:jid/sessions`
- `PATCH|DELETE /api/groups/:jid/sessions/:sessionId`
- `PUT /api/groups/:jid/sessions/:sessionId/im-binding`
- `DELETE /api/groups/:jid/sessions/:sessionId/im-binding/:imJid`

`/agents` 是同一模型的历史兼容别名：

- `GET|POST /api/groups/:jid/agents`
- `PATCH|DELETE /api/groups/:jid/agents/:agentId`
- `GET /api/groups/:jid/agents/:agentId/background-tasks` 返回 `{tasks}`，仅限 Web 工作区主人，Host 另需 admin。访客返回 403，其余无权或会话不匹配返回 404。每会话在内存中保留最近 30 项，运行中的优先，按任务的 `id` 查询输出。`background_tasks_updated` 只发给主人；进度合并推送。任务从 SDK 后台列表消失时暂记 `stopped`（可能只是暂停），不会据此结算回合或写入完成断点。重启服务、删除会话或清空上下文后不再保留。
- `GET /api/groups/:jid/agents/:agentId/background-tasks/:taskId/output` 权限同上。子代理返回活动轨迹和最终结果。Host 优先读取同一 SDK 会话的 Bash 任务文件末尾 64 KiB；Bash 和 Monitor 可经会话 IPC 调用 `get_task_output` 获取末尾 8 KiB。Container 不读宿主文件。`text` 是纯文本，二进制内容返回空文本及 `binary`。等待中、文件缺失或不支持时返回 200 和 `waiting`、`missing` 或 `unavailable`，IPC 失败附 `unavailableReason`（例如 `not_found`、`unsupported`）。任务不存在或无可用输出来源时返回 404。主动模式不返回原始输出，`hidden` 下列表为空、输出返回 404。
- `PUT /api/groups/:jid/agents/:agentId/im-binding`
- `DELETE /api/groups/:jid/agents/:agentId/im-binding/:imJid`

原生话题群绑定到工作区：

- `POST /api/groups/:jid/im-groups/sync`
- `GET /api/groups/:jid/im-groups`
- `PUT /api/groups/:jid/im-binding`
- `DELETE /api/groups/:jid/im-binding/:imJid`

工作区没有主会话：列表只返回真实会话，每行带当前用户的置顶时间 `pinned_at`（未置顶为
`null`），按「置顶的在前，再按最近活跃」排序（`shared/session-order.ts`）。

- `GET /api/groups/:jid/sessions` 与 `GET /api/groups/:jid/agents` 接受可选的分页参数
  `limit`、`offset` 与 `cursor`。都不传时与旧调用一样返回全部会话（Web 客户端就这样调用）；
  只传 `offset` 时返回从它开始的全部剩余项。`limit` 取 1–200 的整数，超出范围按边界
  夹紧，不是整数时按 `50`；`offset` 是非负整数，负数或不是整数时按 `0`。响应在原有的
  `sessions` / `agents` 数组之外多出 `total`（总条数）、`offset`、`limit`（没传时为
  `null`）与 `hasMore`（`offset + 本页条数 < total`）；带 `limit` 或 `cursor` 时再多一个
  `nextCursor`（最后一页为 `null`）。`/agents` 的分页包含排在会话之后的
  `/sw` 任务行。服务端先排序再切片，最新消息摘要、绑定渠道与 worktree 状态只为当前页
  查询，自动化名称只在当前页有自动化会话时才查。
- 分页按偏移量切片，而排序随活跃时间变化，两次翻页之间列表变了就可能错位：有会话变得
  活跃、被置顶或新建（包括新的 `/sw` 任务）时，后面的行下移，下一页会重复上一页末尾的行，
  移到前面的会话落在已经取过的页里，不会再出现；有会话被删除或取消置顶时，后面的行上移，
  下一页会跳过一行。客户端应按 `id` 去重合并，收到会话变化（例如 WebSocket 的
  `new_message`、`agent_status`）后从第一页重新翻；需要一次拿到完整列表时不传分页参数。
- `cursor` 传上一页的 `nextCursor`，优先于 `offset`：它记的是上一页最后一行在排序里的位置，
  本页从排在它后面的第一行开始，因此前面的行增减、移动，或那一行自己被删除，都不会让剩下的
  行重复或被跳过（响应里的 `offset` 是本页实际的起点）。还没取到的会话若在翻页期间变得活跃，
  会移到前面已经取过的部分，仍要靠会话变化事件补上。`cursor` 是不透明字符串，不是服务端
  发出的返回 400 `{ "error": "Invalid cursor" }`。
- `view=list` 省略每行的 `prompt` 与 `result_summary`，其余字段不变。
- 两个会话列表中，`source_kind='work_item'` 的会话按当前页批量补充 `work_item_origin`：
  `team` 表示团队工作项，`delegated` 表示派出的后台任务，已结束的也保留来源。只有能查看该工作项的
  工作区主人能看到这个字段，访客只看到会话的 `source_kind`。

- `PATCH /api/groups/:jid/sessions/:sessionId` 接受 `{ "pinned": true | false }`，返回
  `{ "success": true, "pinned_at": … }`；置顶按用户记录，访客不能置顶。
- `DELETE` 可删除任何会话，包括原生话题会话。会话绑定了私聊/普通群、原生话题或自动化时
  先返回 409 `{ "code": "session_has_bindings", "linked_im_groups": [{jid, name}],
"thread_bindings": [{jid, name, context_id}], "automations": [{id, name}] }`（三个数组
  总是存在）；带 `confirm_bindings=true` 重发才删除。可选 `rebind_to=<同工作区另一会话 id>`
  在同一事务里先把私聊/普通群绑定改到该会话；非法时 400 `invalid_rebind_target`。原生话题
  绑定随会话删除，该话题下一条消息新建会话；绑定该会话的自动化暂停。有 worktree 时另走
  worktree 的 409 确认。
- `GET /api/groups/:jid/agents` 的 spawn 行带 `spawned_from_jid`（发起它的会话地址）。

首屏打包：`GET /api/groups?include_sessions=1` 在原有响应之外多返回
`sessions_by_group[jid]`（按上面的共享排序，每行 `id`、`name`、`status`、`kind`、`created_at`、
`last_active_at`、`pinned_at`、`source_kind`、`latest_message`）。再带 `sessions_limit=<n>`
（取值规则同 `limit`）时每个工作区只带前 n 个会话，并返回
`sessions_page_by_group[jid] = { total, limit, hasMore, nextCursor }`，后续页把 `nextCursor` 交给
`GET /api/groups/:jid/sessions?cursor=`。不带 `include_sessions` 时响应不变。

约束：

- `POST /api/groups/:jid/sessions`（及 `/agents`）只接受工作区 `web:*` JID；IM 聊天
  JID 返回 400，IM 聊天应绑定到 Session 而不是在其下创建 Session。
- 请求体可带 `modelConfigId`、`model`、`effort`，新会话从这个模型选择开始，规则与
  `PUT model-selection` 相同（请求者是选择者，Host 工作区要求 Host 权限）。不合法时
  返回 400 与 `code`（同 `model-selection`，配置不存在也是 400 `MODEL_CONFIG_NOT_FOUND`；
  字段类型不对为 `INVALID_MODEL_CHOICE`），不创建会话，也不建 worktree；不带时跟随默认。
- 请求体可带 `worktree: true`：宿主机模式、工作目录是有提交的 git 仓库时，宿主在
  `data/worktrees/{folder}/{sessionId}` 以当前 HEAD 新建分支 `happyclaw/<短 ID>` 的
  worktree，该会话此后每次运行都以它为工作目录（工作区在仓库子目录时进入同一子目录）。
  不满足条件返回 400 `{"code": "WORKTREE_UNAVAILABLE", "reason": …}`，不创建会话；
  git 失败返回 500 `WORKTREE_CREATE_FAILED`。响应与 `GET` 列表的会话带
  `worktree: {"branch", "base_commit", "status": "active" | "broken", "broken_reason"}`
  或 `null`。worktree 丢失或损坏时该会话运行失败并说明原因，不会回退到主仓库。
  仓库根目录的 `.worktreeinclude` 列出要复制进新 worktree 的被忽略文件（如 `.env`）：只复制
  既匹配它、又被仓库的忽略规则（`.gitignore`、`info/exclude`、`core.excludesFile`）忽略的
  未跟踪文件。该文件超过 64 KB 或匹配列表超过 256 KB（此时一个都不复制）、超过 100 个文件
  或超过单文件 10 MB / 合计 50 MB 时少复制的部分会记 warn 日志，创建响应的
  `worktree.include_incomplete` 为
  `{"reason": "include_file_too_large" | "list_truncated" | "file_limit" | "size_limit", "copied_files", "skipped_files"}`
  （`skipped_files` 是最多 5 个未复制的路径，前两种原因下为空），完整复制时为 `null`（`GET`
  列表不带该字段）。Web 在新建会话后据此弹出不阻塞的提示。
- 删除带 worktree 的会话会移除 worktree 目录、保留分支。可能丢失内容时返回 409
  `{"code": "WORKTREE_DIRTY", "error", "dirty_worktrees": [{"session_id", "branch", "changed_files", "unreadable", "submodules", "embedded_repos", "detached_commits", "operation_in_progress", "hidden_changes"}]}`，
  `error` 逐条写明原因：
  - `changed_files`：未提交改动（含未跟踪文件）；嵌入的仓库或子模块指向的提交有变化也计入。
  - `unreadable`：目录还在但状态读不出（`.git` 丢失、找不到管理目录、git 失败，或嵌套仓库
    扫描超过 50 万个条目 / 10 秒），按有改动处理。
  - `submodules`：初始化过子模块（本地提交存放在 worktree 的管理目录，会随之删除）。
  - `embedded_repos`：worktree 内任意位置（包括被 `.gitignore`、`info/exclude` 或全局
    excludesFile 忽略的目录）有另一个仓库的 `.git`：目录、符号链接，或指向本 worktree
    管理目录 `modules/` 以外的 `.git` 文件；其中的提交和改动只存在 worktree 里。
  - `detached_commits`：HEAD 不在分支上，且 HEAD 提交不能从任何分支或标签到达（在
    detached HEAD 上提交、rebase 停在 edit 等），删除后这些提交不可达。
  - `operation_in_progress`：`"rebase"` | `"merge"` | `"cherry-pick"` | `"revert"` |
    `"bisect"` 进行中时为对应值，否则为 `null`。
  - `hidden_changes`：有 assume-unchanged 的文件，或磁盘上存在的 skip-worktree 文件，
    它们的改动不会出现在状态里（稀疏检出中不在磁盘上的文件不算）。

  检查只读索引、管理目录和文件系统（遍历不跟随符号链接），不会在嵌入的仓库中启动 git；
  其他被 `.gitignore` 忽略的文件不计入改动。带 `?force_worktree=true` 确认后才移除。git
  无法移除 worktree 时只删除它自己的管理目录（`gitdir` 指向该 worktree），不会清理同一
  仓库的其他 worktree。worktree 被标为 `broken` 后，目录恢复时（下次运行或列出会话时重新
  检查）回到 `active`。删除工作区和 `clear-history` 同理（409 相同），确认参数为
  `?force_worktrees=true&confirmed_worktrees=<session_id>,…`，列出调用方在 409 里看到并确认
  的会话；停止 runner 之后会再检查一次，出现列表之外的可能丢失内容的 worktree 时再次返回
  409（列出全部这类 worktree），只带 `force_worktrees=true` 不确认任何 worktree。工作区有
  worktree 会话时 `PATCH` 不能切换到 Docker 执行（409 `WORKTREE_SESSIONS_EXIST`）。最后一个
  worktree 移除后，空的 `data/worktrees/{folder}` 一并删除；启动时删除没有任何 worktree
  记录的空目录，有内容的目录不动。

- 工作区绑定只接受原生话题群（飞书话题群或 Telegram Forum）。
- Runtime Session 绑定接受私聊和普通群，必须指定具体会话；`sessionId=main` 不再有特殊含义（404）。
- 话题群使用 `thread_map`，每个原生话题映射独立 Session；普通群的 @ 策略不改变绑定层级。
- `DELETE` 绑定会真正解除路由，不恢复默认工作区或自动创建会话。
- 每条输入的回复回到实际来源渠道；Web 输入不会自动镜像到已绑定 IM。
- 绑定管理 `PUT /api/config/user-im/bindings/:imJid` 用 `target_session_id` 选择会话；
  仅指定 `target_main_jid` 表示话题群的 Workspace 绑定（只接受原生话题群）。
- 请求必须携带或解析出正确的 `channel_account_id`，不能跨机器人账号绑定。

## 跨工作区收件箱

- `GET /api/inbox/pending-questions`：当前用户能看到的全部会话里还没回答的
  AskUserQuestion，按提问时间从新到旧：

```json
{
  "questions": [
    {
      "chatJid": "web:ws#agent:s1",
      "workspaceJid": "web:ws",
      "sessionId": "s1",
      "turnId": "turn-1",
      "toolUseId": "toolu_…",
      "questions": [
        {
          "question": "选哪个？",
          "multiSelect": false,
          "options": [{ "label": "A", "description": "说明或 null" }]
        }
      ],
      "askedAt": "2026-12-12T08:00:00.000Z"
    }
  ]
}
```

AskUserQuestion 没有单独的作答通道，人发来的下一条消息就是回答，所以每个会话最多列一个问题：最近
一个提问的回合里最后一次提问，且满足下面全部条件。

- 提问之后没有人发过消息。还在队列里等待的消息也算已回答；被撤回或从队列里取消的不算，问题
  重新列出。宿主写进会话的输入不是回答：派出任务的回报（`work_item_input`）、自动化的提示词
  （`automation_prompt`）和 `/sw` 的回显（`user_command`）。
- 提问之后会话没有重置过（`/clear`、`/fresh`、自动重置）。
- 提问的那一轮没有在答复完成前被停止。
- 工作区当前允许在过程里看到提问（与 `turn-traces` 相同）：主动模式的工作区不发送提问的内容，
  不列出。

问题在提问的那一轮结束、回复入库之后才会列出；每个会话只往回找最近 20 个 Agent 回合、200 条消息。`toolUseId` 缺失时为
`null`，`askedAt` 是提问的时间。访客只看到已授权的工作区，Host 工作区的规则同 `turn-traces`。

## Agent Profiles

- `GET|POST /api/agent-profiles`
- `POST /api/agent-profiles/generate`
- `PATCH|DELETE /api/agent-profiles/:id`
- `POST|DELETE /api/agent-profiles/:id/avatar`
- `POST /api/agent-profiles/:id/refine-prompt`
- `GET /api/agent-profiles/:id/workspaces`
- `POST /api/agent-profiles/:id/effective-capabilities`
- `POST /api/agent-profiles/:id/duplicate`
- `POST /api/agent-profiles/:id/migrate-and-delete`
- `GET /api/agent-profiles/:id/export`
- `POST /api/agent-profiles/import`

`effective-capabilities` 返回 PromptPlan、Skill/MCP Manifest、上下文预算和最近一次
脱敏运行快照，用于对比“配置预期”与“SDK 实际加载”；`model_resolution`
（`source`、`model_config_id`、`model_config_name`、`model`、`effort`、`connection_missing`）
说明运行实际用的连接与模型。请求体可带未保存的 `model_config_id`、`model`，与未保存
的 `runtime_policy` 一样按它们计算；绑定的连接已删除时 `connection_missing` 为 true。
`source` 按固定顺序取 `session`（会话手选；智能体预览不针对具体会话，不取这一步）、`agent`（智能体绑定）、`workspace_env`、`owner_main`（所有者的主智能体）、
`system_main`（系统主 HappyClaw）或 `none`。`GET /api/agent-profiles` 另返回
`model_configs[]`（每个连接 `{ id, name, type, model, usable, models }`，`models` 形状同
`model-selection`）和 `inherited_model`（`owner_main`、`system_main` 各为
`{ model_config_id, model, effort }` 或 `null`；`system_main_profile_id` 只在调用者拥有
系统主 HappyClaw 时给出，否则为 `null`），供表单显示「跟随主智能体」。保存绑定或档位时
档位必须是所绑定模型支持的。

`GET /:id/workspaces` 的每个工作区带 `active_conversations`：该工作区运行时中正在
执行或有排队输入的个数，即一次会重启 Runner 的保存会中断的对话数；只在等待输入的
暖 Runner 不计入。

名称在同一用户的 active 智能体（含内置 HappyClaw）之间唯一，按 NFKC 折叠后不区分
大小写比较；创建、导入和改名冲突返回 409 与 `code: AGENT_NAME_TAKEN`，已有的重名
不受影响。四段 Prompt 每段最多 20000 个字符；超限返回 400 与
`code: PROMPT_TOO_LONG`、`field`（如 `soul_prompt`）和 `max`，名称不合法（含零宽
空格、软连字符等不可见字符）返回 `code: INVALID_NAME`；比较名称时也会去掉这类字符。
唯一性在数据库层的创建与改名里检查，Agent Builder 准备和发布草稿同样受约束。

`runtime_policy.mcp.ids` 的引用可带 `system:`/`user:` 前缀，前缀不计入 id 的 128 字符
上限。`mcp.optional_ids`（可选）标出 `ids` 里可以缺少的服务器，不在 `ids` 里的标记会被
丢弃，没有标记时响应不带这个字段。`custom` 模式下，必选服务器被停用或删除时运行以
`agent_profile_unavailable` 失败；可选的会被跳过并记告警（也写进 `effective-capabilities` 的
`run_context.warnings`），保存和导入时不算无效引用。停用或删除服务器时，只要还有智能体把它
作为必选引用就返回 409，全部是可选引用时允许。这里只看是否配置并启用，不探测能否连上。
PATCH 省略 `optional_ids` 时保留仍在 `ids` 里的标记，传 `[]` 清除；只改标记会停相关 Runner，
但保留 SDK 会话。

每个 profile 的 `runtime_policy.skills.host` 都是显式值（schema v84 起），宿主机
Skills 不再随有效上下文来源隐式继承。

`runtime_policy.subagents`（可选，整体保存，`null` 清除）是智能体的子代理设置：
`model`（默认子代理模型）、`max_concurrent`（1–20，写成
`CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS`，未设置时不写，沿用 Claude Code 自己的上限；达到
上限后 Claude Code 拒绝再派出子代理）、`definitions`（最多 20 个自定义子代理，每个有
`name`、`description`、`prompt`、`tools`（`null` 为全部）、`model`、`effort`，经 SDK
`options.agents` 注入）。名称为 2–48 位小写字母、数字或连字符，不能与内置子代理重名。
`tools` 的每一项是一条工具规则：工具名，可带括号里的参数（如 `Bash(git log:*)`），不能含
逗号或换行，否则 400；`CronCreate` 等 Runner 默认禁用的会话级工具运行时不提供。去掉这些
工具后一个不剩（含 `tools: []`）的子代理在创建、导入、复制，以及 PATCH 改动
`runtime_policy.subagents` 时返回 400 与 `code: SUBAGENT_NO_AVAILABLE_TOOLS`、`subagents`
（这些子代理的名称）；此前已保存的这类子代理运行时不注入并记告警。子代理与
主 Agent 在同一个 Claude Code 进程里运行，只能用智能体所绑连接里的模型：创建时，以及
PATCH 改动 `runtime_policy.subagents` 或 `model_config_id` 时逐一校验（原样带回已保存的值
不算改动），不在其中、智能体没有绑定连接，或连接是 ChatGPT 订阅时返回 400 与
`code: SUBAGENT_MODEL_NOT_IN_CONNECTION`；连接后来移除了某个模型时，只改名称、提示词、
推理等级、Skills、MCP 等其他字段不受影响。`duplicate` 清掉连接已不
提供的模型名；导出带 `definitions`（不含 `model`）与 `max_concurrent`，不带模型名，导入时
清掉文件里的模型名。运行时，会话手选了别的连接或该模型已被移出列表（记告警），这些模型名
不生效：默认子代理模型回到连接的 `roles.subagent`（官方连接不写，由 Claude Code 决定），
定义改为继承。推理等级与主模型规则相同：声明不支持的不传，未知的原样传。自定义子代理和
默认子代理模型声明的最大输出参与 `CLAUDE_CODE_MAX_OUTPUT_TOKENS` 的派生。团队路由会话
不注入自定义子代理。CLI 里定义的 `model` 优先于 `CLAUDE_CODE_SUBAGENT_MODEL`。改动随
`runtime_policy` 一起停相关 Runner；只有自定义子代理的改动开新 SDK 会话，只改上限或默认
子代理模型保留会话。`effective-capabilities` 的 `preview.subagents` 给出一次未手选模型的
运行实际得到的上限、默认子代理模型及其来源（`agent`、`connection`、`turn`、`claude_code`，
没有连接时为 `null`）和每个自定义子代理的工具、模型与推理等级；没有子代理设置时为 `null`。

`duplicate` 新建「<名称> 副本」（重名时为「副本 2」「副本 3」…），复制四段 Prompt、
`prompt_mode`、`runtime_policy`、模型绑定、头像 Emoji/背景色与上传的头像文件（复制为
新文件），不复制工作区和渠道挂载；内置 HappyClaw 返回 400。校验与创建相同；非
admin 复制时去掉宿主机上下文与宿主机 Skills，响应 `stripped` 列出
`host_context`/`host_skills`。

`migrate-and-delete` 接受 `{target_agent_profile_id}`，在两个智能体的锁和工作区
Runner 停止期间，用一个事务把该智能体的全部工作区迁到目标并归档它：归档被拒绝
（例如仍有渠道挂载）时整体回滚并返回 409，提交前停不下 Runner 返回 503
`persisted: false`；成功返回 `{success, migrated_workspaces, invalidated_runtime_jids}`。

`export` 返回 `{format: "happyclaw-agent", version: 1, exported_at, agent}`，`agent`
含名称、头像 Emoji/背景色、四段 Prompt、`prompt_mode` 与 `runtime_policy`；Skills 用
目录名、MCP 用 `system:`/`user:` 前缀名引用；有自定义子代理或上限时带
`runtime_policy.subagents`（`max_concurrent` 与不含 `model` 的 `definitions`）。不含模型
配置（子代理模型名也不含）、上传头像、宿主机路径或凭据。`import` 接受 `{data, name?, drop_missing?, confirm_host_grants?}`：格式或
版本不对返回 400
（`INVALID_AGENT_EXPORT`、`UNSUPPORTED_AGENT_EXPORT_VERSION`）；引用了本账号没有的
Skills/MCP 时返回 409 `AGENT_IMPORT_MISSING_REFERENCES` 与 `missing`，带
`drop_missing: true` 重发会去掉这些引用后创建（去掉后为空的“所选”改为不使用）；非
admin 导入时去掉宿主机上下文与宿主机 Skills；admin 导入会授予它们的文件时返回 409
`AGENT_IMPORT_HOST_GRANTS` 与 `grants`，确认后带 `confirm_host_grants: true` 重发。
成功返回 201
`{profile, stripped, dropped, skipped_optional_mcp}`；`skipped_optional_mcp` 是保留在智能体里、
但本账号没有或已停用的可选 MCP，以后添加或启用同名 MCP 就会用上。

`GET /api/agent-profiles` 的每个 profile 带 `model_config_id` 与 `model`（该配置内
的模型，`null` 表示配置的默认模型）；`model_configs[]` 的每项带 `models[]`（`id`、
`hidden`），即可以绑定的模型，隐藏模型也在其中，ChatGPT 订阅配置为账号目录中的模型
（均不隐藏）。创建与 PATCH 接受 `model`（最长 200 个字符，`null` 清除）：它需要一个
模型配置（请求中的 `model_config_id`，PATCH 时也可以是已有的配置），并且必须在该
配置的列表（ChatGPT 为目录）中，否则返回 400 与 `code: MODEL_NOT_IN_CONNECTION`。
更换或清除 `model_config_id` 会清除 `model`，除非同一请求指定了新模型。改模型与改
配置一样提升 profile 版本并停止相关工作区的 Runner，下一条消息在新的底层会话上开始
并带上最近的对话记录。运行时，只有智能体的绑定决定了所用配置时才使用它的模型；会话
自己选择了配置时（即使是同一配置且未选模型）运行会话的选择。配置不再提供该模型时，
按配置默认模型运行并记录告警。

`POST /api/agent-profiles` 只创建隔离的 AgentProfile。它不会隐式创建 Workspace、
Session 或 Memory，也不会绑定/复制 Home Workspace。用户必须在创建 Workspace 时
显式选择它，或通过上面的非 Home Workspace 迁移接口建立归属。内置 HappyClaw 的
代码级平台身份不存放在这些可编辑的 Prompt 字段中，自定义 Agent 不会继承。

## Agent-first 工作区投影

- `GET /api/workspaces`
- `GET /api/workspaces/mounts`
- `GET /api/workspaces/:jid`
- `GET /api/workspaces/:jid/runtime-sessions`
- `GET /api/workspaces/:jid/channel-mounts`

这些接口是 `registered_groups` 兼容存储之上的只读产品投影。

### HappyClaw Owner Profile

- `GET /api/workspaces/:jid/owner-profile`
- `PATCH /api/workspaces/:jid/owner-profile`

只允许该用户不可删除的 Home Workspace、内置默认 HappyClaw AgentProfile 和实际
owner。无权访问、自定义 Agent 或非 Home 目标统一返回 404。

PATCH 使用 action 联合类型：

```json
{
  "action": "set",
  "preferredAddress": "小何",
  "expectedRevision": 0,
  "idempotencyKey": "owner-address-first-set"
}
```

首次设置的 `expectedRevision` 可省略或为 `0`；已有/已清空值必须先 GET，并携带返回
的当前 `revision`。修改成功会在同一事务中完成 onboarding。清空不会重置冷启动：

```json
{
  "action": "clear",
  "expectedRevision": 3,
  "idempotencyKey": "owner-address-clear-3"
}
```

owner 明确拒绝首次设置时可提交
`{"action":"skip","expectedOnboardingRevision":1}`。CAS 过期或从未设置却执行 clear
返回 409 `revision_conflict`；重复 idempotency key 对应不同请求返回 409。

称呼底层复用保留的 Workspace Memory revision/provenance/audit/outbox，但不属于
通用 Memory API：`happyclaw.owner.preferred_address` 不能通过通用接口创建、更新或
忘记，也不会出现在通用读取、搜索、versions 或 Runtime snapshot 中。

## 工作区项目能力

- `GET /api/groups/:jid/workspace-config/skills`
- `POST /api/groups/:jid/workspace-config/skills/install`
- `PATCH|DELETE /api/groups/:jid/workspace-config/skills/:id`
- `GET|POST /api/groups/:jid/workspace-config/mcp-servers`
- `PATCH|DELETE /api/groups/:jid/workspace-config/mcp-servers/:id`

读操作要求访问工作区，写操作要求工作区 owner。

项目能力以工作区的项目根为准，运行时、能力预览和这些接口一致：宿主机模式的自定义目录
（会话有独立 worktree 时为 worktree），否则 `data/groups/{folder}`。宿主机自定义目录
工作区因此会加载该目录 `.mcp.json` 和 `.claude/settings.json`、`.claude/settings.local.json`
中声明的 MCP，以及从该目录向上到 git 根的 `.claude/skills`；它们属于项目上下文层
（CLAUDE.md §5），与系统、用户 MCP 叠加。

`workspace-config/skills/install` 的 `package` 规则与 `POST /api/skills/install`
相同：URL 形式只接受 github.com 仓库或 tree 链接，其他主机返回 400。

## 渠道账号

- `GET|POST /api/channel-accounts`
- `GET|PATCH|DELETE /api/channel-accounts/:id`
- `POST /api/channel-accounts/:id/test`
- `POST /api/channel-accounts/:id/toggle`
- `POST /api/channel-accounts/:id/onboarding`
- `GET /api/channel-accounts/:id/onboarding/status`
- `POST /api/channel-accounts/:id/onboarding/verify`
- `POST /api/channel-accounts/:id/pairing-code`
- `GET /api/channel-accounts/:id/paired-chats`
- `DELETE /api/channel-accounts/:id/paired-chats/:jid`
- `POST /api/channel-accounts/:id/disconnect`
- `POST /api/channel-accounts/:id/logout`
- `POST /api/channel-accounts/feishu/registrations`
- `GET|DELETE /api/channel-accounts/feishu/registrations/:registrationId`

飞书账号凭证可带 `domain`（`feishu` 或 `lark`，缺省 `feishu`），连接、测试连接和
开发者后台链接都按它选择飞书或 Lark 的域名；公开账号在 `options.domain` 返回品牌。
`ownerOpenId` 只能由服务端写入。

`feishu/registrations` 扫码一键创建飞书/Lark 应用（OAuth device-code 注册，
PersonalAgent 应用）。`POST` 请求体 `{ name?, brand? }`，向飞书申请注册码，返回 201
`{ registration }`，其中包含 `qr_data_url`（只在这次响应中返回）、`verification_url`、
`user_code`、`expires_at`、`interval`；上游失败返回 502，同一用户进行中的注册超过 3 个
返回 429 `too_many_registrations`。服务端按飞书给出的间隔在后台轮询（`slow_down` 时
加长，租户为 Lark 时切到 Lark 域名），`GET` 只读内存状态，不会触发对飞书的请求。
`status` 取值 `pending`、`creating`、`success`、`expired`、`denied`、`error`；
成功时用与 `POST /api/channel-accounts` 相同的创建路径建号并连接，返回 `account_id`、
`account` 和 `event_console_url`（该应用的事件订阅页：PersonalAgent 应用默认只订阅
`im.message.receive_v1`）。App Secret 与 device code 从不返回或写入日志。`DELETE`
取消并删除注册，正在建号时返回 409 `registration_completing`。注册只存在于进程内存，
按用户隔离（他人 404），过期上限 15 分钟，结束后保留 10 分钟。

账号严格按 `owner_user_id` 隔离。同一 Provider 可以有多个账号。兼容字段
`default_workspace_jid` 不能替代渠道会话的显式绑定；连接、发现和配对不自动选择 Session。
层级和渠道规则见[业务模型](BUSINESS-MODEL.md)。

## Provider 与系统配置

Provider（模型连接：一份凭据和一个端点，提供一组模型）：

- `GET /api/config/claude`
- `GET|POST /api/config/claude/providers`；设置页只添加和维护连接，没有全局默认、
  启用开关和自动池，选哪个模型属于智能体和会话。公开 Provider 带 `models`
  （条目字段为 `id`、`displayName?`、`contextWindow?`、`efforts?`、`defaultEffort?`、
  `thinks?`、`maxOutputTokens?`、`vendor?`、`upstreamMissingSince?`：`id` 是上游原名，从不带
  `[1m]`，也从不是 magpie 的发现别名 `anthropic/magpie-<数字>`；`efforts` 缺省表示
  档位未知，`[]` 表示不传档位；`thinks` 是上游声明的是否推理（`true`、`false` 或缺省），
  只有 `efforts: []` 且 `thinks: false` 时启动关闭思考；
  `displayName`、`maxOutputTokens`、`vendor` 取自上游模型列表；`upstreamMissingSince`
  是目录同步发现上游已不提供该模型的时间；连接自己的模型 `anthropicModel` 总在其中；
  ChatGPT 订阅为 `[]`，模型取自其目录）、`roles`
  （`{ subagent?, smallFast?, opus?, sonnet? }`，各自是本连接的一个模型，未设置时跟随
  本轮模型）、`presetId`（起步的厂商
  预设，只在地址仍是该预设的地址时保留，否则为 `null`；地址可编辑的网关预设（magpie）
  改地址后保留）、`lastTest`（最近一次测试
  `{ ok, code, status, model, latencyMs, at }`，未测过为 `null`；端点、认证方式、
  凭据、`ANTHROPIC_CUSTOM_HEADERS` 或轻量后台模型变更后清空）、`gateway`
  （`'magpie' | null`，见下）、`toolSearch`（`'on' | 'off' | 'default'`）、
  `toolSearchEnabled`（启动是否开启 Claude Code 的工具搜索：`default` 对 magpie 为开，
  其余为关）和 `catalog`（对 magpie 连接以及已成功同步或有待选新模型的
  第三方连接非空：`{ autoAdd, syncedAt, error, newModels }`）。
  创建请求可带 `models`（条目同上，`upstreamMissingSince` 除外）、`roles`（指向不在列表里的模型时丢弃）、`presetId`（未知预设
  400）、`gateway: 'magpie'`（创建前的模型发现识别出 magpie 时由 Web 带上）、
  `toolSearch` 和 `catalogAutoAdd`，`models` 不含 `anthropicModel` 时把它加在最前，超过 100 个模型返回 400；模型名
  不能含空白，带 `[1m]` 的旧写法按 1M 上下文读入，magpie 发现别名丢弃。从 magpie 预设创建且未指定
  `webFetchPreflightPolicy` 时为 `skip`。magpie 连接没有任何模型时，创建和改动模型列表或
  默认模型的 PATCH 返回 400 `{ error, code: 'MAGPIE_MODELS_REQUIRED' }`（其他字段的 PATCH
  照常，检测出 magpie 的无模型直通中转仍能改名等）。`customEnv` 只注入非空值，新连接由
  Web 预填 `API_TIMEOUT_MS`、`CLAUDE_CODE_NO_FLICKER`、`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`；
  含 `CONNECTION_MODEL_ENV_KEYS` 里的键（模型、各档、子代理、压缩窗口、推理等级）返回
  400 `{ error, code: 'RESERVED_ENV_KEY' }`；`CLAUDE_CODE_MAX_OUTPUT_TOKENS` 可以写，
  必须是正整数，写了就取代按模型声明推导的值。旧连接的这些键在读取时一次性迁移为
  `roles`、上下文长度和默认档位。`enabled`、`weight` 被忽略。
  每种类型创建时都必须带凭据，否则 400 `{ error: '新建模型配置需要凭据' }`。
  可用 `claudeCredentialInput` 提交官方
  凭据原文（`.credentials.json` 内容或 setup-token），由服务端解析，格式无效时
  返回 400；官方 Provider 同一时刻只保留 OAuth、setup-token、API Key 中的一种
- `webFetchPreflightPolicy: 'check' | 'skip'`（所有连接类型，与其他连接字段一样由
  `manage_system_config` 在创建和 PATCH 时设置；公开 Provider 总是返回，未设置时为
  `check`）：WebFetch 抓取前是否向 Anthropic
  查询域名。`skip` 让使用该连接的会话跳过这次查询；`check` 不做设置，由 Claude Code
  自己的设置决定（默认查询）。没有选中连接的启动（工作区自带 Provider 环境变量）同
  `check`。值变化后，使用该连接的 Runner 在本轮结束后退出，下一条消息由新 Runner
  按新值处理，SDK 会话保留；与端点等字段一起修改时按下述规则停 Runner。
- `PATCH|DELETE /api/config/claude/providers/:id`，第三方 Provider 的 PATCH
  可同时携带 `anthropicAuthToken` / `clearAnthropicAuthToken`，与其他字段在同一
  请求内提交；连接仍被智能体绑定或被自动化选为模型时 DELETE 返回 400（「仍被 N 个
  智能体使用，请先重新分配」「仍被 N 个自动化使用，请先修改」，暂停和已完成的自动化也算）；
  删除 ChatGPT 订阅型 Provider 后在后台尽力吊销其 refresh token，
  吊销结果不影响响应。PATCH 的 `models` 是完整的新列表（未列出的即移除；条目省略的
  `displayName`、`maxOutputTokens`、`vendor`、`thinks`、`upstreamMissingSince` 沿用
  已保存的值；从 `catalog.newModels` 加入的模型随即移出 `newModels`），
  `presetId: null` 清除预设，`anthropicAuthMode: null` 清除认证方式、回到按令牌
  推断（测试时也重新尝试两种方式），`toolSearch`（`default` 回到按网关的默认）、
  `catalogAutoAdd` 改工具搜索与新模型自动加入；地址变更后清除检测到的网关标记，下次
  检测重新识别；改名称、预设、模型的上下文长度或档位、`roles`
  或新增模型时不停 Runner、不清会话，在下次启动 Runner 时生效；工具搜索的生效值变化时
  与 `webFetchPreflightPolicy` 一样，使用该连接的 Runner 在本轮结束后退出；端点、凭据、认证方式（含清除）、环境变量、默认模型变更或移除模型时停
  Runner；只改端点时会话保留各自的 SDK 会话（新端点拒绝旧的 thinking 签名时，Claude Code
  剥掉 thinking 块重发），凭据、认证方式、环境变量变更时使用该连接的会话下一轮开新的 SDK
  会话；改 `anthropicModel` 仍按协议字段处理，未带
  `models` 时旧默认模型保留在列表中（列表已满 100 个时返回 400）；只改默认模型时
  只清除跑在旧默认模型上或没有记录模型的会话，选了该连接其他模型的会话保留，只改
  上下文长度不清会话。移除仍被智能体使用的模型返回 409
  `{ error, code: 'MODEL_IN_USE', agents: [{ id, name }] }`；会话里选了被移除模型的
  在下次运行时回到连接的默认模型
- `PUT /api/config/claude/providers/:id/secrets`，同样接受
  `claudeCredentialInput`；凭据变更只排空该 Provider 的 Runner
- `POST /api/config/claude/providers/:id/duplicate`，服务端连同加密密钥复制为
  停用的新 Provider；OAuth 授权的 Provider 拒绝复制
- `POST /api/config/claude/providers/test`，测试任意类型的连接。请求体为
  `providerId`（未填字段回退到已保存的连接与凭据）或草稿：`type`、`presetId`、
  `anthropicBaseUrl`、`anthropicAuthToken`、`anthropicAuthMode`、`anthropicApiKey`、
  `claudeCredentialInput`、`anthropicModel`、`customEnv`，均可选（缺省 `type` 视为
  `third_party`；预设草稿可不带地址，按预设地址与其第一个模型测试；
  `claudeCredentialInput` 只用于测试，从不保存）。第三方端点发一次最小
  `/v1/messages`（另测不同的 Haiku 映射），未指定认证方式时 Bearer 被 401/403
  拒绝会改用 `x-api-key` 再试一次；官方 API Key 在默认模型是具体的 `claude-*`
  模型时发一次最小消息，否则读 `GET /v1/models`（不计费）；Claude 订阅
  （OAuth、setup-token）只做不计费的账号检查，已保存的授权到期时先续期，粘贴的
  已过期授权不续期、返回 `UNKNOWN`；ChatGPT 订阅拉取一次实时模型目录。响应为
  `{ ok, probes, code, authMode?, record }`，每个 probe 为
  `{ model, ok, status, latencyMs, message?, hint?, code? }`：`code` 为
  `ProviderErrorCode`（通过为 `null`）；`authMode` 只在那次请求证明凭据被接受时
  返回（2xx，或只会在认证通过后出现的 `MODEL_NOT_FOUND`、`CONTEXT_TOO_LONG`、
  `WIRE_INCOMPATIBLE`），换用另一种方式后超时、限流或报其他错时沿用第一次的结果、
  不返回 `authMode`；订阅的账号检查只有 403 明确指出缺少 scope 时才算通过；`record` 即 `ProviderTestRecord`，账号
  检查的 `model` 为 `null`、其 probe 的 `model` 为空串。`message` 是脱敏且不超过
  300 字的上游摘录，密钥（含 JSON 转义形式）与自定义请求头的值都会被替换；日志只记
  上游 origin。带 `providerId` 且测试的
  正是已保存的连接（草稿未改端点、凭据、认证方式或环境变量）时，`record` 存为该
  连接的 `lastTest`（审计 `test_provider`，不停 Runner、不清会话）；没有认证方式
  的旧连接同时记下端点接受的方式，与原先推断的不同时只排空该连接的 Runner。
  与 `discover-models` 共用每用户每分钟 10 次的限额，超出返回 429；magpie 连接（预设或已标记）
  没有模型可测时返回 400 `{ error, code: 'MAGPIE_MODELS_REQUIRED' }`，不向 magpie 发裸 Claude 模型名
- `POST /api/config/claude/providers/discover-models`，获取连接的模型列表，
  请求体同上（不含 `anthropicModel`；`customEnv` 只用于草稿，其
  `ANTHROPIC_CUSTOM_HEADERS` 随请求发送，已保存的连接用自己的环境变量）。第三方端点读
  `modelsUrlFor(地址, 预设)`（自定义地址恰好匹配一个预设时用该预设的列表地址），
  认证方式回退同测试；官方 API Key 读 `https://api.anthropic.com/v1/models`；
  Claude 订阅不发请求，返回内置别名；ChatGPT 订阅返回其模型目录。请求带
  `anthropic-version` 和打包的 Claude Code 版本的 User-Agent
  （`claude-cli/<版本> (external, sdk-ts)`，测试连接同样）；列表带 `magpie_label` 且出现
  `anthropic/magpie-<数字>` 别名时，换用 HappyClaw 自己的 User-Agent
  （`HappyClaw/<版本>`）重取一次，用重取的结果；重取失败或仍带别名时整次失败（第二次请求的
  错误分类，或 `UNKNOWN`），不返回残缺列表，任何情况下都不返回别名。成功为
  `{ ok: true, models, source, authMode?, gateway }`，`models` 的条目字段为 `id`、
  `name?`、`contextWindow?`、`efforts?`、`defaultEffort?`、`thinks?`、
  `maxOutputTokens?`、`vendor?`、`magpieLabel?`（档位取自上游声明的 `supported_reasoning_levels`、
  `reasoning_levels`、`supported_efforts` 等字段，`minimal`/`ultra` 丢弃，空数组表示
  不支持档位；`thinks` 取自布尔值 `reasoning`；最大输出取自 `max_output_tokens`、
  `max_completion_tokens`、`top_provider.max_completion_tokens` 等；`vendor` 取自
  magpie 标签里模型名之后的部分，否则 `magpie_by` 或 `owned_by`），`gateway` 在列表带
  `magpie_label` 时为 `'magpie'`，否则为 `null`；带 `providerId` 且草稿未改连接时，
  成功的列表把该连接标记为 magpie（如是）并记为已检测。`source` 为 `endpoint`、`builtin` 或
  `catalog`；失败仍为 200
  `{ ok: false, code, status, message }`：列表地址 404 为 `ENDPOINT_NOT_FOUND`，
  返回内容不是模型列表为 `UNKNOWN`
- `POST /api/config/claude/providers/:id/catalog/sync`，打开连接详情时调用。所有带
  凭据的第三方连接都会同步上游模型目录（列表带 `magpie_label` 同时标记为 magpie）：
  已有模型的显示名、最大输出、供应商总是更新，上下文长度和档位只在当前值为空或等于上次
  同步写入的值时更新（从未同步过、档位是添加向导为未知模型填满的全部五档时也更新，保留
  管理员配置的 `defaultEffort`）；上游不再提供的模型记下时间、不删除，重新出现时清除；
  第一次同步之后上游新出现的模型补齐内置能力表建议的上下文长度与后缀档位，在
  `catalogAutoAdd` 开启时加入列表（受 100 个上限约束，放不下的留在 `newModels`），否则
  记入 `newModels` 等管理员挑选。只改模型元数据，不停 Runner、不清会话。
  响应 `{ provider, result }`，`result` 为
  `{ ok: true, gateway, added, newModels, missing, skipped? }`（`skipped: 'recent'` 表示 60 秒内刚同步过，`'unsupported'` 表示非 magpie 端点不支持模型列表且仍在退避期，均未请求上游）或 `{ ok: false, code, message }`；官方与 ChatGPT
  订阅连接返回 400 `{ code: 'CATALOG_UNSUPPORTED' }`。需要请求上游时与测试共用每分钟限额。
  宿主另有定时同步：启动 2 分钟后开始，每 15 分钟检查一次，所有第三方连接每 6 小时同步；
  瞬时失败按 15 分钟起翻倍、最长 24 小时退避，非 magpie 端点 404/405/501/非列表/空列表
  按 6 小时起翻倍、最长 7 天退避
- `GET /api/config/claude/providers/:id/impact`，返回
  `{ activeRunners, stoppedRunners }`：正在使用该连接的 Runner 数，以及修改其
  协议字段（端点、密钥、认证方式、默认模型、环境变量）时实际会停掉的 Runner 数
  （连接是系统主 HappyClaw 的连接、有会话记录、被智能体绑定或被会话选用时为全部存活
  Runner，否则为 0）
- `GET /api/config/claude/providers/:id/usage`，读不到用量时以 `status`
  区分 `unsupported`（setup-token、仅推理权限或非 OAuth 凭据，见
  `unsupportedReason`）与 `needs_relogin`（刷新授权被拒）；ChatGPT 订阅型
  Provider 不调用上游，返回网关记下的最近一次 `x-codex-*` 用量快照：
  `kind: 'codex_rate_limits'`、`observedAt`（毫秒，未见过为 `null`）、
  `activeLimit`、`rateLimitReachedType` 与 `limits[]`；每个限额族含
  `limitId`、`limitName`、`primary`/`secondary` 窗口（`usedPercent` 0–100、
  `windowMinutes`、`resetsAt` epoch 秒）和 `credits`（`hasCredits`、
  `unlimited`、`balance`），服务重启后为空；magpie 连接读
  `GET <地址>/v1/magpie/quotas`（连接自己的密钥与认证方式），返回
  `{ kind: 'magpie_quotas', accounts, fetchedAt, error }`：`accounts` 为
  `{ provider, name, kind, plan, user, windows, readAt, error }[]`，每个窗口为
  `{ name, used, remaining, resetsAt, unlimited }`（`remaining` 为剩余百分比），读取失败时 `accounts`
  为空、`error` 为原因
- `POST /api/config/claude/apply`
- `POST /api/config/claude/oauth/start`，可选 `targetProviderId`（必须是已有的
  官方 Provider）与 `profile`（`full` 默认，或 `setup_token`）；流程绑定发起用户
- `POST /api/config/claude/oauth/callback`，`code` 接受裸授权码、回调页显示的
  `code#state` 或回调页完整 URL；网络错误、429 与 5xx 返回 502 并保留流程以便重试
- `POST /api/config/codex/oauth/start`，启动 ChatGPT/Codex 订阅 OAuth
  PKCE 流程，返回 `authorizeUrl` 与 `state`；可选 `targetProviderId`
  用于对已有 Provider 重新授权
- `POST /api/config/codex/oauth/callback`，用 `{ state, code }`（`code`
  接受 `localhost:1455` / `127.0.0.1:1455` 回调页完整 URL、其 query 或裸授权码）
  换取 token，创建或更新 ChatGPT 订阅型 Provider，成功返回公开 Provider；其
  `anthropicBaseUrl` 落盘为内嵌网关占位值。新建时写入目录默认模型与
  `CODEX_REASONING_EFFORT`；回调带 `error=`（400），或 token 请求可证明未到达
  服务器（DNS、拒绝连接、连接超时、TLS 握手失败，502）时返回
  `{ error, retryable: true }` 并保留挂起流程；请求可能已到达 token 端点时
  （响应超时、连接中断、5xx 等，502）或授权码被拒（400）返回
  `{ error, retryable: false }`，授权码不会再次发送，需重新发起登录；目标
  Provider 不存在返回 404。换账号或由其他类型转换时会停稳运行器并清除该
  Provider 的会话，停稳失败返回 503 `{ error, applied, provider? }`；换成另一个
  ChatGPT 账号时后台尽力吊销旧 refresh token，不影响响应
- 内嵌网关（不在 `/api` 下）：`POST /gateway/chatgpt/v1/messages` 与
  `POST /gateway/chatgpt/v1/messages/count_tokens`（本地估算），只接受存活 Runner
  的临时 token，并拒绝带反代转发头或非回环/私网来源的请求
- `GET /api/config/codex/model-catalog[?providerId=]`，返回 Codex 模型目录
  `{ models, defaultModel, defaultEffort, source, fetchedAt, providerId?,
planType? }`。`models` 条目为 `{ value, label, efforts, defaultEffort?,
useResponsesLite, supportsVerbosity, defaultVerbosity, contextWindow?,
minimalClientVersion?, availableInPlans?, serviceTiers }`（字段取自官方
  `models.json`；条目内 `defaultEffort` 是 per-model 默认推理档，可能缺省；
  顶层 `defaultModel` 同官方默认（目前 `gpt-6.1-sol`），`defaultEffort` 是该
  模型的目录默认档，与新建 Provider 写入的值一致；
  `serviceTiers` 含 `priority` 才可用 Fast）。全局目录由
  `src/codex-gateway/model-catalog-sync.ts` 从上游 openai/codex 仓库
  `codex-rs/models-manager/models.json` 同步（`source` 为
  `upstream`/`disk-cache`/`builtin`），baked-in 目录
  （`src/codex-gateway/model-catalog.ts`）作离线兜底，并剔除
  `minimal_client_version` 高于网关客户端版本的模型。带 `providerId`
  （必须是已登录 ChatGPT 的 Provider，否则 404）时改用该账号的实时目录
  `GET chatgpt.com/backend-api/codex/models?client_version=`（`source` 为
  `live`，内存缓存 1 小时，首次请求等待一次拉取，失败回落全局目录），
  并按该账号 `planType` 过滤 `availableInPlans`；`defaultModel` 不在结果中时
  取第一项。供设置页模型/推理力度下拉使用
- `PUT /api/config/claude/custom-env`

第三方 Provider 的 `anthropicAuthMode` 为 `bearer`（`Authorization: Bearer`，
等同 `ANTHROPIC_AUTH_TOKEN`）或 `x-api-key`（等同 `ANTHROPIC_API_KEY`）；旧配置
为 `null`，沿用原推断规则。`customEnv` 写入时会拒绝危险变量、由专用字段管理的
变量以及非法的数值或推理档位，而不是静默丢弃。

系统：

- `GET|PUT /api/config/system`；`turnTraceRetentionDays`（默认 90）和
  `endedSessionRetentionDays`（默认 30）是 0–3650 的整数天数，0 表示永久保留：前者到期删除回合的
  思考摘要与执行轨迹（Agent 发过的进展保留），后者到期删除已归档自动化会话和已结束工作项会话的运行目录，消息与记录都保留
- `GET|PUT /api/config/host-integration`，仅 admin；包含
  `adminHostOnlyMode`。从 `false` 切到 `true` 时会停稳管理员工作区运行器，并把
  active admin 拥有的工作区持久迁移为 Host；普通成员数据不变
  - `workspaceRoot`（存储值，`''` 表示未设置）以及只读的 `workspaceRootEffective`、
    `workspaceRootSource`（`settings|env|default`）、`workspaceRootFallbackReason`、
    `workspaceRootFallbackWarning`。`workspaceRootEffective` 是新工作区实际使用的根目录；
    备用目录也不可用（`workspaceRootFallbackWarning` 非空）时为 `null`，新工作区放在
    `data/groups/{folder}`。保存不合格的值返回 400
    `{ error, code: "WORKSPACE_ROOT_INVALID", reason }`；目录在第一个工作区需要时才创建
  - `deploymentMode`（生效值）、`deploymentModeConfigured`（存储值）、`deploymentModeSource`。
    PUT 的 `deploymentMode` 接受 `'' | multi_user | single_user_host`；还有其他启用中的账号时
    切到单人宿主机返回 409 `{ code: "SINGLE_USER_HOST_OTHER_USERS", users: [{ id, username, role }] }`，
    成功时执行与开启 `adminHostOnlyMode` 相同的 Host 迁移（已存的 `adminHostOnlyMode` 为
    `true` 时没有要迁移的工作区，不停运行器、不清会话）；切回多人只保存这一项，存储的
    `adminHostOnlyMode`、注册和计费设置原样生效，不迁回 Docker
- `GET /api/config/storage-sources`、`POST|PUT|DELETE /api/config/storage-sources/:id`，
  仅 admin；列出合并后的全部存储源，写入只针对 `data/config/storage-sources.json`
  （POST 新建、PUT 替换），写入前用运行时同一个解析器校验合并后的整份列表，不通过时
  文件不变。allowlist 文件（默认 `config/mount-allowlist.json`，可用
  `MOUNT_ALLOWLIST_PATH` 换位置）声明的来源 `origin` 为 `allowlist`，对它的
  POST/PUT/DELETE 返回 409（`code: STORAGE_SOURCE_READ_ONLY`），只能在服务器上改该文件；
  Web 添加的为 `web`。allowlist 文件无法解析时列表为空并带 `allowlistError`，写入返回
  409；`storage-sources.json` 无法解析时带 `managedError`。返回值还带 `hasPassword`、
  `usedBy`（挂载它的工作区数）与 `readWriteUsedBy`（其中以读写方式挂载的），从不返回
  密码或 `passwordFile`。SMB 密码只写：请求里的 `password` 省略表示保留、空串表示清除，
  写入 `data/config/secrets/storage-<id>`（600，目录 700）；NFS 请求里的 `password`
  被忽略。PUT 把 `allowReadWrite` 从 `true` 改为 `false` 且有工作区以读写方式挂载它时
  返回 409（`code: STORAGE_SOURCE_READ_WRITE_IN_USE`、`readWriteUsedBy`），请求体带
  `force: true` 才执行。DELETE，以及改动服务器、导出路径、共享、版本、凭据或收回读写的
  PUT，会先停下挂载该来源的工作区的运行器再写入（只改 `description` 或打开读写不停）；
  停不下来时返回 503，带 `persisted` 与 `retryable`，`persisted: true` 表示改动已经生效、
  这些工作区暂停接活，重试同一请求（DELETE 也一样）完成清理后恢复。审计记
  `storage_source_saved` / `storage_source_deleted`，只含 id、类型和是否实际写入或删除了
  密码，不含服务器与共享。单人宿主机模式不使用 Docker，三个写接口都返回 409
  `{ code: "SINGLE_USER_HOST" }`，设置页也不显示存储源
- `GET /api/config/external-resources`
- `GET /api/config/external-resources/rule`
- `GET|PUT /api/config/registration`
- `GET|PUT /api/config/appearance`
- `GET /api/config/appearance/public`，Public
- `POST|DELETE /api/config/appearance/avatar`
- `POST|DELETE /api/config/appearance/brand-icon`，仅 admin
- `POST|DELETE /api/config/appearance/brand-banner`，仅 admin
- `GET /api/config/brand-assets/:filename`，Public；只接受服务端生成的品牌资源文件名

Legacy 渠道 facade 位于 `/api/config/user-im/*`，涵盖飞书、Telegram、QQ、钉钉、
微信、Discord 和 WhatsApp。它们继续服务旧数据和旧客户端；新 UI 与新功能使用
`/api/channel-accounts`。

系统级 `/api/config/feishu` 和 `/api/config/telegram` 也只保留兼容用途。

## 自动化

- `GET|POST /api/automations`（`?workspace=<jid>` 过滤）
- `GET|PATCH|DELETE /api/automations/:id`（DELETE 带 `?sessions=keep|archive|delete`）
- `POST /api/automations/:id/pause`、`/resume`
- `POST /api/automations/:id/run`，立即运行（202）
- `GET /api/automations/:id/runs?limit=50`
- `POST /api/automations/:id/runs/:runId/cancel`
- `POST /api/automations/:id/runs/read`
- `GET /api/automations/for-session?jid=<sessionJid>`，绑定到该会话的自动化

只返回当前用户创建的自动化，其他人的一律 404，没有管理员旁路；宿主机工作区要求
管理员。PATCH 必须带 `expectedRevision`，过期返回 409。草稿校验、Cron 语法和权限
由 `src/automation-service.ts` 统一处理，REST 与 Agent 工具返回同样的中文错误。
状态变化通过 WS `automation_changed` / `automation_run_updated` 只推给所有者。

自动化带 `model`：`{ modelConfigId, model, effort }` 或 `null`（运行会话用自己的默认），
访客看到的总是 `null`。创建、PATCH 可以设置它（PATCH 不带时不变，`null` 清除），只对
「每次新建」和「持续会话」的 Agent 自动化有效：绑定已有会话时 400
`automation_model_bound_session`（改成绑定已有会话也要同时清除它），脚本 400
`automation_model_script`。选择按 `model-selection` 的规则校验，选择者是自动化的创建者，
不合法时 400 与同样的 `code`（配置不存在也是 400 `MODEL_CONFIG_NOT_FOUND`）。模型只给
自动化自己建的会话：持续会话接上的是已有会话（`targetSessionJid` 指向别的会话，或从绑定已有
会话改过来）时同样 400 `automation_model_bound_session`。每次新建的运行会话创建时就是这个
选择；持续会话每次运行前，会话的选择与它不同时改成它（暖 Runner 在本轮结束后退出）；所选连接已不存在或没有凭据时
不写入，这次运行按会话的默认运行并记一条 warn。PATCH
把模型清除时，自动化自己的持续会话若仍是它给的选择，回到默认。没有设置时不改动任何会话的
选择。选择者已停用或不存在时按没有任何权限校验。Agent 的 `automation_*` 工具不能设置或
修改它。

`noticeFullText` 默认 `false`，发到聊天的完成通知最多带结果的前 300 字。创建运行和结算时都已
开启才发全文。主动模式下，启用全文的非静默运行成功后，`resultText` 优先保存已确认送达的
`send_message(final)` 正文。送达后、结算前重启仍能恢复，临时回执不对外返回。完成通知只带结果文本，
不附带本地图片。通知正文最多 12000 字，微信连同标题和提示限一条（2000 字），超出会提示回会话
查看，运行记录里的结果不受通知长度限制。安静运行和已直接收到回复的聊天不发完成通知，改绑群聊
的详情保护不变。创建和 PATCH 可设置此项，PATCH 不带时不变。Agent 的 `automation_*` 工具不能修改它。

旧的 `/api/tasks*` 全部返回 410，提示改用 `/api/automations`。

## 团队模式与多任务模式

- `GET /api/workspaces/:jid/team-mounts` → `{ mounts }`，工作区的群绑定及其团队设置，
  `eligible=false` 时带 `ineligibleReason`
- `PUT /api/workspaces/:jid/team-mounts/:channelJid`，body `{ settings }`（不含
  `version`，由服务端递增）→ `{ mount }`；规则最多 20 条，说明最长 2000 字
- `GET /api/workspaces/:jid/work-items?status=open|ended&limit=` → `{ items }`
- `GET /api/workspaces/:jid/work-decisions?kind=&limit=` → `{ decisions }`
- `GET /api/work-items?needs=me` → `{ items }`，当前用户各工作区里等人处理的工作项
- `GET /api/work-items/:id` → `{ item, events, subscriptions }`
- `POST /api/work-items/:id/stop`、`/approve` → `{ item }`

只服务工作区主人，没有管理员旁路，Host 工作区要求管理员，访客 403；权限见
`docs/ACL-MATRIX.md` §4.7。校验和状态机在 `src/work-item-service.ts`，它的
`WorkItemError` 按自带状态码返回 `{ error }`。工作项变化通过 WS `work_item_updated`
只推给主人。

工作项有两种来源（`origin`）：`team` 来自团队模式的群，`delegated` 是多任务工作区里
某个会话用 `work_delegate` 派出的后台任务。两种工作项共用同一个工作区编号 `#seq`，
也走同一组路由。`WorkItemView` 带 `origin`、`originAgentId`（派出它的会话）、
`originInputId`（派出时那一轮回答的输入）和 `originSessionName`（派出它的会话名，会话
已删除时为 `null`）。派发型工作项的 `channelJid` 是派出会话的 lane，`channelName`
为 `null`。对派发型工作项调用 `POST /api/work-items/:id/stop` 时，工作项结束为
`stopped`，Worker 停下，派出它的会话收到一条 `state="stopped"` 的 `work_report` 输入；
`/approve` 不适用，派发型工作项一开始就可修改，调用返回 409。派出会话的 `/break` 或
Web 停止不会取消队列里尚未处理的派发回报；Worker 一轮结束却没有交回结果时，宿主提醒它
一次（时间线里的 `reminder` 事件，`text` 是它那一轮最后的文字），再次没有交回，或运行彻底
失败、计费被拒时，工作项结束为 `failed`，派出会话收到 `state="failed"` 的回报，正文附
Worker 最后的文字（含提醒之前那一轮的）。`work_followup` 默认排在 Worker 当前这一轮之后，
`steer: true` 中断那一轮（Worker 还没开始作答时，等它开始后再中断），返回
`{ delivery }`：`steered`、`started`、`queued`，或在等用量上限重置时为 `waiting`。

`work_delegate` 默认限制每个派出会话 3 个、每个工作区 5 个活跃任务（分别用
`DELEGATED_OPEN_PER_SESSION`、`DELEGATED_OPEN_PER_WORKSPACE` 配置），未结束总数分别为
各自生效上限的两倍（默认 6、10），一条输入累计最多派出 10 个，含已结束的任务。
`blocked` 等回答时只占未结束总数。通过 `work_followup` 或在 Web 直接回答 Worker 时，
活跃名额不足则返回 `queued`，回答保留在 Worker 的消息队列，`steer` 也不越过上限。
名额释放后，按最早一条仍在排队的回答顺序恢复符合两个上限的任务，服务重启后仍有效。

## Web Push

系统通知：Web 来源的回复完成或运行出错时，如果主人没有正在看该会话的可见页面，服务端
向其浏览器订阅推送。只服务当前登录用户本人的订阅，访客 403，全部响应
`Cache-Control: private, no-store`。

- `GET /api/push/vapid-public-key` → `{ publicKey }`；密钥不可用时 503
- `GET /api/push/status` → `{ available, subscription_count, subscriptions }`，每项
  `{ id, user_agent, created_at, last_success_at }`，不返回 endpoint 与密钥
- `POST /api/push/subscribe`，body 为浏览器 `PushSubscription` 的
  `{ endpoint, keys: { p256dh, auth } }` → `{ success }`；endpoint 必须是 https、不带端口
  和账号，主机只能是 `fcm.googleapis.com`、`web.push.apple.com`、
  `*.push.services.mozilla.com`、`*.notify.windows.com`，且只含 `[a-z0-9.-]`，WHATWG URL
  与 web-push 使用的 `url.parse` 解析出的主机必须相同，否则 400；只保存规范化后的
  `new URL(endpoint).href`。订阅记在提交它的登录会话上，同一用户重复提交是更新（并改记到
  当前会话）；endpoint 已属于其他用户时不改归属：删除那条记录并返回
  409 `{ code: 'push_subscription_conflict' }`，浏览器须退订，本用户重新开启才会得到新订阅。
  每个用户最多保留最近登记的 20 个（按最后一次登记时间淘汰）
- `POST /api/push/unsubscribe`，body `{ endpoint }` → `{ success }`，幂等，只能删除本人的
- `POST /api/push/test` → `{ success, ...summary }`，只向本人的订阅发一条测试通知；每个
  用户每分钟最多 3 次，超出 429（带 `Retry-After`）

订阅随登记它的登录会话结束而删除：退出登录、吊销会话、改密或管理员重置密码、禁用或删除
用户、会话过期（`user_sessions` 上的触发器）。本人改密（含管理员重置自己的密码）时，发起的
这台设备换到新会话并保留订阅，其他设备的订阅随旧会话删除。Web 退出登录前先注销并退订本浏览器的订阅；
浏览器另记本机由哪个用户开启，换了账号的浏览器不会把旧订阅登记给新用户，而是退订，设置页
显示未开启。

VAPID 密钥首次使用时生成在 `data/config/web-push-vapid.json`（权限 600），不进入
数据库；订阅存于 `web_push_subscriptions`。推送服务返回 404/410 的订阅会被删除。联系
地址可用环境变量 `WEB_PUSH_SUBJECT` 设置。单次投递由 `src/web-push-transport.ts` 发出：
总时长不超过 10 秒，响应体超过 16 KiB 即断开，走与其他出站请求相同的 `HTTPS_PROXY` /
`NO_PROXY`。判定与发送在 `src/web-push.ts`，调用点在 `src/index.ts` 的
`webTurnPushNotice`：只对 Web 来源的输入、最终回复或运行错误推送；IM 来源、自动化运行、
团队模式会话和 Worker 不推送。会被推送的回复在 WebSocket `new_message` 里带
`web_push: true`（不入库、不出现在历史接口）；已订阅推送的页面只对这类回复不再弹页面通知，
其他回复与后台任务完成仍照常弹出。

## Skills、MCP 和 Plugins

Skills：

- `GET /api/skills`
- `GET /api/skills/search`
- `GET /api/skills/search/detail`
- `POST /api/skills/import/git`
- `POST /api/skills/import/archive`
- `GET|PATCH|DELETE /api/skills/:id`
- `DELETE /api/skills/user-all`
- `POST /api/skills/install`
- `POST /api/skills/:id/reinstall`

`POST /api/skills/install` 的 `package` 接受 `owner/repo`、`owner/repo@skill`
等包名，或 `https://github.com/<owner>/<repo>`、
`https://github.com/<owner>/<repo>/tree/<ref>/<path>` 形式的 GitHub URL。URL
按解析出的 owner、repo、ref 和路径重建后交给 `skills add`；其他主机、非默认端口、
凭据、查询串、片段和 blob 链接在启动安装进程前返回 400。其他 Git 主机改用
`POST /api/skills/import/git`。`skills add` 子进程继承服务进程的
`HTTPS_PROXY`/`NO_PROXY`。Agent 的 `install_skill` 工具与 reinstall 使用同一规则。

MCP：

- `GET|POST /api/mcp-servers`
- `GET|PATCH|DELETE /api/mcp-servers/:id`
- `POST /api/mcp-servers/sync-host`

Plugins：

- `GET /api/plugins`
- `PATCH /api/plugins/enabled/:pluginFullId`
- `POST /api/plugins/materialize`
- `DELETE /api/plugins/marketplaces/:name`，只清理调用者自己的启用引用
- `GET /api/plugins/commands`
- `GET /api/plugins/catalog`
- `GET /api/plugins/catalog/marketplaces/:mp`
- `POST /api/plugins/catalog/scan`，admin

已删除的旧 Plugin 接口不得重新引用：

- `POST /api/plugins/sync-host`
- `GET /api/plugins/available-on-host`

## Workspace Memory v2

Workspace Memory 是 Workspace 范围内、跨 Session 复用的结构化知识。客户端必须先从
`GET /api/workspaces` 的 `workspaces[].jid` 取得 Workspace JID，再把它作为
`:workspaceJid`；不能使用 `folder` 代替。路径参数需要 URL 编码。

### 手动整理记忆

- `GET /api/memory/workspaces/:workspaceJid/consolidate/recent`
  返回 `{ storeRevision, recent: [{ undoId, action, label, createdAt }] }`。按应用顺序从新到旧列出
  当前工作区主人在本记忆库中仍可撤销的最近 12 项操作。`label` 取整理前第一条记忆的标题或正文首个
  非空行，最长 80 个字符。已撤销、来源已变更、删除记录缺失或原键已被占用的操作不列出。
  调用不触发模型。打开「整理记忆」先读取列表，仅在首次读取成功且列表为空时自动分析；
  有记录时点「开始分析」才调用模型。读取失败可重试，重试和切回标签页只同步列表，不自动分析。
  Web 不在浏览器中持久化回执或短标签；提交响应丢失后重新打开仍能从服务端恢复撤销入口。
- `POST /api/memory/workspaces/:workspaceJid/consolidate/preview`
  仅工作区所有者可手动调用，无需请求体。按最近更新顺序扫描最多 500 条 `active` 记忆，
  过滤后用工作区模型连接分析最多 200 条（序列化数组最多 80,000 字符），记录模型用量，不改记忆。
  宿主调用不传工作区自由填写的环境变量或请求头。容器工作区自定义的模型地址不用于宿主分析。
  计费检查未通过返回 HTTP 402 `billing_access_denied`。同一进程内同一工作区有预览在途时
  返回 409 `preview_in_progress`，不再次调用模型。模型超时（180 秒）返回 504 `preview_timeout`。
  返回 `workspaceJid`、`storeRevision`、`scannedCount`（扫描数）、`analyzedCount`（送模型条数）、
  `truncated`（因扫描、条数或字符上限未覆盖全部）、`filteredSecretCount`（过滤的敏感记忆和建议合计）、
  `summary`、`model` 和 `suggestions`（最多 12 条，每条的单独应用请求不超过 48 KiB）。
  建议包含 `id`、`category`（duplicate/conflict/outdated）、`action`、`reason`、
  带 `expectedRevision` 的 `sourceItems` 和 `proposedItem`。
- `POST /api/memory/workspaces/:workspaceJid/consolidate/apply`
  仅所有者提交已确认的 `{ operations: [...] }`（1–50 条，总请求上限 64 KiB）。
  每条包含 `category`、`action`、`sources: [{ itemId, expectedRevision }]`、
  `proposedItem`，可附 `id` 和 `reason`。update 更新一条，merge 将至少两条合入第一条，
  两者提供 `{ kind, title, content }`。forget 遗忘一条，建议值为 null。
  返回 `storeRevision`、`applied`、`conflicts` 和 `rejected`。逐操作原子校验全部来源，
  任一版本冲突则跳过整个操作。merge 要求来源的 `validFrom`、`validUntil`、`expiresAt`
  分别相同，否则以 `incompatible_validity_window` 拒绝。有唯一的 `canonicalKey` 时保留在第一条上，
  不同键的合并以 `incompatible_canonical_key` 拒绝。每项 `applied` 返回 `undoId`，与客户端建议 `id` 无关。
- `POST /api/memory/workspaces/:workspaceJid/consolidate/undo`
  仅接受 `{ undoId }`，按一项已应用的操作撤销，不调用模型。服务端在同一事务里核对操作人和全部来源的
  版本、状态及删除记录，再从原修订恢复原条目，保留原 ID、有效期和 `canonicalKey`，刷新搜索与召回索引。
  合并的主条目和被遗忘的所有次条目一并恢复。撤销追加新修订和审计，不回退版本号，返回
  `{ storeRevision, restoredItemIds }`。操作不存在或不属于当前工作区和主人返回 404；已撤销、
  条目已变更或键已被占用返回 409，整项不写入。普通 `PATCH` 仍不能恢复已删除条目。

### 读取与搜索

- `GET /api/memory/workspaces/:workspaceJid/items`
  - Query：`status`、`kind`、`limit=1..100`、`cursor` 均可选。
  - 返回 `{ storeRevision, items, nextCursor }`。
- `GET /api/memory/workspaces/:workspaceJid/items/search`
  - Query：必填 `q`，可选 `kind`、`limit=1..100`。
  - 返回 `{ storeRevision, hits: [{ item, rank, snippet }] }`。
- `GET /api/memory/workspaces/:workspaceJid/items/:itemId`
  - 返回 `{ storeRevision, item }`。
- `GET /api/memory/workspaces/:workspaceJid/items/:itemId/versions`
  - Query：可选 `limit=1..100`、`cursor`。
  - 返回 `{ storeRevision, itemId, versions, nextCursor }`，按 revision
    从新到旧排列。

`kind` 为 `fact | decision | lesson | open_loop`。`status` 为
`active | proposed | conflicted | superseded | deleted`。Memory item 的主要字段：

```json
{
  "id": "mem_...",
  "workspaceJid": "web:...",
  "kind": "decision",
  "title": "采用 SQLite",
  "content": "Workspace Memory 以 SQLite 为唯一真相源。",
  "canonicalKey": "memory-store",
  "status": "active",
  "importance": 0.9,
  "confidence": 1,
  "validFrom": null,
  "validUntil": null,
  "expiresAt": null,
  "revision": 2,
  "createdAt": "2026-07-28T08:00:00.000Z",
  "updatedAt": "2026-07-28T09:00:00.000Z",
  "deletedAt": null,
  "provenance": {
    "sourceType": "web_user",
    "sourceId": null,
    "sessionId": "session-id",
    "observedAt": "2026-07-28T08:30:00.000Z"
  }
}
```

Version 还包含 `changeType: create | update | forget` 和
`actor: { type, id }`，用于展示修订来源；历史版本不可通过 API 原地修改。

### 创建、编辑与忘记

- `POST /api/memory/workspaces/:workspaceJid/items`
- `PATCH /api/memory/workspaces/:workspaceJid/items/:itemId`
- `DELETE /api/memory/workspaces/:workspaceJid/items/:itemId`

创建请求必须包含 `kind` 和非空 `content`，可以包含 `title`、`canonicalKey`、
`status`、`importance`、`confidence`、有效期字段、`provenance` 和
`idempotencyKey`。Web 客户端不能提交 `sourceType` 或 writer 身份；服务端根据认证
上下文生成它们。示例：

```json
{
  "kind": "lesson",
  "title": "迁移前先验证备份",
  "content": "恢复演练通过后再切换生产数据。",
  "importance": 0.8,
  "provenance": {
    "sessionId": "session-id",
    "observedAt": "2026-07-28T08:30:00.000Z"
  },
  "idempotencyKey": "client-generated-stable-key"
}
```

PATCH 至少包含一个可修改的 Memory 字段，并必须携带当前
`expectedRevision`。DELETE 表示“忘记”：写入 tombstone/修订历史，而不是删除来源
Session；请求体必须包含 `expectedRevision`，可选 `reason`、`provenance` 和
`idempotencyKey`。

```json
{
  "expectedRevision": 2,
  "reason": "Outdated product decision",
  "provenance": {
    "observedAt": "2026-07-28T10:00:00.000Z"
  }
}
```

POST、PATCH 和 DELETE 均返回
`{ storeRevision, item, replayed }`；GET item 返回相同 wrapper，但不含
`replayed`。`replayed` 表示服务端按相同 idempotency key 返回了已有写入结果。

`canonicalKey` 规范化后（忽略大小写、全半角和空格/`_`/`-`）已被另一条 active 条目
使用时（Agent 提议还包括另一条 proposed 条目），创建或改 key 返回 409：

```json
{
  "error": "memory_duplicate",
  "message": "An active memory already uses this canonical key: ...",
  "existing": {
    "id": "wmi_...",
    "kind": "fact",
    "title": "部署流程",
    "status": "active",
    "revision": 3
  }
}
```

### 待确认的记忆

含非 owner 输入的轮次和自动化运行创建的记忆以 `status: "proposed"` 保存，不参与召回、
目录和搜索。开启 `requireGroupMemoryApproval` 后，含群聊、群话题或类型未知的 IM
输入的轮次也遵循此规则，即使所有输入都来自 owner。这些轮次只能修改或忘记待确认条目。
`GET .../items?status=proposed` 列出提议。owner 可通过以下两个接口处理提议。

- `POST /api/memory/workspaces/:workspaceJid/items/:itemId/confirm`
- `POST /api/memory/workspaces/:workspaceJid/items/:itemId/reject`

请求体 `{ expectedRevision, idempotencyKey?, reason?, provenance? }`（`reason` 只用于
reject），返回 `{ storeRevision, item, replayed }`。confirm 把条目改为 active，
reject 写入 tombstone；审计事件分别记为 `confirm`、`reject`。带相同
`idempotencyKey` 重发返回已有结果（`replayed: true`）。owner 用 PATCH 编辑一条提议
也会把它变为 active；创建和 PATCH 都不接受 `status: "proposed"`（400）。条目已不是
proposed 时
返回 409 `not_proposed`，revision 过期返回 409 `revision_conflict`，确认时同一
canonical key 已有 active 条目返回 409 `memory_duplicate`。

并发编辑使用 compare-and-set。`expectedRevision` 过期时返回：

```json
{
  "error": "revision_conflict",
  "currentRevision": 3,
  "storeRevision": 9
}
```

客户端必须保留用户草稿并让用户显式加载最新版，不能盲目重试覆盖。相同
idempotency key 被不同请求复用时返回 409 `idempotency_conflict`。校验失败返回
400；无权访问和不存在统一返回 404，避免泄露 Workspace 是否存在。

旧的 `/api/memory/sources`、`/api/memory/search`、`/api/memory/file` 和
`/api/memory/global` 已退役并返回 410。旧文件只保留用于显式离线导出/迁移，
Web 和 Runtime 不再把它们当作第二个可写真相源。

完整产品边界与交互约定见
[Workspace Memory v2](workspace-memory-v2.md)。

## 用量与计费

用量：

- `GET /api/usage/stats`：`breakdown=none` 时不返回逐行明细（`breakdown`
  为空数组），汇总、按日数据和归因不变；默认仍返回明细以兼容旧客户端
- `GET /api/usage/models`
- `GET /api/usage/filters`：只计算归因列表
- `GET /api/usage/records`
- `GET /api/usage/export.csv`
- `GET /api/usage/cache`：与 `/stats` 相同的筛选参数，返回提示缓存命中率
  `{ window, semantics: 'anthropic', summary, daily[], models[], connections[] }`；
  每行含 `inputTokens`、`cacheCreationTokens`、`cacheReadTokens` 和
  `hitRate = cacheRead ÷ (input + cacheCreation + cacheRead)`（无提示 Token 时为
  `null`）。`daily[].date`、`models[].model`、`connections[]` 的 `connectionId`
  （未记录连接时为 `null`）与 `name`（连接已删除时为 `null`）。按 Anthropic 用量语义
  计算（input 不含缓存）；网关把缓存计入 input 时命中率偏低

以上接口支持 `from`/`to`（`YYYY-MM-DD`）。显式起止日期须成对给出，范围包含首尾两天，
最多 365 天。参数不合法时返回 400
`{ error, code: 'INVALID_USAGE_QUERY', field: 'from' | 'to' | 'range' }`，`error` 是中文提示。

- `GET /api/usage/users`

计费用户侧：

- `GET /api/billing/status`
- `GET /api/billing/plans`
- `GET /api/billing/my/subscription`
- `GET /api/billing/my/balance`
- `GET /api/billing/my/usage`
- `GET /api/billing/my/usage/daily`
- `GET /api/billing/my/transactions`
- `GET /api/billing/my/quota`
- `GET /api/billing/my/access`
- `POST /api/billing/my/redeem`
- `PATCH /api/billing/my/auto-renew`
- `POST /api/billing/my/cancel-subscription`

计费管理接口位于 `/api/billing/admin/*`，统一要求 `manage_billing`。

## 管理、监控与问题报告

管理：

- `GET|POST /api/admin/users`
- `PATCH|DELETE /api/admin/users/:id`：改自己的密码（`password` 且目标是自己）要同时给
  `current_password`，错误或缺失返回 400 `CURRENT_PASSWORD_INCORRECT` 并计入登录限流；停用或删除
  会作废该用户待用的二次验证登录 challenge
- `POST /api/admin/users/:id/restore`
- `DELETE /api/admin/users/:id/sessions`
- `DELETE /api/admin/users/:id/2fa`：清除他人的二次验证与恢复码（丢失验证器时的恢复路径，不动通行密钥），
  写审计 `mfa_reset`；不能用于自己。用户列表的每行带 `two_factor_enabled` 和 `passkey_count`
- `DELETE /api/admin/users/:id/passkeys`：删除他人的全部通行密钥并作废其进行中的注册 challenge，
  返回 `{ success, removed }`，
  有删除时写审计 `passkeys_revoked`；权限与重置二次验证相同，不能用于自己（自己的在设置里删）
- `GET /api/admin/permission-templates`
- `GET|POST /api/admin/invites`
- `DELETE /api/admin/invites/:code`
- `GET /api/admin/audit-log`
- `GET /api/admin/audit-log/export`

监控：

- `GET /api/health`，Public
- `GET /api/build`，Public：返回当前部署的前端构建标识 `{ id, builtAt }`（读自
  前端构建产物中的 build.json，由 `web/vite.config.ts` 写入，每次请求按文件 mtime
  刷新，无需重启后端）；构建产物缺失或损坏时两个字段为 `null`。`id` 是构建产物
  的内容哈希，同一份前端源码重新构建时不变，不含版本号或提交。已打开的页面在
  WS 连接/重连、回到前台和每 30 分钟比较一次，`id` 不同且服务端 `builtAt` 更新
  时提示刷新
- `GET /api/status` 返回系统和会话状态。`deploymentMode` 为 `single_user_host`（单人宿主机）或
  `multi_user`（多人）。前者跳过 Docker 探测，`dockerRequired` 和 `dockerImageExists` 为 `null`。
  多人模式下没有容器工作区时 `dockerRequired` 为 `false`。
  - `groups[]` 中 `queryInFlight` 表示正在执行一轮。`active` 表示有运行进程，包括保温中的进程。
    页面按运行中、排队中、保温中、空闲的顺序展示。运行中的会话也可以有排队任务。
  - `pendingTasks` 是该会话排队的任务数。`pendingMessages` 是兼容字段，等于 `pendingTasks > 0`。
    `queueLength` 是调度器等待集合的大小，按可见范围过滤。页面按 `pendingTasks > 0` 的可见行数
    展示有排队任务的会话数，包括运行中又有后续任务的会话。
  - `executionMode` 为 `host` 或 `container`，优先取进程实际模式。`activeContainers`、
    `activeHostProcesses`（仅管理员）和 `activeTotal` 统计进程，包含保温进程。
    容器并发按 `executionMode='container'` 且 `queryInFlight=true` 的会话数与 `maxConcurrentContainers` 比较。
  - `workspaceName`、`workspaceFolder`、`sessionId` 和 `sessionName` 仅在有工作区访问权时提供。
    只有 `kind='conversation'` 且工作区标识和目录匹配的会话才提供跳转。工作区自身、`spawn`、
    `task` 和失配记录的会话字段与跳转目录为 `null`。空标题返回 `null`。
    仅在 `workspaceFolder` 和 `sessionId` 都存在时生成聊天链接。无权访问时 `groupFolder` 也为 `null`，
    `containerName` 和 `displayName` 中的目录段以 `…` 代替。
- `GET /api/status/groups` 供聊天页恢复运行态，按相同权限返回 `jid`、`active`、`pendingMessages`、
  `queryInFlight` 和 `queryId`，不查询名称，不做 Docker 与版本探测。
- `POST /api/status/groups/:folder/switch-provider`
- `GET /api/status/channel-outbox/uncertain`
- `POST /api/status/channel-outbox/:id/resolve`
- `POST /api/docker/pull`：单人宿主机模式下 409 `SINGLE_USER_HOST`

Agent 镜像只由 `main` 分支的 GitHub Actions 构建并发布。该接口仅在运行主机上执行
`docker pull` 更新已发布镜像，不在用户机器上编译镜像。

投递结果不确定的 outbox 记录会围栏住整个 Turn，运行时无法自行判定，只能由人工
确认后放行。`resolve` 使用 `expectedRevision` 做 compare-and-set，取值为
`delivered`（需要 `providerMessageId`）或 `failed`；revision 过期返回 409，
调用方必须重新读取后再决定，不能盲目重试。列表不返回 payload。

问题报告：

- `GET /api/bug-report/capabilities`
- `POST /api/bug-report/generate`
- `POST /api/bug-report/submit`

目录浏览：

- `GET|POST /api/browse/directories`；目标在工作区根目录（当前的或有工作区记录的旧根目录）
  里面时返回 403 `{ error, code: "WORKSPACE_ROOT_FORBIDDEN" }`

## WebSocket

`/ws` 在 Upgrade 时校验 Origin 和会话（Cookie 或 Bearer，规则与 HTTP 相同）。

客户端主要操作：

- `send_message`：正文、附件和 `followUpBehavior` 与 `POST /api/messages` 按同一个 schema
  校验，`agentId` 不做 UUID 校验，`clientMessageId` 被忽略、不做去重。每条 WebSocket
  消息（整段 JSON）不能超过 8 MiB（`src/web.ts` 的 `maxPayload`），超出时服务端以 1009
  关闭连接，这条消息不会入库；base64 编码后一张接近 5 MiB 的图片就占去大半。发送图片，
  尤其是多张图片，请用 `POST /api/messages`。
- `terminal_start`
- `terminal_input`
- `terminal_resize`
- `terminal_stop`
- `presence`，`{ visible, chatJid, agentId }`：页面是否可见、正在看哪个会话；可见时约每 25 秒
  重发，服务端 60 秒内未收到即视为不在看。用于决定是否发系统通知，访客连接忽略

服务端主要事件：

- `new_message`
- `agent_reply`
- `typing`
- `status_update`
- `stream_event`
- `stream_snapshot`，连接建立时推送进行中回合的快照（含推理文本尾部、推理计时、
  活动工具、子 Agent 状态、轨迹，以及主动模式 Web 回合已发的进展 `progress`）
- `active_run_snapshot`，连接建立时推送；`usageLimitWaits[]`
  （`{ chatJid, agentId?, resumeAt, waitCount }`）列出正在等待用量重置的会话
- `usage_limit_wait`，`{ chatJid, agentId?, resumeAt, waitCount? }`：会话开始等待
  用量重置；`resumeAt: null` 表示等待结束
- `agent_status`，会话状态更新带 `sourceKind`，对应列表中的 `source_kind`。删除通知或记录缺失时
  省略；字段缺省不覆盖已有来源，显式 `null` 表示没有来源。
- `terminal_output`
- `terminal_started`
- `terminal_stopped`
- `terminal_error`
- `docker_pull_log`
- `docker_pull_complete`

精确联合类型和字段以 `src/web.ts`、`src/types.ts` 与 `shared/stream-event.ts` 为准。

### 断线恢复

客户端在查询串里带 `resume=1`（或带 `afterSeq`）声明支持续传。没有声明的连接（包括本项目的 Web）
与没有这项功能时完全一样：帧里没有 `seq`，没有 `ws_resume_ack`，不协商压缩，服务端也不为它
缓冲任何东西。声明了的连接协商 `permessage-deflate`（1 KiB 以下的帧不压缩，两端都不保留上下文）。

用户的第一个续传连接建立时，服务端给该用户开一条帧流：此后每一条发给该用户的广播都带
单调递增的 `seq`，断线期间也照常编号和保留；同一用户的多个续传连接拿到同一个 `seq`。只有该
用户真正会收到的帧才占号，客户端把跳号当作缺口处理。连接建立时直接发送的快照、`pong` 和终端帧
不属于帧流，没有 `seq`。帧流有自己的 `streamId`；该用户没有续传连接超过约 5 分钟后帧流结束，
下次连接换一条新流、`seq` 从 1 重新计数，服务重启也是如此。

保留的上限：每个用户最近 4096 帧、5 分钟、4 MiB，全部用户合计 64 MiB（按字符串在内存里可能占用的
大小计，每个 UTF-16 单元 2 字节），超出时丢掉最旧的帧；单帧超过 128 KiB 的只占号不保留。

首次连接用 `/ws?resume=1`，重连用
`/ws?resume=1&afterSeq=<最后处理的 seq>&streamId=<上次 ack 的 streamId>`。每个续传连接建立后都会
收到恰好一条 `ws_resume_ack`，排在补发的帧之后：

```json
{
  "type": "ws_resume_ack",
  "streamId": "0d4c6c2e-6a51-4f0e-9a0b-7f5d8f2b9c11",
  "afterSeq": 42,
  "latestSeq": 45,
  "replayed": 3,
  "gap": false
}
```

- `streamId`：当前帧流的标识，只做相等比较，客户端保存下来供下次连接带上；`seq` 只在它所属的
  帧流里有意义，广播帧本身不带 `streamId`。
- `afterSeq`：客户端带来的位置；没带时等于 `latestSeq`。
- `latestSeq`：当前帧流里发给该用户的最大 `seq`，还没有帧时为 0。
- `replayed`：在 ack 之前补发的帧数，这些帧与实时帧格式相同。
- `gap`：为 `true` 时 `afterSeq` 之后有帧没能补上，客户端应经 REST 重新拉取，然后以
  `latestSeq` 和 `streamId` 作为位置。服务端不会静默缺帧。

`gap` 的判定：

| 情形                                                            | 补发                         | `gap`   |
| --------------------------------------------------------------- | ---------------------------- | ------- |
| 没带 `afterSeq`                                                 | 不补发                       | `false` |
| `streamId` 没带或与当前不同（服务重启、帧流已结束）             | 不补发                       | `true`  |
| `afterSeq` 大于 `latestSeq`，或不是非负整数                     | 不补发，或补发仍保留的帧     | `true`  |
| `afterSeq` 之后有帧因数量、时间、大小上限没有保留               | 补发仍保留的帧               | `true`  |
| `afterSeq` 之后有帧按当前权限不能再给该用户看（见 ACL 矩阵 §7） | 补发其余的帧                 | `true`  |
| `afterSeq` 之后有帧的内容已撤下（见下）                         | 补发其余的帧                 | `true`  |
| 其余                                                            | 补发 `afterSeq` 之后的全部帧 | `false` |

内容撤下之后不再补发：删除消息、`/clear`、`/fresh`、删除会话或工作区、重建工作区、撤回或取消输入（包括
`/break` 取消的排队输入），以及改变工作区的回复模式或过程可见性时，服务端丢掉所有用户缓冲里这个
工作区的帧。
