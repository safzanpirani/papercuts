import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cli = join(import.meta.dir, "..", "src", "cli.ts");
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function run(cwd: string, environment: Record<string, string>, ...args: string[]) {
  const child = Bun.spawn({
    cmd: process.env.PAPERCUTS_BIN ? [process.env.PAPERCUTS_BIN, ...args] : [process.execPath, "--no-env-file", cli, ...args],
    cwd,
    env: { PATH: process.env.PATH ?? "", ...environment },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

test("show prints an entry instead of logging `show <id>` as a new papercut", async () => {
  const root = await mkdtemp(join(tmpdir(), "papercuts-cli-"));
  directories.push(root);
  const environment = {
    HOME: root,
    PAPERCUTS_FILE: join(root, "PAPERCUTS.md"),
    PAPERCUTS_GLOBAL_FILE: join(root, "global.jsonl"),
    PAPERCUTS_AGENT: "test-agent",
    PAPERCUTS_MODEL_ID: "test-model",
  };

  const added = await run(root, environment, "--json", "-b", "fleet", "fleet cp rejected a second source file.");
  expect(added.code).toBe(0);
  const { id } = JSON.parse(added.stdout) as { id: string };
  const markdown = await readFile(environment.PAPERCUTS_FILE, "utf8");
  const mirror = await readFile(environment.PAPERCUTS_GLOBAL_FILE, "utf8");

  const shown = await run(root, environment, "show", id.slice(0, 4));
  expect(shown.code).toBe(0);
  expect(shown.stdout).toContain(id);
  expect(shown.stdout).toContain("fleet cp rejected a second source file.");
  expect(shown.stdout).toContain("about:fleet");

  const json = await run(root, environment, "show", id, "--json");
  expect(JSON.parse(json.stdout)).toMatchObject({ id, status: "open", about: "fleet" });

  const missing = await run(root, environment, "show", "zzzzzz");
  expect(missing.code).toBe(1);
  expect(missing.stderr).toContain("no papercut with ID zzzzzz");

  expect(await readFile(environment.PAPERCUTS_FILE, "utf8")).toBe(markdown);
  expect(await readFile(environment.PAPERCUTS_GLOBAL_FILE, "utf8")).toBe(mirror);
});

test("search filters entries by text instead of logging `search <terms>` as a new papercut", async () => {
  const root = await mkdtemp(join(tmpdir(), "papercuts-cli-"));
  directories.push(root);
  const environment = {
    HOME: root,
    PAPERCUTS_FILE: join(root, "PAPERCUTS.md"),
    PAPERCUTS_GLOBAL_FILE: join(root, "global.jsonl"),
    PAPERCUTS_AGENT: "test-agent",
    PAPERCUTS_MODEL_ID: "test-model",
  };

  const blend = await run(root, environment, "--json", "-b", "blendkit", "Export --apply-uv dropped the UV map.");
  const fleet = await run(root, environment, "--json", "fleet cp rejected a second source file.");
  const { id: blendId } = JSON.parse(blend.stdout) as { id: string };
  const { id: fleetId } = JSON.parse(fleet.stdout) as { id: string };
  const markdown = await readFile(environment.PAPERCUTS_FILE, "utf8");
  const mirror = await readFile(environment.PAPERCUTS_GLOBAL_FILE, "utf8");

  const bySubject = await run(root, environment, "search", "BlendKit", "--all");
  expect(bySubject.code).toBe(0);
  expect(bySubject.stdout).toContain(blendId);
  expect(bySubject.stdout).not.toContain(fleetId);

  const byMessage = await run(root, environment, "search", "fleet", "SOURCE", "--json", "--all");
  expect((JSON.parse(byMessage.stdout) as { id: string }[]).map((entry) => entry.id)).toEqual([fleetId]);

  const none = await run(root, environment, "search", "fleet", "uv", "--all");
  expect(none.stdout).toContain('No open papercuts matching "fleet uv".');

  const literal = await run(root, environment, "search", "--all", "--", "--APPLY-UV");
  expect(literal.code).toBe(0);
  expect(literal.stdout).toContain(blendId);
  const afterSeparator = await run(root, environment, "search", "fleet", "--all", "--", "uv");
  expect(afterSeparator.stdout).toContain('No open papercuts matching "fleet uv".');

  const empty = await run(root, environment, "search");
  expect(empty.code).toBe(1);
  expect(empty.stderr).toContain("search requires at least one term");

  expect(await readFile(environment.PAPERCUTS_FILE, "utf8")).toBe(markdown);
  expect(await readFile(environment.PAPERCUTS_GLOBAL_FILE, "utf8")).toBe(mirror);
});

test("a lone unknown word is a mistyped command, never a new papercut", async () => {
  const root = await mkdtemp(join(tmpdir(), "papercuts-cli-"));
  directories.push(root);
  const environment = { HOME: root, PAPERCUTS_AGENT: "test-agent", PAPERCUTS_MODEL_ID: "test-model", PAPERCUTS_DECIDE: "0" };

  for (const args of [["stats"], ["stats", "--json"], ["-b", "fleet", "lst"]]) {
    const result = await run(root, environment, ...args);
    const word = args.find((arg) => arg === "stats" || arg === "lst")!;
    expect([result.code, result.stdout]).toEqual([1, ""]);
    expect(result.stderr).toContain(`unknown command \`${word}\` (see \`papercuts --help\`); \`papercuts add ${word}\` logs the word itself`);
  }
  expect((await run(root, environment, "list", "--all")).stdout).toContain("No open papercuts");

  for (const args of [["add", "stats"], ["fleet hangs"], ["fleet", "hangs"]]) expect((await run(root, environment, ...args)).code).toBe(0);
  expect((await run(root, environment, "stats", "--help")).stdout).toContain("Usage:");
});

test("an ID that only a synced PAPERCUTS.md holds is reported with its place", async () => {
  const root = await mkdtemp(join(tmpdir(), "papercuts-cli-"));
  directories.push(root);
  const environment = {
    HOME: root,
    PAPERCUTS_FILE: join(root, "PAPERCUTS.md"),
    PAPERCUTS_GLOBAL_FILE: join(root, "global.jsonl"),
    PAPERCUTS_AGENT: "test-agent",
    PAPERCUTS_MODEL_ID: "test-model",
  };
  const markdown = "# Papercuts\n\n## df08f4 · 2026-11-03T12:28:48.280Z — omp — some-model\n\n- **Directory:** `/x`\n\nA black band.\n\n";
  await writeFile(environment.PAPERCUTS_FILE, markdown);

  for (const args of [["show", "df08f4"], ["resolve", "df08", "--note", "fixed"], ["bump", "df08f4"]]) {
    const result = await run(root, environment, ...args);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      `no papercut with ID ${args[1]} in this machine's mirror; it is only in ${environment.PAPERCUTS_FILE}:3 (logged on another machine, or before this mirror began)`);
  }
  expect((await run(root, environment, "show", "zzzzzz")).stderr.trimEnd()).toEndWith("no papercut with ID zzzzzz");
  expect(await readFile(environment.PAPERCUTS_FILE, "utf8")).toBe(markdown);
});

test("resolve, bump and show act on every named ID, or change nothing when one word is no ID", async () => {
  const root = await mkdtemp(join(tmpdir(), "papercuts-cli-"));
  directories.push(root);
  const environment = {
    HOME: root,
    PAPERCUTS_FILE: join(root, "PAPERCUTS.md"),
    PAPERCUTS_GLOBAL_FILE: join(root, "global.jsonl"),
    PAPERCUTS_AGENT: "test-agent",
    PAPERCUTS_MODEL_ID: "test-model",
  };
  const ids: string[] = [];
  for (const message of ["Export dropped the UV map.", "fleet cp rejected a second source file."]) {
    ids.push((JSON.parse((await run(root, environment, "add", "--json", message)).stdout) as { id: string }).id);
  }
  const [first, second] = ids as [string, string];
  const markdown = await readFile(environment.PAPERCUTS_FILE, "utf8");
  const mirror = await readFile(environment.PAPERCUTS_GLOBAL_FILE, "utf8");

  for (const args of [["resolve", first, "fixed", "by", "upgrading"], ["bump", first, second, "fixed"], ["show", first, "fixed"]]) {
    const result = await run(root, environment, ...args);
    expect([result.code, result.stdout]).toEqual([1, ""]);
    expect(result.stderr).toContain("no papercut with ID fixed");
    if (args[0] !== "show") expect(result.stderr).toContain("--note");
  }
  expect(await readFile(environment.PAPERCUTS_FILE, "utf8")).toBe(markdown);
  expect(await readFile(environment.PAPERCUTS_GLOBAL_FILE, "utf8")).toBe(mirror);

  const bumped = await run(root, environment, "bump", first, second, "--json");
  expect(JSON.parse(bumped.stdout)).toMatchObject([{ entry: { id: first, occurrences: 2 } }, { entry: { id: second, occurrences: 2 } }]);

  // An ID named twice is one entry.
  const resolved = await run(root, environment, "resolve", first, second, first.slice(0, 5), "--note", "fixed both");
  expect([resolved.code, resolved.stderr]).toEqual([0, ""]);
  for (const id of ids) expect(resolved.stdout).toContain(`✓ Resolved ${id}`);

  const shown = await run(root, environment, "show", first, second, "--json");
  expect(JSON.parse(shown.stdout)).toMatchObject(ids.map((id) => ({ id, status: "resolved", resolution: "fixed both" })));
  const text = await run(root, environment, "show", first, second);
  for (const id of ids) expect(text.stdout).toContain(id);
});

test("a failure reading the second log leaves the entire batch unchanged", async () => {
  const root = await mkdtemp(join(tmpdir(), "papercuts-batch-"));
  directories.push(root);
  const mirror = join(root, "global.jsonl"), log = join(root, "PAPERCUTS.md");
  const env = { HOME: root, PAPERCUTS_GLOBAL_FILE: mirror, PAPERCUTS_FILE: log, PAPERCUTS_AGENT: "test", PAPERCUTS_MODEL_ID: "test" };
  const first = JSON.parse((await run(root, env, "add", "--json", "First entry in the log.")).stdout);
  const second = { ...first, id: first.id === "fffffe" ? "fffffd" : "fffffe", message: "Log path is a directory.", file: root };
  const before = `${JSON.stringify(first)}\n${JSON.stringify(second)}\n`;
  await writeFile(mirror, before);
  const markdown = await readFile(log, "utf8");
  for (const verb of ["bump", "resolve"]) {
    const result = await run(root, env, verb, first.id, second.id, "--json");
    expect([result.code, result.stdout]).toEqual([1, ""]);
    expect(await readFile(log, "utf8")).toBe(markdown);
    expect(await readFile(mirror, "utf8")).toBe(before);
  }
});

test("competing resolutions of overlapping batches leave only the winning pair resolved", async () => {
  const root = await mkdtemp(join(tmpdir(), "papercuts-race-"));
  directories.push(root);
  const env = { HOME: root, PAPERCUTS_GLOBAL_FILE: join(root, "global.jsonl") };
  const rows = ["aaaaaa", "bbbbbb", "cccccc"].map(id => ({ id, timestamp: "2026-01-01T00:00:00.000Z", message: id,
    agent: "test", modelId: "test", directory: root, tags: [], file: join(root, "PAPERCUTS.md") }));
  await writeFile(env.PAPERCUTS_GLOBAL_FILE, rows.map(row => JSON.stringify(row)).join("\n"));
  const results = await Promise.all(["aaaaaa", "bbbbbb"].map(id => run(root, env, "resolve", id, "cccccc", "--global-only", "--note", id)));
  expect(results.map(r => r.code).sort()).toEqual([0, 1]);
  const updated = JSON.parse((await run(root, env, "list", "--all", "--resolved", "--json")).stdout);
  const winner = results[0]!.code === 0 ? "aaaaaa" : "bbbbbb";
  expect(updated.map((r: { id: string }) => r.id).sort()).toEqual([winner, "cccccc"]);
});

test("list, search and top give complete JSON and say when the text is cut", async () => {
  const root = await mkdtemp(join(tmpdir(), "papercuts-cli-"));
  directories.push(root);
  const environment = { HOME: root, PAPERCUTS_GLOBAL_FILE: join(root, "global.jsonl") };
  const rows = Array.from({ length: 25 }, (_, index) => ({
    id: (index + 1).toString(16).padStart(6, "0"),
    timestamp: `2026-01-01T00:00:${String(index).padStart(2, "0")}.000Z`,
    message: `Friction number ${index}`,
    agent: "test-agent",
    modelId: "test-model",
    directory: root,
    about: `tool-${index}`,
    tags: [],
    file: join(root, "PAPERCUTS.md"),
  }));
  await writeFile(environment.PAPERCUTS_GLOBAL_FILE, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));

  for (const args of [["list"], ["search", "friction"], ["top", "about"]]) {
    const json = await run(root, environment, ...args, "--all", "--json");
    expect(JSON.parse(json.stdout)).toHaveLength(25);
    const limited = await run(root, environment, ...args, "--all", "--json", "--limit", "3");
    expect(JSON.parse(limited.stdout)).toHaveLength(3);
    const text = await run(root, environment, ...args, "--all");
    expect(text.stdout).toContain("(showing 20 of 25; use --limit 0 for all)");
    expect((await run(root, environment, ...args, "--all", "--limit", "0")).stdout).not.toContain("(showing");
  }
});

test("top project counts a Git project once, whatever subdirectory an entry was logged in", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "papercuts-cli-")));
  directories.push(root);
  const environment = { HOME: root, PAPERCUTS_GLOBAL_FILE: join(root, "global.jsonl"), PAPERCUTS_DECIDE: "0" };
  const project = join(root, "project");
  for (const name of [".git", "a", "b/c"]) await mkdir(join(project, name), { recursive: true });
  for (const directory of [project, join(project, "a"), join(project, "b/c"), root]) {
    expect((await run(directory, environment, "add", "some friction")).code).toBe(0);
  }
  // A path of another system names no project here, least of all the current one.
  const foreign = process.platform === "win32" ? "/home/x/repo" : "C:\\Users\\x\\repo";
  await mkdir(join(root, "peers"));
  await writeFile(join(root, "peers", "other.jsonl"),
    `${JSON.stringify({ id: "aaaaaa", timestamp: "2026-01-01T00:00:00.000Z", message: "x", directory: foreign })}\n`);

  const top = JSON.parse((await run(project, environment, "top", "project", "--all", "--json")).stdout) as { project: string }[];
  expect(top[0]).toEqual({ project, entries: 3, hits: 3 } as never);
  expect(top.slice(1).map((row) => row.project).sort()).toEqual([root, foreign].sort());
});

