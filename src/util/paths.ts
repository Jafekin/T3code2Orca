import { realpathSync } from "node:fs";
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

/** Every folder a running Orca may use: the desktop app's, then the headless server's. */
export function orcaDataDirs(explicit?: string): string[] {
  if (explicit) return [expandHome(explicit)];
  const fromEnv = env("ORCA_USER_DATA_PATH") ?? env("ORCA_USER_DATA");
  if (fromEnv) return [expandHome(fromEnv)];
  const home = homedir();
  const app =
    process.platform === "darwin"
      ? join(home, "Library", "Application Support", "orca")
      : process.platform === "win32"
        ? join(env("APPDATA") ?? join(home, "AppData", "Roaming"), "orca")
        : join(env("XDG_CONFIG_HOME") ?? join(home, ".config"), "orca");
  const xdgData = env("XDG_DATA_HOME");
  return [app, ...(xdgData ? [join(xdgData, "Orca")] : []), join(home, ".orca")];
}

export const claudeHome = (): string =>
  expandHome(env("CLAUDE_CONFIG_DIR") ?? join(homedir(), ".claude"));

export const codexHome = (): string => expandHome(env("CODEX_HOME") ?? join(homedir(), ".codex"));

/** The `agy` CLI's own store, the one Orca lists and adopts conversations from. */
export const antigravityHome = (): string => join(homedir(), ".gemini", "antigravity-cli");
