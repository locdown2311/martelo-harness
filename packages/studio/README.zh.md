---
description: "Llama Studio 家族的包映射：以插件形式从 Llama Studio 移植到 harness 的能力，供 martelo-harness 发行版的用户与维护者阅读。"
kind: "package-group"
---

# studio/：Llama Studio 家族

[English](README.md) | 中文

## 概述

`studio/` 组收纳 Llama Studio 具备而 harness 缺少的能力，它们以插件形式挂在已文档化的扩展点上，使发行版能继续接收上游版本。`llm-limits` 让模型请求保持在 provider 的每分钟与每日限额之内，并轮换同一路由的多个 API 密钥。每个包都按需启用：组合在它所扩展的插件旁挂载它。

## 目录

- [包](#packages)
- [相关文档](#related-documentation)
- [开发备注](#dev-note)

-----

<a id="packages"></a>
## 包

| 包 | 提供的能力 |
|---|---|
| [`llm-limits/`](llm-limits/README.zh.md) | 为 provider 路由提供带会话预留的每分钟请求窗口、每日上限与 API 密钥轮换 |

-----

<a id="related-documentation"></a>
## 相关文档

- [LLM 流式子系统](../../docs/subsystems/llm-streaming.zh.md)——限额所依赖的 `llm/stream` waterfall 与失败代码。
- [dsh-llm-retry](../llm/llm-retry/README.zh.md)——在请求被拒后安排下一次尝试的 provider 重试策略。

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
