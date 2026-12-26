// Logs of other machines in ~/.papercuts/peers: how both executables merge them, and how
// scripts/sync-peers moves them. The native CLI joins with PAPERCUTS_BIN.
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readGlobalEntries, writeGlobalEntries } from "../src/core.ts";

const clis: [string, string[]][] = [["bun", [process.execPath, "--no-env-file", join(import.meta.dir, "../src/cli.ts")]]];
if (process.env.PAPERCUTS_BIN) clis.push(["native", [process.env.PAPERCUTS_BIN]]);

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));

interface Row {
  id: string;
  message: string;
  status: string;
  occurrences: number;
  lastSeen?: string;
  resolvedAt?: string;
  resolution?: string;
  host?: string;
}

const row = (id: string, message: string, extra: object = {}) => ({
  id,
  timestamp: "2026-01-02T03:04:05.000Z",
  agent: "test",
  modelId: "test-model",
  directory: "/work",
  message,
  tags: [],
  status: "open",
  occurrences: 1,
  file: "/nowhere/PAPERCUTS.md",
  ...extra,
});
const jsonl = (...rows: object[]) => rows.map((r) => `${JSON.stringify(r)}\n`).join("");

/** One HOME per machine, all under one root. */
function machine(root: string, name: string, own: string, peers: Record<string, string> = {}): string {
  const home = join(root, name);
  mkdirSync(join(home, ".papercuts/peers"), { recursive: true });
  mkdirSync(join(home, "project/.git"), { recursive: true });
  writeFileSync(join(home, ".papercuts/global.jsonl"), own);
  for (const [peer, log] of Object.entries(peers)) writeFileSync(join(home, `.papercuts/peers/${peer}.jsonl`), log);
  return home;
}

function newRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "papercuts-peers-"));
  roots.push(root);
  return root;
}

function run(cli: string[], home: string, ...args: string[]): string {
  const r = Bun.spawnSync([...cli, ...args], {
    cwd: join(home, "project"),
    env: { HOME: home, PATH: process.env.PATH!, PAPERCUTS_DECIDE: "0", PAPERCUTS_AGENT: "test", PAPERCUTS_MODEL_ID: "test-model" },
    stdin: Buffer.from(""),
  });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return r.stdout.toString();
}

const rows = (cli: string[], home: string, ...args: string[]): Row[] =>
  JSON.parse(run(cli, home, "list", "--all", "--any-status", "--limit", "0", "--json", ...args));

test("replacing the local mirror never folds peer rows or their bumps into it", async () => {
  const own = jsonl(row("aaaaaa", "same"));
  const HOME = machine(newRoot(), "max", own, {
    air: jsonl(row("aaaaaa", "same", { occurrences: 3 }), row("bbbbbb", "peer only")),
  });
  const entries = await readGlobalEntries({ HOME });
  expect(entries.map(({ occurrences }) => occurrences)).toEqual([3, 1]);
  for (const entry of entries) {
    await expect(writeGlobalEntries([entry], { HOME })).rejects.toThrow("merged peer entries");
  }
  expect(readFileSync(join(HOME, ".papercuts/global.jsonl"), "utf8")).toBe(own);
});

