---
name: claude-code-agent
description: >-
  Use this skill when delegating full coding, refactoring, debugging, or implementation
  tasks to Claude Code via the `claude_code_task` MCP tool (direct edits or isolated git worktrees).
---

# Claude Coding Sub-Agent Workflow

Delegate end-to-end coding tasks to Claude Code via `claude_code_task`. Local `~/.claude` and `.claude` skills, hooks, and MCP servers are stripped; only Antigravity skills passed in `skills` are forwarded. Network access (`WebSearch`, `WebFetch`, and normal CLI network access) is enabled.

## Steps

1. **Decide edit isolation**:
   - Default (`worktree: false`): Claude edits `cwd` directly. Use this for sequential single-agent work.
   - Isolated (`worktree: true`): Claude works in a dedicated git worktree and branch (`agy-cc/<label>-<id>`). Use this for parallel tasks or risky refactors you want to inspect before merging.
2. **Check permission posture**:
   - Default (`permission_mode: "auto"`): Claude's classifier approves safe actions and immediately denies undecided risky actions (returned under `Permissions Refused` — never hangs).
   - If a task requires explicit edits without Bash approval, pass `permission_mode: "acceptEdits"`. Only pass `permission_mode: "bypassPermissions"` when the user explicitly requests unrestricted execution.
3. **Forward only needed skills**:
   - Pass relevant Antigravity skill names/paths in `skills: [...]` so Claude loads only what the task needs.
4. **Review results & worktrees**:
   - Inspect `Files Touched`, `Tools Used`, `Permissions Refused`, and any `Worktree` commits/diff stat in the reply.
   - Verify builds/tests in the workspace (or merge the worktree branch when satisfied), then clean up finished worktrees via `claude_manage(action: "remove_worktree", worktree_path, delete_branch)`.
   - Use `resume_session_id` to ask Claude for follow-up fixes in the same session.
