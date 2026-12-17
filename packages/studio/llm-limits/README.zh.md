---
description: "为 provider 路由提供带会话预留的每分钟请求窗口、每日上限与 API 密钥轮换，移植自 Llama Studio。"
kind: "package-reference"
---

# @deepseek-ai/dsh-studio-llm-limits

[English](README.md) | 中文

## 概述

挂载 `@deepseek-ai/dsh-studio-llm-limits`，让模型请求保持在 provider 的每分钟与每日限额之内，而不是撞上它的 429，并轮换同一路由的多个 API 密钥。每个已配置路由的每个账户都有一个一分钟滑动窗口，其中为会话请求预留了名额；请求在发送前等待空闲名额。拥有两个或以上密钥的路由在当前密钥可用时一直使用它，某个密钥耗尽时在同一请求内换用下一个密钥。该逻辑移植自 Llama Studio。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## 使用本包

在拥有这些路由的适配器旁挂载本插件，并按 `GenerateOptions.provider` 名称列出要限额的路由。未列出的路由原样通过。

```yaml
- name: '@deepseek-ai/dsh-studio-llm-limits'
  config:
    routes:
      nvidia:
        preset: nim
        keys: [NVIDIA_API_KEY_1, NVIDIA_API_KEY_2, NVIDIA_API_KEY_3]
      groq:
        rpm: 30
        rpd: 1000
```

| 字段 | 默认值 | 含义 |
|---|---|---|
| `rpm` | `0`；使用 `preset: nim` 时为 `40` | 每个账户每分钟的请求数；`0` 关闭窗口 |
| `rpd` | `0` | 每个账户每个 UTC 日的请求数；`0` 关闭上限 |
| `maxWaitSeconds` | `75` | 请求以 `RATE_LIMIT` 失败之前等待名额的最长时间 |
| `account` | 路由名称 | 使用相同端点与密钥的多个路由共享的账户键 |
| `keys` | 无 | 要轮换的密钥的凭据引用；两个或以上时启用轮换 |
| `preset` | 无 | `nim` 填入 NVIDIA NIM 免费档每分钟 40 次请求的限额 |

为应对与 provider 的时钟偏差，窗口发放的名额比 `rpm` 少 5%（从十起至少少一个）；在最近五分钟内有会话使用过该账户时，其中四分之一留给会话请求。带有 `purpose` 的请求属于辅助请求。等待超过 `maxWaitSeconds` 时请求以 `RATE_LIMIT` 和 `providerRetryAfterMs` 失败，由 `dsh-llm-retry` 中该路由的重试策略安排下一次尝试。达到每日上限时立即以 `QUOTA` 失败。即便如此仍收到 provider 的 429 时，整个账户按其 `Retry-After` 暂停，时长限制在二到六十秒之间。

启用轮换时，每个密钥有自己的窗口和每日计数。从当前密钥开始，按空闲名额顺序尝试密钥；作答的密钥成为当前密钥。表示密钥耗尽的失败会将其搁置：429 按其 `Retry-After`（没有时为六十秒），每日限额、配额或余额失败搁置到 UTC 午夜，被拒绝的密钥搁置一小时。其他失败原样返回，不尝试其他密钥。轮换需要通过 `llm-pi-ai/api-key` 事件读取密钥的适配器；`dsh-llm-pi-ai` 支持该事件。

`ctx.studioLlmLimits.status(provider)` 为计量显示与设置页面返回窗口、每日计数、当前密钥和被搁置的密钥。

-----

<a id="understand-the-implementation"></a>
## 理解实现

插件监听 `llm/stream` waterfall。单密钥路由先取得名额，再委托给 `next()` 并观察终止块中的 429。轮换路由通过 `ctx.credentials` 解析所选密钥，并在 `AsyncLocalStorage` 作用域内拉取每个块，因此适配器在首次拉取时进行的 `llm-pi-ai/api-key` 解析会返回该密钥。在响应提交（第一个内容增量、完成的块或 finish）之前，块被暂存；在此之前出现与密钥相关的失败时，会搁置该密钥并为下一个密钥重新发送请求。waterfall 的 `next()` 每个请求只运行一次，因此后续每个密钥都经由嵌套的 `ctx.llm.stream()` 调用发送；监听器识别该调用并直接放行，不再占用名额；其他 `llm/stream` 监听器会看到这次嵌套调用。

| 文件 | 负责 |
|---|---|
| [`src/window.ts`](src/window.ts) | 滑动窗口、预留、429 暂停与有界等待 |
| [`src/daily.ts`](src/daily.ts) | 按账户的 UTC 每日计数器 |
| [`src/rotation.ts`](src/rotation.ts) | 密钥顺序、搁置时长与失败分类 |
| [`src/index.ts`](src/index.ts) | 配置、`llm/stream` 监听器与 `ctx.studioLlmLimits` |

-----

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

移植自 Llama Studio 3.3.245（`src/nim.rs`、`src/limits.rs`，以及 `src/remote.rs` 中的轮换）；窗口测试复现了 `nim.rs` 的 Rust 测试。

</details>

-----

<a id="model-experience"></a>
## 模型体验

间接地，通过 `dsh-agent-loop` 与 `dsh-llm-retry`：它们把被拒的请求记录为普通的 `RATE_LIMIT` 或 `QUOTA` 失败；本插件不添加提示词、消息、schema、工具或模型调用。

#### KV 缓存影响

不直接使缓存失效；启用轮换时，换用另一个密钥的请求会失去该 provider 按密钥划分的提示词缓存。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 每日计数保存在内存中，Host 重启后从零开始。
- 子智能体请求不带 `purpose`，因此使用会话预留。
- 不读取 provider 的限流响应头（`x-ratelimit-*`），因为适配器没有在流上暴露它们。
- 目前还没有设置页面或计量显示使用 `ctx.studioLlmLimits`。
