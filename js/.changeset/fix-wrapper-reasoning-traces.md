---
'start-command': patch
---

Forward the model's reasoning fields through the agent-commander bun wrapper receipt envelope so natural-language agent runs record thinking traces in the per-target log, keep request-side reasoning in the flattened prompt, and capture the Formal AI thinking_steps alongside reasoning_content, reasoning and thinking. Add pi as a fully supported agent target: the pi target dispatches through the pi tool with thinking-enabled model patterns resolved against ~/.pi/agent/models.json, whose contextWindow and maxTokens bound its request budget. Dispatch every declared model pattern of a target separately: each pattern gets its own run, session block, trace handoff and budget, with the pi context ceiling resolved per dispatched pattern.
