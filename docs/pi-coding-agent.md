# Pi coding agent setup

Pi is an alternative coding agent CLI that can run behind the
[natural language mode](natural-language.md). The `start-agent-bun` wrapper
execs whichever agent CLI `START_NL_START_AGENT` names, so pi can serve as
the agent or summarizer dispatch target. Pi emits thinking events natively,
which makes it a good fit when the captured thinking matters.

## Install

```bash
$ npm install -g --ignore-scripts @earendil-works/pi-coding-agent
```

The `--ignore-scripts` flag skips the package lifecycle scripts.

## Register the local models

Pi reads provider and model definitions from `~/.pi/agent/models.json`. The
following configuration registers the two local targets: Formal AI at
`http://127.0.0.1:8080/api/openai/v1` and Qwen at `http://127.0.0.1:9932/v1`.
Both endpoints are local and ignore the API key, so `local` is a placeholder
rather than a secret.

```json
{
  "$schema": "https://pi.dev/schemas/models.schema.json",
  "providers": {
    "formal-ai": {
      "name": "Formal AI (local)",
      "baseUrl": "http://127.0.0.1:8080/api/openai/v1",
      "api": "openai-completions",
      "apiKey": "local",
      "models": [
        {
          "id": "formal-ai",
          "name": "Formal AI",
          "reasoning": true,
          "input": ["text"],
          "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 },
          "contextWindow": 131072,
          "maxTokens": 8192,
          "samplingParams": { "temperature": 0.7, "top_p": 0.95 }
        }
      ]
    },
    "qwen": {
      "name": "Strata local Qwen",
      "baseUrl": "http://127.0.0.1:9932/v1",
      "api": "openai-completions",
      "apiKey": "local",
      "models": [
        {
          "id": "qwen4-35b-a3b-gsq-rco-iq3_xxs",
          "name": "Qwen4-35B-A3B",
          "reasoning": true,
          "input": ["text", "image"],
          "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 },
          "contextWindow": 172032,
          "maxTokens": 49152,
          "samplingParams": { "temperature": 0.7, "top_p": 0.95, "top_k": 20 }
        }
      ]
    }
  }
}
```

## Thinking events: pi versus opencode

| | pi | opencode |
| --- | --- | --- |
| Thinking output | Emits thinking events natively; the model's reasoning streams as dedicated events the session capture sees directly | Drops reasoning from JSON output; the envelope carries role and content only |
| Capturing thinking | No extra plumbing needed | The `start-agent-bun` wrapper forwards every reasoning field the CLI reports (`reasoning_content`, `reasoning`, `thinking` and the Formal AI `thinking_steps`) through the receipt envelope so the per-target log still records the thinking |

When running through opencode, the wrapper also maps target names to
provider references opencode can resolve: `formal-ai` to `formalai/formal-ai`
and the bare `qwen` target to `strata/qwen`. An example of the local
provider configuration lives at
[examples/opencode.json](examples/opencode.json).
