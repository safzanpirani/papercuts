// Exercise both real writers against the same on-disk protocol, including on Windows.
import { test, expect } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
  rmdirSync,
  existsSync,
  watch,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
const native = process.env.PAPERCUTS_BIN;
const old = process.env.PAPERCUTS_REFERENCE
  ? [process.execPath, process.env.PAPERCUTS_REFERENCE]
  : [process.execPath, join(import.meta.dir, "../src/cli.ts")];
const paired = test.skipIf(!native);
const writers = () => [old, [native!]];
function setup() {
  const root = mkdtempSync(join(tmpdir(), "pc-store-"));
  const mirror = join(root, "mirror.jsonl");
  return {
    root,
    mirror,
    env: {
      ...process.env,
      HOME: root,
      PAPERCUTS_GLOBAL_FILE: mirror,
      PAPERCUTS_FILE: join(root, "log.md"),
      PAPERCUTS_AGENT: "test",
      PAPERCUTS_MODEL_ID: "native-parity",
    },
  };
}
paired(
  "lifecycle edits only the matching bytes; an unsupported target fails without writing",
  () => {
    const f = setup();
    try {
      const unusual =
        ' {"id":"face01","timestamp":"2020-01-01","message":"ok","unknown":"\\ud800"}  \r\n';
      const target =
        '{"id":"beef01","timestamp":"2020-01-01","message":"another"}';
      for (const w of writers()) {
        const raw = unusual + "bad line\r\n" + target + "\n";
        writeFileSync(f.mirror, raw);
        const r = Bun.spawnSync([...w, "bump", "beef", "--global-only"], {
          env: f.env,
        });
        expect([r.exitCode, r.stderr.toString()]).toEqual([0, ""]);
        const after = readFileSync(f.mirror, "utf8");
        expect(after.startsWith(unusual + "bad line\r\n")).toBe(true);
        expect(JSON.parse(after.split("\n")[2]!).occurrences).toBe(2);
        if (w[0] === native) {
          const bad = Bun.spawnSync([...w, "bump", "face", "--global-only"], {
            env: f.env,
          });
          expect(bad.exitCode).toBe(1);
          expect(bad.stderr.toString()).toContain("unsupported JSON");
          expect(readFileSync(f.mirror, "utf8")).toBe(after);
        }
      }
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  },
);
paired("unterminated mirror records do not swallow the following entry", () => {
  const f = setup();
  try {
    for (const w of writers()) {
      for (const tail of [
        '{"id":"old","timestamp":"x","message":"y"}',
        '{"incomplete":',
      ]) {
        writeFileSync(f.mirror, tail);
        const r = Bun.spawnSync([...w, "add", "--json", "after boundary"], {
          env: f.env,
        });
        expect([r.exitCode, r.stderr.toString()]).toEqual([0, ""]);
        const [first, second] = readFileSync(f.mirror, "utf8").split("\n");
        expect(first).toBe(tail);
        expect(JSON.parse(second!).id).toBe(JSON.parse(r.stdout.toString()).id);
      }
    }
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});
paired(
  "both writers wait behind a live owner, recover empty/dead locks, and serialize mixed bumps",
  async () => {
    const f = setup();
    try {
      const row = { id: "abc123", message: "x", timestamp: "2020-01-01" };
      const mirror =
        process.platform === "win32"
          ? join(f.root, "VeryLongMirrorName.jsonl")
          : f.mirror;
      writeFileSync(mirror, JSON.stringify(row) + "\n");
      const lock = mirror + ".lock";
      const opts = {
        env: { ...f.env, PAPERCUTS_GLOBAL_FILE: mirror },
        stdout: "pipe" as const,
        stderr: "pipe" as const,
      };
      const args = ["bump", "abc", "--global-only", "--json"];
      let count = 1;
      for (const w of writers()) {
        let alias = mirror;
        if (process.platform === "win32") {
          const r = Bun.spawnSync(
            [
              "cmd.exe",
              "/d",
              "/c",
              "for %I in (VeryLongMirrorName.jsonl) do @echo %~snxI",
            ],
            { cwd: f.root },
          );
          expect(r.exitCode).toBe(0);
          const name = r.stdout.toString().trim();
          expect(
            name,
            "this fixture requires an NTFS volume with 8.3 aliases enabled",
          ).toMatch(/~[0-9]/);
          alias = join(f.root, name);
        }
        const marker = join(
          lock,
          `owner-${process.pid}-00000000-0000-4000-a000-000000000000`,
        );
        mkdirSync(marker, { recursive: true });
        const pending = Promise.withResolvers<void>();
        const watcher = watch(f.root, () => {
          if (
            readdirSync(f.root).some((s) =>
              s.startsWith(basename(lock) + ".tmp-"),
            )
          )
            pending.resolve();
        });
        const child = Bun.spawn([...w, ...args], {
          ...opts,
          env: { ...opts.env, PAPERCUTS_GLOBAL_FILE: alias },
        });
        try {
          await Promise.race([
            pending.promise,
            child.exited.then(() => {
              throw Error("writer exited before lock acquisition");
            }),
          ]);
        } finally {
          watcher.close();
        }
        expect(child.exitCode).toBeNull();
        expect(existsSync(marker)).toBe(true);
        rmdirSync(marker);
        const [code, err, out] = await Promise.all([
          child.exited,
          child.stderr.text(),
          child.stdout.text(),
        ]);
        expect([code, err]).toEqual([0, ""]);
        expect(JSON.parse(out).entry.occurrences).toBe(++count);
        for (const state of ["empty", "dead"]) {
          mkdirSync(lock);
          if (state === "dead")
            mkdirSync(
              join(
                lock,
                "owner-2147483647-00000000-0000-4000-a000-000000000000",
              ),
            );
          const r = Bun.spawnSync([...w, ...args], { env: opts.env });
          expect([r.exitCode, r.stderr.toString()]).toEqual([0, ""]);
          expect(JSON.parse(r.stdout.toString()).entry.occurrences).toBe(
            ++count,
          );
          expect(existsSync(lock)).toBe(false);
        }
      }
      const ps = Array.from({ length: 12 }, (_, i) =>
        Bun.spawn([...writers()[i % 2]!, ...args], opts),
      );
      for (const p of ps)
        expect([await p.exited, await p.stderr.text()]).toEqual([0, ""]);
      expect(JSON.parse(readFileSync(mirror, "utf8")).occurrences).toBe(
        count + 12,
      );
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  },
  20000,
);

test.skipIf(!native || process.platform !== "win32")(
  "opposite-case Windows paths share one lock order and one Markdown annotation",
  async () => {
    const f = setup();
    try {
      const md = join(f.root, "A.md"),
        alias = join(f.root, "a.md"),
        mirror = join(f.root, "b.jsonl");
      const original = Bun.spawnSync(
        [...old, "add", "--json", "case-sensitive lock ordering regression"],
        {
          env: { ...f.env, PAPERCUTS_FILE: md, PAPERCUTS_GLOBAL_FILE: mirror },
        },
      );
      expect(original.exitCode).toBe(0);
      const { id } = JSON.parse(original.stdout.toString());
      const workers = Array.from({ length: 16 }, (_, i) => {
        const file = i % 2 ? alias : md;
        return Bun.spawn(
          [
            ...writers()[i % 2]!,
            "bump",
            id,
            "--file",
            file,
            "--file",
            i % 2 ? md : alias,
            "--json",
          ],
          {
            env: {
              ...f.env,
              PAPERCUTS_GLOBAL_FILE: i % 2 ? join(f.root, "B.jsonl") : mirror,
            },
            stdout: "pipe",
            stderr: "pipe",
          },
        );
      });
      const results = await Promise.all(
        workers.map(async (p) =>
          Promise.all([p.exited, p.stdout.text(), p.stderr.text()]),
        ),
      );
      for (const [code, out, err] of results) {
        expect([code, err]).toEqual([0, ""]);
        expect(JSON.parse(out).annotated).toHaveLength(1);
      }
      expect(JSON.parse(readFileSync(mirror, "utf8")).occurrences).toBe(17);
      expect(
        readFileSync(md, "utf8").match(/\*\*Hit again:\*\*/g),
      ).toHaveLength(16);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  },
  20000,
);

test.skipIf(!native || process.platform !== "win32")(
  "distinct case-sensitive NTFS entries never silently collapse into one write",
  () => {
    const f = setup();
    try {
      const dir = join(f.root, "case-sensitive");
      mkdirSync(dir);
      const enabled = Bun.spawnSync([
        "fsutil",
        "file",
        "setCaseSensitiveInfo",
        dir,
        "enable",
      ]);
      expect(
        enabled.exitCode,
        enabled.stdout.toString() + enabled.stderr.toString(),
      ).toBe(0);
      const primary = join(dir, "Log.md"),
        mirror = join(dir, "log.md");
      writeFileSync(primary, "primary");
      writeFileSync(mirror, "{}\n");
      expect(readdirSync(dir).sort()).toEqual(["Log.md", "log.md"]);
      for (const cmd of writers()) {
        const r = Bun.spawnSync([...cmd, "add", "conflicting destinations"], {
          env: {
            ...f.env,
            PAPERCUTS_FILE: primary,
            PAPERCUTS_GLOBAL_FILE: mirror,
          },
        });
        expect(r.exitCode).toBe(1);
        expect(r.stderr.toString()).toContain("unambiguous path spellings");
        expect(readFileSync(primary, "utf8")).toBe("primary");
        expect(readFileSync(mirror, "utf8")).toBe("{}\n");
      }
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  },
);

test.skipIf(!native || process.platform !== "win32")(
  "unresolved short names fail before creating either destination",
  () => {
    const f = setup();
    try {
      const missing = join(f.root, "MIRROR~1.JSN");
      for (const w of writers()) {
        const r = Bun.spawnSync([...w, "add", "missing alias"], {
          env: { ...f.env, PAPERCUTS_GLOBAL_FILE: missing },
        });
        expect(r.exitCode).toBe(1);
        expect(r.stderr.toString()).toContain("unresolved short name");
        expect(existsSync(missing)).toBe(false);
        expect(existsSync(f.env.PAPERCUTS_FILE)).toBe(false);
      }
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  },
);
