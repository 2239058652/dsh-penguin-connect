# Penguin Go 接入（dsh-penguin-connect）

把 [Penguin Go](https://go.penguin.ooo) 中转站的模型接进 DeepSeek Harness。插件在宿主侧实现 **MMSP 协议**适配器，绕开该站对非 VIP key 关闭的 OpenAI 兼容协议。

## 为什么不是直接配 openai-responses

Penguin Go 的原生协议（`/api/v1/responses`、`/api/openai/*`、`/api/anthropic/*`、`/api/google/*`）对普通账号返回：

```
HTTP 403 {"code":"vip_required","message":"Please use MMSP with Base URL /api/v1."}
```

只有 MMSP（`POST /api/v1/stream`、`GET /api/v1/models`）可用。网页版聊天走的就是 MMSP，所以网页能通、DSH 原生 OpenAI 路由不通。

本插件直接在 DSH 进程内把 MMSP 翻译成 pi-ai 的事件流，没有额外端口、没有独立进程：

- 请求：pi-ai `TranscriptContext`（system / user / assistant / toolResult、tools、思考档位）→ MMSP `messages` + `config`（`system_prompt`、`max_tokens`、`temperature`、`thinking_level`、`tools`、`tool_choice`）。
- 响应：MMSP SSE（`text.delta/done`、`thinking.delta/done`、`tool_call.delta/done`、`stop`）→ pi-ai `AssistantMessageEvent`。
- 用量：`usage_metadata` 的 `prompt_tokens / cached_tokens / response_tokens / thoughts_tokens` 映射成 pi-ai Usage；单价未知，成本记 0。

## 凭证与状态文件

插件在 DSH home（`DSH_HOME`，未设置时是 `~/.dsh`）下自管三个文件（原子写、0600，都由卡片读写，不写 `cordis.patch.yml`）：

- `.penguin-auth.json`：API key。读取优先级 **请求级**（DSH 的 `apiKeyEnv` 引用）> **插件文件**（卡片粘贴/清除）> 环境变量 `PENGUINGO_API_KEY` > `.credentials.yaml` 的 `refs:` 段。保存前用 `GET /api/v1/models` 验证（免费、不计费）。
- `.penguin-session.json`：网页 cookie `relay_session`，**只用于只读账户信息**（用户名、余额、今日花费），不参与对话。保存前用 `GET /api/session` 验证，通过才落盘；失败不破坏已有 cookie。过期时间取 JWT 的 `exp`，网页登录态约 7 天，过期后重粘。
- `.penguin-models.json`：被禁用的模型 id 清单。只隐藏模型选择器里的条目，**不阻断已存会话**（选中过该模型的会话仍可继续）；空清单 = 全部启用。

hub 从 `dsh-penguin-connect/client` 取 `PenguinCard` 与 `PENGUIN_ICON_DATA_URI`。输入框里是一个 24×24 图标，点开才显示弹窗（账户、通用余额、今日花费、今日请求、当前模型、key 掩码、登录态剩余时长，可手动刷新）；打开时才问宿主、关闭不轮询，点外面或按 Esc 关闭。只在当前 provider 是 `penguin` 时渲染；取不到模型目录或 provider 不匹配时不渲染、也不发请求。

## 模型目录（动态）

目录不再写死在 `lib/models.mjs`，而是由 `lib/catalog.mjs` 维护：

- 有 key 时在**插件启动**、**卡片保存 key 后**各拉一次 `GET /api/v1/models`；卡片「刷新目录」
  （`POST /api/penguin/models`）强制跳过缓存。
- 结果缓存 5 分钟（`CATALOG_TTL_MS`）；同一份目录重复拉取只更新 `fetchedAt`，不抬 `version`。
- 过滤非对话项：id 以 `-asr` / `-tts` / `-fetch` / `-search` / `-image` 结尾、含 `embedding`，或为生图模型 `nano-banana`。
  实测 21 个 id 过滤后约 10 个对话模型（DeepSeek 系 + Gemini 3.1–4 系）。
- 显示名按 id 生成（`gemini-3.5-flash` → `Gemini 3.5 Flash`，`deepseek-v4-pro` → `DeepSeek V4 Pro`）。
- **规格按厂商公开值**：远端接口不返回 context/output，`modelSpecFor()` 按 id 前缀填 —— Gemini 3.x
  `1048576 / 65536`，DeepSeek V4 系 `1048576` 上下文 / `393216` 输出，未知厂商保守 `262144 / 65536`（`reasoning: true`、输入支持图片）。
- 拉取失败 / 没 key / 过滤后为空 → **保留上一次成功的目录**；从没成功过才回退 `lib/models.mjs` 的兜底
  2 个 DeepSeek。状态路由据此给出 `catalogSource: 'remote' | 'fallback'` 与 `catalogFetchedAt`。

动态目录如何到达选择器：`createPenguinAdapter` 的 `profiles` 从「装配时固定」改为按目录
`version` 重建（`PiAiAdapter` 按 Map 身份记忆快照，必须换新 Map 才会重读）；入口在刷新后调用
`invalidate()` 并 `ctx.emit('llm/models-updated', 'penguin')`（宿主 0.2.x 声明的既有事件，与
`dsh-raccoon-connect` 同口径）。禁用清单仍由 `PenguinPiAdapter.listModels` 在每次列举时过滤，
所以被禁用的动态模型不会出现在选择器里。

## 使用

安装后（复制目录到 `~/Desktop/dsh-plugins/` 或用 **Plugins → Add plugin** 选择本地目录），在 DSH 的模型设置里选择 **Penguin Go** 下的模型即可。卡片上可以查看端点、凭证与网页登录态、账户余额/今日花费，勾选模型开关，点「测试连接」发一条最小 MMSP 请求验证通路（消耗极少量额度），点「刷新目录」强制重拉远端模型目录；模型区显示当前目录来源（远端 N 个 / 内置兜底 2 个）与最近一次成功拉取时间。

## 已知限制

- 模型规格（上下文/输出上限）按厂商公开值填（Gemini 3.x 1048576 上下文 / 65536 输出；DeepSeek V4 系 1048576 上下文 / 393216 输出），实际输出仍被
  `DEFAULT_MAX_TOKENS`（32768）再压一次。
- 单次请求成本记 0：中转站没有可读的按 token 单价；卡片上的余额与今日花费来自网页账户接口（需保存 cookie）。
- 模型目录是动态的（远端 21 个 id → 约 10 个对话模型，含 Gemini 3.1–4 系）；目录不可用时兜底 2 个 DeepSeek。
- **Gemini 系在小预算下 `finish_reason=length`**：实测 `gemini-3.5-flash` 用 `max_tokens=64` 时 SSE 正常，
  但思考 token 吃满预算即结束；默认 32768 不会触发。
- thinking 档位按网页端配置映射为 off/low/high/max，其余档位不提供。
- **输出预算过小时上游可能直接断流**：实测 max_tokens=512 且思考很长时，relay 不发送 stop 事件就关闭流，插件的表现是 `MMSP stream ended without a stop event` 错误。正常对话的默认预算是 32768，不会触发；若手动把 max_tokens 压得很低，请预期这个行为。
- 上游统计口径：`cached_tokens` 可能大于 `prompt_tokens`（实测 128 > 97），token 计数会照原样透传。

## 验证状态

- 协议转换与事件翻译、凭证/会话/模型开关路由、模型目录（过滤/显示名/保守规格/TTL/失败回退/选择器组成）、
  浏览器半身自检：`node --test` 全部单测通过；
- 真实请求（`node test/live.mjs`）：文本流、工具调用（含上游空 tool_call_id 增量）、图片输入均验证通过；
- 上游目录与 Gemini 流已由主 Agent 的探针实测（`GET /api/v1/models` 200 → 21 个 id；
  `POST /api/v1/stream` + `gemini-3.5-flash` 200，SSE `text.delta`/`text.done`/`stop`，`finish_reason=length`）；
- 宿主级验证（`node test/adapter-smoke.mjs`，需先把 `@earendil-works/pi-ai` 放进该目录 node_modules）：真实 `PiAiAdapter` 下 listModels / resolveModel / stream 全链路通过，finish 正确为 `tool-calls`；**动态目录下的 listModels 未在真实 PiAiAdapter 上复跑**（本机缺依赖）；
- 未在 DSH 进程内装载验证（插件安装由用户执行），浏览器卡片渲染也未在页面中确认；`llm/models-updated` 触发后选择器是否即时重读未经页面实测。

