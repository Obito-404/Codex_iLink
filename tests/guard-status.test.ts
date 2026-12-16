import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { assessGuardHooks } from "../src/cli/guard-status.ts";

const { hooks } = JSON.parse(readFileSync(
  "plugins/codex-ilink-probe/hooks/hooks.json", "utf8",
)) as { hooks: Record<string, Array<{ hooks: Array<{ commandWindows: string }> }>> };

const enabled = Object.entries(hooks).flatMap(([name, groups]) =>
  groups.flatMap((group) => group.hooks.map(({ commandWindows }) => ({
    eventName: name.slice(0, 1).toLowerCase() + name.slice(1),
    command: commandWindows,
    source: "plugin",
    pluginId: "codex-ilink-probe@codex-ilink",
    enabled: true,
    trustStatus: "trusted",
  }))),
);

test("only all five distinct trusted Guard commands count as ready", () => {
  const check = (list: unknown[]) => assessGuardHooks({ data: [{ hooks: list }] });
  assert.equal(check(enabled).level, "ok");
  assert.match(check(enabled).detail, /5\/5/u);
  const rest = enabled.slice(1);
  assert.equal(check(rest).level, "warn");
  assert.equal(check([...enabled, enabled[0]]).level, "warn");
  for (const patch of [
    { enabled: false }, { trustStatus: "modified" }, { trustStatus: "unknown" },
    { command: "other" }, { pluginId: "other" }, { source: "user" },
  ]) {
    const result = check([...rest, { ...enabled[0], ...patch }]);
    assert.equal(result.level, "warn");
    assert.match(result.detail, /4\/5/u);
  }
});

test("older or incomplete Hook APIs never report trusted", () => {
  for (const raw of [undefined, null, {}, { data: [] }, { data: [{ hooks: enabled, errors: ["x"] }] }]) {
    assert.equal(assessGuardHooks(raw).level, "warn");
  }
});
