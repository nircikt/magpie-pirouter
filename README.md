# magpie-pirouter

PiRouter（`pirouter.ai`）的 [magpie](https://usemagpie.ai) provider 插件：把 PiRouter 的 OpenAI / Anthropic / Gemini 统一网关接进 magpie，带 63 模型动态目录、免费模型标记、精确错误映射与流式透传。

- provider id：`pirouter`
- Base URL：`https://api.pirouter.ai/v1`
- 登录方式：API key（`sk-pi-…`）
- 零 npm 依赖，Node 22+（magpie 宿主内置运行时）

> 与社区已有 `LynxMeng/magpie-pirouter`（provider id `pirouter-astra-free`，只认旧 Astra 免费模型）不同：本插件用 `pirouter`，目录跟随 `/v1/models` 实时刷新，覆盖全部 63 个模型与免费活动模型。

## 特性

- **动态模型目录**：`GET /v1/models`（公共可读，带 key 请求）→ TTL 成功 10 分钟 / 失败 30 秒退避 / 并发去重 / 按账号 key 哈希隔离；失败时退回内置 63 模型快照并打 `Symbol.for("magpie.fellBack")` + `fellBackWhy`。
- **免费模型感知**：`openai/gpt-6.2-sol-free`、`openai/gpt-6.3-astra-free`（Tier 2+）标 `free: true`、`cost {input:0, output:0}`、`tag: "免费"`；`openai/gpt-6.2-astra-free` 已知下线（标 `deprecated` 不展示）。
- **全协议路径透传**：`/v1/chat/completions`、`/v1/responses`、`/v1/messages`、`/v1/images/generations`、`/v1/images/edits`、`/v1beta/models/*:generateContent|:streamGenerateContent`；其余路径本地 404，零出网。
- **别名改写**：请求体里的 `model` 若是 PiRouter 别名（如 `gpt-6.2-sol-free`、`gpt-6.2-sol:free`），改写成规范 id（`openai/gpt-6.2-sol-free`）；没有改写时原样透传字节（不动 prompt cache 签名）。
- **精确错误映射**：401 才标账号失效；402 → 429 +「余额不足」（网关 failCredit 立即透传）；`model_workspace_quota_exceeded` → 429 + 原 `Retry-After` +「余额不足」（不重试）；普通限流 → 429 + `Retry-After`（让网关退避重试）；403 等级不足 / 404 无渠道不杀账号。
- **流式看门狗**：SSE 字节不改写、只认真实 `data:` 帧续期（180 秒空闲判超时）、按 `abort` 取消上游；非流式 200 原样透传，不预读、不重排。
- **计费安全**：POST 永不重试（只在网层发一次）；GET 仅在瞬态传输错误上重试一次；错误体有界读取（15 秒 / 64 KiB）。

## 安装

要求 magpie ≥ 0.1.7942（基线）。

```powershell
# 从 GitHub 安装指定版本（推荐）
magpie plugin add github:nircikt/magpie-pirouter#v0.1.0
# 或本地目录
magpie plugin add C:\path\to\magpie-pirouter
# 开启 provider
magpie provider on pirouter
```

> 更新版本：`magpie plugin rm magpie-pirouter` 后再 `add` 新 tag，或 `magpie plugin update`。

## 登录

```powershell
magpie plugin login pirouter
# 粘贴在 https://app.pirouter.ai 的 API keys 页面创建的 sk-pi-… key
```

- **只实现了 API key 入口**。官网控制台的登录（邮箱 OTP、GitHub、Google OAuth）与创建 API key 都被 Cloudflare Turnstile 拦截（sitekey `0x4AAAAAAEMH9dt4TntpNglS`，`turnstileToken` 为必填），无头插件无法代过；因此没有浏览器会话导入，也不做控制台 cookie 登录。细节见 [docs/protocol.md](docs/protocol.md) §6。
- **没有 `usage()` 额度卡片**：余额 / 等级 / RPM / 免费日额度只存在于控制台会话的 server function 里（better-auth cookie），API key 读不到，也没有公开余额接口。插件不编造 0 额度卡片，余额以控制台为准。

## 模型

| 项 | 值 |
|---|---|
| 目录模型数 | 63（55 个 active；8 个无可用渠道 → `status: "deprecated"`，选择器不显示） |
| 免费模型 | `openai/gpt-6.2-sol-free`（所有等级）、`openai/gpt-6.3-astra-free`（Tier 2+） |
| 免费期 | 「3 Free Days」2026-12-29 ～ 12-31 23:59:59（CST），$0 折扣 100% |
| 免费额度 | workspace 级每日额度，次日 00:00（CST）重置；耗尽返回 `429 model_workspace_quota_exceeded` |
| 生图模型 | `google/gemini-*-image`、`gemini-nano-banana-*`、`microsoft/mai-image-*`、`openai/gpt-image-2*`（`capabilities.output.image`，`tag: "生图"`） |
| 协议提示 `npm` | 统一 `@ai-sdk/openai-compatible`（宿主走 Chat Completions） |

模型 id 就是 PiRouter 的规范 id（含 `/`，如 `openai/gpt-6.2-sol-free`），客户端配置模型时直接用它。

## 协议与错误

详见 [docs/protocol.md](docs/protocol.md) 与 [ERROR-CODES.md](ERROR-CODES.md)。

| 上游 | 插件输出 | 结果 |
|---|---|---|
| 401 `api_key_*` | 401 `session_expired` + `x-magpie-sign-in: expired` | 该账号需要重登 |
| 402 `insufficient_balance` | 429 `insufficient_balance` + `Retry-After`（默认 3600）+「余额不足」 | failCredit，立即透传不重试 |
| 429 `model_workspace_quota_exceeded` | 429 原 code + 上游 `Retry-After`（实测 59247 ≈ 次日零点）+「余额不足」 | failCredit，不重试 |
| 429 `rate_limited` / `workspace_rpm_exceeded` | 429 原 code + `Retry-After`（默认 15），**不含**欠费词 | failRate，网关退避重试 |
| 403 `model_tier_not_allowed` / `workspace_required` | 403 原 code + `kept` | 不杀账号 |
| 404 `model_not_found` / `no_eligible_provider` | 404 `model_unavailable` + `kept` | 只搁置该模型 |
| 400 / 422 | 原状态 + 原 code | 透传 |
| 5xx | 原状态 + `upstream_error` + `kept` | — |

> 网关按错误体文案区分 failRate 与 failCredit（不看 `retry-after` 头）：文案同时命中 credit 词（`余额|欠费|充值|credit|balance`）与 broke 词（`余额不足|…`）时立即透传不重试；否则按 429 退避重试。所以「额度用完」写「余额不足」，「限流」不写。

## 验证

```powershell
magpie plugin list                 # 应出现 magpie-pirouter v0.1.0（pirouter）
magpie provider on pirouter
magpie provider show pirouter      # 模型列表、账号状态
magpie provider test pirouter      # 发一次最小真实请求（消耗额度）
```

## 开发

```powershell
node --test "tests/*.test.mjs"     # 51 个单测，全部离线（注入 fake fetch）
node scripts/check.mjs             # 交付门：manifest / 卫生 / 快照 / 契约 / 单测
node scripts/verify-release.mjs    # 发布门（--remote 追加远端 tag + GitHub Release 核验）
```

目录：

```
index.mjs                 装配：config / auth / provider
src/provider.mjs          provider 常量、modelEntry 工厂、回退目录
src/models.static.mjs     2026-12-30 快照（63 模型 + 88 别名，自动生成，勿手改）
src/catalog.mjs           动态目录读取与缓存
src/relay.mjs             转发、路径白名单、看门狗、错误归一
src/errors.mjs            错误映射与 Retry-After
src/auth.mjs              API key 解析/校验
scripts/check.mjs         交付门
scripts/verify-release.mjs 发布门
tests/                    契约 / 错误 / relay / 目录 / 快照
docs/protocol.md          逆向与协议记录（证据分级）
ERROR-CODES.md            错误码映射表
```

## 已知边界

- 控制台登录（OTP / GitHub / Google）与创建 API key 需要 Turnstile，未实现；`usage()` 因此缺失。
- `/v1/responses`、`/v1/messages`、生图、Gemini 路径未做 200 活体验证（当天免费额度已耗尽 / 余额不足），依据是 `/v1/models/{id}/endpoints` 与官方文档；relay 对这些路径只透传不改写。
- 生图模型在 magpie 中的实际路由由宿主决定（插件已放行 `/v1/images/*`）。
- 流式 180 秒空闲超时用短超时等价测试覆盖，未真实等待 180 秒。

## License

MIT