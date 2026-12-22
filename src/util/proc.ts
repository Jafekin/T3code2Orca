import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, extname, join } from "node:path";

/** The first of `names` that can run, searched in PATH and then in `extraDirs`. */
export function findExecutable(names: readonly string[], extraDirs: readonly string[] = []) {
  const windows = process.platform === "win32";
  const path = process.env["PATH"] ?? process.env["Path"] ?? "";
  for (const dir of [...path.split(delimiter), ...extraDirs]) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      try {
        if (!statSync(candidate).isFile()) continue;
        if (!windows) accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        // Not here.
      }
    }
  }
  return null;
}

/** Runs a command without a shell and returns its output. Rejects with its stderr on failure. */
export function run(command: string, args: readonly string[], timeoutMs = 60_000): Promise<string> {
  // Node does not start .cmd files directly; cmd.exe runs them, with each argument quoted.
  const batch = process.platform === "win32" && /^\.(cmd|bat)$/i.test(extname(command));
  const [file, argv] = batch
    ? ["cmd.exe", ["/d", "/s", "/c", `"${[command, ...args].map(quoteForCmd).join(" ")}"`]]
    : [command, [...args]];
  return new Promise((resolve, reject) => {
    const child = spawn(file, argv, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: batch,
      timeout: timeoutMs,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0
        ? resolve(stdout)
        : reject(new Error(stderr.trim() || stdout.trim() || `${command} exited with ${code}`)),
    );
  });
}

const quoteForCmd = (value: string): string => `"${value.replace(/"/g, '""')}"`;
