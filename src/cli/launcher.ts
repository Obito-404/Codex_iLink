#!/usr/bin/env -S node --disable-warning=ExperimentalWarning

import { fileURLToPath } from "node:url";
import { preferPatchedRuntime } from "../runtime/sqlite-runtime.ts";

// Hooks run for every Desktop prompt. Avoid both the CLI dependency graph
// and the second Node process on this path.
const forwarded = preferPatchedRuntime();
if (forwarded !== undefined) {
  process.exitCode = forwarded;
} else if (process.argv[2] === "__hook") {
  const { runInternalHook } = await import("./internal-hook.ts");
  const root = fileURLToPath(new URL("../../", import.meta.url));
  process.exitCode = await runInternalHook(process.argv.slice(3), root);
} else if (process.execArgv.includes("--disable-warning=ExperimentalWarning")) {
  process.argv[1] = fileURLToPath(new URL("./main.js", import.meta.url));
  await import("./main.ts");
} else {
  // Direct invocation with node (without npm's shebang flags).
  const { spawnSync } = await import("node:child_process");
  const result = spawnSync(process.execPath, [
    "--disable-warning=ExperimentalWarning",
    fileURLToPath(new URL("./main.js", import.meta.url)),
    ...process.argv.slice(2),
  ], { stdio: "inherit", windowsHide: false });
  if (result.error) console.error(result.error.message);
  process.exitCode = result.status ?? 1;
}
