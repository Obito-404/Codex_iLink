import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  desktopGlobalStatePath,
  parseDesktopProjects,
  readCurrentDesktopProjects,
  readDesktopProjects,
} from "../src/windows/desktop-projects.ts";

test("the live project catalog takes precedence over legacy JSON on each read", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "codex-ilink-desktop-projects-"));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  const legacyPath = join(directory, ".codex-global-state.json");
  writeFileSync(legacyPath, JSON.stringify({
    "electron-saved-workspace-roots": ["D:\\Stale"],
  }));
  const seen: (string | undefined)[] = [];
  const result = await readCurrentDesktopProjects(async (cursor) => {
    seen.push(cursor);
    if (cursor === "second") {
      return {
        data: [{ id: "b", name: "Second", roots: [{ path: "D:\\Second" }] }],
        nextCursor: null,
      };
    }
    return {
      data: [
        { id: "none", name: "No local path", roots: [] },
        {
          id: "a",
          name: "New Desktop project",
          roots: [{ path: "D:\\New" }, { path: "d:/another/" }],
        },
      ],
      nextCursor: "second",
    };
  }, legacyPath);
  assert.deepEqual(seen, [undefined, "second"]);
  assert.deepEqual(result, [
    { cwd: "D:\\New", id: "a", name: "New Desktop project", roots: ["D:\\New", "d:\\another"] },
    { cwd: "D:\\Second", id: "b", name: "Second", roots: ["D:\\Second"] },
  ]);
  assert.deepEqual(
    await readCurrentDesktopProjects(async () => ({ data: [], nextCursor: null }), legacyPath),
    [],
  );
  assert.deepEqual(await readCurrentDesktopProjects(async () => null, legacyPath), [
    { cwd: "D:\\Stale", name: "Stale" },
  ]);
  await assert.rejects(
    readCurrentDesktopProjects(async () => ({ data: [], nextCursor: "cycle" }), legacyPath),
    /E_DESKTOP_PROJECT_CURSOR_CYCLE/u,
  );
});

test("Desktop saved workspace roots define the project set, order, and names", () => {
  assert.deepEqual(
    parseDesktopProjects({
      "electron-saved-workspace-roots": [
        "D:\\ContextOS\\",
        "D:\\Codex_iLink",
        "D:\\project\\ExcelMapper",
        "d:\\codex_ilink\\",
      ],
      "project-order": [
        "D:\\Codex_iLink",
        "C:\\Windows\\System32",
        "D:\\project\\ExcelMapper",
      ],
    }),
    [
      { cwd: "D:\\Codex_iLink", name: "Codex_iLink" },
      { cwd: "D:\\project\\ExcelMapper", name: "ExcelMapper" },
      { cwd: "D:\\ContextOS", name: "ContextOS" },
    ],
  );
});

test("Desktop project ids resolve through local-projects before ordering roots", () => {
  assert.deepEqual(
    parseDesktopProjects({
      "electron-saved-workspace-roots": [
        "D:\\ContextOS",
        "D:\\Codex_iLink",
      ],
      "local-projects": {
        "local-codex": {
          id: "local-codex",
          name: "Codex iLink",
          rootPaths: ["D:\\Codex_iLink"],
        },
        "local-context": {
          id: "local-context",
          name: "Context OS",
          rootPaths: ["D:\\ContextOS"],
        },
      },
      "project-order": ["local-codex", "local-context"],
    }),
    [
      { cwd: "D:\\Codex_iLink", name: "Codex_iLink" },
      { cwd: "D:\\ContextOS", name: "ContextOS" },
    ],
  );
});

test("ordered local projects supplement legacy saved workspace roots", () => {
  assert.deepEqual(
    parseDesktopProjects({
      "electron-saved-workspace-roots": ["D:\\Legacy"],
      "local-projects": {
        "local-current": {
          id: "local-current",
          name: "Codex iLink",
          rootPaths: ["D:\\Codex_iLink"],
        },
        "local-stale": {
          id: "local-stale",
          name: "Stale",
          rootPaths: ["D:\\Stale"],
        },
      },
      "project-order": [
        "local-current",
        "D:\\NotSaved",
        "D:\\Legacy",
      ],
    }),
    [
      { cwd: "D:\\Codex_iLink", name: "Codex_iLink" },
      { cwd: "D:\\Legacy", name: "Legacy" },
    ],
  );
});

