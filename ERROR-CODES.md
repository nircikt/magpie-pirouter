# 错误码映射

上游错误信封：`{"error":{"message":"…","type":"…","code":"…"}}`。插件把所有非 2xx 响应转成统一 OpenAI 形状：

```json
{"error":{"message":"…","type":"api_error","code":"…","status":429}}
```

响应头：
- `x-magpie-sign-in: expired` —— 只有 401 真鉴权失败才写；
- `x-magpie-sign-in: kept` —— 其余全部错误；
- `retry-after` —— 所有 429（以及 402 → 429）恒带；
- `x-pi-trace-id` —— 上游给了就回传，方便对照 PiRouter 侧日志。

| 上游 HTTP | 上游 code | 插件 HTTP | 插件 code | sign-in | Retry-After | 备注 |
|---|---|---|---|---|---|---|
| 401 | `invalid_api_key` / `api_key_not_found` / `api_key_revoked` / `api_key_expired` | 401 | `session_expired` | `expired` | — | 该 key 失效，需要重新登录 |
| 402 | `insufficient_balance` | 429 | `insufficient_balance` | `kept` | 上游给了用上游，否则 3600 | 文案含「余额不足」→ 网关 failCredit 立即透传，不自动重试 |
| 403 | `model_tier_not_allowed` | 403 | `model_tier_not_allowed` | `kept` | — | 账号等级不够（如 `gpt-6.3-astra-free` 需 Tier 2+），不标账号失效 |
| 403 | `workspace_required` | 403 | `workspace_required` | `kept` | — | 需要控制台创建的工作区 API key |
| 403 | 其它 | 403 | 原 code 或 `forbidden` | `kept` | — | |
| 404 | `model_not_found` | 404 | `model_unavailable` | `kept` | — | 只搁置该模型，不杀账号 |
| 404 | `no_eligible_provider` | 404 | `model_unavailable` | `kept` | — | 该模型当前没有可用渠道 |
| 404 | `not_found` / 其它 | 404 | 原 code 或 `not_found` | `kept` | — | |
| 400 | `invalid_request` / `context_length_exceeded` | 400 | 原 code | `kept` | — | 原样透传给客户端 |
| 413 / 415 / 422 | `validation_failed` 等 | 原状态 | 原 code 或 `invalid_request` | `kept` | — | |
| 429 | `rate_limited` / `workspace_rpm_exceeded` | 429 | 原 code | `kept` | 上游值，缺省 15 | 文案**不含**欠费词 → 网关 failRate → 退避重试 |
| 429 | `model_workspace_quota_exceeded` | 429 | `model_workspace_quota_exceeded` | `kept` | 上游值（实测 59247 ≈ 次日 00:00 CST），缺省 60，上限 7 天 | 文案含「余额不足」→ failCredit，立即透传不重试 |
| 429 | 其它 | 429 | 原 code 或 `rate_limited` | `kept` | 同 rate 分支 | |
| 5xx | 任意（`internal_error` / `provider_unavailable` / `workspace_rpm_unavailable` / `upstream_timeout` / `upstream_error` …） | 原状态 | `upstream_error` | `kept` | — | 原文与上游 code 写进 message |

## 插件本地错误（不出网）

| HTTP | code | 场景 |
|---|---|---|
| 400 | `invalid_request` | 请求无法构造 / 请求体不可读 |
| 401 | `sign_in_required` | 未登录或 loader 拿不到 key（`x-magpie-sign-in: expired`） |
| 404 | `not_supported` | 不在路径白名单里的端点（如 `/v1/embeddings`、`/v1/messages/count_tokens`） |
| 499 | `request_cancelled` | 客户端已取消 |
| 502 | `upstream_error` | 非 `https://api.pirouter.ai`（或无端口/其它主机）的请求被本地拒绝 |
| 503 | `upstream_error` | 连不上 PiRouter（POST 只出网一次；GET 在瞬态传输错误上重试一次后仍失败） |
| 504 | `upstream_error` | TTFB 超时（推理 180s / 读接口 20s）或 SSE 空闲 180s |

## Retry-After 解析

- 支持秒数（`"120"`、`"0.4"` → 夹到 ≥1）与 HTTP-date（按当前时间算差，过去时间回退默认值）。
- 默认值：一般限流 15s，模型额度 60s，余额不足 3600s。
- 上限 604800s（7 天），避免超大重置窗口撑爆宿主计时器；`0`/负数/乱码一律回退默认值，**429 永远带 `retry-after` 头**。

## 为什么区分两种 429

magpie 网关按**错误体文案**分类 429（不看状态码头）：

- failRate：含 rate/limit 字样且没有欠费词 → 指数退避重试（1s / 2s / 4s）。适合 `rate_limited`、`workspace_rpm_exceeded` 这种很快恢复的限流。
- failCredit：同时命中 credit 词（`余额|欠费|充值|credit|balance`）与 broke 词（`余额不足|欠费|请充值|credits exhausted|insufficient balance|insufficient credit|insufficient funds`）→ 立即透传不重试。适合 `model_workspace_quota_exceeded` 与 `insufficient_balance`：它们要等到次日零点或充值，重试只会白等。

因此本插件在两种 429 上故意写两套文案，测试与 `scripts/check.mjs` 都锁死了这两条措辞约束。