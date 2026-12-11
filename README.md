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

## 凭证

按优先级读取：

1. 请求级解析（DSH `apiKeyEnv` 配置走同一个引用，默认 `PENGUINGO_API_KEY`）；
2. 环境变量 `PENGUINGO_API_KEY`；
3. DSH home 下 `.credentials.yaml` 的 `refs:` 段。

DSH home 取环境变量 `DSH_HOME`（与兄弟插件同一约定），未设置时是 `~/.dsh`；
卡片上显示的凭证路径与这里一致。

> 注意：删掉设置里旧的 `penguingo` provider 条目时，DSH 会连带删掉该引用对应的凭证行，
> 删完需要在 `refs:` 段把 key 写回（或用环境变量）。

## 配置

| 字段 | 默认 | 说明 |
|---|---|---|
| `apiKeyEnv` | `PENGUINGO_API_KEY` | 凭证引用名 |
| `baseUrl` | `https://go.penguin.ooo/api/v1` | MMSP 服务端，必须带 `/api/v1` |

模型目录来自 `GET /api/v1/models`；卡片上的「测试连接」会发一条 `max_tokens=8` 的最小 MMSP 请求
（消耗极少量额度），「列远端模型」刷新目录。

## 已知限制

- 模型规格（上下文/输出上限）是保守估计：relay 的 `/models` 不返回窗口大小。
- 成本显示为 0：中转站按套餐/额度计费，没有可读单价。
- 只列出 DeepSeek 系列模型（`deepseek-flash`、`deepseek-v4-pro`）；gemini 系列暂未声明能力。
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