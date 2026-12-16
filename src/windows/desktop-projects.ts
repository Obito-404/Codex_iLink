import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { win32 } from "node:path";

import type { ProjectListResult } from "../codex/protocol.ts";

export type DesktopProject = {
  cwd: string;
  id?: string;
  name: string;
  roots?: readonly string[];
};

const MAX_DESKTOP_PROJECT_STATE_BYTES = 1024 * 1024;

export function desktopGlobalStatePath(
  environment: NodeJS.ProcessEnv = process.env,
): string {
  const configuredHome = environment.CODEX_HOME?.trim();
  const codexHome = configuredHome ||
    win32.join(environment.USERPROFILE ?? homedir(), ".codex");
  return win32.join(codexHome, ".codex-global-state.json");
}

export async function readCurrentDesktopProjects(
  listPage: (cursor?: string) => Promise<ProjectListResult | null>,
  legacyPath: string,
): Promise<DesktopProject[]> {
  const projects: DesktopProject[] = [];
  const paths = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = await listPage(cursor);
    if (page === null && cursor === undefined) return readDesktopProjects(legacyPath);
    if (
      !page || !Array.isArray(page.data) ||
      (page.nextCursor !== null && typeof page.nextCursor !== "string")
    ) {
      throw new Error("E_DESKTOP_PROJECT_LIST_INVALID");
    }
    for (const project of page.data) {
      if (!isRecord(project) || typeof project.id !== "string" ||
          !project.id || !Array.isArray(project.roots)) {
        throw new Error("E_DESKTOP_PROJECT_LIST_INVALID");
      }
      const roots = project.roots.map((root) => {
        const path = isRecord(root) ? normalizeProjectPath(root.path) : null;
        if (!path) throw new Error("E_DESKTOP_PROJECT_LIST_INVALID");
        return path;
      });
      // WeChat navigates directory-backed projects and uses the first root for
      // new sessions. Keep distinct roots available when projects overlap.
      const cwd = roots.find((path) => !paths.has(pathKey(path)));
      if (!cwd) continue;
      paths.add(pathKey(cwd));
      const label = typeof project.name === "string" ? project.name.trim() : "";
      const name = label && !/[\\/\u0000-\u001f\u007f]/u.test(label)
        ? label : win32.basename(cwd) || cwd;
      projects.push({ cwd, id: project.id, name, roots });
    }
    if (page.nextCursor === null) return projects;
    if (seenCursors.has(page.nextCursor)) {
      throw new Error("E_DESKTOP_PROJECT_CURSOR_CYCLE");
    }
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
}

export function readDesktopProjects(primaryPath: string): DesktopProject[] {
  const errors: unknown[] = [];
  for (const path of [primaryPath, `${primaryPath}.bak`]) {
    try {
      const raw = readFileSync(path);
      if (raw.byteLength > MAX_DESKTOP_PROJECT_STATE_BYTES) {
        throw new Error("E_DESKTOP_PROJECT_STATE_TOO_LARGE");
      }
      return parseDesktopProjects(JSON.parse(raw.toString("utf8")) as unknown);
    } catch (error) {
      errors.push(error);
    }
  }
  throw new AggregateError(errors, "E_DESKTOP_PROJECT_STATE_UNAVAILABLE");
}

export function parseDesktopProjects(value: unknown): DesktopProject[] {
  if (!isRecord(value)) throw invalidDesktopProjectState();
  const savedRoots = value["electron-saved-workspace-roots"];
  if (savedRoots !== undefined && !Array.isArray(savedRoots)) {
    throw invalidDesktopProjectState();
  }
  const projectOrder = value["project-order"];
  if (projectOrder !== undefined && !Array.isArray(projectOrder)) {
    throw invalidDesktopProjectState();
  }
  const localProjects = value["local-projects"];
  if (localProjects !== undefined && !isRecord(localProjects)) {
    throw invalidDesktopProjectState();
  }
  // Without legacy roots, trust only the IDs in project-order.
  // local-projects can still contain workspaces removed from the sidebar.
  if (
    savedRoots === undefined &&
    (projectOrder === undefined || localProjects === undefined)
  ) {
    throw invalidDesktopProjectState();
  }

  const roots = new Map<string, string>();
  for (const rawRoot of savedRoots ?? []) {
    const cwd = normalizeProjectPath(rawRoot);
    if (!cwd) throw invalidDesktopProjectState();
    if (!roots.has(pathKey(cwd))) roots.set(pathKey(cwd), cwd);
  }

  const ordered: string[] = [];
  const seen = new Set<string>();
  for (const orderEntry of projectOrder ?? []) {
    const resolved = resolveOrderedRoots(orderEntry, localProjects);
    for (const cwd of resolved.roots) {
      const key = pathKey(cwd);
      if (resolved.isLocalProject && !roots.has(key)) {
        roots.set(key, cwd);
      }
      const saved = roots.get(key);
      if (!saved || seen.has(key)) continue;
      ordered.push(saved);
      seen.add(key);
    }
  }
  for (const [key, cwd] of roots) {
    if (seen.has(key)) continue;
    ordered.push(cwd);
  }

  const projects = ordered.map((cwd) => ({
    cwd,
    name: win32.basename(cwd) || cwd,
  }));
  const names = new Set<string>();
  for (const project of projects) {
    const key = project.name.toLocaleLowerCase("en-US");
    if (names.has(key)) throw new Error("E_DESKTOP_PROJECT_NAME_COLLISION");
    names.add(key);
  }
  return projects;
}

function resolveOrderedRoots(
  orderEntry: unknown,
  localProjects: Record<string, unknown> | undefined,
): { isLocalProject: boolean; roots: string[] } {
  const directRoot = normalizeProjectPath(orderEntry);
  if (directRoot) return { isLocalProject: false, roots: [directRoot] };
  if (typeof orderEntry !== "string" || !localProjects) {
    throw invalidDesktopProjectState();
  }
  const project = localProjects[orderEntry];
  if (!isRecord(project) || !Array.isArray(project.rootPaths)) {
    throw invalidDesktopProjectState();
  }
  return {
    isLocalProject: true,
    roots: project.rootPaths.map((root) => {
      const cwd = normalizeProjectPath(root);
      if (!cwd) throw invalidDesktopProjectState();
      return cwd;
    }),
  };
}

function normalizeProjectPath(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    !win32.isAbsolute(trimmed) ||
    /[\u0000-\u001f\u007f]/u.test(trimmed)
  ) {
    return null;
  }
  const normalized = win32.normalize(trimmed);
  const root = win32.parse(normalized).root;
  return normalized === root ? normalized : normalized.replace(/[\\/]+$/u, "");
}

function pathKey(path: string): string {
  return path.toLocaleLowerCase("en-US");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidDesktopProjectState(): Error {
  return new Error("E_DESKTOP_PROJECT_STATE_INVALID");
}
