---
name: claude-plan-review
description: >-
  Use this skill when the user wants a second opinion, architecture plan, design critique,
  or code review from Claude Code using the `claude_plan_or_review` MCP tool.
---

# Claude Plan & Review Workflow

Delegate read-only planning, architecture design, code review, or advisory questions to Claude Code via `claude_plan_or_review`. Claude runs with `Read`, `Glob`, `Grep` (restricted to the workspace), plus `WebSearch` and `WebFetch` for external documentation. Local `~/.claude` and `.claude` skills, hooks, and MCP servers are stripped.

## Steps

1. **Choose the role**:
   - `role: "planner"` for implementation plans, trade-off analysis, or decomposition.
   - `role: "reviewer"` for code review, bug hunting, security audit, or diff critique.
   - `role: "advisor"` for concise second opinions or technical questions.
2. **Pass explicit context and skills**:
   - Always pass the absolute workspace path in `cwd`.
   - If the task benefits from specific Antigravity skills, list their names (or paths) in `skills: [...]`. Call `claude_manage(action: "list_skills", cwd)` first if you are unsure which skill names exist.
   - Top-level `CLAUDE.md` / `AGENTS.md` are appended safely as plain text by default (`include_project_instructions: true`). Set it to `false` for a completely blank-slate review.
3. **Iterate or branch**:
   - Capture the returned `Session ID` and pass `resume_session_id` for follow-up critique without re-explaining context.
   - Pass `fork_session: true` alongside `resume_session_id` to explore an alternative angle from the same starting point.
4. **Synthesize findings**:
   - Verify Claude's cited file paths and claims directly before acting on or presenting recommendations.
