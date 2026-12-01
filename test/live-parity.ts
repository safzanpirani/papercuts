// Opt-in, read-only replay over store snapshots. Never print store contents on a mismatch.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
const bin = process.env.PAPERCUTS_BIN;
if (!bin || process.argv.length < 3)
  throw Error(
    "usage: PAPERCUTS_BIN=... bun test/live-parity.ts <snapshot.jsonl>...",
  );
const hash = (v: Uint8Array) => createHash("sha256").update(v).digest("hex");
for (const snapshot of process.argv.slice(2)) {
  const initial = hash(readFileSync(snapshot));
  const args: string[][] = [];
  for (const state of ["--open", "--resolved", "--any-status"]) {
    for (const output of [[], ["--json"]]) {
      const opts = ["--all", state, "--limit", "0", ...output];
      args.push(
        ["list", ...opts],
        ["search", "tool", ...opts],
        ...["tag", "about", "project", "agent", "model"].map((d) => [
          "top",
          d,
          ...opts,
        ]),
      );
    }
  }
  args.push(["tags"], ["tags", "--json"]);
  const env = { ...process.env, PAPERCUTS_GLOBAL_FILE: snapshot };
  for (const a of args) {
    const run = (cmd: string[]) => {
      const p = Bun.spawnSync([...cmd, ...a], {
        env,
        maxBuffer: 64 * 1024 * 1024,
      });
      return JSON.stringify([p.exitCode, hash(p.stdout), hash(p.stderr)]);
    };
    const legacy = run([
      process.execPath,
      "--no-env-file",
      join(import.meta.dir, "../src/cli.ts"),
    ]);
    const native = run([bin]);
    if (legacy !== native)
      throw Error(`${a.join(" ")} mismatch: ${legacy} != ${native}`);
  }
  if (hash(readFileSync(snapshot)) !== initial) throw Error("snapshot changed");
  console.log(
    `${snapshot.split("/").pop()}: ${args.length}/${args.length} identical status and streams; store unchanged`,
  );
}