test("without --all, entries of a repository nested in this one stay out, those of a worktree or plain folder do not", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "papercuts-cli-")));
  directories.push(root);
  const environment = { HOME: root, PAPERCUTS_GLOBAL_FILE: join(root, "global.jsonl"), PAPERCUTS_DECIDE: "0" };
  const project = join(root, "project");
  for (const name of [".git", "pkg", "submodule/src", "clone/.git", "worktree"]) await mkdir(join(project, name), { recursive: true });
  await writeFile(join(project, "submodule/.git"), "gitdir: ../.git/modules/submodule\n");
  await writeFile(join(project, "worktree/.git"), `gitdir: ${project}/.git/worktrees/worktree\n`);
  for (const name of ["pkg", "submodule/src", "clone", "worktree"]) {
    expect((await run(join(project, name), environment, "add", "-b", name, "some friction")).code).toBe(0);
  }
  const listed = async (cwd: string, ...args: string[]) =>
    (JSON.parse((await run(cwd, environment, "list", "--json", ...args)).stdout) as { about: string }[]).map((entry) => entry.about);

  expect(await listed(project)).toEqual(["pkg", "worktree"]);
  expect(await listed(join(project, "submodule"))).toEqual(["submodule/src"]);
  // Outside a Git project the current directory covers everything below it.
  for (const all of [await listed(root), await listed(project, "--all")]) {
    expect(all).toEqual(["pkg", "submodule/src", "clone", "worktree"]);
  }
});

