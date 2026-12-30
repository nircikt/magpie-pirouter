# Changelog

All notable changes to magpie-pirouter are documented here. Format follows Keep a Changelog; versions use SemVer.

## [0.1.0] - 2026-12-30

首个版本。基于 2026-12-30 对 `api.pirouter.ai` / `app.pirouter.ai` / `pirouter.ai` 的逆向与活体探测。

### Added

- magpie provider 插件骨架：`provider id = pirouter`，`config()` 用 `??=` 写入静态模型表（55 个 active），不覆盖用户配置。
- API key 登录（`auth.methods = [{type:"api"}]`）：`sk-pi-…` 解析、Bearer 前缀剥离、长度/空白/ASCII 校验；`loader()` 在已登录时返回 `baseURL + apiKey + relay fetch`，未登录时返回显式 401 `sign_in_required` + `x-magpie-sign-in: expired`。
- 动态模型目录：`GET /v1/models`，成功 TTL 10 分钟、失败 30 秒退避、inflight 去重、按 key 哈希隔离、最多 64 条；失败/空列表返回 63 模型静态快照并打 `Symbol.for("magpie.fellBack")` 与 `Symbol.for("magpie.fellBackWhy")`。
- 静态快照 `src/models.static.mjs`：63 模型（含 context/output、五类输入模态、输出模态、reasoning/toolcall/attachment、USD/百万 token 成本、免费/生图 tag、已下线模型），88 条别名 → 规范 id。
- Relay：主机白名单（仅 `https://api.pirouter.ai`，无端口）、路径白名单（chat/responses/messages/images/generations/images/edits/gemini generateContent+streamGenerateContent；GET models）、`Authorization: Bearer` 注入（覆盖客户端占位凭据，剥掉 `x-api-key`/`x-goog-api-key`/cookie/origin/referer/accept-encoding）、JSON 请求体别名改写（不改写时不重序列化）、multipart 原样透传。
- 流式 SSE 透传 + 180 秒空闲看门狗（只认真实 `data:` 帧续期，按字节透传）；TTFB 超时（推理 180 秒 / 读接口 20 秒）；错误体读取 15 秒 + 64 KiB 上限。
- 错误映射（`src/errors.mjs`）：401→`session_expired`+expired；402→429 `insufficient_balance`+「余额不足」+`Retry-After` 3600；429 `model_workspace_quota_exceeded`→原 code+上游 `Retry-After`+「余额不足」（failCredit 不重试）；429 `rate_limited`/`workspace_rpm_exceeded`→原 code+`Retry-After`（failRate 退避）；403 等级/工作区不足→403 `kept`；404 模型级→`model_unavailable`+`kept`；400/413/415/422 透传；5xx→`upstream_error`；`x-pi-trace-id` 回传。
- `Retry-After` 解析：秒数 / HTTP-date / 乱码回退默认值 / 1 秒下界 / 7 天上界；429 恒带该头。
- 重试策略：POST 永不重试；GET 仅瞬态传输错误重试一次（250ms）。
- 测试 51 个（`tests/contract|errors|relay|catalog|static.test.mjs`，全部离线）、交付门 `scripts/check.mjs`、发布门 `scripts/verify-release.mjs`。
- 文档：`README.md`、`ERROR-CODES.md`、`docs/protocol.md`（逆向记录，证据分级）、`registry-entry.json`。

### Not implemented (and why)

- 浏览器 OAuth / 邮箱 OTP 登录：控制台的 better-auth 流程强制 Cloudflare Turnstile token，无头插件过不了；API key 创建同样被 Turnstile 保护。详见 `docs/protocol.md` §6。
- `usage()` 额度卡片：余额 / tier / RPM / 每日额度只在控制台会话的 server function 里，API key 读不到且没有公开余额接口；不编造 0 额度。
- `/v1/responses`、`/v1/messages`、生图与 Gemini 路径的 200 活体验证：当天账号免费额度已耗尽（429）/余额不足（402）。

[0.1.0]: https://github.com/nircikt/magpie-pirouter/releases/tag/v0.1.0