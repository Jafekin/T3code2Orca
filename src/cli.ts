#!/usr/bin/env node
// Checks the Node version and quiets its "SQLite is experimental" notice before anything that
// needs either is loaded.

const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  console.error(`t3code2orca needs Node.js 22.13 or newer. This is ${process.versions.node}.`);
  process.exit(1);
}

const emitWarning = process.emitWarning.bind(process) as (...args: unknown[]) => void;
process.emitWarning = ((warning: unknown, ...rest: unknown[]) => {
  const type = typeof rest[0] === "string" ? rest[0] : (rest[0] as { type?: string })?.type;
  if (type !== "ExperimentalWarning") emitWarning(warning, ...rest);
}) as typeof process.emitWarning;

const { main } = await import("./main.ts");
process.exitCode = await main(process.argv.slice(2));

export {};
