// Compare the public executables, all output channels, and the Markdown/JSONL they write.
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  symlinkSync,
  statSync,
  readdirSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
const native = process.env.PAPERCUTS_BIN;
const reference = [
  process.execPath,
  "--no-env-file",
  join(import.meta.dir, "../src/cli.ts"),
];
const paired = test.skipIf(!native);
function fixture(root: string) {
  const home = join(root, "home"),
    project = join(root, "project");
  mkdirSync(join(home, ".papercuts"), { recursive: true });
  mkdirSync(join(project, ".git"), { recursive: true });
  const folder = join(root, "Subject");
  mkdirSync(folder);
  const md = join(project, "PAPERCUTS.md"),
    copy = join(folder, "PAPERCUTS.md"),
    global = join(home, ".papercuts/global.jsonl");
  writeFileSync(
    join(home, ".papercuts/subjects.json"),
    JSON.stringify({ tool: folder }),
  );
  const row = {
    timestamp: "2025-01-02T03:04:05.000Z",
    message: "First useful parser failure diagnostic",
    agent: "Agent",
    modelId: "m[1m]",
    directory: project,
    about: "tool",
    tags: ["tests"],
    file: md,
  };
  const id = createHash("sha1")
    .update(row.timestamp + "\n" + row.message)
    .digest("hex")
    .slice(0, 6);
  const text = `## ${row.timestamp} — Agent\n\n- **Directory:** ${project}\n\n${row.message}\n`;
  writeFileSync(md, text, { mode: 0o640 });
  writeFileSync(copy, text);
  writeFileSync(
    global,
    `broken\n${JSON.stringify({ ...row, externalField: 7 })}\n${JSON.stringify({ ...row, id: "dddddd", directory: "/Upper", message: "spaces    inside", tags: ["dx"], status: "resolved", resolvedAt: row.timestamp, occurrences: 2 })}\n`,
  );
  return {
    home,
    project,
    md,
    copy,
    global,
    id,
    env: {
      HOME: home,
      PATH: process.env.PATH!,
      PAPERCUTS_AGENT: "test",
      PAPERCUTS_MODEL_ID: "test-model",
      PAPERCUTS_GLOBAL_FILE: global,
    },
  };
}
paired("add still logs when the decision service returns a malformed answer", () => {
  const root = mkdtempSync(join(tmpdir(), "papercuts-decision-"));
  try {
    const keys = join(root, "keys"), preload = join(root, "fetch.js");
    writeFileSync(keys, "test-key\n");
    writeFileSync(preload, `globalThis.fetch = async () => new Response(process.env.REPLY);`);
    writeFileSync(join(root, "curl"), `#!/bin/sh\ncat >/dev/null\nprintf '%s\\n200' "$REPLY"\n`, { mode: 0o755 });
    for (const cmd of [[...reference.slice(0, 2), "--preload", preload, reference[2]!], [resolve(native!)]]) {
      const f = fixture(join(root, cmd.length === 1 ? "native" : "bun"));
      for (const [message, answers, match] of [
        ["parser broke", [], false],
        ["parser stopped", { same: { choice: 1, probabilities: { none: 0.01 } } }, false],
        ["parser stalled", { same: { choice: "p0", probabilities: { none: 0.5 } } }, false],
        ["parser failed", { same: { choice: "p0", probabilities: { none: 0.01 } } }, true],
      ] as const) {
        const run = Bun.spawnSync([...cmd, "add", "--json", "-b", "tool", message], {
          cwd: f.project,
          env: { ...f.env, PATH: `${root}:${f.env.PATH}`, PAPERCUTS_DECIDE_KEYS: keys, REPLY: JSON.stringify({ answers }) },
        });
        expect(run.exitCode, run.stderr.toString()).toBe(0);
        const entry = JSON.parse(run.stdout.toString());
        expect(entry.similarTo).toBe(match ? f.id : undefined);
        expect(readFileSync(f.global, "utf8")).toContain(entry.id);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
paired(
  "each verb matches the old executable, including persisted data and failure streams",
  () => {
    const root = mkdtempSync(join(tmpdir(), "papercuts-parity-"));
    try {
      function scenario(cmd: string[]) {
        let f = fixture(root);
        const logs: string[] = [];
        const aliases = new Map<string, string>();
        const invoke = (args: string[], stdin = "") => {
          const r = Bun.spawnSync([...cmd, ...args], {
            cwd: f.project,
            env: f.env,
            stdin: Buffer.from(stdin),
          });
          let out = r.stdout.toString();
          if (args[0] === "add" && r.exitCode === 0) {
            const e = JSON.parse(out);
            expect(e.id).toBe(
              createHash("sha1")
                .update(e.timestamp + "\n" + e.message.trim())
                .digest("hex")
                .slice(0, 6),
            );
            aliases.set(e.id, "<new-id>");
            aliases.set(e.timestamp, "<added-at>");
          } else if (
            (args[0] === "bump" || args[0] === "resolve") &&
            args.includes("--json") &&
            r.exitCode === 0
          ) {
            const e = JSON.parse(out).entry;
            aliases.set(
              e.resolvedAt ?? e.lastSeen,
              args[0] === "bump" ? "<bumped-at>" : "<resolved-at>",
            );
          }
          let s = JSON.stringify([
            args,
            r.exitCode,
            out,
            r.stderr.toString(),
            ...[f.md, f.copy, f.global].map((p) => [
              statSync(p).mode,
              readFileSync(p, "utf8"),
            ]),
          ]);
          for (const [from, to] of aliases) s = s.replaceAll(from, to);
          logs.push(s);
        };
        for (const a of [
          ["--help"],
          ["path"],
          ["path", "--file", "other"],
          ["show"],
          ["show", f.id],
          ["show", "zz"],
          ["show", f.id, "dddddd"],
          ["show", f.id, "dddddd", "--json"],
          ["resolve", f.id, "fixed", "by", "upgrading"],
          ["resolve", f.id, "dddddd"],
          ["bump", f.id, "zz"],
          ["search"],
          ["search", "parser", "--json"],
          ["list"],
          ["list", "--all", "--any-status", "--json"],
          ["list", "--since", "nonsense"],
          ["list", "--since", "2024"],
          ["list", "--any-status", "--all", "--tag", "test-gap"],
          ["tags"],
          ["tags", "--json"],
          ...["tag", "agent", "model", "about", "project", "bad"].flatMap(
            (k) => [
              ["top", k, "--all", "--any-status"],
              ["top", k, "--all", "--any-status", "--json"],
            ],
          ),
          ["top", "tag", "--all", "--any-status", "-n", "1"],
          ["--bogus"],
          ["list", "-n", "-2"],
          ["check", "--file", "missing", "--json"],
          ["bump", f.id, "--global-only", "--file", "x"],
          ["bump", f.id, "--json"],
          ["resolve", f.id, "--note", "fixed\n it", "--json"],
          ["resolve", f.id],
          ["show", f.id],
          ["check", "--json"],
          ["bump", f.id, "--global-only", "--json"],
          ["check"],
          ["check", "--fix", "--json"],
          ["check"],
          [
            "add",
            "--json",
            "-b",
            "tool",
            "-t",
            "tests, unusual",
            "--",
            "First useful parser failure diagnostic twice",
          ],
        ])
          invoke(a);
        invoke(["add", "--json"], "# Piped\nmessage");
        return logs;
      }
      const a = scenario(reference);
      rmSync(root, { recursive: true, force: true });
      const b = scenario([resolve(native!)]);
      expect(b.length).toBe(a.length);
      for (let i = 0; i < a.length; i++)
        expect(b[i], `step ${i}`).toEqual(a[i]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
paired(
  "mixed Bun and Rust writers serialize aliased paths and recover dead owners",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "papercuts-mixed-"));
    try {
      const f = fixture(root);
      const mirror = join(f.home, "mirror");
      symlinkSync(f.global, mirror);
      const lock = f.global + ".lock";
      mkdirSync(
        join(lock, "owner-2147483647-00000000-0000-4000-a000-000000000000"),
        { recursive: true },
      );
      const writers = Array.from({ length: 18 }, (_, i) =>
        Bun.spawn(
          [...(i % 2 === 0 ? reference : [native!]), "bump", f.id, "--json"],
          {
            cwd: f.project,
            env: { ...f.env, PAPERCUTS_GLOBAL_FILE: i % 2 ? mirror : f.global },
            stdout: "pipe",
            stderr: "pipe",
          },
        ),
      );
      const rs = await Promise.all(
        writers.map(async (p) => [
          await p.exited,
          await new Response(p.stderr).text(),
        ]),
      );
      for (const r of rs) expect(r).toEqual([0, ""]);
      const rows = readFileSync(f.global, "utf8")
        .trim()
        .split("\n")
        .filter(l => l !== "broken") // A lifecycle update preserves the pre-existing torn record.
        .map((l) => JSON.parse(l));
      expect(rows[0].occurrences).toBe(19);
      for (const p of [f.md, f.copy]) {
        const text = readFileSync(p, "utf8");
        for (let i = 2; i <= 19; i++)
          expect(text.split(`(${i} total)`)).toHaveLength(2);
      }
      expect(existsSync(lock)).toBe(false);
      expect(readdirSync(f.project).filter((s) => s.includes(".tmp-"))).toEqual(
        [],
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
