import { lstat, mkdir, open, readdir, readFile, readlink, realpath, rename, rmdir, stat, unlink } from "node:fs/promises";
import { existsSync, createReadStream, readFileSync, realpath as fsRealpath } from "node:fs";
import { promisify } from "node:util";
import { isUtf8 } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { homedir } from "node:os";
import { basename, dirname, join, parse, resolve } from "node:path";

export const LOG_NAME = "PAPERCUTS.md";
const TRANSCRIPT_STAT_PARALLELISM = 8;

const HEADER = `# PAPERCUTS

Small, non-blocking frictions encountered by agents while working. Review this file periodically and sand them down.

`;

/** Run independent work with a fixed ceiling while preserving input order. */
export async function mapPool<T, R>(
  items: readonly T[],
  maxParallel: number,
  run: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (!Number.isInteger(maxParallel) || maxParallel < 1)
    throw new Error(`maxParallel must be an integer ≥ 1 (got ${maxParallel})`);
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await run(items[index]!, index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(maxParallel, items.length) }, worker));
  return results;
}

export interface Papercut {
  id: string;
  timestamp: string;
  agent: string;
  modelId: string;
  directory: string;
  /** What the friction is *about* (tool, CLI, service), independent of where it was hit. */
  about?: string;
  message: string;
  tags: string[];
  status: "open" | "resolved";
  occurrences: number;
  lastSeen?: string;
  resolvedAt?: string;
  resolution?: string;
  file: string;
  /** The machine that logged it, when that is not this one (see `readPeerEntries`). */
  host?: string;
}

/**
 * Closed tag vocabulary. Free-form tags decay into near-duplicates
 * (fleet/fleet-cli/remote-ops), which makes recurring friction uncountable.
 */
export const CANONICAL_TAGS = [
  "broken-link",
  "cleanup",
  "config",
  "deps",
  "docs",
  "dx",
  "flaky-command",
  "misleading-error",
  "missing-tool",
  "noisy-output",
  "remote-ops",
  "security",
  "shell-quoting",
  "slow-command",
  "stale-cache",
  "test-gap",
  "tooling",
  "upstream-bug",
] as const;

const TAG_ALIASES: Record<string, string> = {
  api: "upstream-bug",
  auth: "config",
  "broken-feature": "tooling",
  "broken-tool": "tooling",
  cli: "tooling",
  fleet: "remote-ops",
  "fleet-cli": "remote-ops",
  "github-connector": "tooling",
  "gpu-ops": "remote-ops",
  "import-path": "config",
  infra: "remote-ops",
  "misleading-output": "misleading-error",
  noisy: "noisy-output",
  observability: "dx",
  performance: "slow-command",
  "python-venv": "config",
  remote: "remote-ops",
  shell: "shell-quoting",
  ssh: "remote-ops",
  testing: "test-gap",
  tests: "test-gap",
  validation: "test-gap",
  windows: "remote-ops",
  workflow: "dx",
};

/** Map a tag onto the canonical vocabulary; unknown tags pass through unchanged. */
export function canonicalTag(tag: string): string {
  const slug = tag.trim().toLowerCase().replace(/[\s_]+/g, "-");
  return TAG_ALIASES[slug] ?? slug;
}

export function normalizeTags(tags: string[]): { tags: string[]; unknown: string[] } {
  const normalized = [...new Set(tags.map(canonicalTag).filter(Boolean))];
  return {
    tags: normalized,
    unknown: normalized.filter((tag) => !(CANONICAL_TAGS as readonly string[]).includes(tag)),
  };
}

/** Nearest canonical tag by character-bigram overlap, for "did you mean" hints. */
export function suggestTag(tag: string): string | undefined {
  const bigrams = (value: string) =>
    new Set(Array.from({ length: Math.max(value.length - 1, 0) }, (_, i) => value.slice(i, i + 2)));
  const target = bigrams(tag);
  let best: { tag: string; score: number } | undefined;
  for (const candidate of CANONICAL_TAGS) {
    const other = bigrams(candidate);
    const shared = [...target].filter((gram) => other.has(gram)).length;
    const score = shared / Math.max(target.size + other.size - shared, 1);
    if (!best || score > best.score) best = { tag: candidate, score };
  }
  return best && best.score >= 0.3 ? best.tag : undefined;
}

/** Stable short ID derived from the entry's immutable fields. */
export function entryId(timestamp: string, message: string): string {
  return createHash("sha1").update(`${timestamp}\n${message.trim()}`).digest("hex").slice(0, 6);
}

export function normalizeAbout(about: string): string {
  return about.trim().toLowerCase().replace(/[\s_]+/g, "-");
}

/** Find the enclosing Git project without requiring the git executable. */
export function findProjectRoot(start: string): string {
  let current = resolve(start);
  const filesystemRoot = parse(current).root;

  while (true) {
    if (existsSync(join(current, ".git"))) return current;
    if (current === filesystemRoot) return resolve(start);
    current = dirname(current);
  }
}

/** The Git project an entry was logged in. Another system's path, such as `C:\x` on a Mac, stays as it is. */
export function findProjectOf({ directory }: Pick<Papercut, "directory">): string {
  return resolve(directory) === directory ? findProjectRoot(directory) : directory;
}

/** Prefer an explicit name, then agent-specific session markers. */
export function detectAgent(
  environment: NodeJS.ProcessEnv = process.env,
  explicit?: string,
): string {
  const requested = explicit?.trim() || environment.PAPERCUTS_AGENT?.trim();
  if (requested) return requested;

  if (environment.CODEX_THREAD_ID || environment.CODEX_CI) return "codex";
  if (environment.CLAUDECODE || environment.CLAUDE_CODE_ENTRYPOINT) return "claude-code";
  if (environment.CURSOR_TRACE_ID || environment.CURSOR_AGENT) return "cursor";
  if (environment.FACTORY_AGENT || environment.DROID_SESSION_ID) return "factory-droid";
  if (environment.PI_AGENT || environment.PI_SESSION_ID) return "pi";
  if (environment.OPENCODE_SESSION_ID) return "opencode";
  if (environment.GEMINI_CLI) return "gemini-cli";

  return "unknown-agent";
}

async function directoryEntriesNewestFirst(directory: string): Promise<string[]> {
  try {
    return (await readdir(directory)).sort().reverse();
  } catch {
    return [];
  }
}

