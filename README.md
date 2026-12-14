# Local Model Route Pool

[English](#english) | [简体中文](#简体中文)

<a id="english"></a>

A lightweight, local-first OpenAI-compatible gateway that puts multiple upstream model endpoints behind one `127.0.0.1` API. It selects candidates from a shared adaptive pool, retries serially before output is committed, and includes an optional Responses session-continuation helper and a local usage dashboard.

**Designed for personal local use. Do not expose it to the public internet.**

## Features

- **One alias, multiple upstreams:** route a local model name (for example, `gpt`) to Responses or Chat Completions endpoints. Candidates can map to different upstream model IDs and compete in one weighted pool.
- **Adaptive routing:** score each site/model using up to 50 attributable outcomes, success/failure, time-to-first-token (TTFT), and total latency. Samples use a one-hour half-life and persist locally across restarts. Higher scores receive higher base selection probability.
- **Serial failover:** only one upstream request is active at a time. Network errors and configured HTTP statuses normally retry the same site/model once before trying a backup. A rate limit can move another site ahead. The default retry statuses for newly added sites are 401, 403, 408, 429, 500, 502, 503, and 504. An upstream may have processed a failed request before the gateway retries, so additional charges are possible.
- **No retry after output starts:** once actual model output is committed to the client, a later stream interruption is not replayed to another provider. This avoids accidentally repeating agent tool actions.
- **SSE and tool-call passthrough:** forwards Responses and Chat Completions in their original protocols. Responses function calls receive structural completeness checks; the gateway does not translate protocols or validate tool-specific business schemas.
- **Optional Responses continuation:** for enabled sites with complete history, the gateway attempts a summary after 90 attempts on the current site, 90 visible model steps across sites, 80 user messages, or 100,000 input tokens when a safe cut is available. The gateway uses a local o200k_base estimate and the previous response's input usage for matching histories. Image estimates vary from actual billing. Parallel tool calls in one reply count as one step. Only the retained tail and new history count after a checkpoint. Failed attempts without a reply cannot be inferred from history. Summaries are lossy, kept in memory, and consume upstream requests.
- **Local dashboard and metrics:** manage sites and route groups; inspect calls, failures, cancellations, token usage, TTFT, latency, TPS, and adaptive scores.
- **Privacy-minded local metadata:** prompts and response bodies are not written to metrics or adaptive-score files. Credentials are resolved from environment variables or DSH credential references rather than stored in the route configuration.

## Requirements

- Node.js 22 or later
- Windows: `start.cmd`; other platforms: `npm start`
- One runtime dependency (`yaml`); no database or frontend framework

There is no Docker image or packaged single-file executable at this time.

## Install and run

```bash
git clone https://github.com/SSSSSFFFFF/local-model-route-pool.git
cd local-model-route-pool
npm install --ignore-scripts
npm start
```

The dashboard is served at `http://127.0.0.1:43127/`; the API base URL is `http://127.0.0.1:43127/v1`. Set `MODEL_POOL_PORT` before startup to use another port. Windows users can double-click `start.cmd`.

On first run, add sites and route groups in the dashboard, or copy and edit [`config.example.json`](config.example.json) **before starting the server for the first time**. The example uses placeholder endpoints and is for the Responses protocol. The application does not load a root-level `.env` file. Set the referenced environment variables in the same shell/process that starts the server, or use supported DSH credential references. Configuration is stored outside the repository:

- Windows: `%LOCALAPPDATA%\\ModelRoutePool\\config.json`
- macOS/Linux: `~/.local/share/ModelRoutePool/config.json`

Run the local mock-upstream test suite with:

```bash
npm test
```

## Connect a client

Configure an OpenAI-compatible client with:

- **Base URL:** `http://127.0.0.1:43127/v1`
- **Model:** a route-group alias, such as `gpt`
- **Protocol:** match the route group's Responses or Chat Completions protocol
- **API key:** the local forwarding API does not validate this field; if a client requires a non-empty value, use a non-secret placeholder

Example Chat Completions request (create a Chat Completions route group first):

```bash
curl http://127.0.0.1:43127/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer placeholder" \
  -d '{"model":"gpt","messages":[{"role":"user","content":"Hello"}],"stream":true}'
```

Example Responses request:

```bash
curl http://127.0.0.1:43127/v1/responses \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt","input":"Hello","stream":true}'
```

The `model` field is the local alias. The gateway maps it to the selected candidate's upstream model ID.

## Routing model

The first request in a turn selects by adaptive weight. Later tool steps in that turn reuse the same site/model unless it is unavailable or fails under the existing retry rules; a successful backup becomes the turn's route. A new turn samples by weight again. Output already committed is never replayed.

Turn affinity requires a stable session identifier (`prompt_cache_key`, `session_id`, `x-session-id`, or `x-session-affinity`). The gateway uses `x-route-pool-turn-id` when supplied, otherwise a fingerprint of the meaningful user-message count and latest user content in full history, ignoring pure system reminders. Incremental clients should supply an explicit turn header. Unidentifiable requests retain per-request routing; opaque provider handles retain their stricter original-site binding. Only hashes and route IDs are cached in bounded memory, expire after four idle hours, and clear on restart.

For each site/model pair, the gateway retains up to 50 attributable outcomes. Older samples decay with a one-hour half-life. Success reliability and response speed determine a score; the base probability is the candidate score divided by the sum of scores across the route group.

```text
reliability = (2 + weighted_successes) / (4 + weighted_successes + weighted_failures)
TTFT_factor = clamp(sqrt(30 seconds / TTFT), 0.4, 2)
duration_factor = clamp(sqrt(60 seconds / total_duration), 0.4, 2)
speed = 0.7 * TTFT_factor + 0.3 * duration_factor
score = clamp(reliability^2 * smoothed_speed, 0.01, 2)
base_selection_probability = score / sum(all_candidate_scores)
```

Only attributable upstream network/stream failures and selected HTTP errors (including 401/403, 408, 429, and 5xx by default for new sites) affect site health. Failed routes remain immediately eligible for later requests; no failure freeze or cooldown delay is applied. Legacy `cooldownMs` values are ignored and removed on the next configuration save. Client cancellation, local validation failures, and credential-resolution failures before an upstream call do not count as upstream failures. Ordinary 400 responses are not retried by default; structured `session_turn_limit_exceeded` is handled by the continuation logic.

### Server-side retries

Set `retryMinutes` in the group editor (0–60 whole minutes, default 10). Zero disables extended retries and allows up to two attempts per route. Until the first usable output, network failures, timeouts, local capacity limits and configured 403/408/429/500/502/503/504 errors use per-route delays of 3, 5, 10, 20 and then 30 seconds. A longer `Retry-After` takes precedence. A 403 shares the original retry deadline even after a timeout. Configured 401 retries remain limited to two attempts per route. Repeated calls may incur charges.

While waiting, the gateway sends SSE comments or HTTP 102 every 15 seconds. After the first SSE heartbeat, terminal errors are reported as SSE events. Clients may still time out. Disconnecting cancels waits and upstream work. A live stream keeps its site timeout and is never replayed.

Set `firstOutputTimeoutMs` per site in the dashboard (default: 90 seconds). A shorter value, such as 30–60 seconds for slow or unstable endpoints, moves an uncommitted stream to the next candidate sooner. The effective wait is bounded by the site's total `timeoutMs`; total request duration still uses that separate limit. Once output is committed, the gateway never retries that request.

## Session continuation and compatibility limits

Automatic continuation is optional, Responses-only, and enabled per site. It requires complete history to summarize. Opaque handles such as `previous_response_id`, conversation handles, or item references are not randomly routed across providers: a known session is sent only to its bound site; an unknown session is limited to the configured first candidate. Provider-specific handles cannot generally be migrated between vendors.

Summary generation has a separate deadline of 90 seconds or half the remaining attempt budget, whichever is shorter. The first-output timer restarts when forwarding resumes. Up to eight requests can wait for the same session for at most one site timeout without using site slots or RPM.

On a single route with full history, a summary timeout, transport error, HTTP 408 or 5xx can resume on that site using the previous checkpoint and all later messages, or the entire history if there is no checkpoint. This can increase input costs or exceed the context window. Authentication errors, rate limits, invalid summaries and opaque handles do not trigger this fallback.

Summaries are lossy and kept only in memory (up to about 64 sessions / 16 MiB, with four-hour idle expiry). They are cleared when the service restarts.

## Security and scope

- Binds to `127.0.0.1` by default. **Do not expose it to the internet, a shared host, or a public reverse proxy.** The forwarding API has no user-account system, TLS, or API-key validation; other local processes can call it.
- The dashboard uses a local HttpOnly/SameSite cookie and validates Host, Origin, and a UI request header. This is not multi-user authentication.
- Supports OpenAI Responses and OpenAI Chat Completions JSON APIs only. It does not implement native Anthropic Claude Messages or Gemini APIs, or cross-protocol conversion.
- Chat tool calls are forwarded in their original structure. Responses function calls receive limited structural validation; the gateway does not execute tools or enforce their business schemas.
- Manual upstream tests, continuation summaries, and retries may consume provider quota. Retry/fallback is not a way to bypass provider authentication, anti-bot controls, or usage limits.

## License

MIT. See [`LICENSE`](LICENSE).

---

<a id="简体中文"></a>

# 本地模型路由池

把多个 OpenAI 兼容上游接到一个本地 API 地址。请求按线路近期健康度与速度加权选择；线路在输出提交前失败时，按站点重试规则串行切换。整个网关只监听本机回环地址，面向个人本地使用，**不要公开到互联网**。

## 特性

- **一个模型别名，多条候选线路。** 将 Responses 或 Chat Completions 站点加入同一协议的路由组。候选可映射到不同上游模型；所有候选进入同一加权池，不按模型名称或配置顺序偏置。
- **自适应权重。** 按站点/上游模型最近最多 50 条可归因结果评分，结合成功/失败、首输出时间（TTFT）和总耗时；样本按 1 小时半衰期衰减。有效权重归一化为基础选择概率，分数越高越容易先被抽到。数据重启后恢复。
- **串行故障切换。** 一次只向一个上游发请求，不做并行竞速。网络错误以及站点配置的可重试 HTTP 状态会触发下一候选；新站默认状态为 401、403、408、429、500、502、503、504。错误响应在上游可能已处理请求，因此切换仍可能产生多次计费。
- **输出后不重发。** SSE 有效输出提交给客户端后，即使流中断也不会把同一请求重发到另一线路，避免 Agent 重复执行工具。
- **SSE 与工具调用透传。** 保持上游 Responses/Chat 协议、SSE 事件和工具调用结构；Responses function call 会检查结束事件、参数 JSON、名称和调用 ID。不做不同协议间转换，也不验证工具参数的业务语义。
- **可选 Responses 长会话摘要接续。** 仅对启用了自动接续的 Responses 站点生效；稳定会话在本站累计请求 90 次、跨站历史达到 90 步、用户消息达到 80 条或输入达到 10 万 tokens，任一满足且有可安全切分的完整历史时，网关会在转发前尝试摘要。输入量采用本机 o200k_base 估算（图片按低细节 85、其他 1024 tokens 估算），同一历史分支也参考上次响应的 input_tokens。模型实际计数可能不同。历史步数包含其他站点的回复，同一回复中的并行工具调用合计一步，已有摘要时只统计保留的尾部和新增历史。没有留下回复的失败请求无法从历史还原。网关也会识别结构化的会话轮数上限错误并尝试一次恢复。摘要会消耗上游调用额度且属于有损压缩；摘要只暂存内存，最多约 64 个会话、16 MiB，闲置 4 小时清理，重启后清除。
- **本机管理与统计。** 网页管理站点、限制、候选组和请求记录；统计调用、成功/失败/取消、Token usage、TTFT、总耗时及 TPS。用量统计保留 30 天。
- **不保存聊天正文。** 配置、Token 数值、耗时和自适应健康样本保存在本机 JSON；不会把提示词或响应正文写入统计文件。

## 要求

- Node.js 22 或更新版本
- Windows 可使用 `start.cmd`；其他平台可使用 `npm start`

无数据库、无前端框架。运行依赖只有 YAML 解析库。当前没有 Docker 镜像或单文件可执行程序。内存占用会随 Node/V8 堆、运行时间和请求量变化；项目没有提供标准化资源基准。

## 安装与启动

```bash
git clone https://github.com/SSSSSFFFFF/local-model-route-pool.git
cd local-model-route-pool
npm install --ignore-scripts
npm start
```

Windows 可双击根目录的 `start.cmd`；它从 PATH 调用 `node server.mjs`。其他平台可使用 `npm start`。默认管理页为 `http://127.0.0.1:43127/`，API 地址为 `http://127.0.0.1:43127/v1`。可用 `MODEL_POOL_PORT` 环境变量更换端口。运行测试：

```bash
npm test
```

首次运行后，管理页会自动建立配置；也可先把示例复制到本机数据目录并修改，再首次启动。仓库中的 `config.example.json` 使用 Responses 协议，含占位域名，请替换为兼容的上游地址和模型 ID。环境变量需设置在启动网关的进程中，程序不自动加载 `.env`。Windows 默认数据目录是 `%LOCALAPPDATA%\ModelRoutePool\config.json`；macOS/Linux 默认是 `~/.local/share/ModelRoutePool/config.json`。程序不会读取仓库根目录的 `config.json`。如果服务已在运行，请先停止服务再改这个文件；之后也可直接在管理页编辑。

```powershell
# 首次使用；若已有配置，不覆盖已有文件
$poolConfig = Join-Path $env:LOCALAPPDATA 'ModelRoutePool\config.json'
New-Item -ItemType Directory -Force (Split-Path $poolConfig) | Out-Null
if (Test-Path $poolConfig) { throw '已有配置，请使用管理页编辑。' }
Copy-Item .\config.example.json $poolConfig
# 先编辑配置中的占位地址和模型 ID，再设置 Key 并启动
$env:PROVIDER_A_API_KEY = '你的上游 Key'
$env:PROVIDER_B_API_KEY = '你的上游 Key'
npm start
```

macOS/Linux 可将配置复制到 `~/.local/share/ModelRoutePool/config.json`，并在启动服务前设置 `PROVIDER_A_API_KEY`、`PROVIDER_B_API_KEY` 环境变量。也可不使用示例文件，直接启动后通过管理页配置。

## 客户端接入

在兼容 OpenAI API 的客户端中新建供应商：

- Base URL：`http://127.0.0.1:43127/v1`
- Model：路由分组别名，例如 `gpt`
- 协议：按路由组选择 Responses 或 Chat Completions
- API Key：本地转发接口不校验该值；若客户端强制要求，可填非秘密占位字符串

Chat Completions 示例（需先创建 Chat 协议路由组；不能直接用于默认 Responses 示例组）：

```bash
curl http://127.0.0.1:43127/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer placeholder" \
  -d '{"model":"gpt","messages":[{"role":"user","content":"你好"}],"stream":true}'
```

Responses 示例：

```bash
curl http://127.0.0.1:43127/v1/responses \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt","input":"你好","stream":true}'
```

请求中的 `model` 是本地路由别名；网关按候选配置将其改写为实际上游模型 ID。

## 选路方式

1. 每轮首请求按各候选站点/模型的分数做加权随机排序；同一轮后续工具步骤优先复用该站点和模型。原线路停用、并发/RPM受限或请求失败时，按既有策略尝试备用；备用成功后本轮继续复用它。新一轮重新按权重选择。
2. 同轮识别要求稳定会话标识（`prompt_cache_key`、`session_id`、`x-session-id` 或 `x-session-affinity`）。优先使用客户端的 `x-route-pool-turn-id`，否则按完整历史中有效用户消息数量及末条用户内容的哈希识别，忽略纯系统提醒。客户端只传增量输入时应显式提供轮次头；无法识别时仍按请求选路。不透明响应句柄继续只发绑定站点。
3. 绑定只在受限内存缓存中保存哈希与线路，闲置4小时过期、重启清除；输出提交后仍不重发。同一候选遇到可重试HTTP错误、连接或首输出超时等上游故障时，通常先在原站重试一次，再尝试同组备用。遇到限流等待或本地并发已满时可先用其他站点。每次尝试独立计时和计入统计，仍受并发/RPM限制。非重试HTTP拒绝立即停止；本地凭据或配置错误不重复尝试。
4. 站点/模型最多保留最近 50 条可归因结果，成功与失败样本按 1 小时半衰期衰减。成功率和速度共同影响分数：

```text
可靠度 = (2 + 加权成功数) / (4 + 加权成功数 + 加权失败数)
TTFT 因子 = clamp(sqrt(30 秒 / TTFT), 0.4, 2)
总耗时因子 = clamp(sqrt(60 秒 / 总耗时), 0.4, 2)
速度因子 = 0.7 × TTFT 因子 + 0.3 × 总耗时因子
最终分数 = clamp(可靠度² × 平滑速度因子, 0.01, 2)
选择概率 = 候选分数 / 全候选分数总和
```

只有上游可归因的网络/流错误、401/403认证或权限拒绝、408、429、5xx 等结果会降低健康权重。失败后不冻结、不设冷却等待，后续请求仍可立即选择该线路；旧 `cooldownMs` 值会被忽略，并在下次保存配置时移除。客户端取消、凭据解析失败和本地接续校验拒绝不会误算成上游故障。普通400默认不重试；结构化 `session_turn_limit_exceeded` 由接续逻辑单独处理。未满50条样本时使用中性先验。

### 服务端自动重试

在「路由分组 → 编辑路由分组」设置「自动重试时限（分钟）」即可调整每组的 `retryMinutes`。默认 10 分钟，可填 0–60 的整数。填 0 关闭持续等待，每条线路最多尝试两次。重试可能额外计费。

- 从收到请求到首次有效输出，连接失败、超时和站点允许重试的 403、408、429、500、502、503、504 按线路等待 3、5、10、20、30 秒，此后每次等待 30 秒。`Retry-After` 指定更长时间时按该时间等待。并发或 RPM 暂满时重新检查，等待期间释放站点并发。403 与之前的超时或连接失败共用同一个重试窗口。401 仍只按站点配置有限重试。
- 每 15 秒发送一次心跳。流式请求使用 SSE 注释，发过心跳后若最终失败，会发送 SSE 错误事件。非流式请求使用 HTTP 102。客户端仍可能自行超时或断开，断开后取消等待和上游请求。已经向客户端提交正文或工具调用后绝不重发，站点自身的总超时仍有效。

管理页可逐站设置 `firstOutputTimeoutMs`（首输出等待，缺省90秒）。对慢或不稳定站可设30～60秒，尚未提交响应时更早换备用。实际首输出等待不超过该站整次请求的 `timeoutMs`；两项设置分别限制首输出和总时长。输出提交后仍不重发。摘要失败记录包含上游HTTP状态以便排查。

## 长会话接续的限制

自动接续仅支持 Responses 协议，并须在站点设置中启用。它需要完整历史才能安全摘要；不透明的 `previous_response_id`、conversation 或 item reference 不会随机切换供应商。已知会话绑定只发回原站，未知绑定只尝试配置中的首候选，以免把供应商私有句柄发给错误站点。

自动摘要不占用流式首输出时限。摘要最多用 90 秒，且不超过本次尝试剩余总时长的一半。恢复转发时重新计算首输出时限，整次尝试仍受 `timeoutMs` 限制。同站同会话最多等候 8 个请求，等候上限为该站 `timeoutMs`，期间不占站点并发或 RPM，客户端断开即取消等待。

只有一个候选且请求提供完整历史时，摘要遇到超时、网络错误、HTTP 408 或 5xx 可在原站继续，保留已有摘要和之后的全部消息，没有已有摘要时使用全部历史。保留历史可能增加输入费用或超出上下文窗口。鉴权拒绝、限流、无效摘要和不透明句柄不会触发这条恢复路径。多候选组沿用备用策略，输出提交后不重发。

摘要会临时保存在内存，最多约 64 个会话、16 MiB 摘要预算、空闲 4 小时清理，服务重启后会丢失。摘要是有损的，不能保证恢复所有隐含信息。该功能不是 Claude/Cline/Cursor 等 Agent 私有会话状态的通用迁移机制。

## 配置与凭据

- 路由和站点配置：`%LOCALAPPDATA%\ModelRoutePool\config.json`
- 使用统计：`%LOCALAPPDATA%\ModelRoutePool\metrics.json`，按 UTC 日保留 30 天
- 自适应样本：`%LOCALAPPDATA%\ModelRoutePool\adaptive.json`，每站点/模型最多 50 条
- DSH 导入默认读取 `~/.dsh/profiles/desktop` 与 `~/.dsh/.credentials.yaml`；可用 `MODEL_POOL_DSH_PROFILE_DIR` 和 `MODEL_POOL_DSH_CREDENTIALS_PATH` 覆盖路径
- 自定义站点的 Key 通过 DSH 凭据引用或同名环境变量解析；配置只保存引用，不保存真实 Key。敏感头如 `Authorization` 不能填入站点普通 headers 字段

导入器只识别普通 YAML provider 映射，不执行 `!!js`，也不解析插件运行时动态生成的 provider。请检查导入内容后再保存配置。

## 安全与协议边界

- 服务默认绑定 `127.0.0.1`，**不要放到公网、局域网反向代理或共享主机上**。没有用户账户体系、TLS 或转发 API 令牌校验；本机其他进程可以调用转发接口。
- 管理页面使用本机 HttpOnly/SameSite Cookie，并校验 Host、Origin 和界面请求头；这不是多用户身份认证。
- 目前只接受 OpenAI Responses 与 OpenAI Chat Completions JSON 协议。Claude 原生 Messages、Gemini 原生 API 以及 Responses/Chat 相互转换均不支持。
- Chat 工具调用以原格式透传；Responses function call 做有限结构完整性检查，不执行工具、不校验工具业务 schema。
- HTTP 错误状态可在站点重试设置中调整；不会按任意错误正文关键词切换，也不会绕过上游认证、反爬或额度限制。
- 手动“测试”会真实调用上游，可能消耗额度。自动接续摘要和失败后备用也可能产生额外计费。

## 准备源码发布

```bash
npm run release:prepare
```

该命令按白名单生成 `dist/model-route-pool-0.1.0-source/`：仅含运行源码、静态管理页、测试、依赖锁、配置示例与许可证。不会带入当前机器的配置数据、截图、快捷方式、诊断脚本或 `node_modules`。已存在的目标目录不会被覆盖；可传入不同目录名：`npm run release:prepare -- dist/another-release`。

## License

MIT（见 [`LICENSE`](LICENSE)）。
