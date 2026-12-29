import { spawnSync } from "node:child_process";
import { preferPatchedRuntime } from "../dist/runtime/sqlite-runtime.js";

// Use the same SQLite as the Bridge, including tests that spawn a new Node.
const forwarded = preferPatchedRuntime();
if (forwarded !== undefined) {
  process.exitCode = forwarded;
} else {
  const result = spawnSync(process.execPath, [
    "--disable-warning=ExperimentalWarning", "--experimental-strip-types", "--test",
    ...process.argv.slice(2), "tests/*.test.ts",
  ], { stdio: "inherit", windowsHide: true });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