test("Desktop without saved roots lists only ordered project IDs and their roots", () => {
  assert.deepEqual(
    parseDesktopProjects({
      "local-projects": {
        second: { rootPaths: ["D:\\Second", "d:\\first\\"] },
        first: { rootPaths: ["D:\\First", "D:\\Shared"] },
        removed: { rootPaths: ["D:\\Old\\First"] },
        stale: { rootPaths: ["D:\\Stale"] },
        incomplete: {},
      },
      "project-order": ["first", "D:\\NotSaved", "second", "first"],
    }),
    [
      { cwd: "D:\\First", name: "First" },
      { cwd: "D:\\Shared", name: "Shared" },
      { cwd: "D:\\Second", name: "Second" },
    ],
  );
});

test("an empty Desktop order takes precedence over stale projects and the backup", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "codex-ilink-desktop-projects-"));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  const primaryPath = join(directory, ".codex-global-state.json");
  writeFileSync(
    primaryPath,
    JSON.stringify({
      "local-projects": { removed: { rootPaths: ["D:\\Removed"] } },
      "project-order": [],
    }),
  );
  writeFileSync(
    `${primaryPath}.bak`,
    JSON.stringify({ "electron-saved-workspace-roots": ["D:\\Removed"] }),
  );
  assert.deepEqual(readDesktopProjects(primaryPath), []);
});

test("a missing or malformed Desktop catalog still fails validation", () => {
  const local = { current: { rootPaths: ["D:\\Current"] } };
  const modern = { "local-projects": local, "project-order": ["current"] };
  for (const invalid of [
    {},
    { "local-projects": local },
    { "project-order": [] },
    { ...modern, "electron-saved-workspace-roots": null },
    { ...modern, "project-order": "current" },
    { ...modern, "local-projects": [] },
    { ...modern, "project-order": ["missing"] },
    { ...modern, "local-projects": { current: {} } },
    { ...modern, "local-projects": { current: { rootPaths: ["relative"] } } },
  ]) {
    assert.throws(
      () => parseDesktopProjects(invalid),
      /E_DESKTOP_PROJECT_STATE_INVALID/u,
    );
  }
});

test("ordered project roots still reject ambiguous names", () => {
  assert.throws(
    () =>
      parseDesktopProjects({
        "local-projects": { current: { rootPaths: ["D:\\Current", "C:\\current"] } },
        "project-order": ["current"],
      }),
    /E_DESKTOP_PROJECT_NAME_COLLISION/u,
  );
});

test("Desktop project loading falls back to the fixed backup and ignores stale temp files", () => {
  const directory = mkdtempSync(join(tmpdir(), "codex-ilink-desktop-projects-"));
  const primaryPath = join(directory, ".codex-global-state.json");
  try {
    writeFileSync(primaryPath, "{not-json", "utf8");
    writeFileSync(
      `${primaryPath}.bak`,
      JSON.stringify({
        "electron-saved-workspace-roots": ["D:\\Current"],
        "project-order": ["D:\\Current"],
      }),
      "utf8",
    );
    writeFileSync(
      join(directory, "..codex-global-state.json.tmp-stale"),
      JSON.stringify({
        "electron-saved-workspace-roots": ["D:\\Stale"],
        "project-order": ["D:\\Stale"],
      }),
      "utf8",
    );

    assert.deepEqual(readDesktopProjects(primaryPath), [
      { cwd: "D:\\Current", name: "Current" },
    ]);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("Desktop project state follows the configured Codex home", () => {
  assert.equal(
    desktopGlobalStatePath({ CODEX_HOME: "D:\\PortableCodex" }),
    "D:\\PortableCodex\\.codex-global-state.json",
  );
});
