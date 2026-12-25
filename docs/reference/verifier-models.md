# Verifier models

The verifier is the model that compares the attempts when you [run several attempts and keep the best one](../llm-as-a-verifier.md). This page says which models work and how to connect one.

## Requirements

The model must return `logprobs`, numbers that say how likely it found each word. pi-subagents computes the scores from them. You can use:

- DeepSeek models from DeepSeek itself
- Gemini models on Google Vertex AI that return `logprobs` and can answer without thinking
- models on your own vLLM or SGLang server

Anthropic models do not work. Models from other services, OpenAI included, can fail even when they return `logprobs`.

Each run first tests the model on a good and a bad answer. If the model fails the test, no attempt starts.

## Name a model

Set `llm-as-a-verifier-model` to one of these:

- `provider/model`, such as `deepseek/deepseek-flash`. For a DeepSeek model, you can add `:off`, `:low`, `:high`, or `:max` to set how long it thinks.
- The name of a [profile](#profiles), a file that names a model and can hold its URL and API key.

Without the field, pi-subagents uses the profile named `default`. If there is none, the launch fails.

## Profiles

Use a profile for your own server, or to share a verifier between agents.

Save the profile `lab` as `~/.pi/agent/agents/verifiers/lab.md`. In a [trusted project](../agent-definitions.md#trust-a-project-to-use-its-agents), `.pi/agents/verifiers/lab.md` comes first. Do not commit a profile that holds an API key.

This profile uses a model on your own server:

```markdown
---
model: vllm/Qwen/Qwen3-32B
env: |
  OPENAI_BASE_URL=http://10.0.0.5:8000/v1
  OPENAI_API_KEY=your-key
---
```

| Field | Required | Value |
| --- | --- | --- |
| `model` | Yes | `provider/model`. The server receives only the part after the first slash, here `Qwen/Qwen3-32B`. |
| `thinking` | No | `off`, `low`, `high`, or `max`, for a DeepSeek model |
| `env` | No | The variables of one provider from the next table, laid out as in the example. Values are used as written, so `$NAME` is not replaced. |

The opening `---` must be the first line of the file. Any other field makes the launch fail.

## URL and API key

| Provider in `provider/model` | Variables |
| --- | --- |
| `deepseek` | `DEEPSEEK_API_KEY` |
| `gemini`, for Gemini on Google Vertex AI | `VERTEX_API_KEY` |
| Any other, for a server with an OpenAI-compatible API | `OPENAI_BASE_URL`, and `OPENAI_API_KEY` if the server needs one |

Put the URL and the API key together in one of these places. pi-subagents uses the first one that it finds:

1. The `env` field of the profile. The `env` field of an agent definition does not reach the verifier.
2. Pi's own setup: a URL from `~/.pi/agent/models.json` or from Pi's downloaded model list, with the API key from there or from `/login`. For `deepseek` and `gemini`, an exported key wins over a saved one.
3. The variables that you exported before you started Pi.

Use a profile if your `models.json` contains comments or trailing commas, or if your API key is written as `$NAME` or `!command`. The verifier cannot use those.

If a launch fails with `has no usable endpoint`, check the model name and run `pi update --models`. For your own server, use a profile.
