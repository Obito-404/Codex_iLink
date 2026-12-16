import { AppServerConnection } from "../codex/app-server-connection.ts";

const expectedHooks = [
  ["sessionStart", "ilink __hook lifecycle"],
  ["userPromptSubmit", "ilink __hook turn UserPromptSubmit"],
  ["stop", "ilink __hook lifecycle"],
  ["stop", "ilink __hook turn Stop"],
  ["permissionRequest", "ilink __hook lifecycle"],
] as const;

export type GuardStatus = { detail: string; level: "ok" | "warn" };

const unknown: GuardStatus = {
  level: "warn",
  detail: "无法核实，请在 Codex Desktop 的 Hooks 页面人工检查 Codex iLink Guard",
};

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function assessGuardHooks(result: unknown): GuardStatus {
  if (!record(result) || !Array.isArray(result.data) || result.data.length !== 1) return unknown;
  const group: unknown = result.data[0];
  if (!record(group) || !Array.isArray(group.hooks)) return unknown;
  if (Array.isArray(group.errors) && group.errors.length > 0) return unknown;
  const hooks = group.hooks.filter(record).filter(
    (hook) => hook.pluginId === "codex-ilink-probe@codex-ilink" && hook.source === "plugin",
  );
  const ready = expectedHooks.filter(([event, command]) => {
    const matches = hooks.filter((h) => h.eventName === event && h.command === command);
    return matches.length === 1 && matches[0]?.enabled === true &&
      matches[0]?.trustStatus === "trusted";
  }).length;
  const count = `${ready}/${expectedHooks.length}`;
  if (ready === expectedHooks.length && hooks.length === expectedHooks.length) {
    return { level: "ok", detail: `${count} 已启用且受信任` };
  }
  const reason = hooks.some((hook) => hook.trustStatus === "modified")
    ? "定义发生变化"
    : "缺失、禁用或尚未核验";
  return {
    level: "warn",
    detail: `${count} 就绪，Guard Hook ${reason}。请在 Desktop 的 Hooks 页面审核，确认前避免双端同时操作同一会话`,
  };
}

/** Only query public runtime metadata. Never touch Codex's trust store. */
export async function inspectGuardHooks(
  executable: string | undefined,
  environment: NodeJS.ProcessEnv,
): Promise<GuardStatus> {
  if (!executable) return unknown;
  let client: AppServerConnection | undefined;
  try {
    client = await AppServerConnection.create({
      command: [executable, "app-server"],
      bridgeInstanceId: "guard-diagnostics",
      environment,
      requestTimeoutMs: 2_500,
    });
    return assessGuardHooks(await client.request("hooks/list", { cwds: [process.cwd()] }));
  } catch {
    return unknown;
  } finally {
    client?.close();
  }
}
