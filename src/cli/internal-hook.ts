import { join } from "node:path";
import { pathToFileURL } from "node:url";

export async function runInternalHook(
  argv: readonly string[],
  packageRoot: string,
): Promise<number> {
  const kind = argv[0];
  const script =
    kind === "lifecycle"
      ? "lifecycle-notify.mjs"
      : kind === "turn"
        ? "turn-lifecycle-hook.mjs"
        : null;
  if (!script) return 2;

  const previousEvent = process.env.CODEX_ILINK_HOOK_EVENT;
  if (kind === "turn" && argv[1]) {
    process.env.CODEX_ILINK_HOOK_EVENT = argv[1];
  }
  try {
    const scriptPath = join(
      packageRoot,
      "plugins",
      "codex-ilink-probe",
      "scripts",
      script,
    );
    await import(pathToFileURL(scriptPath).href);
    return 0;
  } finally {
    if (previousEvent === undefined) {
      delete process.env.CODEX_ILINK_HOOK_EVENT;
    } else {
      process.env.CODEX_ILINK_HOOK_EVENT = previousEvent;
    }
  }
}
