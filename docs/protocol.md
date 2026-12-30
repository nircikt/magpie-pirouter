# PiRouter 协议与逆向记录

基线日期：2026-12-30（北京时间）。所有结论都标注了证据等级：

- **verified**：当日用真实 API key 或公开端点活体实测（不含 key）。
- **documented**：来自 `pirouter.ai/docs/*.md`、`/llms-full.txt`、`/openapi.json`。
- **inferred**：从官网 SPA 的 JS bundle / server function 静态分析得到，未带会话活体验证。

## 1. 主机

| 主机 | 用途 | 证据 |
|---|---|---|
| `https://api.pirouter.ai` | 模型网关（OpenAI / Anthropic / Gemini 三协议统一入口） | verified |
| `https://app.pirouter.ai` | 控制台 SPA（TanStack Start + better-auth + Cloudflare Turnstile） | verified（SSR HTML + 103 个 JS chunk） |
| `https://pirouter.ai` | 官网 / 文档 / `events/*.md` / `api/free-quotas` | verified |

## 2. 鉴权（verified + documented）

- 请求头：`Authorization: Bearer sk-pi-…`，或 `X-Api-Key: sk-pi-…`；两者同时出现时以 `Authorization` 为准。
- `x-goog-api-key` **不**被读取（Gemini 客户端走本网关时必须换成 `Authorization` 或 `X-Api-Key`）。
- 可选头：`X-Pi-Session-Id`、`X-Title`、`HTTP-Referer`、`X-Pi-Client-Request-Id`。
- 响应头：`X-Pi-Trace-Id`（每个响应都有）、`X-Pi-Provider`、`X-Pi-Model`、`X-Pi-Upstream-Model`、`X-Pi-Upstream-Request-Id`、`Retry-After`（429 必带）。
- CORS：`Access-Control-Allow-Origin: *`。
- 401 实测三种：无 key → `invalid_api_key`；坏 key → `api_key_not_found`；吊销/过期另有 `api_key_revoked` / `api_key_expired`（文档码表）。

## 3. 端点矩阵

| 方法与路径 | 状态 | 证据 |
|---|---|---|
| `POST /v1/chat/completions` | OpenAI Chat Completions（流式 + 非流式） | verified（429/402 等错误体实测；文档） |
| `POST /v1/responses` | OpenAI Responses API | documented（模型 `supported_endpoints`） |
| `POST /v1/messages` | Anthropic Messages API | documented（模型 `supported_endpoints`） |
| `POST /v1/images/generations` | OpenAI 生图 | documented（模型 `supported_endpoints`） |
| `POST /v1/images/edits` | OpenAI 图像编辑（multipart） | documented |
| `POST /v1beta/models/{model}:generateContent` / `:streamGenerateContent` | Gemini 协议 | documented |
| `GET /v1/models` | 公共可读，63 个模型 | verified |
| `GET /v1/models/{id}` | 单模型详情 | verified |
| `GET /v1/models/{id}/endpoints` | 别名、能力、协议、渠道、折扣价 | verified（63 个模型全抓） |
| 其它路径 | 404 `{ error: { code: "not_found" } }`（如 `/v1/embeddings`、`/v1/me`、`/v1/audio/*`） | verified / documented |

模型 id 形如 `openai/gpt-6.2-sol-free`、`anthropic/claude-sonnet-5`、`google/gemini-nano-banana-3`（含 `/`）。多数模型有别名（`/endpoints` 的 `aliases`，共 88 条，例如 `gpt-6.2-sol-free`、`gpt-6.2-sol:free`、`openai/gpt-6.2-sol:free` → `openai/gpt-6.2-sol-free`）。

## 4. 模型目录（2026-12-30 快照，verified）

- 共 63 个模型：55 个当前有可用渠道，8 个 `supported_endpoints` 为空（当前无可用 provider，插件标 `status: "deprecated"`）：`anthropic/claude-fable-5.1`、`anthropic/claude-fable-5.2`、`anthropic/claude-haiku-5.5`、`anthropic/claude-opus-5.5`、`anthropic/claude-sonnet-5`、`anthropic/claude-sonnet-5.5`、`openai/gpt-5.6-terra`、`openai/gpt-6.2-astra-free`。
- 家族：OpenAI GPT-5.x / 6.x（含 3 个 `-free` 槽）、Anthropic Claude Fable/Haiku/Opus/Sonnet、Google Gemini 3.1–4.x + `gemini-nano-banana-*`、`google/gemini-*-image`、`microsoft/mai-image-*`、`openai/gpt-image-2*`、`bytedance/seed-2.1-*`、`deepseek/deepseek-v4*`、`moonshotai/kimi-k3.1-pro`、`xai/grok-4.6/4.7`、`z-ai/glm-5.2/5.3*`。
- 图像生成类（输出模态仅 `image`）：`google/gemini-3-pro-image`、`gemini-3.1-flash-image`、`gemini-3.1-flash-lite-image`、`gemini-nano-banana-2.1`、`gemini-nano-banana-3`、`microsoft/mai-image-2.6(-flash)/2.7(-flash)`、`openai/gpt-image-2`、`gpt-image-2.5-flare/sunburst`、`gpt-image-2.6-flare/sunburst`。
- 价格字段为 USD / token 的十进制字符串（`pricing.prompt` 等）；快照换算为 USD / 百万 token 写进 `cost`。免费模型在 `/v1/models` 里仍显示 list price，真正的 $0 体现在 `/endpoints` 的 `discount.percent_off = 100` 与 endpoint `pricing = "0"`。

