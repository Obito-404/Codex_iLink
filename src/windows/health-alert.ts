import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { healthIssue, healthMessage, type HealthIssue } from "../bridge/health.ts";
import type { HostStatus } from "./host.ts";

// Messages are from a fixed local vocabulary. No project names, message
// bodies, credentials or raw server error strings go to the notification.
const ALERT_SCRIPT = String.raw`
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$icon = New-Object System.Windows.Forms.NotifyIcon
try {
  $icon.Icon = [System.Drawing.SystemIcons]::Warning
  $icon.Text = "Codex iLink"
  $icon.Visible = $true
  $icon.ShowBalloonTip(8000, "Codex iLink", $env:CODEX_ILINK_LOCAL_ALERT, [System.Windows.Forms.ToolTipIcon]::Warning)
  Start-Sleep -Seconds 10
} finally {
  $icon.Visible = $false
  $icon.Dispose()
}
`;

function showWindowsAlert(text: string): void {
  const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const child = spawn(powershell,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", ALERT_SCRIPT],
    { env: { ...process.env, CODEX_ILINK_LOCAL_ALERT: text }, stdio: "ignore", windowsHide: true },
  );
  child.once("error", () => console.error("[ilink] E_LOCAL_ALERT_UNAVAILABLE"));
  const timeout = setTimeout(() => child.kill(), 20_000);
  timeout.unref();
  child.once("close", () => clearTimeout(timeout));
  child.unref();
}

/** Runs independently of polling and delivery. The timestamp survives host
 * restarts, but neither its absence nor an unavailable tray can block work. */
export class LocalHealthAlert {
  readonly #file: string;
  readonly #show: (text: string) => void;
  #lastAt = -Infinity;
  #notified: HealthIssue | undefined;

  constructor(directory: string, show: (text: string) => void = showWindowsAlert) {
    this.#file = join(directory, "last-local-alert.txt");
    this.#show = show;
    try {
      const saved = Number(readFileSync(this.#file, "utf8"));
      if (Number.isSafeInteger(saved) && saved > 0) this.#lastAt = saved;
    } catch {
      // The first alert has no previous timestamp.
    }
  }

  check(status: HostStatus, nowMs: number): void {
    if (status.phase !== "running") return;
    const issue = healthIssue(status, nowMs);
    if (!issue) {
      if (status.delivery) this.#notified = undefined;
      return;
    }
    if (this.#notified === issue || (nowMs >= this.#lastAt && nowMs - this.#lastAt < 30 * 60_000)) return;
    this.#lastAt = nowMs;
    this.#notified = issue;
    try { writeFileSync(this.#file, String(nowMs)); } catch { /* in-memory limit remains */ }
    try { this.#show(healthMessage(issue)); } catch { /* local notifications are best effort */ }
  }
}
