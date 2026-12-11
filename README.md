# 本地模型路由池

把多个 OpenAI 兼容上游接到一个本地 API 地址。请求按线路近期健康度与速度加权选择；线路在输出提交前失败时，按站点重试规则串行切换。整个网关只监听本机回环地址，面向个人本地使用，不要公开到互联网。

## 特性

- **一个模型别名，多条候选线路。** 将 Responses 或 Chat Completions 站点加入同一协议的路由组。候选可映射到不同上游模型；所有候选进入同一加权池，不按模型名称或配置顺序偏置。
- **自适应权重。** 按站点/上游模型最近最多 50 条可归因结果评分，结合成功/失败、首输出时间（TTFT）和总耗时；样本按 1 小时半衰期衰减。有效权重归一化为基础选择概率，分数越高越容易先被抽到。数据重启后恢复。
- **串行故障切换。** 一次只向一个上游发请求，不做并行竞速。网络错误以及站点配置的可重试 HTTP 状态会触发下一候选；新站默认状态为 401、403、408、429、500、502、503、504。错误响应在上游可能已处理请求，因此切换仍可能产生多次计费。
- **输出后不重发。** SSE 有效输出提交给客户端后，即使流中断也不会把同一请求重发到另一线路，避免 Agent 重复执行工具。
- **SSE 与工具调用透传。** 保持上游 Responses/Chat 协议、SSE 事件和工具调用结构；Responses function call 会检查结束事件、参数 JSON、名称和调用 ID。不做不同协议间转换，也不验证工具参数的业务语义。
- **可选 Responses 长会话摘要接续。** 仅对启用了自动接续的 Responses 站点生效；稳定会话请求达到 90 次或完整历史达到 80 条用户消息时可提前摘要，也会识别结构化的会话轮数上限错误并尝试一次恢复。摘要会消耗上游调用额度且属于有损压缩；摘要只暂存内存，最多约 64 个会话、16 MiB，闲置 4 小时清理，重启后清除。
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

首次运行后，管理页会自动建立配置；也可先把示例复制到本机数据目录并修改，再首次启动。示例含占位域名，请替换为兼容的上游地址和模型 ID。Windows 默认数据目录是 `%LOCALAPPDATA%\ModelRoutePool\config.json`；macOS/Linux 默认是 `~/.local/share/ModelRoutePool/config.json`。程序不会读取仓库根目录的 `config.json`。如果服务已在运行，请先停止服务再改这个文件；之后也可直接在管理页编辑。

```powershell
# 首次使用；若已有配置，直接去管理页编辑
$poolConfig = Join-Path $env:LOCALAPPDATA 'ModelRoutePool\config.json'
New-Item -ItemType Directory -Force (Split-Path $poolConfig) | Out-Null
if (Test-Path $poolConfig) { throw '已有配置，不覆盖；请使用管理页编辑。' }
Copy-Item .\config.example.json $poolConfig
# 先编辑配置中的占位地址和模型 ID，再设置 Key 并启动
$env:PROVIDER_A_API_KEY = "填入你的上游 Key"
$env:PROVIDER_B_API_KEY = "填入你的上游 Key"
npm start
```

macOS/Linux 可将配置复制到 `~/.local/share/ModelRoutePool/config.json`，并在启动服务前设置 `PROVIDER_A_API_KEY`、`PROVIDER_B_API_KEY` 环境变量。也可不使用示例文件，直接启动后通过管理页配置。

## 客户端接入

在兼容 OpenAI API 的客户端中新建供应商：

- Base URL：`http://127.0.0.1:43127/v1`
- Model：路由分组别名，例如 `gpt`
- 协议：按路由组选择 Responses 或 Chat Completions
- API Key：本地转发接口不校验该值；若客户端强制要求，可填非秘密占位字符串

随仓库提供的 `config.example.json` 使用 Responses 协议；先替换占位域名和上游模型 ID。环境变量需设置在启动网关的进程中，程序不自动加载 `.env`。同名 DSH 凭据引用存在时优先使用它。

Chat Completions 示例（需先创建 Chat 协议路由组；不能直接用于默认 Responses 示例组）：

```bash
curl http://127.0.0.1:43127/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer placeholder" \
  -d '{
    "model": "gpt",
    "messages": [{"role": "user", "content": "你好"}],
    "stream": true
  }'
```

Responses 示例：

```bash
curl http://127.0.0.1:43127/v1/responses \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt","input":"你好","stream":true}'
```

请求中的 `model` 是本地路由别名；网关按候选配置将其改写为实际上游模型 ID。

## 选路方式

1. 按各候选站点/模型的分数做加权随机排序。
2. 首个候选请求失败时，只有该站的重试策略允许该状态，才尝试下一个候选；当前请求每次只存在一个活动上游调用。
3. 站点/模型最多保留最近 50 条可归因结果，成功与失败样本按 1 小时半衰期衰减。成功率和速度共同影响分数：

```text
可靠度 = (2 + 加权成功数) / (4 + 加权成功数 + 加权失败数)
TTFT 因子 = clamp(sqrt(30 秒 / TTFT), 0.4, 2)
总耗时因子 = clamp(sqrt(60 秒 / 总耗时), 0.4, 2)
速度因子 = 0.7 × TTFT 因子 + 0.3 × 总耗时因子
最终分数 = clamp(可靠度² × 平滑速度因子, 0.01, 2)
选择概率 = 候选分数 / 全候选分数总和
```

只有上游可归因的网络/流错误、401/403认证或权限拒绝、408、429、5xx 等结果会降低健康权重并触发冷却。客户端取消、凭据解析失败和本地接续校验拒绝不会误算成上游故障。普通400默认不重试；结构化 `session_turn_limit_exceeded` 由接续逻辑单独处理。未满50条样本时使用中性先验。

每站默认总超时为 60 秒，首输出等待默认上限为 90 秒；总超时仍由站点设置控制。若要允许首输出等待达到 90 秒，站点总超时需相应调高。首输出提交后绝不重试。

## 长会话接续的限制

自动接续仅支持 Responses 协议，并须在站点设置中启用。它需要完整历史才能安全摘要；不透明的 `previous_response_id`、conversation 或 item reference 不会随机切换供应商。已知会话绑定只发回原站，未知绑定只尝试配置中的首候选，以免把供应商私有句柄发给错误站点。

摘要会临时保存在内存，最多约 64 个会话、16 MiB 摘要预算、空闲 4 小时清理；服务重启后会丢失。摘要是有损的，不能保证恢复所有隐含信息；不支持的历史结构或摘要失败时会保留原请求并按备用策略处理。该功能不是 Claude/Cline/Cursor 等 Agent 私有会话状态的通用迁移机制。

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