for (const [name, cli] of clis) {
  describe(`${name} CLI with other machines' logs`, () => {
    test("one batch updates a local row and two peer rows without modifying the peer log", () => {
      const peer = jsonl(row("bbbbbb", "remote", { occurrences: 4 }), row("cccccc", "other remote"));
      const home = machine(newRoot(), "max", jsonl(row("aaaaaa", "local")), { air: peer });
      run(cli, home, "bump", "bbb", "aaa", "ccc", "--global-only");
      const updated = rows(cli, home).map(r => [r.id, r.occurrences]).sort();
      expect(updated).toEqual([["aaaaaa", 2], ["bbbbbb", 5], ["cccccc", 2]]);
      expect(readFileSync(join(home, ".papercuts/peers/air.jsonl"), "utf8")).toBe(peer);
    });

    test("shows, searches and counts every machine's papercuts", () => {
      const home = machine(newRoot(), "max", jsonl(row("aaaaaa", "local friction")), {
        air: jsonl(row("bbbbbb", "browser relay hangs", { about: "browse", occurrences: 3 })),
        ampere: jsonl(row("cccccc", "browser relay is missing", { about: "browse" })),
      });
      expect(rows(cli, home).map((r) => [r.id, r.host])).toEqual([["aaaaaa", undefined], ["bbbbbb", "air"], ["cccccc", "ampere"]]);
      expect(run(cli, home, "search", "relay", "--all")).toContain("bbbbbb  2026-01-02T03:04:05.000Z  test — test-model  [about:browse]  ×3  @air");
      expect(JSON.parse(run(cli, home, "top", "about", "--all", "--json"))).toEqual([
        { about: "browse", entries: 2, hits: 4 },
        { about: "(unset)", entries: 1, hits: 1 },
      ]);
      expect(run(cli, home, "show", "cccccc")).toContain("machine:   ampere");
    });

    test("add names a similar papercut that only another machine logged", () => {
      const home = machine(newRoot(), "max", "", {
        air: jsonl(row("bbbbbb", "offbox sync session refused because the control socket already exists")),
      });
      expect(run(cli, home, "add", "offbox session refused: control socket already exists")).toContain("Similar open papercut bbbbbb");
    });

    test("one papercut on two machines counts once, with the bumps of both", () => {
      const home = machine(newRoot(), "max", jsonl(row("aaaaaa", "same", { occurrences: 3, lastSeen: "2026-02-01T00:00:00.000Z" })), {
        air: jsonl(row("aaaaaa", "same", { occurrences: 2, lastSeen: "2026-03-01T00:00:00.000Z" })),
      });
      expect(rows(cli, home)).toEqual([
        expect.objectContaining({ id: "aaaaaa", status: "open", occurrences: 4, lastSeen: "2026-03-01T00:00:00.000Z" }),
      ]);
    });

    test("a resolution on one machine closes the papercut on all, and only a later bump reopens it", () => {
      const closed = { status: "resolved", resolvedAt: "2026-02-02T00:00:00.000Z", resolution: "fixed" };
      const bumped = (lastSeen: string) => ({ occurrences: 2, lastSeen });
      const state = (own: object, peer: object) => {
        const home = machine(newRoot(), "max", jsonl(row("aaaaaa", "same", own)), { air: jsonl(row("aaaaaa", "same", peer)) });
        return rows(cli, home)[0]!;
      };
      const withoutNote = { status: "resolved", resolvedAt: closed.resolvedAt };
      expect(state(withoutNote, closed)).toMatchObject(closed);
      expect(state(closed, withoutNote)).toMatchObject(closed);
      for (const [own, peer] of [[{}, closed], [closed, {}], [bumped("2026-02-01T00:00:00.000Z"), closed], [closed, bumped("2026-02-02T00:00:00.000Z")]])
        expect(state(own!, peer!)).toMatchObject(closed);
      for (const [own, peer] of [[bumped("2026-02-03T00:00:00.000Z"), closed], [closed, bumped("2026-02-03T00:00:00.000Z")]]) {
        const entry = state(own!, peer!);
        expect(entry.status).toBe("open");
        expect(entry.resolution).toBeUndefined();
      }
    });

    test("two different papercuts that share a short ID stay two", () => {
      const home = machine(newRoot(), "max", jsonl(row("aaaaaa", "one")), { air: jsonl(row("aaaaaa", "two")) });
      expect(rows(cli, home).map((r) => r.message)).toEqual(["one", "two"]);
      expect(() => run(cli, home, "resolve", "aaaaaa")).toThrow("ambiguous");
    });

    test("a torn last line loses only itself and is not extended", () => {
      const torn = '{"id":"dddddd","timestamp":"2026-01-02T03:04:05.000Z","mess';
      const home = machine(newRoot(), "max", jsonl(row("aaaaaa", "own")) + torn, { air: jsonl(row("bbbbbb", "peer")) + torn });
      expect(rows(cli, home).map((r) => r.id)).toEqual(["aaaaaa", "bbbbbb"]);
      run(cli, home, "resolve", "bbbbbb", "--global-only");
      expect(rows(cli, home).map((r) => [r.id, r.status])).toEqual([["aaaaaa", "open"], ["bbbbbb", "resolved"]]);
      expect(readFileSync(join(home, ".papercuts/global.jsonl"), "utf8").split("\n")[1]).toBe(torn);
    });

    test("bump and resolve write another machine's papercut to this machine's log only", () => {
      const root = newRoot();
      const air = jsonl(row("bbbbbb", "peer", { occurrences: 5, lastSeen: "2026-01-05T00:00:00.000Z" }));
      const max = machine(root, "max", jsonl(row("aaaaaa", "own")), { air });
      expect(run(cli, max, "bump", "bbb")).toContain("Bumped bbbbbb to ×6");
      expect(run(cli, max, "resolve", "bbbbbb", "--note", "done")).toContain("logged on air");
      expect(() => run(cli, max, "resolve", "bbbbbb")).toThrow("already resolved");
      expect(readFileSync(join(max, ".papercuts/peers/air.jsonl"), "utf8")).toBe(air);
      const own = readFileSync(join(max, ".papercuts/global.jsonl"), "utf8").trimEnd().split("\n").map((l) => JSON.parse(l) as Row);
      expect(own.map((r) => [r.id, r.occurrences, r.host])).toEqual([["aaaaaa", 1, undefined], ["bbbbbb", 2, "air"]]);
      // The machine that logged it reads max's log and agrees.
      const home = machine(root, "air", air, { max: readFileSync(join(max, ".papercuts/global.jsonl"), "utf8") });
      expect(rows(cli, home).find((r) => r.id === "bbbbbb")).toMatchObject({ status: "resolved", occurrences: 6, resolution: "done" });
      expect(rows(cli, home).find((r) => r.id === "bbbbbb")!.host).toBeUndefined();
    });

    test("a missing Markdown log of another machine creates nothing here", () => {
      const root = newRoot();
      const home = machine(root, "max", "", { air: jsonl(row("bbbbbb", "peer", { file: join(root, "elsewhere/PAPERCUTS.md") })) });
      run(cli, home, "resolve", "bbbbbb");
      expect(existsSync(join(root, "elsewhere"))).toBe(false);
      expect(run(cli, home, "check", "--all")).toContain("Markdown copies agree");
    });
  });
}

