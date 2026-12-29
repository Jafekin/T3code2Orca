import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Paths can come from another machine (a remote T3 server), so these helpers read the style from
// the path itself instead of from the platform this tool runs on.

export const isWindowsPath = (path: string): boolean =>
  /^[A-Za-z]:([\\/]|$)/.test(path) || path.startsWith("\\\\");

const stripLongPrefix = (path: string): string =>
  path.startsWith("\\\\?\\UNC\\") ? `\\\\${path.slice(8)}` : path.replace(/^\\\\\?\\/, "");

/** Forward slashes, no trailing slash. Backslashes stay on POSIX, where they are legal in names. */
export function normalizePath(path: string): string {
  const value = isWindowsPath(path) ? stripLongPrefix(path).replace(/\\/g, "/") : path;
  if (value === "/" || /^[A-Za-z]:\/$/.test(value)) return value;
  return value.replace(/\/+$/, "");
}

/** Whether names differ only by case on this path's file system. macOS is assumed insensitive. */
const foldsCase = (path: string, platform: NodeJS.Platform): boolean =>
  isWindowsPath(path) || platform === "darwin";

/** A key two spellings of one path share. Compare keys, never raw paths. */
export function pathKey(path: string, platform: NodeJS.Platform = process.platform): string {
  const value = normalizePath(path).normalize("NFC");
  return foldsCase(path, platform) ? value.toLowerCase() : value;
}

export const samePath = (a: string, b: string, platform?: NodeJS.Platform): boolean =>
  pathKey(a, platform) === pathKey(b, platform);

/** `child` below `parent` as "a/b", "" when they are the same path, null when it is outside. */
export function relativeInside(
  parent: string,
  child: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const parentKey = pathKey(parent, platform);
  const childKey = pathKey(child, platform);
  if (parentKey === childKey) return "";
  const prefix = parentKey.endsWith("/") ? parentKey : `${parentKey}/`;
  if (!childKey.startsWith(prefix)) return null;
  // Folding case or composing accents can change the length, so cut by segments, not characters.
  const depth = normalizePath(parent).split("/").filter(Boolean).length;
  return normalizePath(child).split("/").filter(Boolean).slice(depth).join("/");
}

/** Joins a "/"-separated relative path onto `root` in the root's own style. */
export function joinInside(root: string, relative: string): string {
  if (relative === "") return root;
  const base = normalizePath(root);
  const joined = base.endsWith("/") ? base + relative : `${base}/${relative}`;
  return isWindowsPath(root) ? joined.replace(/\//g, "\\") : joined;
}

/** The deepest of `items` whose path contains `path`. */
export function deepestContaining<T>(
  items: readonly T[],
  pathOf: (item: T) => string,
  path: string,
): T | null {
  let best: T | null = null;
  let bestLength = -1;
  for (const item of items) {
    const length = pathKey(pathOf(item)).length;
    if (length > bestLength && relativeInside(pathOf(item), path) !== null) {
      best = item;
      bestLength = length;
    }
  }
  return best;
}

/** The path with symlinks resolved, or the path itself when it is not on this machine. */
export function realPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

export const expandHome = (path: string): string =>
  path === "~" ? homedir() : /^~[\\/]/.test(path) ? join(homedir(), path.slice(2)) : path;

const env = (name: string): string | undefined => process.env[name]?.trim() || undefined;

/** Where this tool keeps its links and credentials. */
export function toolHome(): string {
  const explicit = env("T3CODE2ORCA_HOME");
  if (explicit) return expandHome(explicit);
  if (process.platform === "win32") {
    return join(env("LOCALAPPDATA") ?? join(homedir(), "AppData", "Local"), "t3code2orca");
  }
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "t3code2orca");
  }
  return join(env("XDG_STATE_HOME") ?? join(homedir(), ".local", "state"), "t3code2orca");
}

export const t3BaseDir = (explicit?: string): string =>
  expandHome(explicit ?? env("T3CODE_HOME") ?? join(homedir(), ".t3"));

const ORCA_PROFILE_MARKERS = [
  "orca-runtime.json",
  "agent-session-domain.db",
  "profiles",
  "orca-profile-index.json",
  "host-installation.json",
];

function isDirectoryPath(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function hasAnyMarker(dir: string, markers: readonly string[]): boolean {
  return markers.some((name) => existsSync(join(dir, name)));
}

function orcaHostDirs(home: string): string[] {
  const hostsRoot = join(home, ".orca", "hosts");
  if (!isDirectoryPath(hostsRoot)) return [];
  try {
    return readdirSync(hostsRoot)
      .sort()
      .map((entry) => join(hostsRoot, entry))
      .filter((dir) => isDirectoryPath(dir) && hasAnyMarker(dir, ORCA_PROFILE_MARKERS));
  } catch {
    return [];
  }
}

function uniquePaths(paths: readonly string[], platform: NodeJS.Platform): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const path of paths) {
    const key = pathKey(path, platform);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(path);
  }
  return result;
}