test("bump and resolve report the copy of a deleted project as missed, without making its folder again", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "papercuts-cli-")));
  directories.push(root);
  const environment = { HOME: root, PAPERCUTS_GLOBAL_FILE: join(root, "global.jsonl"), PAPERCUTS_DECIDE: "0" };
  const project = join(root, "gone", "project");
  await mkdir(join(project, ".git"), { recursive: true });
  const { id, file } = JSON.parse((await run(project, environment, "add", "--json", "some friction")).stdout) as { id: string; file: string };
  await rm(join(root, "gone"), { recursive: true });

  for (const [verb, status] of [["bump", "open"], ["resolve", "resolved"]] as const) {
    const result = await run(root, environment, verb, id, "--json");
    expect([result.code, result.stderr]).toEqual([0, ""]);
    expect(JSON.parse(result.stdout)).toMatchObject({ entry: { status, occurrences: 2 }, annotated: [], missed: [file] });
    expect(existsSync(join(root, "gone"))).toBe(false);
  }
  expect(JSON.parse(await readFile(environment.PAPERCUTS_GLOBAL_FILE, "utf8"))).toMatchObject({ id, status: "resolved", occurrences: 2 });
});

test("an entry added to a log without a final newline gets its own heading, which bump finds", async () => {
  const root = await mkdtemp(join(tmpdir(), "papercuts-cli-"));
  directories.push(root);
  const environment = { HOME: root, PAPERCUTS_FILE: join(root, "PAPERCUTS.md"), PAPERCUTS_GLOBAL_FILE: join(root, "global.jsonl"), PAPERCUTS_DECIDE: "0" };
  for (const [before, start] of [["last line", "last line\n## "], ["last line\n", "last line\n## "], ["", "# PAPERCUTS\n\nSmall,"]] as const) {
    await writeFile(environment.PAPERCUTS_FILE, before);
    const { id } = JSON.parse((await run(root, environment, "add", "--json", "some friction")).stdout) as { id: string };
    const markdown = await readFile(environment.PAPERCUTS_FILE, "utf8");
    expect(markdown).toStartWith(start);
    expect(markdown).toContain(`\n## ${id} · `);
    expect(JSON.parse((await run(root, environment, "bump", id, "--json")).stdout)).toMatchObject({ annotated: [environment.PAPERCUTS_FILE], missed: [] });
  }
});

