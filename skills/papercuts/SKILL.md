---
name: papercuts
description: A tiny "papercuts" CLI tool that agents can use to complain about bullshit they encounter during work, like dead-end tool calls, broken links, or other frustrations. Use it proactively when small, non-blocking friction reveals something in a repo or workflow that should be sanded down later.
---

# Log papercuts

Record small friction immediately without interrupting the task.

1. Write one or two sentences: what you were doing, what got in the way, and, when useful, a likely cause or fix.
2. Identify both your agent runtime and exact model ID. Never shorten, generalize, or guess the model ID.
3. Name the subject with `--about <tool>` whenever the friction belongs to something other than the repo you are standing in — a CLI, MCP server, service, or skill. Friction about a tool is almost always hit from a different repo, and without `--about` it is filed where nobody who maintains that tool will ever read it.
4. Tag it with `--tag` from the canonical vocabulary below so recurring friction is countable. Run `papercuts tags` when unsure. Invent a new tag only when nothing fits.
5. Run `papercuts --agent <your-agent-name> --model <exact-model-id> [--about <tool>] [--tag <tag>] "<message>"` from the directory where the friction occurred. Omit `--model` only when the runtime exposes the exact ID for automatic detection.
6. If the CLI reports a similar open papercut, decide: same friction → `papercuts bump <id>` (it counts the repeat and you can drop your new entry from consideration); genuinely different → leave both.
7. Continue the original task. Mention the papercut to the user only when it materially affects the result.

Canonical tags: `broken-link`, `cleanup`, `config`, `deps`, `docs`, `dx`, `flaky-command`, `misleading-error`, `missing-tool`, `noisy-output`, `remote-ops`, `security`, `shell-quoting`, `slow-command`, `stale-cache`, `test-gap`, `tooling`, `upstream-bug`.

Use this for missed or dead-end tool calls, broken links, confusing or undocumented setup, flaky commands, stale caches, misleading errors, and non-obvious gotchas.

## Reviewing and closing them

- `papercuts list` shows this project's **open** papercuts (`--all` for every project, `--about <tool>` for one subject, `--resolved` for closed ones).
- `papercuts search <terms...>` filters the same way by text: every term must appear (case-insensitive) in the message, subject, tags, or directory. It takes the `list` options.
- `papercuts top [tag|about|project|agent|model]` ranks recurring friction by entries and total hits — the fastest way to find what is worth fixing.
- `papercuts show <id>` prints one entry in full (status, log path, resolution); `--json` for machine-readable output.
- `papercuts resolve <id> --note "<what fixed it>"` closes one after the underlying friction is gone. Do this when you fix something a papercut described; otherwise the log only grows and open friction becomes indistinguishable from fixed friction. It annotates every known Markdown copy; use `--file <path>` for a moved log or a worktree, and `--global-only` to leave Markdown untouched.
- `papercuts check [--all | --file <path>] [--fix]` finds Markdown copies whose status drifted from the global mirror.

The list covers all of the owner's machines. Entries from another machine are marked `@<machine>` and can be up to an hour old; `resolve` and `bump` work on them too, and the other machines see that after the next hourly sync. A lone unknown word such as `papercuts stats` is an error, not a new entry.

Do not use `PAPERCUTS.md` as a substitute for a real bug report, tracked work, or the final account of what was accomplished. Never include secrets, tokens, private user data, or raw credentials.

The CLI writes to `PAPERCUTS.md` at the enclosing Git root and records a short ID, timestamp, invocation directory, subject, agent runtime, and exact model ID. If `papercuts` is unavailable, continue the task and briefly report that the logging tool is not installed; do not create a different log format by hand.
