# DSH Penguin Go Connect

把 [Penguin Go](https://go.penguin.ooo) 中转站的模型接进 DeepSeek Harness（DSH）。

插件在宿主侧直接实现 **MMSP 协议**适配器（pi-ai 自定义 API `mmsp`），绕开该站对普通账号关闭的
OpenAI 兼容 / Responses / Anthropic / Google 协议，也不需要独立 shim 进程或额外端口。

## 为什么不用 `openai-responses` 直连

Penguin Go 的原生协议对非 VIP key 一律返回：

```
HTTP 403 {"code":"vip_required","message":"Please use MMSP with Base URL /api/v1."}
```

只有 MMSP 可用：`POST /api/v1/stream`、`GET /api/v1/models`。网页版聊天走的就是 MMSP，
所以网页能通、DSH 直连 `openai-responses` 必然 403。本插件把 MMSP 翻译成 pi-ai 事件流：

- 请求：pi-ai `TranscriptContext`（system / user / assistant / toolResult、tools、思考档位）
  → MMSP `messages` + `config`（`system_prompt`、`max_tokens`、`temperature`、`thinking_level`、`tools`、`tool_choice`）。
- 响应：MMSP SSE（`text.delta/done`、`thinking.delta/done`、`tool_call.delta/done`、`stop`）
  → pi-ai `AssistantMessageEvent`。
- 用量：`usage_metadata` 的 `prompt_tokens / cached_tokens / response_tokens / thoughts_tokens` 映射成 pi-ai Usage；
  `response_tokens` 不含思考 token，映射时并入 output。单价未知，成本记 0。

## 安装

把本目录放到 `C:\Users\<你>\Desktop\dsh-plugins\dsh-penguin-connect`，然后在 DSH 里
**Plugins → Add plugin → 本地目录** 选择该路径安装（profile 以 link 方式引用，装完别再移动目录）。
安装时会从 npm 装依赖 `@earendil-works/pi-ai`。

也可以手工登记：profile 的 `package.json` 依赖里加 `"dsh-penguin-connect": "link:<绝对路径>"`，
并在 bundle 列表里启用 `dsh-penguin-connect`。

## 凭证与状态文件

插件在 DSH home（环境变量 `DSH_HOME`，未设置时 `~/.dsh`）下自管三个文件，都由卡片按钮读写，
不写进 `cordis.patch.yml`：

| 文件 | 内容 | 用途 |
|---|---|---|
| `.penguin-auth.json` | API key（0600） | 对话与「测试连接」用的凭证 |
| `.penguin-session.json` | 网页 cookie `relay_session`（0600） | **只读**账户信息：用户名、余额、今日花费 |
| `.penguin-models.json` | 被禁用的模型 id 清单 | 只控制模型选择器里显示哪些模型 |

### API key（`.penguin-auth.json`）

卡片「保存 key」把 key 写进这个插件自有文件（保存前用 `GET /api/v1/models` 验一次，免费），
「清除 key」只删这份文件。读取优先级：

1. 请求级解析（DSH 的 `apiKeyEnv` 配置走同一个引用，默认 `PENGUINGO_API_KEY`）；
2. 插件自有文件 `.penguin-auth.json`（卡片粘贴/清除）；
3. 环境变量 `PENGUINGO_API_KEY`；
4. DSH home 下 `.credentials.yaml` 的 `refs:` 段。

环境变量与 `.credentials.yaml` 是旧路回退，不会被删除；卡片上显示实际生效的来源与打码前缀。

### 网页 cookie（`.penguin-session.json`）

账户信息只能带 Cookie 调，没有对应的 API key 接口。从浏览器 DevTools 复制 `relay_session` 的值
（或整条 `relay_session=…`）粘到卡片，保存前用 `GET /api/session` 验证，**通过才落盘**；验证失败时
原有 cookie 原样保留，卡片刷新当前状态。过期时间从 JWT 的 `exp` 读，网页登录态约 7 天过期，过期后
账户区块报读取失败，重新粘一次即可。

这个 cookie **只用于只读账户查询**，不参与 MMSP 对话；它坏了或过期不影响模型能不能用。

### 模型开关（`.penguin-models.json`）

卡片里的勾选决定模型选择器显示哪些模型。禁用只隐藏选择器条目、**不阻断已存会话**：已经选过该模型的
会话仍能继续用它对话。空清单 = 全部启用。

### 模型目录（动态）

目录不再写死：有 key 时插件在启动、保存 key 后各拉一次 `GET /api/v1/models`，之后缓存 5 分钟，
卡片上的「刷新目录」按钮可强制跳过缓存。实测该接口返回 21 个 id（OpenAI 风格，**不含任何上下文/
输出长度字段**），其中语音识别/合成、检索、抓取、图片生成、embedding 这类非对话项按 id 后缀过滤掉
（`-asr` / `-tts` / `-fetch` / `-search` / `-image` / `embedding`，生图模型 `nano-banana` 按名字额外过滤），剩下的约 10 个对话模型进入选择器：
DeepSeek 系（`deepseek-flash`、`deepseek-v4-pro` …）与 Gemini 3.1–4 系（`gemini-3.1-flash-lite`、
`gemini-3.1-pro-preview`、`gemini-3.5-flash`、`gemini-3.6-flash`、`gemini-3.8-flash`、
`gemini-4-argon`、`gemini-4-hydrogen` …）。显示名由 id 生成（`gemini-3.5-flash` → `Gemini 3.5 Flash`）。

远端目录拉不到（没 key、网络/HTTP 失败、过滤后为空）时回退到内置兜底清单（2 个 DeepSeek）：
**失败不会清空上一次成功的目录**，卡片上会显示当前来源（远端 / 内置兜底）与最近一次成功拉取的时间。
目录刷新后插件通过 DSH 的 `llm/models-updated` 事件让模型选择器重读（禁用项同时被过滤）。

### 卡片与图标

- 设置卡片从模块导出为 `PenguinCard`，图标是 `PENGUIN_ICON_DATA_URI`（`icon.svg` 的 data URI），
  由 hub 从 `dsh-penguin-connect/client` 取用。
- 输入框里是一个 24×24 的图标（与 loomy / buddy 等插件同形状），点开才显示弹窗：账户、通用余额、
  Gemini 专用额度（上游给了才显示）、今日花费、今日请求、当前模型、API key 掩码、登录态剩余时长，
  右上角可手动刷新。弹窗打开时才问宿主，
  关闭时不拉数据、不轮询；点外面或按 Esc 关闭。打开过一次后，未配置 API key 时图标右上角带红点。
  只在当前模型走 `penguin` 路由时出现；取不到模型目录或当前 provider 不是 penguin 时不渲染，也不发请求。

DSH home 取环境变量 `DSH_HOME`（与兄弟插件同一约定），未设置时是 `~/.dsh`；卡片上显示的路径与这里一致。

> 注意：删掉设置里旧的 `penguingo` provider 条目时，DSH 会连带删掉该引用对应的凭证行。
> 卡片保存过 key 时对话不受影响；否则需要在 `refs:` 段把 key 写回，或在卡片里重新粘贴 / 用环境变量。

## 配置

| 字段 | 默认 | 说明 |
|---|---|---|
| `apiKeyEnv` | `PENGUINGO_API_KEY` | 凭证引用名 |
| `baseUrl` | `https://go.penguin.ooo/api/v1` | MMSP 服务端，必须带 `/api/v1` |

模型目录来自 `GET /api/v1/models`（动态，缓存 5 分钟，失败回退内置 2 个 DeepSeek）；卡片上的
「测试连接」会发一条 `max_tokens=8` 的最小 MMSP 请求（消耗极少量额度），「刷新目录」强制重拉目录。

## 已知限制

- 模型规格（上下文/输出上限）：relay 的 `/models` 不返回窗口大小，按厂商公开规格填 —— Gemini 3.x 取 1048576 输入 / 65536 输出，DeepSeek V4 系取 1048576 上下文 / 393216 输出，未知厂商保守取 262144 / 65536；实际单次输出
  仍被适配器压到 32768。
- 单次请求成本记 0：中转站没有可读的按 token 单价；卡片上的余额与今日花费来自网页账户接口（需保存 cookie）。
- 模型目录是**动态**的：远端 21 个 id 过滤后约 10 个对话模型（DeepSeek 系 + Gemini 3.1–4 系），
  非对话项（asr / tts / fetch / search / image / embedding / nano-banana）不列出；目录接口不可用时只剩兜底 2 个。
- **Gemini 系在小输出预算下会被思考 token 吃满**：实测 `gemini-3.5-flash` + `max_tokens=64` 正常返回
  SSE，但 `finish_reason` 是 `length`（思考占满预算）。默认预算 32768 不会触发，手动压小预算时请预期这个结果。
- thinking 档位按网页端配置映射为 off/low/high/max。
- **输出预算过小时上游可能直接断流**：实测 `max_tokens=512` 且思考很长时 relay 不发 `stop` 就关流，
  表现为 `MMSP stream ended without a stop event`。默认预算 32768 不会触发。
- 上游统计口径：`cached_tokens` 可能大于 `prompt_tokens`（实测 128 > 97），token 计数原样透传。
- Models 设置页那一行来自 DSH 0.2.x 的 settings 表单：命名空间就是 `cordis.patch.yml` 里的
  entry id（`llm-penguin`），且只有标了 `.volatile()` 的 Config 字段会进编辑卡。

## 开发与测试

```sh
node --test --test-isolation=none test/*.test.mjs   # 单测（含上游真实事件序列回放）
node test/adapter-smoke.mjs                          # 用真实 PiAiAdapter 冒烟
node test/live.mjs                                   # 发真实 MMSP 请求（消耗少量额度）
```

架构与协议细节见 [docs/DETAIL.md](docs/DETAIL.md)。

## License

MIT