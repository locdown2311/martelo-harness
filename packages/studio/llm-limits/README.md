---
description: "Per-minute request windows with a conversation reserve, daily caps, and API key rotation for provider routes, ported from Llama Studio."
kind: "package-reference"
---

# @deepseek-ai/dsh-studio-llm-limits

English | [中文](README.zh.md)

## Summary

Mount `@deepseek-ai/dsh-studio-llm-limits` to keep model requests under a provider's per-minute and daily limits instead of reaching its 429, and to rotate several API keys of one route. Each configured route gets a one-minute sliding window per account, with slots reserved for conversation requests; a request waits for a free slot before it is sent. A route with two or more keys keeps its current key while it works and moves to the next key in the same request when a key runs out. The logic is ported from Llama Studio.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## Use this package

Mount the plugin beside the adapter that owns the routes and list the routes to limit by their `GenerateOptions.provider` name. Routes the plugin does not list pass through unchanged.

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

| Field | Default | Meaning |
|---|---|---|
| `rpm` | `0`, or `40` with `preset: nim` | Requests per minute per account; `0` disables the window |
| `rpd` | `0` | Requests per UTC day per account; `0` disables the cap |
| `maxWaitSeconds` | `75` | Longest wait for a slot before the request fails with `RATE_LIMIT` |
| `account` | the route name | Account key shared by routes that use the same endpoint and key |
| `keys` | none | Credential references of the keys to rotate; two or more enable rotation |
| `preset` | none | `nim` fills the NVIDIA NIM free-tier limit of 40 requests per minute |

The window hands out 5% fewer slots than `rpm` (at least one from ten upward) for clock skew with the provider, and keeps a quarter of them for conversation requests while a conversation used the account in the last five minutes. A request with a `purpose` is auxiliary. A wait beyond `maxWaitSeconds` fails with `RATE_LIMIT` and `providerRetryAfterMs`, so the route's retry policy in `dsh-llm-retry` schedules the next attempt. A reached daily cap fails with `QUOTA` at once. A provider 429 that arrives anyway pauses the whole account for its `Retry-After`, clamped to two to sixty seconds.

With rotation, each key has its own window and daily count. Keys are tried in order of free slots, starting from the current key; a key that answers becomes current. A failure that means the key ran out sets it aside: a 429 for its `Retry-After` (sixty seconds without one), a daily limit, quota, or credit failure until midnight UTC, and a rejected key for an hour. Other failures return as they are, without trying another key. Rotation needs an adapter that reads the key through the `llm-pi-ai/api-key` event; `dsh-llm-pi-ai` does.

`ctx.studioLlmLimits.status(provider)` returns the window, daily count, current key, and keys set aside for meters and settings pages.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

The plugin listens on the `llm/stream` waterfall. A single-key route takes its slot, then delegates to `next()` and watches the terminal chunk for a 429. A rotating route resolves the chosen key through `ctx.credentials` and pulls every chunk inside an `AsyncLocalStorage` scope, so the adapter's `llm-pi-ai/api-key` resolution during the first pull returns that key. Chunks are held until the response commits (the first content delta, completed block, or finish); a key-related failure before that point sets the key aside and dispatches the request again for the next key. A waterfall `next()` runs once per request, so each further key goes through a nested `ctx.llm.stream()` call that the listener recognizes and passes through without taking another slot; other `llm/stream` listeners see that nested call.

| File | Owns |
|---|---|
| [`src/window.ts`](src/window.ts) | The sliding window, reserve, 429 pause, and bounded wait |
| [`src/daily.ts`](src/daily.ts) | The per-account UTC daily counter |
| [`src/rotation.ts`](src/rotation.ts) | Key order, set-aside durations, and failure classification |
| [`src/index.ts`](src/index.ts) | Configuration, the `llm/stream` listener, and `ctx.studioLlmLimits` |

-----

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

Ported from Llama Studio 3.3.245 (`src/nim.rs`, `src/limits.rs`, rotation in `src/remote.rs`); the window tests reproduce the Rust tests of `nim.rs`.

</details>

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through `dsh-agent-loop` and `dsh-llm-retry`, which record a refused request as an ordinary `RATE_LIMIT` or `QUOTA` failure; the plugin adds no prompt, message, schema, tool, or model call.

#### KV Cache effect

No direct invalidation; with rotation, a request that moves to another key loses that provider's per-key prompt cache.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Daily counts live in memory and restart from zero when the Host restarts.
- Subagent requests carry no `purpose`, so they use the conversation reserve.
- Provider rate-limit response headers (`x-ratelimit-*`) are not read, because the adapter does not expose them on the stream.
- No settings page or meter uses `ctx.studioLlmLimits` yet.