test("subjects.json keys match a subject in any spelling that --about accepts", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "papercuts-cli-")));
  directories.push(root);
  const environment = { HOME: root, PAPERCUTS_FILE: join(root, "PAPERCUTS.md"), PAPERCUTS_GLOBAL_FILE: join(root, "global.jsonl"), PAPERCUTS_DECIDE: "0" };
  const repo = (name: string) => join(root, "repos", name);
  await mkdir(join(root, ".papercuts"));
  // The exact key wins over another spelling of it.
  await writeFile(join(root, ".papercuts", "subjects.json"),
    JSON.stringify({ Fleet: repo("fleet"), My_Tool: repo("my-tool"), "SEE": repo("other"), see: repo("see") }));

  for (const [about, name] of [["Fleet", "fleet"], ["my tool", "my-tool"], ["see", "see"]] as const) {
    const { id } = JSON.parse((await run(root, environment, "add", "--json", "-b", about, "some friction")).stdout) as { id: string };
    const copy = join(repo(name), "PAPERCUTS.md");
    expect(await readFile(copy, "utf8")).toContain(`## ${id} · `);
    expect(JSON.parse((await run(root, environment, "bump", id, "--json")).stdout)).toMatchObject({ annotated: [environment.PAPERCUTS_FILE, copy] });
  }
  expect(existsSync(repo("other"))).toBe(false);
});