### 免费模型（verified + documented）

- 活动 `events/newyear.md`：2026-12-29 ～ 12-31「3 Free Days」。
  - `openai/gpt-6.2-sol-free`：面向全体账号；截至 2026-12-31 23:59:59（CST）折扣 100%。
  - `openai/gpt-6.3-astra-free`：仅 Tier 2+ 可用；实测普通 key 调它返回 `403 model_tier_not_allowed`。
- 免费额度是 **workspace 级每日额度**，次日 00:00（CST）重置；用完返回 `429 model_workspace_quota_exceeded`，带 `Retry-After`（实测 `59247` 秒 ≈ 到次日零点）；活动文档明确 paused/exhausted **不会**回落到付费。
- `openai/gpt-6.2-astra-free`：`/v1/models` 里仍列着，但调用返回 `404 model_not_found`（已下线，旧 Astra 活动已结束）。
- 实测当天（2026-12-30）用户已有 key 的状态：`gpt-6.2-sol-free` 免费日额度已耗尽（429）；`gpt-6.2-sol` 返回 `402 insufficient_balance`。

## 5. 错误信封与码表（verified 错误体 + documented 码表）

统一形状：`{"error":{"message":"…","type":"…","code":"…"}}`（Anthropic/Gemini 路径在 provider 级 4xx 时可能保留协议自身形状）。

| HTTP | code | 含义 | 插件映射 |
|---|---|---|---|
| 400 | `invalid_request` / `context_length_exceeded` | 请求非法 / 超上下文 | 原状态 + 原 code 透传 |
| 401 | `invalid_api_key` / `api_key_not_found` / `api_key_revoked` / `api_key_expired` | API key 无效 | 401 `session_expired` + `x-magpie-sign-in: expired` |
| 402 | `insufficient_balance` | 余额不足 | **429 `insufficient_balance`** + `余额不足` 文案 + `Retry-After`（默认 3600）+ `kept` |
| 403 | `workspace_required` / `model_tier_not_allowed` | 缺工作区 / 账号等级不够 | 403 原 code + `kept`（不杀账号） |
| 404 | `model_not_found` / `no_eligible_provider` / `not_found` | 模型下线 / 无渠道 / 路径不存在 | 前两者 → 404 `model_unavailable` + `kept`（只搁置该模型） |
| 422 | `validation_failed` | 参数校验失败 | 422 透传 |
| 429 | `rate_limited` / `workspace_rpm_exceeded` | 限流（workspace 共享 RPM） | 429 原 code + `Retry-After`（默认 15）+ **不含**欠费词（网关 failRate → 退避重试） |
| 429 | `model_workspace_quota_exceeded` | 免费/模型日额度用尽（**文档码表未列，实测新增**） | 429 原 code + `Retry-After` + `余额不足` 文案（网关 failCredit → 立即透传不重试） |
| 500 | `internal_error` | 内部错误 | 原状态 `upstream_error` |
| 503 | `workspace_rpm_unavailable` / `model_tier_unavailable` / `provider_unavailable` | 控制面/渠道暂不可用 | 503 `upstream_error` |
| 504 | `upstream_timeout` | 上游超时 | 504 `upstream_error` |
| 上游原状态 | `upstream_error` | 渠道自身错误（保留上游状态，可能是 4xx） | 按状态落入上面分支 |

行为约束（documented）：不允许自动重试 402；计费 POST 绝不自动重试；429 恒带 `Retry-After`。

## 6. 控制台（inferred，静态分析 + 未登录探针）