test.skipIf(clis.length < 2)("both executables print and write the same for one merged store", () => {
  const seed = () => machine(newRoot(), "max", jsonl(row("aaaaaa", "own", { occurrences: 2, lastSeen: "2026-01-03T00:00:00.000Z" })), {
    air: jsonl(row("aaaaaa", "own", { status: "resolved", resolvedAt: "2026-01-04T00:00:00.000Z", resolution: "x" }), row("bbbbbb", "peer", { lastSeen: "2026-01-05T00:00:00.000Z", occurrences: 2 })),
    "air-2": jsonl(row("cccccc", "other")),
  });
  const stamp = /20(?!26-01)\d\d-\d\d-\d\dT[\d:.]+Z/g;
  const results = clis.map(([, cli]) => {
    const home = seed();
    const said = [["list", "--all", "--any-status", "--json"], ["list", "--all"], ["show", "bbbbbb", "--json"], ["show", "aaaaaa"], ["top", "about", "--all"],
      ["bump", "bbbbbb", "--json"], ["resolve", "bbbbbb", "--note", "n", "--json"], ["bump", "aaaaaa", "--json", "--global-only"], ["resolve", "cccccc"], ["list", "--all", "--any-status", "--json"]]
      .map((args) => run(cli, home, ...args));
    return [...said, readFileSync(join(home, ".papercuts/global.jsonl"), "utf8")].map((s) => s.replaceAll(stamp, "<now>").replaceAll(home, "<home>"));
  });
  expect(results[1]).toEqual(results[0]!);
});