async function lastJsonLineValue(
  file: string,
  marker: string,
  extract: (record: unknown) => string | undefined,
): Promise<string | undefined> {
  const lines = createInterface({
    input: createReadStream(file, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });
  let value: string | undefined;
  for await (const line of lines) {
    if (!line.includes(marker)) continue;
    try {
      const extracted = extract(JSON.parse(line));
      if (extracted?.trim()) value = extracted.trim();
    } catch {
      // Ignore an incomplete line if the active session is being written.
    }
  }
  return value;
}

async function modelFromCodexSession(environment: NodeJS.ProcessEnv): Promise<string | undefined> {
  const threadId = environment.CODEX_THREAD_ID?.trim();
  if (!threadId) return undefined;

  const codexHome = environment.CODEX_HOME?.trim() || join(environment.HOME?.trim() || homedir(), ".codex");
  const sessions = join(codexHome, "sessions");

  // Sessions are date-partitioned (YYYY/MM/DD); walk newest-first and stop at
  // the first rollout for this thread instead of globbing the whole tree.
  for (const year of await directoryEntriesNewestFirst(sessions)) {
    for (const month of await directoryEntriesNewestFirst(join(sessions, year))) {
      for (const day of await directoryEntriesNewestFirst(join(sessions, year, month))) {
        const dayDirectory = join(sessions, year, month, day);
        for (const name of await directoryEntriesNewestFirst(dayDirectory)) {
          if (!name.startsWith("rollout-") || !name.endsWith(`${threadId}.jsonl`)) continue;
          const model = await lastJsonLineValue(
            join(dayDirectory, name),
            '"type":"turn_context"',
            (record) => (record as { payload?: { model?: unknown } }).payload?.model as string | undefined,
          );
          if (model) return model;
        }
      }
    }
  }

  return undefined;
}

function claudeProjectSlug(directory: string): string {
  return directory.replace(/[^a-zA-Z0-9]/g, "-");
}

export interface TranscriptFile {
  file: string;
  modifiedMs: number;
}

/** Collect Claude transcripts deterministically. Stats run through an eight-slot
 * pool; files that disappear after listing are skipped without masking other IO
 * errors. The existing newest-mtime-first order gets a stable path tie-break. */
export async function collectTranscriptFiles(
  projectDirectories: string[],
  options: {
    maxParallel?: number;
    statFile?: (file: string) => Promise<{ mtimeMs: number }>;
  } = {},
): Promise<TranscriptFile[]> {
  const listed = await Promise.all(projectDirectories.map(async (projectDirectory) =>
    (await directoryEntriesNewestFirst(projectDirectory))
      .filter((name) => name.endsWith(".jsonl"))
      .map((name) => join(projectDirectory, name)),
  ));
  const files = listed.flat();
  const statFile = options.statFile ?? stat;
  const transcripts = await mapPool(files, options.maxParallel ?? TRANSCRIPT_STAT_PARALLELISM, async (file) => {
    try {
      return { file, modifiedMs: (await statFile(file)).mtimeMs };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  });
  return transcripts
    .filter((transcript): transcript is TranscriptFile => transcript !== undefined)
    .sort((a, b) => b.modifiedMs - a.modifiedMs || a.file.localeCompare(b.file));
}

export async function modelFromClaudeTranscripts(
  transcripts: readonly TranscriptFile[],
): Promise<string | undefined> {
  for (const transcript of transcripts) {
    try {
      const model = await lastJsonLineValue(transcript.file, '"model":', (record) => {
        const value = (record as { message?: { model?: unknown } }).message?.model;
        return typeof value === "string" && value !== "<synthetic>" ? value : undefined;
      });
      if (model) return model;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
  }
  return undefined;
}

async function modelFromClaudeSession(
  environment: NodeJS.ProcessEnv,
  directory: string,
): Promise<string | undefined> {
  if (!environment.CLAUDECODE && !environment.CLAUDE_CODE_ENTRYPOINT) return undefined;

  const configDirectory =
    environment.CLAUDE_CONFIG_DIR?.trim() || join(environment.HOME?.trim() || homedir(), ".claude");
  const candidates = [...new Set([resolve(directory), findProjectRoot(directory)])];
  const projectDirectories = candidates.map((candidate) =>
    join(configDirectory, "projects", claudeProjectSlug(candidate)));
  const transcripts = await collectTranscriptFiles(projectDirectories);
  return modelFromClaudeTranscripts(transcripts);
}

/** Resolve the exact model ID from an override, runtime environment, or active agent session. */
export async function detectModelId(
  environment: NodeJS.ProcessEnv = process.env,
  explicit?: string,
  directory: string = process.cwd(),
): Promise<string> {
  const variables = [
    ["CODEX_MODEL", "codex"],
    ["CLAUDE_CODE_MODEL", "claude-code"],
    ["ANTHROPIC_MODEL", "claude-code"],
    ["CURSOR_MODEL", "cursor"],
    ["OPENCODE_MODEL", "opencode"],
    ["GEMINI_MODEL", "gemini-cli"],
  ] as const;
  // An agent with a variable of its own does not run the model that another agent's variable names.
  const runtime = detectAgent({ ...environment, PAPERCUTS_AGENT: undefined });
  const own = variables.filter(([, agent]) => agent === runtime);
  const configured = [
    explicit,
    environment.PAPERCUTS_MODEL_ID,
    ...(own.length ? own : variables).map(([name]) => environment[name]),
  ].find((value) => value?.trim());
  if (configured) return configured.trim();

  return (
    (await modelFromCodexSession(environment)) ??
    (await modelFromClaudeSession(environment, directory)) ??
    "unknown-model"
  );
}

export function resolveLogFile(
  directory: string,
  explicitFile?: string,
  environment: NodeJS.ProcessEnv = process.env,
): string {
  const configured = explicitFile?.trim() || environment.PAPERCUTS_FILE?.trim();
  return configured ? resolve(directory, configured) : join(findProjectRoot(directory), LOG_NAME);
}

/** Cross-project JSONL mirror; set PAPERCUTS_GLOBAL_FILE=off to disable. */
export function resolveGlobalFile(environment: NodeJS.ProcessEnv = process.env): string | undefined {
  const configured = environment.PAPERCUTS_GLOBAL_FILE?.trim();
  if (configured) {
    const lowered = configured.toLowerCase();
    if (lowered === "0" || lowered === "off" || lowered === "none") return undefined;
    return resolve(configured);
  }
  return join(environment.HOME?.trim() || homedir(), ".papercuts", "global.jsonl");
}

/**
 * Every papercut this machine knows: its own log merged with the copies of other machines' logs. Only
 * this machine writes its log, so two machines never write one file; see `mergeRows` for how they agree.
 */
export async function readGlobalEntries(
  environment: NodeJS.ProcessEnv = process.env,
): Promise<Papercut[]> {
  const globalFile = resolveGlobalFile(environment);
  if (!globalFile) return [];

  let content = "";
  try {
    content = await readFile(globalFile, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return mergeEntries([...parseGlobalEntries(content), ...(await readPeerEntries(globalFile))]);
}

function parseGlobalEntries(content: string): Papercut[] {
  return content
    .split("\n")
    .map(parseGlobalEntry)
    .filter((entry) => entry !== undefined);
}

/**
 * Other machines' logs, copied to `peers/<machine>.jsonl` beside the global log by scripts/sync-peers.
 * A copy that cannot be read is left out: another machine's log never stops a command here.
 */
async function readPeerEntries(globalFile: string): Promise<Papercut[]> {
  const directory = join(dirname(globalFile), "peers");
  const machines = (await readdir(directory).catch(() => []))
    .filter((name) => /^[^.].*\.jsonl$/.test(name))
    .map((name) => name.slice(0, -".jsonl".length))
    .sort();
  const logs = await Promise.all(
    machines.map((machine) => readFile(join(directory, `${machine}.jsonl`), "utf8").catch(() => "")),
  );
  return logs.flatMap((content, index) =>
    parseGlobalEntries(content).map((entry) => ({ ...entry, host: entry.host ?? machines[index] })));
}

/** One entry per papercut, in order of first appearance. A colliding short ID alone does not join two. */
function mergeEntries(rows: Papercut[]): Papercut[] {
  const groups = new Map<string, Papercut[]>();
  for (const row of rows) {
    const key = entryKey(row);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return [...groups.values()].map((group) => (group.length === 1 ? group[0]! : mergeRows(group)));
}

function entryKey(entry: Papercut): string {
  return `${entry.id}\n${entry.timestamp}\n${entry.message}`;
}

/**
 * The state several machines' rows of one papercut add up to, whatever order they arrive in. A row counts
 * the first hit plus the bumps made on its machine. A resolution on any machine closes the papercut; only
 * a bump after it reopens it.
 */
function mergeRows(rows: Papercut[]): Papercut {
  const merged = without(rows[0]!, ["resolvedAt", "resolution"]);
  merged.occurrences = rows.reduce((total, row) => total + row.occurrences - 1, 1);
  const lastSeen = rows.reduce((latest, row) => ((row.lastSeen ?? "") > latest ? row.lastSeen! : latest), "");
  if (lastSeen) merged.lastSeen = lastSeen;
  const closed = rows
    .filter((row) => row.status === "resolved")
    .reduce<Papercut | undefined>((a, b) => {
      if (!a || (b.resolvedAt ?? "") > (a.resolvedAt ?? "")) return b;
      // A simultaneous resolution must pick the same note on both machines.
      return b.resolvedAt === a.resolvedAt && (b.resolution ?? "") > (a.resolution ?? "") ? b : a;
    }, undefined);
  const reopened = closed?.resolvedAt !== undefined && lastSeen > closed.resolvedAt;
  merged.status = closed && !reopened ? "resolved" : "open";
  if (closed && !reopened) {
    if (closed.resolvedAt) merged.resolvedAt = closed.resolvedAt;
    if (closed.resolution) merged.resolution = closed.resolution;
  }
  return merged;
}

function without(entry: Papercut, keys: (keyof Papercut)[]): Papercut {
  const copy = { ...entry };
  for (const key of keys) delete copy[key];
  return copy;
}

function parseGlobalEntry(line: string): Papercut | undefined {
    try {
      const record = JSON.parse(line) as Partial<Papercut>;
      if (typeof record.timestamp !== "string" || typeof record.message !== "string") return;
      return {
        ...(record as Papercut),
        // Entries written before the lifecycle fields existed get their ID
        // derived on read, so old logs need no migration.
        id: record.id ?? entryId(record.timestamp, record.message),
        tags: Array.isArray(record.tags) ? record.tags : [],
        status: record.status === "resolved" ? "resolved" : "open",
        occurrences: typeof record.occurrences === "number" && record.occurrences > 0 ? record.occurrences : 1,
      };
    } catch { return undefined; }
}

/** Remove only the unique marker of a dead owner. Competing reclaimers cannot
 * remove a successor's marker. An empty directory can be replaced atomically. */
async function recoverFileLock(lock: string): Promise<void> {
  let owners: string[];
  try {
    owners = await readdir(lock);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const owner of owners) {
    const match = /^owner-([1-9]\d*)-[0-9a-f-]{36}$/.exec(owner);
    if (!match) continue;
    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid)) continue;
    try {
      process.kill(pid, 0);
    } catch (error) {
      // EPERM and unknown errors do not prove that the owner has exited.
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue;
      await rmdir(join(lock, owner)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
  }
}

/** Publish a nonempty directory so death during initialization cannot leave a
 * lock without its PID. Never expire a live owner merely because it is slow. */
async function withFileLock<T>(file: string, run: () => Promise<T>): Promise<T> {
  const lock = `${resolve(file)}.lock`;
  await mkdir(dirname(lock), { recursive: true });
  const token = randomUUID();
  const owner = `owner-${process.pid}-${token}`;
  let ownedDirectory = `${lock}.tmp-${token}`;
  await mkdir(ownedDirectory);
  try {
    await mkdir(join(ownedDirectory, owner));
    const deadline = performance.now() + 10_000;
    while (true) {
      try {
        // rename replaces empty abandoned directories, but never a nonempty lock.
        await rename(ownedDirectory, lock);
        ownedDirectory = lock;
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const windowsCollision = process.platform === "win32" && code === "EPERM";
        if (windowsCollision) {
          const existing = await stat(lock).catch((e: NodeJS.ErrnoException) => { if (e.code !== "ENOENT" && e.code !== "EPERM") throw e; });
          if (!existing) {
            if (performance.now() >= deadline) throw error;
            await Bun.sleep(15); continue; // releasing / delete-pending
          }
          if (!existing.isDirectory()) throw error;
        } else if (code !== "EEXIST" && code !== "ENOTEMPTY") throw error;
        if (performance.now() >= deadline) throw new Error(`timed out waiting for papercuts lock: ${lock}`);
        await recoverFileLock(lock).catch((e: NodeJS.ErrnoException) => {
          if (process.platform !== "win32" || e.code !== "EPERM") throw e;
        });
        // Windows cannot rename over an empty directory. rmdir never removes a live marker.
        if (process.platform === "win32") await rmdir(lock).catch((e: NodeJS.ErrnoException) => {
          if (!["ENOENT", "EEXIST", "ENOTEMPTY", "EPERM"].includes(e.code ?? "")) throw e;
        });
        await Bun.sleep(10 + Math.random() * 20);
      }
    }
    return await run();
  } finally {
    await rmdir(join(ownedDirectory, owner)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    await rmdir(ownedDirectory).catch((error: NodeJS.ErrnoException) => {
      // A contender can now own this name, or NTFS may have it delete-pending.
      // Our unique marker is already gone; never remove a successor or report a committed update as failed.
      if (error.code !== "ENOENT" && error.code !== "ENOTEMPTY" && error.code !== "EEXIST" &&
          !(process.platform === "win32" && error.code === "EPERM" && ownedDirectory === lock)) throw error;
    });
  }
}

const nativeRealpath = promisify(fsRealpath.native);

/** Existing symlinks and aliased parent directories share one lock identity. */
async function destinationPath(file: string, followed = 0): Promise<string> {
  const absolute = resolve(file);
  try {
    if (process.platform === "win32") {
      const info = await lstat(absolute);
      if (info.isSymbolicLink()) {
        if (followed >= 40) throw new Error(`too many symbolic links: ${file}`);
        return destinationPath(resolve(dirname(absolute), await readlink(absolute)), followed + 1);
      }
      if (info.isDirectory()) return nativeRealpath(absolute);
      const parent = await nativeRealpath(dirname(absolute));
      for (let i = 0; i < 3; i++) {
        const resolved = await nativeRealpath(absolute);
        // Ignore a replaced file's handle if NTFS has moved it into $Extend/$Deleted.
        if (dirname(resolved) === parent) return resolved;
      }
      throw new Error(`destination moved during canonicalization: ${absolute}`);
    }
    const bytes = await realpath(absolute, {encoding: "buffer"});
    if (!isUtf8(bytes)) throw new Error(`cannot represent destination as UTF-8: ${absolute}`);
    return bytes.toString("utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const parent = dirname(absolute);
    if (parent === absolute) throw error;
    if (process.platform === "win32" && /~[0-9]/.test(basename(absolute))) {
      throw new Error(`unresolved short name: ${absolute}`);
    }
    return join(await destinationPath(parent), basename(absolute));
  }
}

// Ordering is shared with the native writer; a case-folded sort key does not prove identity.
function destinationKey(path: string): string { return process.platform === "win32" ? path.toLowerCase() : path; }
async function sameDestination(a: string, b: string): Promise<boolean> {
  if (a === b) return true;
  if (process.platform !== "win32" || destinationKey(a) !== destinationKey(b)) return false;
  const ambiguous = () => new Error(`cannot establish a single destination for ${a} and ${b}; use unambiguous path spellings`);
  if (dirname(a) !== dirname(b)) throw ambiguous();
  const name = basename(a).toLowerCase();
  if ((await readdir(dirname(a))).filter(n => n.toLowerCase() === name).length !== 1) throw ambiguous();
  for (let i=0; i<3; i++) {
    const left=await open(a,"r");
    try {
      const right=await open(b,"r");
      try {
        const [x,y]=await Promise.all([left.stat({bigint:true}),right.stat({bigint:true})]);
        if (x.ino !== 0n && x.dev === y.dev && x.ino === y.ino) return true;
      } finally { await right.close(); }
    } finally { await left.close(); }
  }
  throw ambiguous();
}

async function uniqueFiles(paths: string[]): Promise<Map<string,string>> {
  const files = new Map<string,string>();
  for (const path of paths) {
    const key=destinationKey(path), existing=files.get(key);
    if (existing === undefined) files.set(key,path);
    else await sameDestination(existing,path); // throws on an unverified collision
  }
  return files;
}
/** Acquire every destination in the same order, regardless of its store role. */
async function withFileLocks<T>(files: string[], run: () => Promise<T>): Promise<T> {
  const byKey = await uniqueFiles(await Promise.all(files.map(file => destinationPath(file))));
  const unique = [...byKey.keys()].sort().map(k => byKey.get(k)!);
  const acquire = (index: number): Promise<T> => index === unique.length
    ? run()
    : withFileLock(unique[index]!, () => acquire(index + 1));
  return acquire(0);
}

async function atomicWrite(file: string, content: string | Buffer): Promise<void> {
  // Replacements must preserve the target and permissions of existing logs.
  let mode: number | undefined;
  try {
    file = await destinationPath(file);
    mode = (await stat(file)).mode & 0o777;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const temporary = `${file}.tmp-${randomUUID()}`;
  await mkdir(dirname(file), { recursive: true });
  let owned = false;
  let published = false;
  try {
    const handle = await open(temporary, "wx", mode ?? 0o666);
    owned = true;
    try {
      // open() applies the umask; chmod restores an existing log's exact mode.
      if (mode !== undefined) await handle.chmod(mode);
      await handle.writeFile(content, "utf8");
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
    published = true;
  } finally {
    if (owned && !published) await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

function globalContent(entries: Papercut[]): string {
  return entries.map((entry) => `${JSON.stringify(entry)}\n`).join("");
}

/** Replace the entire mirror. Lifecycle callers lock before reading as well. */
export async function writeGlobalEntries(
  entries: Papercut[],
  environment: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const globalFile = resolveGlobalFile(environment);
  if (!globalFile) throw new Error("global mirror is disabled; nothing to update");
  await withFileLocks([globalFile], async () => {
    // A merged local row has no host either, but saving its totals would count peer bumps twice.
    const peers = new Set((await readPeerEntries(globalFile)).map(entryKey));
    if (entries.some((entry) => entry.host || peers.has(entryKey(entry)))) {
      throw new Error("cannot replace the local mirror with merged peer entries");
    }
    await atomicWrite(globalFile, globalContent(entries));
  });
}

const STOPWORDS = new Set(
  ("a an the and or but so then than that this these those it its is was were be been being of in on at to for from with " +
    "while during after before because when where which what why how i we my our not no did does do done had has have " +
    "as by if into out up down over under again only just also very can could would should still even").split(" "),
);

function significantWords(message: string): Set<string> {
  return new Set(
    message
      .toLowerCase()
      .split(/[^a-z0-9._/-]+/)
      .filter((word) => word.length > 2 && !STOPWORDS.has(word)),
  );
}

/**
 * Overlap coefficient (shared / smaller vocabulary), boosted when both entries
 * name the same subject. Overlap rather than Jaccard because a terse repeat of a
 * thoroughly-described papercut is still the same papercut.
 */
export function similarity(a: Papercut | { message: string; about?: string }, b: Papercut): number {
  const left = significantWords(a.message);
  const right = significantWords(b.message);
  const shared = [...left].filter((word) => right.has(word)).length;
  // Two very short messages can overlap fully by accident; demand real evidence.
  if (shared < 4) return 0;
  const base = shared / Math.max(Math.min(left.size, right.size), 1);
  const sameSubject = a.about && b.about && a.about === b.about;
  return sameSubject ? Math.min(base * 1.2, 1) : base;
}

export function findSimilar(
  entries: Papercut[],
  candidate: { message: string; about?: string },
  threshold = 0.5,
): { entry: Papercut; score: number } | undefined {
  let best: { entry: Papercut; score: number } | undefined;
  for (const entry of entries) {
    const score = similarity(candidate, entry);
    if (score >= threshold && (!best || score > best.score)) best = { entry, score };
  }
  return best;
}

/** Candidates the decision model chooses among: open entries sharing a word or the subject, best first. */
const DECIDE_CANDIDATES = 24;
/**
 * Above this P(none) the model saw no open papercut reporting the same friction. Calibrated 2026-12-16 on
 * ampere's 92 open entries: rewordings of six entries 0.006-0.028, six new frictions (four naming a tool
 * that has an open entry) 0.98-0.99.
 */
const DECIDE_NONE_BELOW = 0.5;
const DECIDE_URL = "https://generativelanguage.googleapis.com/v1beta/decisions";

/**
 * The open entry Gemini Decision 2 judges to report the same friction, for the rewordings word overlap
 * misses. Keys: one free Gemini key per line in PAPERCUTS_DECIDE_KEYS (default ~/.config/see/key); none,
 * PAPERCUTS_DECIDE=0, a failure or a slow answer (8 s) all mean no answer. The native CLI does the same.
 * Only this machine's own entries go to Google; other machines' logs are matched by word overlap alone.
 */
export async function sameFriction(
  entries: Papercut[],
  candidate: { message: string; about?: string },
  environment: NodeJS.ProcessEnv = process.env,
): Promise<Papercut | undefined> {
  if (environment.PAPERCUTS_DECIDE === "0") return undefined;
  const keyFile = environment.PAPERCUTS_DECIDE_KEYS || join(environment.HOME?.trim() || homedir(), ".config", "see", "key");
  const keys = (await readFile(keyFile, "utf8").catch(() => ""))
    .split("\n")
    .map((key) => key.trim())
    .filter(Boolean);
  if (!keys.length) return undefined;
  const words = significantWords(candidate.message);
  const subject = candidate.about || undefined;
  const candidates = entries
    .filter((entry) => entry.status === "open" && !entry.host)
    .map((entry) => {
      const shared = [...significantWords(entry.message)].filter((word) => words.has(word)).length;
      return { entry, score: shared + (subject && entry.about === subject ? 3 : 0) };
    })
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, DECIDE_CANDIDATES)
    .map(({ entry }) => entry);
  if (!candidates.length) return undefined;
  const clip = (text: string, n: number) => [...text].slice(0, n).join("");
  const criteria: Record<string, string> = {};
  candidates.forEach((entry, i) => (criteria[`p${i}`] = `[${entry.about || "-"}] ${clip(entry.message, 300)}`));
  criteria.none = "None of these reports the same friction";
  const body = JSON.stringify({
    model: "gemini-decision-2",
    input: JSON.stringify({ new: { about: subject ?? "", message: clip(candidate.message, 600) } }),
    questions: {
      same: {
        type: "choice",
        instructions:
          "`new` is a friction an agent just logged. Pick the open papercut that reports the same friction: the same tool or workflow failing in the same way, even in other words. Pick none when no open papercut reports this same failure; a different failure of the same tool is none.",
        criteria,
      },
    },
  });
  const deadline = AbortSignal.timeout(8_000);
  for (const key of keys) {
    const response = await fetch(DECIDE_URL, {
      method: "POST",
      headers: { "x-goog-api-key": key, "Content-Type": "application/json" },
      body,
      redirect: "error",
      signal: deadline,
    }).catch(() => undefined);
    if (!response) return undefined;
    if (response.status === 403 || response.status === 429) continue;
    if (response.status !== 200) return undefined;
    const answer = ((await response.json().catch(() => undefined)) as
      | { answers?: { same?: { choice?: string; probabilities?: Record<string, number> } } }
      | undefined)?.answers?.same;
    const none = answer?.probabilities?.none;
    const choice = answer?.choice;
    if (typeof choice !== "string" || !/^p\d+$/.test(choice)) return undefined;
    return typeof none === "number" && none >= 0 && none < DECIDE_NONE_BELOW ? candidates[Number(choice.slice(1))] : undefined;
  }
  return undefined;
}

/**
 * Locate an entry's section in a Markdown log. Matches on the ID when present and
 * falls back to the timestamp for pre-ID entries. `bulletsEnd` is the index just
 * past the contiguous metadata bullet block that follows the heading.
 */
function findMarkdownEntry(
  lines: string[],
  entry: Pick<Papercut, "id" | "timestamp">,
): { bulletsStart: number; bulletsEnd: number } | undefined {
  let headingIndex = lines.findIndex((line) => line.startsWith(`## ${entry.id} `));
  if (headingIndex === -1) {
    headingIndex = lines.findIndex((line) => line.startsWith(`## ${entry.timestamp} — `));
  }
  if (headingIndex === -1) return undefined;

  let bulletsStart = headingIndex + 1;
  while (bulletsStart < lines.length && !lines[bulletsStart]!.startsWith("- **")) {
    if (lines[bulletsStart]!.startsWith("## ")) return undefined;
    bulletsStart++;
  }
  let bulletsEnd = bulletsStart;
  while (bulletsEnd < lines.length && lines[bulletsEnd]!.startsWith("- **")) bulletsEnd++;
  return { bulletsStart, bulletsEnd };
}

/** Add metadata bullets to an entry already written to a Markdown log. */
export async function annotateMarkdownEntry(
  file: string,
  entry: Papercut,
  bullets: string[],
): Promise<boolean> {
  return withFileLocks([file], async () => {
    const content = await readMarkdown(file);
    if (content === undefined) return false;
    const updated = annotatedMarkdown(content, entry, bullets);
    if (updated === undefined) return false;
    await atomicWrite(file, updated);
    return true;
  });
}

async function readMarkdown(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function annotatedMarkdown(content: string, entry: Papercut, bullets: string[]): string | undefined {
  const lines = content.split("\n");
  const block = findMarkdownEntry(lines, entry);
  if (!block) return undefined;

  lines.splice(block.bulletsEnd, 0, ...bullets);
  return lines.join("\n");
}

/**
 * Status recorded in a Markdown copy: the last lifecycle bullet wins, because
 * bump reopens a resolved entry by appending "Hit again" after "Resolved".
 */
export function markdownStatus(
  content: string,
  entry: Pick<Papercut, "id" | "timestamp">,
): Papercut["status"] | undefined {
  const lines = content.split("\n");
  const block = findMarkdownEntry(lines, entry);
  if (!block) return undefined;
  let status: Papercut["status"] = "open";
  for (const line of lines.slice(block.bulletsStart, block.bulletsEnd)) {
    if (line.startsWith("- **Resolved:**")) status = "resolved";
    else if (line.startsWith("- **Hit again:**")) status = "open";
  }
  return status;
}

/**
 * Every Markdown log that should hold a copy of the entry: the file it was
 * written to and the subject repo's log from ~/.papercuts/subjects.json. An
 * entry from another machine names paths there, so only logs found here count.
 */
export async function markdownCopies(
  entry: Papercut,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<string[]> {
  const subjectFile = await subjectLogFile(entry.about, environment);
  const files = [...new Set([entry.file, subjectFile].filter((file): file is string => !!file).map((file) => resolve(file)))];
  return entry.host ? files.filter((file) => existsSync(file)) : files;
}

export interface LifecycleOptions {
  now?: Date;
  environment?: NodeJS.ProcessEnv;
  /** Annotate only these Markdown logs instead of every known copy; [] updates only the global mirror. */
  files?: string[];
}

export interface LifecycleResult {
  entry: Papercut;
  /** Markdown logs that received the annotation. */
  annotated: string[];
  /** Markdown logs that were missing or did not contain the entry. */
  missed: string[];
}

/** The mirror holds what this machine logged. A PAPERCUTS.md synced from another
 *  machine can hold more, so an ID found only there is named with its line. */
function missingPapercut(id: string): string {
  const missing = `no papercut with ID ${id}`;
  const file = resolveLogFile(process.cwd());
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch { return missing; }
  const line = text.split("\n").findIndex((l) => /^## [0-9a-f]{6} · /.test(l) && l.slice(3).startsWith(id));
  return line < 0 ? missing
    : `${missing} in this machine's mirror; it is only in ${file}:${line + 1} (logged on another machine, or before this mirror began)`;
}

/** Looks up one entry by full ID or unique ID prefix. */
export function findPapercut(entries: Papercut[], id: string): Papercut {
  const matches = entries.filter((entry) => entry.id.startsWith(id));
  if (!matches.length) throw new Error(missingPapercut(id));
  if (matches.length > 1) throw new Error(`ID ${id} is ambiguous (${matches.map((e) => e.id).join(", ")})`);
  return matches[0]!;
}

/** Stage the whole batch under one lock set. No ID is published until all destinations are ready. */
export async function updatePapercuts(
  ids: string[],
  verb: "resolve" | "bump",
  options: LifecycleOptions & { note?: string } = {},
): Promise<LifecycleResult[]> {
  const environment = options.environment ?? process.env;
  const globalFile = resolveGlobalFile(environment);
  if (!globalFile) throw new Error("global mirror is disabled; nothing to update");
  const readBatch = async () => {
    const bytes = await readFile(globalFile).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e;
      return Buffer.alloc(0);
    });
    const own: { row: Papercut; start: number; end: number }[] = [];
    for (let at = 0; at < bytes.length;) {
      const lf = bytes.indexOf(10, at);
      const next = lf < 0 ? bytes.length : lf;
      const stop = next > at && bytes[next - 1] === 13 ? next - 1 : next;
      const row = parseGlobalEntry(bytes.toString("utf8", at, stop));
      if (row && ids.some(id => row.id.startsWith(id))) own.push({ row, start: at, end: stop });
      at = next + 1;
    }
    const peers = (await readPeerEntries(globalFile)).filter(row => ids.some(id => row.id.startsWith(id)));
    const rows = mergeEntries([...own.map(({ row }) => row), ...peers]);
    const targets = [];
    const seen = new Set<string>();
    for (const id of ids) {
      const target = findPapercut(rows, id);
      const key = entryKey(target);
      if (seen.has(key)) continue;
      seen.add(key);
      const logged = own.find(({ row }) => entryKey(row) === key);
      const requested = options.files ?? await markdownCopies(target, environment);
      const destinations = await Promise.all(requested.map(file => destinationPath(file)));
      targets.push({
        target, logged, requested, destinations,
        peers: peers.filter(row => entryKey(row) === key),
        // A peer-only entry gets a local row, without the other machine's bumps.
        row: logged?.row ?? { ...without(target, ["lastSeen", "resolvedAt", "resolution"]), status: "open" as const, occurrences: 1 },
      });
    }
    return { bytes, targets, files: await uniqueFiles(targets.flatMap(t => t.destinations)) };
  };
  while (true) {
    // Discover destinations, then re-read lifecycle state under the full lock set.
    const { files: byKey } = await readBatch();
    const files = [...byKey.values()];
    const globalPath = await destinationPath(globalFile);
    const collision=byKey.get(destinationKey(globalPath));
    if (collision !== undefined && await sameDestination(collision,globalPath)) throw new Error("global mirror cannot also be a Markdown log");
    // A copy whose folder is gone counts as missed; locking it would create the folder again.
    const locked = files.filter((file) => existsSync(dirname(file)));
    const result = await withFileLocks([globalPath, ...locked], async () => {
      const { bytes, targets, files: currentFiles } = await readBatch();
      // Replacements or changed subject mappings must not acquire locks out of order.
      if (currentFiles.size !== byKey.size) return undefined;
      for (const [key,path] of currentFiles) {const previous=byKey.get(key); if (previous===undefined || !await sameDestination(previous,path)) return undefined;}
      const time = (options.now ?? new Date()).toISOString();
      const changes = new Map<string, { file: string; before: string; after: string }>();
      const edits: { start: number; end: number; text: Buffer }[] = [];
      const additions: string[] = [];
      const results: LifecycleResult[] = [];
      for (const { target, row, logged, peers, requested, destinations } of targets) {
        if (verb === "resolve" && target.status === "resolved") throw new Error(`papercut ${target.id} is already resolved`);
        const note = options.note?.trim();
        const updated: Papercut = verb === "resolve"
          ? { ...row, status: "resolved", resolvedAt: time, resolution: note }
          : { ...without(row, ["resolvedAt", "resolution"]), occurrences: row.occurrences + 1, lastSeen: time, status: "open" };
        const entry = mergeEntries([updated, ...peers])[0]!;
        const bullet = verb === "resolve" ? resolutionBullet(time, note) : hitAgainBullet(time, entry.occurrences);
        const annotated: string[] = [];
        const missed: string[] = [];
        for (const [key, path] of await uniqueFiles(destinations)) {
          const file = byKey.get(key)!;
          const reported = resolve(requested[destinations.indexOf(path)]!);
          const pending = changes.get(key);
          const before = pending?.after ?? (locked.includes(file) ? await readMarkdown(file) : undefined);
          const after = before === undefined ? undefined : annotatedMarkdown(before, entry, [bullet]);
          if (after === undefined) missed.push(reported);
          else {
            annotated.push(reported);
            changes.set(key, { file, before: pending?.before ?? before!, after });
          }
        }
        results.push({ entry, annotated, missed });
        if (logged) edits.push({ start: logged.start, end: logged.end, text: Buffer.from(JSON.stringify(updated)) });
        else additions.push(JSON.stringify(updated));
      }
      const parts: Buffer[] = [];
      let offset = 0;
      for (const edit of edits.sort((a, b) => a.start - b.start)) {
        parts.push(bytes.subarray(offset, edit.start), edit.text);
        offset = edit.end;
      }
      parts.push(bytes.subarray(offset));
      if (additions.length) parts.push(Buffer.from(`${bytes.length && bytes.at(-1) !== 10 ? "\n" : ""}${additions.join("\n")}\n`));
      // Publish JSON last; roll back ordinary failures while retaining every lock.
      const published = [];
      try {
        for (const change of changes.values()) {
          await atomicWrite(change.file, change.after);
          published.push(change);
        }
        await atomicWrite(globalFile, Buffer.concat(parts));
      } catch (error) {
        const failures: unknown[] = [error];
        for (const change of published.reverse()) {
          try {
            await atomicWrite(change.file, change.before);
          } catch (rollbackError) {
            failures.push(rollbackError);
          }
        }
        if (failures.length > 1) throw new AggregateError(failures, "papercut update and Markdown rollback failed");
        throw error;
      }
      return results;
    });
    if (result) return result;
  }
}

export function resolutionBullet(resolvedAt: string, note?: string): string {
  return `- **Resolved:** ${resolvedAt}${note ? ` — ${oneLine(note)}` : ""}`;
}

export function hitAgainBullet(lastSeen: string, occurrences: number): string {
  return `- **Hit again:** ${lastSeen} (${occurrences} total)`;
}

export async function resolvePapercut(
  id: string,
  options: LifecycleOptions & { note?: string } = {},
): Promise<LifecycleResult> {
  return (await updatePapercuts([id], "resolve", options))[0]!;
}

export async function bumpPapercut(
  id: string,
  options: LifecycleOptions = {},
): Promise<LifecycleResult> {
  return (await updatePapercuts([id], "bump", options))[0]!;
}

export interface CopyDrift {
  file: string;
  /** Absent when an explicitly named file is missing. */
  entry?: Papercut;
  kind: "missing-file" | "missing-entry" | "status";
  /** Status the Markdown copy records, for "status" drift. */
  markdownStatus?: Papercut["status"];
  fixed?: boolean;
}

/**
 * Compare the global mirror against Markdown copies. Without `files`, checks each
 * entry's known copies; with `files`, checks every global entry those files hold,
 * which covers copies the mirror does not know about. `fix` appends the missing
 * lifecycle bullet to a copy whose status disagrees with the mirror.
 */
export async function checkMarkdownCopies(
  entries: Papercut[],
  options: { files?: string[]; fix?: boolean; environment?: NodeJS.ProcessEnv } = {},
): Promise<CopyDrift[]> {
  const environment = options.environment ?? process.env;
  const contents = new Map<string, string | undefined>();
  const read = async (file: string): Promise<string | undefined> => {
    if (!contents.has(file)) contents.set(file, await readFile(file, "utf8").catch(() => undefined));
    return contents.get(file);
  };

  const pairs: { file: string; entry: Papercut }[] = [];
  const drift: CopyDrift[] = [];
  if (options.files) {
    for (const file of [...new Set(options.files.map((name) => resolve(name)))]) {
      const content = await read(file);
      if (content === undefined) {
        drift.push({ file, kind: "missing-file" });
        continue;
      }
      for (const entry of entries) {
        if (markdownStatus(content, entry) !== undefined) pairs.push({ file, entry });
      }
    }
  } else {
    for (const entry of entries) {
      for (const file of await markdownCopies(entry, environment)) pairs.push({ file, entry });
    }
  }

  for (const { file, entry } of pairs) {
    const content = await read(file);
    if (content === undefined) {
      drift.push({ file, entry, kind: "missing-file" });
      continue;
    }
    const recorded = markdownStatus(content, entry);
    if (recorded === undefined) {
      drift.push({ file, entry, kind: "missing-entry" });
      continue;
    }
    if (recorded === entry.status) continue;

    const item: CopyDrift = { file, entry, kind: "status", markdownStatus: recorded };
    if (options.fix) {
      const globalFile = resolveGlobalFile(environment);
      const fixed = await withFileLocks([file, ...(globalFile ? [globalFile] : [])], async () => {
        // The supplied entries may predate a concurrent bump or resolution.
        const current = globalFile
          ? (await readGlobalEntries(environment)).find((candidate) => candidate.id === entry.id)
          : entry;
        if (!current) return false;
        const latest = await readMarkdown(file);
        if (latest === undefined) return false;
        const status = markdownStatus(latest, current);
        if (status === undefined) return false;
        item.entry = current;
        if (status === current.status) return true;
        const bullet =
          current.status === "resolved" && current.resolvedAt
            ? resolutionBullet(current.resolvedAt, current.resolution)
            : current.status === "open" && current.lastSeen
              ? hitAgainBullet(current.lastSeen, current.occurrences)
              : undefined;
        const updated = bullet ? annotatedMarkdown(latest, current, [bullet]) : undefined;
        if (updated === undefined) return false;
        await atomicWrite(file, updated);
        return true;
      });
      if (fixed) {
        item.fixed = true;
        contents.delete(file);
      }
    }
    drift.push(item);
  }
  return drift;
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function inlineCode(value: string): string {
  return `\`${value.replaceAll("`", "\\`")}\``;
}

/** Escape line-leading '#' so a message can never introduce a new section heading. */
function sanitizeMessage(message: string): string {
  return message.trim().replace(/^(\s{0,3})#/gm, "$1\\#");
}

export function formatEntry(entry: Omit<Papercut, "file">): string {
  const bullets = [`- **Directory:** ${inlineCode(entry.directory)}`];
  if (entry.about) bullets.push(`- **About:** ${inlineCode(entry.about)}`);
  if (entry.tags.length) bullets.push(`- **Tags:** ${entry.tags.map(inlineCode).join(", ")}`);
  return `## ${entry.id} · ${entry.timestamp} — ${oneLine(entry.agent)} — ${oneLine(entry.modelId)}

${bullets.join("\n")}

${sanitizeMessage(entry.message)}

`;
}

/**
 * Optional `about` → repo map at ~/.papercuts/subjects.json, e.g.
 * {"fleet": "/Users/me/Development/fleet"}. Friction about a tool is usually hit
 * from some *other* repo, so mirror it where the tool's maintainer will see it.
 */
async function subjectLogFile(
  about: string | undefined,
  environment: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  if (!about) return undefined;
  const mapFile = join(environment.HOME?.trim() || homedir(), ".papercuts", "subjects.json");
  try {
    const map = JSON.parse(await readFile(mapFile, "utf8")) as Record<string, string>;
    // `about` is normalized; the keys are as someone typed them.
    const path = map[about] ?? Object.entries(map).find(([name]) => normalizeAbout(name) === about)?.[1];
    const directory = path?.trim();
    return directory ? join(resolve(directory), LOG_NAME) : undefined;
  } catch {
    return undefined;
  }
}

async function appendMarkdownLogUnlocked(file: string, text: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  try {
    // "ax" creates the file atomically, so concurrent first writes race on
    // creation instead of both prepending the header.
    const handle = await open(file, "ax");
    try {
      await handle.writeFile(HEADER + text, "utf8");
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const handle = await open(file, "a+");
    try {
      const { size } = await handle.stat();
      const last = Buffer.alloc(1);
      if (size) await handle.read(last, 0, 1, size - 1);
      const prefix = size === 0 ? HEADER : last[0] === 10 ? "" : "\n";
      await handle.writeFile(prefix + text, "utf8");
    } finally {
      await handle.close();
    }
  }
}

export interface MirrorWrite {
  file: string;
  write: () => Promise<void>;
}

/** Run one write per resolved destination. Subject wins a deliberate collision
 * with the global path because callers list it first. Independent mirrors start
 * together only after the primary log has succeeded. */
export async function writeUniqueMirrors(mirrors: MirrorWrite[]): Promise<void> {
  const files=await uniqueFiles(mirrors.map(m=>resolve(m.file)));
  const unique=mirrors.filter(m=>files.delete(destinationKey(resolve(m.file))));
  // Wait for every writer before releasing the enclosing store lock on failure.
  const results = await Promise.allSettled(unique.map((mirror) => Promise.resolve().then(() => mirror.write())));
  const failure = results.find((result) => result.status === "rejected");
  if (failure?.status === "rejected") throw failure.reason;
}

export async function recordPapercut(options: {
  message: string;
  directory?: string;
  agent?: string;
  modelId?: string;
  about?: string;
  tags?: string[];
  file?: string;
  environment?: NodeJS.ProcessEnv;
  now?: Date;
}): Promise<Papercut> {
  const message = options.message.trim();
  if (!message) throw new Error("papercut message cannot be empty");

  const directory = resolve(options.directory ?? process.cwd());
  const environment = options.environment ?? process.env;
  const file = resolveLogFile(directory, options.file, environment);
  const timestamp = (options.now ?? new Date()).toISOString();
  const entry: Papercut = {
    id: entryId(timestamp, message),
    timestamp,
    agent: detectAgent(environment, options.agent),
    modelId: await detectModelId(environment, options.modelId, directory),
    directory,
    about: options.about ? normalizeAbout(options.about) : undefined,
    message,
    tags: normalizeTags(options.tags ?? []).tags,
    status: "open",
    occurrences: 1,
    file,
  };

  const text = formatEntry(entry);
  const globalFile = resolveGlobalFile(environment);
  const subjectFile = await subjectLogFile(entry.about, environment);
  const primary = await destinationPath(file);
  const subjectPath = subjectFile ? await destinationPath(subjectFile) : undefined;
  const globalPath = globalFile ? await destinationPath(globalFile) : undefined;
  await withFileLocks([primary, ...(subjectPath ? [subjectPath] : []), ...(globalPath ? [globalPath] : [])], async () => {
    const writeSubject=subjectPath !== undefined && !await sameDestination(primary,subjectPath);
    const writeGlobal=globalPath !== undefined && !await sameDestination(primary,globalPath) &&
      (subjectPath === undefined || !await sameDestination(subjectPath,globalPath));
    await appendMarkdownLogUnlocked(primary, text);

    const mirrors: MirrorWrite[] = [];
    if (writeSubject && subjectPath) {
      mirrors.push({
        file: subjectPath,
        write: () => appendMarkdownLogUnlocked(subjectPath, text),
      });
    }

    if (writeGlobal && globalPath) {
      mirrors.push({
        file: globalPath,
        write: async () => {
          await mkdir(dirname(globalPath), { recursive: true });
          const handle = await open(globalPath, "a+");
          try {
            const {size} = await handle.stat();
            const last = Buffer.alloc(1);
            if (size) await handle.read(last,0,1,size-1);
            await handle.writeFile(`${size && last[0] !== 10 ? "\n" : ""}${JSON.stringify(entry)}\n`);
          } finally { await handle.close(); }
        },
      });
    }
    await writeUniqueMirrors(mirrors);
  });

  return entry;
}