- 前端：TanStack Start（SPA） + better-auth + Cloudflare Turnstile（sitekey `0x4AAAAAAEMH9dt4TntpNglS`，`https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit`）。
- 数据接口：`/_serverFn/<64 位 hex>` server function（seroval 编码；未登录 GET 返回 `{"error":{"code":"unauthenticated"}}`；缺少 `Origin`/`x-tsr-serverFn` 时 403）。`/api/auth/get-session` 未登录 200 `null`。
- 登录入口：
  - 邮箱 OTP：`emailOtp.sendVerificationOtp({ email, type: "sign-in", fetchOptions: { body: { turnstileToken, termsAccepted: true } } })` → `signIn.emailOtp({ email, otp })`。
  - GitHub / Google OAuth：`signIn.social({ provider, fetchOptions: { body: { turnstileToken, termsAccepted: true } } })`。
  - 两者都必带 Turnstile token；注册/建 API key（action `api-key-create`）也需要 Turnstile，且会校验 `termsAccepted`。
  - 错误码：`HUMAN_VERIFICATION_FAILED`、`TERMS_REQUIRED`、`ACCOUNT_SUSPENDED`、`OTP_SEND_FAILED`、`PLUS_ALIAS_NOT_ALLOWED`、`EMAIL_ALIAS_ALREADY_REGISTERED`、`OTP_EXPIRED`、`TOO_MANY_ATTEMPTS`、`disposable_email`。
- 结论：无头插件无法自动完成登录或建 key；**插件只实现 API key 入口**（用户在控制台自行建 key 后粘贴）。这不是遗漏，而是被 Turnstile 挡死的可选入口，已在 `index.mjs` 的 `auth.methods` 注释里登记。
- 钱包形状（credits chunk）：`{ available, held, gift, bonus, topup }`；limits 快照：`{ tiers, effective_tier, paid_consumption_nano, remaining_nano, rpm_limit, next_tier, mode: "lock"|"floor", review_required, auto_tier }`；成就：用量里程碑 + chest（最高 $20 Gift Credits，T+1 结算，需在控制台 claim）。这些只存在于控制台会话里，API key 读不到，因此插件不实现 `usage()` 额度卡片（不编造 0 额度）。

## 7. 插件实现对照

| 关注点 | 实现 |
|---|---|
| provider id | `pirouter`（与旧手配 provider `piroute`、社区 `LynxMeng/magpie-pirouter` 的 `pirouter-astra-free` 不冲突） |
| Base URL | `https://api.pirouter.ai/v1` |
| 协议提示 `npm` | `@ai-sdk/openai-compatible`（走 Chat Completions；响应/消息/Gemini/生图路径在 relay 白名单里照样放行） |
| 路径白名单 | `POST /v1/chat/completions`、`/v1/responses`、`/v1/messages`、`/v1/images/generations`、`/v1/images/edits`、`/v1beta/models/*:generateContent/*:streamGenerateContent`；`GET /v1/models`、`/v1/models/*`；其余本地 404 `not_supported`、零出网 |
| 主机白名单 | 仅 `https://api.pirouter.ai`（无端口、无 userinfo），其余 502 `kept`、零出网 |
| 模型目录 | 动态 `GET /v1/models`（TTL 成功 10min / 失败 30s / inflight 去重 / 按 key 哈希隔离，最多 64 条）+ 63 模型静态快照兜底（`Symbol.for("magpie.fellBack")` + `fellBackWhy`） |
| 别名 | 静态别名表 88 条；JSON 请求体里的 `model` 命中别名时改写为规范 id（不改写则保持原始字节，不动 prompt cache 签名）；multipart 不解析 |
| 免费模型 | `-free` 后缀或快照 `free: true` → `free: true`、`cost {input:0, output:0}`、`tag: "免费"` |
| 已下线模型 | 静态快照 `deprecated: true` → `status: "deprecated"`（55 个 active 进 config，63 个进运行时目录） |
| 错误归一 | 见 §5 与 `ERROR-CODES.md`；所有错误是真实 HTTP 状态码，不把错误吞成 200 |
| 重试 | POST 从不重试（插件层 1 次出网）；GET 仅在传输层瞬态错误（ECONNRESET/ECONNREFUSED/ENOTFOUND/EAI_AGAIN/socket hang up）重试 1 次（间隔 250ms） |
| 超时 | 推理请求 TTFB 180s、读接口 TTFB 20s、流式空闲 180s（只认真实 `data:` 帧续期）、错误体读取 15s + 64 KiB 上限 |
| 凭据 | `type: "api"`，`auth.key` 存顶层；`sk-pi-` 前缀仅作提示不强制 |

## 8. 未能验证 / 已知边界

- 控制台登录后的页面数据（credits / limits / achievements）只做了静态分析，未用登录会话活体验证（无会话 cookie）。
- `/v1/responses`、`/v1/messages`、`/v1/images/*`、Gemini 路径没有做过 200 活体（免费额度已耗尽、余额不足）；它们的可用性依据是 `/v1/models/{id}/endpoints` 的 `supported_endpoints` 与文档，relay 对这些路径做的是不解析、不改写、直接透传。
- 图像生成模型在 magpie 宿主里按 `capabilities.output.image` 暴露；宿主是否会把生图请求路由到 `/v1/images/generations` 由宿主决定，relay 已放行该路径。
- 流式空闲超时（180s）只用代码路径审阅与短超时等价测试覆盖，没有真实等待 180s。