describe.skipIf(process.platform === "win32")("scripts/sync-peers", () => {
  /** An `ssh` that runs the command in the named machine's HOME; a machine without one is off. */
  function fakeSsh(root: string, extra = ""): string {
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "ssh"), `#!/bin/sh
while [ "$1" = -o ]; do shift 2; done
host=$1; shift
[ -d "${root}/$host" ] || exit 255
${extra}
HOME="${root}/$host" exec sh -c "$1"
`);
    chmodSync(join(bin, "ssh"), 0o755);
    return bin;
  }
  const sync = (root: string, bin: string) =>
    Bun.spawnSync([join(import.meta.dir, "../scripts/sync-peers"), "max", "air", "ampere"], {
      env: { HOME: join(root, "max"), PATH: `${bin}:${process.env.PATH}` },
    });
  const peers = (root: string, name: string) => readdirSync(join(root, name, ".papercuts/peers")).sort();

  test("paths with spaces work and a new peer without a log receives the local log", () => {
    const root = join(newRoot(), "two words");
    const own = jsonl(row("aaaaaa", "local"));
    machine(root, "max", own);
    mkdirSync(join(root, "air"));
    const bin = fakeSsh(root);
    expect(sync(root, bin).exitCode).toBe(0);
    expect(readFileSync(join(root, "air/.papercuts/peers/max.jsonl"), "utf8")).toBe(own);
    expect(peers(root, "max")).toEqual([]);
    for (const peer of ["max", "air;bad", "-oProxyCommand=bad", "../air"]) {
      const r = Bun.spawnSync([join(import.meta.dir, "../scripts/sync-peers"), "max", peer], {
        env: { HOME: join(root, "max"), PATH: `${bin}:${process.env.PATH}` },
      });
      expect(r.exitCode).toBe(2);
    }
  });

  test("every machine ends with all papercuts, also when two of them wrote at once", () => {
    const root = newRoot();
    const own = { max: "aaaaaa", air: "bbbbbb", ampere: "cccccc" };
    for (const [name, id] of Object.entries(own)) machine(root, name, jsonl(row(id, name)));
    const bin = fakeSsh(root);
    expect(sync(root, bin).exitCode).toBe(0);
    const cli = clis[0]![1];
    // Before the next sync, two machines change the third's papercut and log one each.
    run(cli, join(root, "max"), "bump", "cccccc");
    run(cli, join(root, "air"), "resolve", "cccccc", "--note", "gone");
    run(cli, join(root, "max"), "add", "new on max");
    run(cli, join(root, "air"), "add", "new on air");
    expect(sync(root, bin).exitCode).toBe(0);
    const views = Object.keys(own).map((name) =>
      rows(cli, join(root, name)).map((r) => [r.message, r.status, r.occurrences].join()).sort());
    expect(views[0]).toEqual(["air,open,1", "ampere,resolved,2", "max,open,1", "new on air,open,1", "new on max,open,1"]);
    expect(views[1]).toEqual(views[0]!);
    expect(views[2]).toEqual(views[0]!);
    expect(peers(root, "air")).toEqual(["ampere.jsonl", "max.jsonl"]);
    expect(peers(root, "max")).toEqual(["air.jsonl", "ampere.jsonl"]);
  });

  test("a machine that is off keeps its last copy and stops nobody", () => {
    const root = newRoot();
    machine(root, "max", jsonl(row("aaaaaa", "max")), { air: jsonl(row("bbbbbb", "air")) });
    machine(root, "ampere", jsonl(row("cccccc", "ampere")));
    const r = sync(root, fakeSsh(root));
    expect([r.exitCode, r.stdout.toString()]).toEqual([0, "sync-peers: air cannot be reached; its last copy stays\nsync-peers: exchanged with ampere\n"]);
    expect(rows(clis[0]![1], join(root, "ampere")).map((e) => e.id).sort()).toEqual(["aaaaaa", "bbbbbb", "cccccc"]);
    expect(peers(root, "max")).toEqual(["air.jsonl", "ampere.jsonl"]);
  });

  test("a short download with a successful ssh exit preserves the last resolution", () => {
    const root = newRoot();
    const previous = jsonl(row("bbbbbb", "air", { status: "resolved", resolvedAt: "2026-02-01T00:00:00.000Z" }));
    machine(root, "max", "", { air: previous });
    machine(root, "air", previous + jsonl(row("cccccc", "new")));
    const r = sync(root, fakeSsh(root, `HOME="${root}/$host" sh -c "$1" | head -c 50; exit 0`));
    expect(r.exitCode).toBe(1);
    expect(readFileSync(join(root, "max/.papercuts/peers/air.jsonl"), "utf8")).toBe(previous);
    expect(peers(root, "max")).toEqual(["air.jsonl"]);
  });

  test("a transfer cut short never replaces a whole copy", () => {
    const root = newRoot();
    machine(root, "max", jsonl(row("aaaaaa", "max"), row("dddddd", "max too")));
    machine(root, "air", "", { max: jsonl(row("aaaaaa", "max")) });
    // Reading works; whatever is sent arrives as its first 50 bytes.
    const r = sync(root, fakeSsh(root, `case $1 in *"cat >"*) head -c 50 | HOME="${root}/$host" sh -c "$1"; exit ;; esac`));
    expect(r.exitCode).toBe(1);
    expect(readFileSync(join(root, "air/.papercuts/peers/max.jsonl"), "utf8")).toBe(jsonl(row("aaaaaa", "max")));
    expect(peers(root, "air")).toEqual(["max.jsonl"]);
  });
});