export interface OrcaDirEnv {
  platform?: NodeJS.Platform;
  home?: string;
  env?: NodeJS.ProcessEnv;
}

/** Every folder a running Orca may use: the desktop app's, XDG data, headless server's, and hosts. */
export function orcaDataDirs(explicit?: string, options: OrcaDirEnv = {}): string[] {
  const platform = options.platform ?? process.platform;
  const home = options.home ?? homedir();
  const vars = options.env ?? process.env;
  const readEnv = (name: string): string | undefined => vars[name]?.trim() || undefined;
  const expand = (path: string): string =>
    path === "~" ? home : /^~[\\/]/.test(path) ? join(home, path.slice(2)) : path;

  if (explicit) return [expand(explicit)];
  const fromEnv = readEnv("ORCA_USER_DATA_PATH") ?? readEnv("ORCA_USER_DATA");
  if (fromEnv) return [expand(fromEnv)];

  const candidates: string[] = [];
  if (platform === "darwin") {
    candidates.push(join(home, "Library", "Application Support", "orca"));
  } else if (platform === "win32") {
    candidates.push(join(readEnv("APPDATA") ?? join(home, "AppData", "Roaming"), "orca"));
    const xdgData = readEnv("XDG_DATA_HOME");
    if (xdgData) candidates.push(join(expand(xdgData), "Orca"));
  } else {
    const xdgConfig = readEnv("XDG_CONFIG_HOME");
    const xdgData = readEnv("XDG_DATA_HOME");
    candidates.push(join(xdgConfig ? expand(xdgConfig) : join(home, ".config"), "orca"));
    candidates.push(join(xdgData ? expand(xdgData) : join(home, ".local", "share"), "Orca"));
  }
  candidates.push(join(home, ".orca"));
  candidates.push(...orcaHostDirs(home));
  return uniquePaths(candidates, platform);
}

/**
 * Picks the concrete Orca data folder to target (e.g. for `--native-history`), instead of
 * blindly selecting `orcaDataDirs()[0]`. Prefers a directory with a live runtime or existing
 * Orca database/profile data over an empty default path.
 */
export function resolveOrcaDataDir(explicit?: string, options: OrcaDirEnv = {}): string {
  const dirs = orcaDataDirs(explicit, options);
  if (dirs.length <= 1) return dirs[0]!;
  const platform = options.platform ?? process.platform;
  const home = options.home ?? homedir();

  // 1. Live runtime or active lock.
  const active = dirs.find(
    (dir) => existsSync(join(dir, "orca-runtime.json")) || existsSync(join(dir, "orcad.lock")),
  );
  if (active) return active;
  // 2. Existing session journal database.
  const withDb = dirs.find((dir) => existsSync(join(dir, "agent-session-domain.db")));
  if (withDb) return withDb;
  // 3. Existing Orca profile metadata.
  const withProfile = dirs.find((dir) =>
    hasAnyMarker(dir, ["profiles", "orca-profile-index.json", "host-installation.json"]),
  );
  if (withProfile) return withProfile;
  // 4. Existing directory.
  const existing = dirs.find((dir) => isDirectoryPath(dir));
  if (existing) return existing;
  // 5. Fallback: on Linux headless setups default to ~/.orca if none exists yet.
  if (platform === "linux") {
    const headless = dirs.find((dir) => samePath(dir, join(home, ".orca"), platform));
    if (headless) return headless;
  }
  return dirs[0]!;
}

export const claudeHome = (): string =>
  expandHome(env("CLAUDE_CONFIG_DIR") ?? join(homedir(), ".claude"));

export const codexHome = (): string => expandHome(env("CODEX_HOME") ?? join(homedir(), ".codex"));

/** The `agy` CLI's own store, the one Orca lists and adopts conversations from. */
export function antigravityHome(options: { env?: NodeJS.ProcessEnv; home?: string } = {}): string {
  const vars = options.env ?? process.env;
  const home = options.home ?? homedir();
  const expand = (path: string): string =>
    path === "~" ? home : /^~[\\/]/.test(path) ? join(home, path.slice(2)) : path;
  const appData = vars["ANTIGRAVITY_APP_DATA_DIR"]?.trim();
  if (appData) return expand(appData);
  const geminiHome = vars["GEMINI_HOME"]?.trim();
  if (geminiHome) return join(expand(geminiHome), "antigravity-cli");
  return join(home, ".gemini", "antigravity-cli");
}
