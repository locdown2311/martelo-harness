---
description: "Package map for the Llama Studio family: capabilities ported from Llama Studio into the harness as plugins, for users and maintainers of the martelo-harness distribution."
kind: "package-group"
---

# studio/ — Llama Studio family

English | [中文](README.zh.md)

## Summary

The `studio/` group holds capabilities that Llama Studio had and the harness lacked, ported as plugins on documented extension points so the distribution can keep taking upstream releases. `llm-limits` keeps model requests under provider per-minute and daily limits and rotates several API keys of one route. Each package is opt-in: a composition mounts it beside the plugins it extends.

## Table of Contents

- [Packages](#packages)
- [Related documentation](#related-documentation)
- [Dev Note](#dev-note)

-----

<a id="packages"></a>
## Packages

| Package | What it provides |
|---|---|
| [`llm-limits/`](llm-limits/README.md) | Per-minute request windows with a conversation reserve, daily caps, and API key rotation for provider routes |

-----

<a id="related-documentation"></a>
## Related documentation

- [LLM streaming subsystem](../../docs/subsystems/llm-streaming.md) — the `llm/stream` waterfall and failure codes the limits build on.
- [dsh-llm-retry](../llm/llm-retry/README.md) — the provider retry policy that schedules attempts after a refused request.

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
