# 升级处理 Webhook 约定

飞书回复卡片可以带一个「升级处理」按钮（默认文案「发起 Oncall」，可改）。用户点击后，
HappyClaw 把这次问答以签名 JSON 发给你配置的 HTTPS 地址；接收方创建工单、拉群或做任何
自己的事，把群链接或说明返回，HappyClaw 回复在原卡片下。HappyClaw 不关心接收方是什么系统。

## 1. 启用条件

按钮配置在飞书渠道账号上（设置 → 渠道账号 → 账号菜单「升级处理按钮」，或
`PUT /api/channel-accounts/:id/escalation`，见 [API](API.md)）：

| 字段          | 说明                                                             |
| ------------- | ---------------------------------------------------------------- |
| `enabled`     | 默认关闭。启用前必须有 `endpoint` 和签名密钥                     |
| `chatIds`     | 群白名单，`oc_` 开头的群 ID，最多 500 个。不在名单内的群没有按钮 |
| `buttonLabel` | 按钮文案，最多 20 个字，留空为「发起 Oncall」                    |
| `endpoint`    | 接收地址。只接受 `https`，不能带用户名密码或 `#` 片段            |
| `secret`      | 签名密钥，16–256 个字符。加密保存，API 只返回 `secretConfigured` |

按钮只出现在**已结束的最终回复卡片**上，且仅限：

- 白名单内的**群聊**（私聊没有按钮）；
- 没有开启**团队模式**的群（v1 不支持：团队模式的群里只有路由会话发言）。

点击者必须通过该群的响应对象（`audience_mode`）检查，规则与在群里发消息相同。卡片、群和账号
三者不一致、回复尚未结束、找不到问答记录时点击会得到提示，不发请求。

## 2. 请求

`POST <endpoint>`，超时 20 秒，**不跟随重定向**（301/302 视为失败）。

请求头：

| 头                            | 说明                                                                   |
| ----------------------------- | ---------------------------------------------------------------------- |
| `content-type`                | `application/json; charset=utf-8`                                      |
| `x-happyclaw-event`           | 固定 `escalation.requested`                                            |
| `x-happyclaw-timestamp`       | 发送时刻的 Unix 秒                                                     |
| `x-happyclaw-idempotency-key` | 幂等键，见第 5 节                                                      |
| `x-happyclaw-signature`       | `sha256=` + 十六进制 `HMAC-SHA256(secret, "<timestamp>.<原始请求体>")` |

请求体（字段为空时省略，`?` 表示可能缺省）：

```json
{
  "version": 1,
  "event": "escalation.requested",
  "idempotency_key": "esc_3f1c0d9a...",
  "requested_at": "2026-11-06T08:30:00.000Z",
  "requester": {
    "open_id": "ou_xxx",
    "union_id": "on_xxx",
    "user_id": "xxx",
    "email": "alice@example.com",
    "name": "Alice"
  },
  "source": {
    "provider": "feishu",
    "chat_id": "oc_xxx",
    "chat_name": "支持群",
    "question_message_id": "om_xxx",
    "card_message_id": "om_yyy",
    "link": "https://applink.feishu.cn/client/chat/open?openChatId=oc_xxx"
  },
  "workspace": { "folder": "support", "name": "支持" },
  "question": "…",
  "answer": "…"
}
```

- `requester`：`open_id` 一定有；`union_id`、`user_id` 来自卡片回调；`email`、`name` 来自飞书通讯录，
  **尽力获取**（应用没有通讯录权限或接口失败时缺失，不阻塞请求）。
- `question`：触发这条回复的用户消息（一批合并消息取最后一条），最多 8000 个字符；`answer`：回复正文，
  最多 16000 个字符。超出部分截断并以 `…` 结尾。问答取自 HappyClaw 自己的记录，不再调用飞书接口。
- `source.link`：打开该群的飞书 applink（Lark 租户用 Lark 域名），不是消息链接。
- `workspace` 是该群绑定的工作区；未能解析时两个字段为空串。

## 3. 响应

| 响应                                              | 记为       | 点击者看到                                             |
| ------------------------------------------------- | ---------- | ------------------------------------------------------ |
| 2xx，空体或合法 JSON 对象                         | 成功       | 回复内容见下                                           |
| 2xx，体不是合法 JSON 对象或字段不合法             | 结果待确认 | 「结果待确认，可重试」                                 |
| 4xx（408 除外）                                   | 失败       | 「发起失败，可以稍后再次点击重试」，附接收方 `message` |
| 5xx、408、超时、网络错误、重定向、响应体超过 64KB | 结果待确认 | 同上                                                   |

成功体的字段都可省略：

```json
{
  "url": "https://example.com/tickets/42",
  "chat_id": "oc_zzz",
  "message": "已创建工单 #42，值班同学会尽快跟进。"
}
```

- `url`：必须是 `https`，不含用户名密码，最多 2048 字符；
- `chat_id`：`oc_` 开头的群 ID；目前仅记录，不会自动拉人；
- `message`：最多 500 字符，纯文本。

**任何字段不合法就整体视为无法解析**（不会部分采用），这样不会把接收方返回的未知内容发进群。
成功后的回复是 `message` 加 `url`，两者都没有时为「已发起处理。」，以引用方式回复在原卡片下
（话题内的卡片留在该话题）。

## 4. 验签

接收方必须校验签名并检查时间戳（建议只接受 ±5 分钟内的请求），**用收到的原始请求体字节**计算，
不要先解析再序列化。

Node.js：

```js
import crypto from 'node:crypto';

export function verify(secret, headers, rawBody) {
  const timestamp = headers['x-happyclaw-timestamp'];
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  const expected =
    'sha256=' +
    crypto
      .createHmac('sha256', secret)
      .update(`${timestamp}.${rawBody}`)
      .digest('hex');
  const given = String(headers['x-happyclaw-signature'] ?? '');
  return (
    given.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected))
  );
}
```

Shell（`body.json` 为保存下来的原始请求体，密钥从环境变量读，不要写在命令行里）：

```sh
timestamp=1793953800
printf '%s.%s' "$timestamp" "$(cat body.json)" \
  | openssl dgst -sha256 -hmac "$ESCALATION_SECRET" -hex \
  | sed 's/^.* /sha256=/'
```

## 5. 幂等与重试

同一张卡片（账号 + 群 + 这一轮回复）永远使用同一个 `idempotency_key`。HappyClaw 会重发同一个 key 的情形：

- 上一次**失败**或**结果待确认**后，用户再次点击；
- 服务重启时仍在进行中的请求被标为待确认，之后用户再次点击。

**接收方必须按 `idempotency_key` 去重**：同一个 key 再次到达时返回第一次的结果，不要重复建单或拉群。
已经成功的请求，再次点击只会在卡片下重放保存的结果，不会再发请求。

并发点击由数据库事务保证只有一个请求在途（其他点击得到「正在处理中」）；一个请求超过 60 秒
仍未完成，下一次点击可以接管它，仍使用同一个 key。

## 6. 回复的投递

回复走与最终回复相同的可靠投递（Outbox）：用绑定该群的机器人账号身份发送，进程重启后继续，
每次回复有独立的飞书去重 UUID。投递失败只记日志，不影响请求记录。

## 7. 安全说明

- 密钥只存在于加密的账号凭证中，不进日志、不通过 API 返回；轮换密钥时保存新值即可，接收方同步更新。
- 请求地址只接受 `https`，且不跟随重定向；HappyClaw **不过滤内网地址**，配置权在账号所有者，
  请只填你控制的接收方。
- 请求体包含用户问题和回答原文，接收方应按其敏感程度保管。
