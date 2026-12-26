<h1 align="center">papercuts</h1>

<p align="center">
  A tiny CLI that agents can use to complain about the bullshit they hit during
  work — dead-end tool calls, broken links, flaky commands, misleading errors —
  so recurring pain becomes countable and easy to sand down later.
</p>

```sh
papercuts -a codex -t broken-link "The docs linked to a removed API endpoint."
```

Each call appends a dated entry to a `PAPERCUTS.md` at your project root:

```md
## 2026-07-19T14:22:07.913Z — codex — gpt-5.6-sol

- **Directory:** `/Users/you/Development/papercuts`
- **Tags:** `broken-link`

The docs linked to a removed API endpoint.
```

**How it works, at a glance:**

- 📝 **Logs to `PAPERCUTS.md`** at the current Git project root (or the current
  directory when you're outside a repo).
- 🔎 **Auto-detects context** — UTC timestamp, working directory, agent runtime,
  and the exact model ID, so you never have to guess who hit what.
- 🌍 **Mirrors everything** to a cross-project log at `~/.papercuts/global.jsonl`
  that `papercuts list` reads, filters, and searches.

## Install

### Just the skill

To install only the companion skill (discoverable across Claude Code, Codex,
Cline, and 40+ other agent runtimes):

```sh
npx skills add https://github.com/safzanpirani/papercuts -g
```

### The full CLI

Requires [Bun](https://bun.sh) — the CLI uses Bun APIs and won't run under plain
Node. (For Bun-less machines, see the compiled-binary option below.)

```sh
git clone https://github.com/safzanpirani/papercuts.git
cd papercuts
bun install
bun link

# Make the companion skill discoverable to agents.
ln -s "$PWD/skills/papercuts" ~/.agents/skills/papercuts
```

For machines and containers without bun, compile a self-contained binary and
put it on the PATH:

```sh
bun run build            # produces dist/papercuts (no runtime needed)
cp dist/papercuts ~/.local/bin/
```

## Usage

```sh
papercuts --agent codex --model gpt-5.6-sol "The docs linked to a removed endpoint."
papercuts -a claude-code -m claude-opus-4-6 -t flaky-command "The test command assumes a different working directory."
papercuts -b fleet -t remote-ops "fleet cp accepts one source file, but the docs show several."
echo "The setup step was undocumented." | PAPERCUTS_MODEL_ID=gemini-2.5-pro papercuts
papercuts list                 # this project's OPEN papercuts, oldest → newest
papercuts list --all --json    # every project, machine-readable
papercuts list -t flaky-command --since 2026-07-01
papercuts list -b fleet --all  # everything logged about one tool
papercuts search blendkit --all --any-status  # entries mentioning a word, anywhere
papercuts top about --all      # what recurs most, by subject
papercuts top tag --all -n 10
papercuts tags                 # canonical vocabulary + what's in use
papercuts show 29558a          # one entry in full (--json for machine-readable)
papercuts bump 29558a          # hit the same friction again
papercuts resolve 29558a --note "Added a targeted error in cli.ts."
papercuts resolve 29558a --file ../renamed/PAPERCUTS.md   # annotate a moved copy
papercuts resolve 29558a --global-only                    # leave Markdown logs untouched
papercuts check --all          # Markdown copies that drifted from the mirror
papercuts check --file PAPERCUTS.md --fix
papercuts path
```

Agent detection is automatic for common runtimes. Model detection checks
the model variables of the detected agent (inside Codex, `CODEX_MODEL` but not
`ANTHROPIC_MODEL`), the active Codex rollout identified by
`CODEX_THREAD_ID`, and the newest Claude Code transcript for the current
project. Codex date partitions remain a newest-first serial scan. Claude transcript
metadata uses an eight-file stat pool, skips files that disappear between listing and
stat, and sorts by mtime with a stable path tie-break, so completion timing cannot
change which transcript wins. Use `--agent`/`-a` and `--model`/`-m`, or
`PAPERCUTS_AGENT` and `PAPERCUTS_MODEL_ID`, to set exact values explicitly.

Tag entries with `--tag`/`-t` (repeatable, comma-separated values allowed) so
recurring friction is countable across entries. Tags are folded onto a closed
vocabulary (`papercuts tags`) — `fleet-cli` and `ssh` both become `remote-ops`,
so near-duplicate tags cannot fragment the counts. A tag outside the vocabulary
is still stored, with a warning and a suggestion.

Name the subject with `--about`/`-b` when the friction belongs to a tool rather
than the repo you are standing in. Friction about a CLI or MCP server is usually
hit from some other project, so `--about` is what lets `papercuts top about`
group it and `papercuts list -b <tool>` retrieve it. Map a subject to the repo
that owns it in `~/.papercuts/subjects.json` and the entry is also filed there:

```json
{ "fleet": "/Users/me/Development/fleet" }
```

Each entry carries a short ID and a status. `papercuts list` shows open ones by
default; `papercuts resolve <id> --note "<fix>"` closes one in the mirror and
annotates every known Markdown copy, and `papercuts bump <id>` counts a repeat
instead of appending a near-duplicate. `add` compares each new message against
open entries and points at a likely match. When no entry shares enough words,
and `~/.config/see/key` (or `PAPERCUTS_DECIDE_KEYS`) holds Gemini API keys, one
per line, `add` asks Google's `gemini-decision-2` which open entry reports the
same friction in other words; `PAPERCUTS_DECIDE=0` turns that off. The message
and up to 24 open entries go to Google, so keep secrets out of messages. Entries
written before IDs and statuses existed get both derived on read, so old logs
keep working unchanged.

`show`, `resolve`, and `bump` take several IDs. When one of the words is not an ID,
nothing changes and the command fails; with several IDs, `--json` prints an array.

Lifecycle annotations match an entry's ID first; timestamp matching applies only to legacy headings without IDs. Bumping a resolved entry reopens it and clears its current resolution fields. The Markdown log retains the resolution and repeat history.

An entry's known copies are the log it was first written to and, when its subject
appears in `subjects.json`, the subject repo's log. `resolve` and `bump` annotate
each copy and name any copy that is missing or no longer holds the entry, such as a
log whose directory was renamed. Pass `--file` (repeatable) to annotate only the
named logs, for example the moved log or a log inside an isolated worktree. Pass
`--global-only` to update the mirror without touching any Markdown log.

`papercuts check` compares the mirror against each entry's known copies and
reports missing files, missing entries, and status drift. `check --file <path>`
instead checks every entry that a given log holds, which covers hand-copied logs the
mirror does not know about. Add `--fix` to append the missing `Resolved` or
`Hit again` bullet to each drifted copy.

## Several machines

`list`, `search`, `top`, `show` and the similar-entry check in `add` also read the
logs of other machines, which lie in `~/.papercuts/peers/<machine>.jsonl`. Their
entries carry `@machine` (`host` in JSON). The CLI itself never uses the network, so
a machine that is off changes nothing here.

`scripts/sync-peers` puts the logs there over ssh. Run it on one machine that reaches
the others, for example every hour:

```sh
scripts/sync-peers max mac ampere    # this machine first, then the ssh names of the others
```

It fetches every log and then gives each machine the logs of the others. A machine
that cannot be reached keeps its last copy until the next run. Every machine writes
only its own log, so two machines never write the same file, and a copy replaces the
old one only after it arrived whole.

`resolve` and `bump` also work on another machine's entry: they add a row for it to
this machine's log, and the other machines see it after the next run. Rows of one
entry (same ID, time and message) are merged when they are read. The hits of all
machines add up. A resolution on any machine closes the entry everywhere, and only a
bump made after it reopens it.

Only this machine's own entries go to the decision model. `check` without `--file`
also looks at this machine's entries alone.

Use `--file` or `PAPERCUTS_FILE` to override the per-project destination. Use
`PAPERCUTS_GLOBAL_FILE` to relocate the cross-project mirror, or set it to
`off` to disable mirroring. Papercuts always completes the primary Markdown append
first. After that succeeds, it writes distinct subject and global mirror destinations
concurrently. Duplicate canonical destinations, including symlink aliases, receive
one write. Lifecycle updates such as `resolve` and `bump` read their current state
under the same destination locks before publishing changes, including explicitly
selected `--file` copies. `check --fix` locks the mirror and the copy being repaired
and rereads current lifecycle status so a concurrent update cannot be undone.

Concurrent writers use process-shared locks, acquiring every destination in sorted
canonical-path order to avoid cycles between stores. Existing symlinks and aliased
parent directories share a lock, while log symlinks and permissions are preserved.
A lock records its process ID and a unique ownership token. Later writers recover
locks after the owner exits. Waiters fail after ten seconds if the owner stays alive;
they never evict a slow live writer. Locks require cooperating clients on the same
host. Older clients and external editors do not participate in this protocol.
On Windows, update all Bun writers before running the native CLI alongside them.
Both writers ignore case when ordering locks, but share one lock for different
spellings only after verifying they identify the same directory entry and file.
Existing 8.3 aliases share the long name's lock. For a new destination, use the
long name: both writers reject unresolved `~`-digit spellings before writing.
Older Bun writers use a different lock order.

Lifecycle updates publish Markdown before JSON and attempt rollback on ordinary
write failures. A process kill can interrupt a multi-file update and leave
unfinished temporary files. Lock recovery restores access but does not repair
partially published history.

The companion skill is intentionally small: it teaches an agent to record a
papercut immediately, in one or two useful sentences, without interrupting the
task or turning the log into an issue tracker.

## Native CLI

The standalone Rust binary in `rs/` reads and writes the same Markdown and JSONL
as the Bun CLI. To compare them before switching, build with `mbx build --release
--locked` in `rs/` on the build host. From the project root run:

```sh
PAPERCUTS_BIN="$PWD/rs/target/release/papercuts" bun test test/cli.test.ts test/native-parity.test.ts test/peers.test.ts
PAPERCUTS_BIN="$PWD/rs/target/release/papercuts" bun test/live-parity.ts /path/to/store-snapshot.jsonl
```

The first command includes simultaneous Bun and native writers in a disposable
store. The second uses only read commands and compares the complete output.