test("another agent's model variable does not name the model of the detected agent", async () => {
  const root = await mkdtemp(join(tmpdir(), "papercuts-cli-"));
  directories.push(root);
  const sessions = join(root, ".codex", "sessions", "2026", "01", "01");
  await mkdir(sessions, { recursive: true });
  await writeFile(join(sessions, "rollout-2026-01-01T00-00-00-thread-1.jsonl"),
    `${JSON.stringify({ type: "turn_context", payload: { model: "gpt-session" } })}\n`);
  const common = { HOME: root, PAPERCUTS_FILE: join(root, "PAPERCUTS.md"), PAPERCUTS_GLOBAL_FILE: join(root, "global.jsonl"), PAPERCUTS_DECIDE: "0", ANTHROPIC_MODEL: "claude-set" };

  for (const [environment, agent, modelId] of [
    [{ CODEX_THREAD_ID: "thread-1" }, "codex", "gpt-session"],
    [{ CODEX_THREAD_ID: "thread-1", CODEX_MODEL: "gpt-set" }, "codex", "gpt-set"],
    [{ CODEX_THREAD_ID: "thread-1", PAPERCUTS_MODEL_ID: "exact" }, "codex", "exact"],
    [{ CODEX_THREAD_ID: "unsaved" }, "codex", "unknown-model"],
    [{ CLAUDECODE: "1", CODEX_MODEL: "gpt-set" }, "claude-code", "claude-set"],
    // These have no variable of their own, so any that is set is the best sign.
    [{ DROID_SESSION_ID: "1" }, "factory-droid", "claude-set"],
    [{}, "unknown-agent", "claude-set"],
  ] as [Record<string, string>, string, string][]) {
    const added = await run(root, { ...common, ...environment }, "add", "--json", "some friction");
    expect(JSON.parse(added.stdout)).toMatchObject({ agent, modelId });
  }
});
