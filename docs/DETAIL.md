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

## 凭证

按优先级读取：

1. 请求级解析（DSH 的 `apiKeyEnv` 配置走同一个引用）；
2. 环境变量 `PENGUINGO_API_KEY`；
3. DSH home 下 `.credentials.yaml` 的 `refs:` 段（DSH home = `DSH_HOME`，未设置时是 `~/.dsh`）。

## 使用

安装后（复制目录到 `~/Desktop/dsh-plugins/` 或用 **Plugins → Add plugin** 选择本地目录），在 DSH 的模型设置里选择 **Penguin Go** 下的模型即可。卡片上可以查看端点、凭证状态，点「测试连接」发一条最小 MMSP 请求验证通路（消耗极少量额度），点「列远端模型」读取 `/models` 目录。

## 已知限制

- 模型规格（上下文/输出上限）是保守估计：relay 的 `/models` 不返回窗口大小。
- 成本显示为 0：中转站按套餐/额度计费，没有可读单价。
- 只列出 DeepSeek 系列模型（`deepseek-flash`、`deepseek-v4-pro`）；gemini 系列暂未声明能力。
- thinking 档位按网页端配置映射为 off/low/high/max，其余档位不提供。
- **输出预算过小时上游可能直接断流**：实测 max_tokens=512 且思考很长时，relay 不发送 stop 事件就关闭流，插件的表现是 `MMSP stream ended without a stop event` 错误。正常对话的默认预算是 32768，不会触发；若手动把 max_tokens 压得很低，请预期这个行为。
- 上游统计口径：`cached_tokens` 可能大于 `prompt_tokens`（实测 128 > 97），token 计数会照原样透传。

## 验证状态

- 协议转换与事件翻译：12 个 `node --test` 单测全过；
- 真实请求（`node test/live.mjs`）：文本流、工具调用（含上游空 tool_call_id 增量）、图片输入均验证通过；
- 宿主级验证（`node test/adapter-smoke.mjs`，需先把 `@earendil-works/pi-ai` 放进该目录 node_modules）：真实 `PiAiAdapter` 下 listModels / resolveModel / stream 全链路通过，finish 正确为 `tool-calls`；
- 未在 DSH 进程内装载验证（插件安装由用户执行），浏览器卡片渲染也未在页面中确认。

