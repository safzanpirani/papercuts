// Check visibility immediately before and after each cutoff, not just whether a date parses.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
const binary = process.env.PAPERCUTS_BIN;
test.skipIf(!binary)(
  "legacy and ISO date filters preserve Bun local/UTC boundary and invalid-input behavior",
  () => {
    const tmp = mkdtempSync(join(tmpdir(), "papercuts-dates-"));
    try {
      const file = join(tmp, "global.jsonl");
      const cases = [
        "0",
        "1",
        "31",
        "32",
        "49",
        "50",
        "70",
        "2025",
        "2025-06",
        "2025-07-04",
        "2025-02-29",
        "2025-02-31",
        "2025-02-32",
        "2025-07-04T12:00",
        "2025-07-04T24:00:00Z",
        "2025-07-04T01:02:03.456789+02:30",
        " 2025-07-04T01:02:03Z ",
        "2025-07-04 12:00:00+2",
        "2025-07-04 12:00:00.123+2",
        "2025-07-04 12:00:00.123-02:30",
        "2025/07/04",
        "7/4/25",
        "July 4 2025",
        "04 Jul 2025",
        "Jul 4, 25",
        "Fri Jul 04 2025 12:34:56 GMT+0530 (India Standard Time)",
        "Fri, 04 Jul 2025 07:04:56 GMT",
        "today",
        "---",
      ];
      for (const s of cases) {
        const t = Date.parse(s);
        const rows = (Number.isFinite(t) ? [t - 1, t, t + 1] : [0]).map(
          (time, i) =>
            JSON.stringify({
              id: String(i),
              timestamp: new Date(time).toISOString(),
              message: "boundary",
              directory: tmp,
              tags: [],
            }),
        );
        writeFileSync(file, rows.join("\n") + "\n");
        const args = ["list", "--all", "--json", "--since", s];
        const run = (p: string[]) => {
          const r = Bun.spawnSync([...p, ...args], {
            env: { ...process.env, PAPERCUTS_GLOBAL_FILE: file },
          });
          return [r.exitCode, r.stdout.toString(), r.stderr.toString()];
        };
        expect(run([binary!]), s).toEqual(
          run([process.execPath, join(import.meta.dir, "../src/cli.ts")]),
        );
      }
    } finally {
      rmSync(tmp, { force: true, recursive: true });
    }
  },
);
