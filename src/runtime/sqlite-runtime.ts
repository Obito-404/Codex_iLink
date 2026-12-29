import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isSea } from "node:sea";

// SQLite WAL-reset fix and official backports: https://sqlite.org/wal.html
export function supportsConcurrentWal(version: string | undefined): boolean {
  if (!version || !/^\d+\.\d+\.\d+$/u.test(version)) return false;
  const [major = 0, minor = 0, patch = 0] = version.split(".").map(Number);
  return major > 3 || (major === 3 && (
    minor > 51 || (minor === 51 && patch >= 3) ||
    (minor === 50 && patch >= 7) || (minor === 44 && patch >= 6)
  ));
}

// Optional, application-local Windows runtime. Never execute an arbitrary
// binary discovered on PATH or under a user-writable data directory.
const WIN_X64_SHA256 = "f8d162c0641dcee512132f3bcf8a68169c7ecb852efd8e1a46c9fec5a0f469ed";

export function preferPatchedRuntime(): number | undefined {
  if (supportsConcurrentWal(process.versions.sqlite)) return;
  if (["--help", "-h", "stop"].includes(process.argv[2] ?? "")) return;
  const local = process.env.LOCALAPPDATA;
  const entry = process.argv[1];
  if (!isSea() && process.platform === "win32" && process.arch === "x64" && local && entry) {
    const binary = join(local, "Codex_iLink", "runtime", "22.23.1", "node.exe");
    let verified = false;
    try {
      verified = resolve(binary).toLowerCase() !== resolve(process.execPath).toLowerCase() &&
        createHash("sha256").update(readFileSync(binary)).digest("hex") === WIN_X64_SHA256;
    } catch { /* An optional runtime is never downloaded implicitly. */ }
    if (verified) {
      const child = spawnSync(binary, [
        "--disable-warning=ExperimentalWarning",
        ...(entry.endsWith(".ts") ? ["--experimental-strip-types"] : []),
        entry, ...process.argv.slice(2),
      ], { stdio: "inherit", windowsHide: true });
      if (!child.error) return child.status ?? 1;
    }
  }
  console.error("iLink 需要已修复 WAL 并发问题的 SQLite。请升级到 Node.js 22.23.1 或其他内置修复版 SQLite 的运行时。");
  return 1;
}
