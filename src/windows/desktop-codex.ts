import { spawnSync } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";

import type { AppServerCommand } from "../codex/protocol.ts";

// A logon task runs outside Desktop and does not inherit its CLI path.
const PACKAGE_LOCATION_SCRIPT = [
  '$ErrorActionPreference = "Stop"',
  "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
  "Get-AppxPackage -Name OpenAI.Codex |",
  "  Where-Object PackageFamilyName -eq 'OpenAI.Codex_2p2nqsd0c76g0' |",
  "  Select-Object -First 1 -ExpandProperty InstallLocation",
].join("\n");

function desktopPackageLocation(environment: NodeJS.ProcessEnv): string | undefined {
  const root = environment.SystemRoot ?? environment.SYSTEMROOT;
  if (process.platform !== "win32" || !root || !isAbsolute(root)) return;
  const result = spawnSync(
    join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", PACKAGE_LOCATION_SCRIPT],
    {
      encoding: "utf8",
      env: environment,
      shell: false,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 4_000,
      windowsHide: true,
    },
  );
  if (!result.error && result.status === 0) return result.stdout.trim();
}

function fileMtime(path: string): number | undefined {
  try {
    const stat = statSync(path);
    if (stat.isFile()) return stat.mtimeMs;
  } catch {
    // Desktop may remove a previous version while updating.
  }
}

export function findDesktopCodexExecutable(
  environment: NodeJS.ProcessEnv = process.env,
  readPackageLocation = desktopPackageLocation,
): string {
  const configured = environment.CODEX_ILINK_CODEX_EXE?.trim();
  if (configured) {
    const executable = resolve(configured);
    if (fileMtime(executable) === undefined) throw new Error("E_DESKTOP_CODEX_NOT_FOUND");
    return executable;
  }

  // An old extracted binary can outlive the Desktop installation that used it.
  // Different Codex versions reject one another's model cache.
  const runtime = environment.CODEX_APP_RUNTIME_CLI_PATH?.trim();
  if (
    runtime &&
    isAbsolute(runtime) &&
    basename(runtime).toLowerCase() === "codex.exe" &&
    fileMtime(runtime) !== undefined
  ) {
    return runtime;
  }
  const location = readPackageLocation(environment);
  if (location && isAbsolute(location)) {
    const packaged = join(location, "app", "resources", "codex.exe");
    if (fileMtime(packaged) !== undefined) return packaged;
  }

  const localAppData = environment.LOCALAPPDATA;
  if (!localAppData) throw new Error("E_LOCALAPPDATA_REQUIRED");
  const binRoot = join(localAppData, "OpenAI", "Codex", "bin");
  let newest: { path: string; mtime: number } | undefined;
  try {
    for (const entry of readdirSync(binRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const path = join(binRoot, entry.name, "codex.exe");
      const mtime = fileMtime(path);
      if (mtime !== undefined && (!newest || mtime > newest.mtime)) {
        newest = { path, mtime };
      }
    }
  } catch (error) {
    throw new Error("E_DESKTOP_CODEX_NOT_FOUND", { cause: error });
  }
  if (!newest) throw new Error("E_DESKTOP_CODEX_NOT_FOUND");
  return newest.path;
}

export function desktopCodexAppServerCommand(
  environment: NodeJS.ProcessEnv = process.env,
): AppServerCommand {
  return [findDesktopCodexExecutable(environment), "app-server"];
}
