import { win32 } from "node:path";
import { isThreadWriterConflict } from "../codex/protocol.ts";
import type { BridgeEngineOptions, ProjectNavigationEntry } from "./bridge.ts";
import { canQueueOnDesktop } from "./desktop-queue.ts";
import { compactModelName, projectDisplayName } from "./status-query.ts";
import { ControlCommandRejected } from "./commands.ts";
import {
  buildThreadPreview,
  paginateThreads,
  type ThreadPreview,
} from "./thread-catalog.ts";

type NavigationOptions = Pick<BridgeEngineOptions, "codex" | "inboxDirectory" | "listProjects" | "now" | "state" | "newId">;

/** Project and thread menus share expiring snapshots. Resolve the main
 * thread on each read because switching sessions can replace it. */
export class SessionNavigation {
  readonly #state: NavigationOptions["state"];
  readonly #codex: NavigationOptions["codex"];
  readonly #inboxDirectory: NavigationOptions["inboxDirectory"];
  readonly #listProjects: NavigationOptions["listProjects"];
  readonly #now: NavigationOptions["now"];
  readonly #newId: NavigationOptions["newId"];
  readonly #mainThreadId: () => string | undefined;

  constructor(options: NavigationOptions, mainThreadId: () => string | undefined) {
    this.#state = options.state;
    this.#codex = options.codex;
    this.#inboxDirectory = options.inboxDirectory;
    this.#listProjects = options.listProjects;
    this.#now = options.now;
    this.#newId = options.newId;
    this.#mainThreadId = mainThreadId;
  }

  async projectListReply(): Promise<string> {
    const projects = await this.#refreshProjectSnapshot();
    if (projects.length === 0) {
      return "暂无可选项目。";
    }
    return [
      "项目",
      ...projects.map(
        (project, index) => `${String(index + 1)}. ${project.name}`,
      ),
      "使用 p<n> 选择项目；编号自本列表生成起 10 分钟内有效。",
    ].join("\n");
  }

  async #readProjects(): Promise<readonly ProjectNavigationEntry[]> {
    if (!this.#inboxDirectory || !this.#listProjects) {
      throw new Error("project navigation is not configured");
    }
    return (await this.#listProjects()).filter(
      (project) => !sameWindowsPath(project.cwd, this.#inboxDirectory ?? ""),
    );
  }

  async #refreshProjectSnapshot(): Promise<readonly ProjectNavigationEntry[]> {
    const projects = await this.#readProjects();
    const nowMs = this.#now();
    this.#state.replaceProjectSnapshot({
      createdAtMs: nowMs,
      expiresAtMs: nowMs + 10 * 60 * 1_000,
      projects: projects.map(({ cwd }) => cwd),
    });
    return projects;
  }

  async selectProjectReply(index: number): Promise<string> {
    const snapshot = this.#state.getProjectSnapshot(this.#now());
    const projects = snapshot
      ? await this.#readProjects()
      : await this.#refreshProjectSnapshot();
    const listedPath = snapshot?.projects[index - 1];
    const project = snapshot
      ? projects.find(({ cwd }) => listedPath !== undefined && sameWindowsPath(cwd, listedPath))
      : projects[index - 1];
    if (!project) {
      throw new ControlCommandRejected("项目编号无效，请按 p 当前列表选择。");
    }
    this.#state.selectProjectForNavigation(project.cwd);
    return `已选择项目：${project.name}\n已退出原会话，请用 s 查看会话或用 new 新建。`;
  }

  async sessionListReply(
    mode: "archived" | "first" | "next",
  ): Promise<string> {
    if (!this.#inboxDirectory) {
      throw new Error("session navigation is not configured");
    }
    let archived = mode === "archived";
    let pageNumber = 1;
    if (mode === "next") {
      const previous = this.#state.getSessionSnapshot(this.#now());
      if (!previous) {
        throw new ControlCommandRejected(
          "会话列表已过期，请先用 s 或 sarc 刷新。",
        );
      }
      if (!previous.hasNext) {
        throw new ControlCommandRejected("当前会话列表没有下一页。");
      }
      archived = previous.archived;
      pageNumber = previous.page + 1;
    }
    const { projectName: scope, page } = await this.#refreshSessionSnapshot(
      archived,
      pageNumber,
    );
    if (page.items.length === 0) {
      return `${archived ? "归档会话" : "会话"} · ${scope}\n暂无会话。`;
    }
    return [
      `${archived ? "归档会话" : "会话"} · ${scope} · 第 ${String(page.page)} 页`,
      ...page.items.map((thread, index) => {
        const title = thread.title ?? thread.id;
        const status = thread.status ?? "unknown";
        return `${String(index + 1)}. ${title} [${status}]`;
      }),
      ...(page.hasNext ? ["下一页：s+"] : []),
      "使用 s<n> 进入会话；编号自本页生成起 10 分钟内有效。",
    ].join("\n");
  }

  async #refreshSessionSnapshot(archived: boolean, pageNumber: number) {
    if (!this.#inboxDirectory) {
      throw new Error("session navigation is not configured");
    }
    const currentProject = this.#state.getBridgeSettings().selectedProjectPath;
    const [rawPages, projects] = await Promise.all([
      this.listThreadPages(archived),
      currentProject && this.#listProjects ? this.#readProjects() : [],
    ]);
    const project = currentProject
      ? projects.find(({ cwd }) => sameWindowsPath(cwd, currentProject)) ??
        projects.find(({ roots }) => roots?.some((root) => sameWindowsPath(root, currentProject)))
      : undefined;
    const page = paginateThreads(rawPages, {
      archived,
      inboxCwd: this.#inboxDirectory,
      mainThreadId: this.#mainThreadId() ?? null,
      page: pageNumber,
      projectCwd: currentProject,
      ...(project?.id ? { projectId: project.id } : {}),
      ...(project?.roots ? { projectRoots: project.roots } : {}),
    });
    const nowMs = this.#now();
    this.#state.replaceSessionSnapshot({
      archived,
      createdAtMs: nowMs,
      expiresAtMs: nowMs + 10 * 60 * 1_000,
      hasNext: page.hasNext,
      page: page.page,
      projectPath: currentProject,
      threads: page.items.map((thread) => ({
        archived,
        projectPath: currentProject,
        threadId: thread.id,
      })),
    });
    return { projectName: project?.name ?? projectDisplayName(currentProject), page };
  }

  async enterSessionReply(index: number): Promise<string> {
    const nowMs = this.#now();
    let snapshot = this.#state.getSessionSnapshot(nowMs);
    if (!snapshot) {
      await this.#refreshSessionSnapshot(false, 1);
      snapshot = this.#state.getSessionSnapshot(this.#now());
    }
    if (!snapshot) throw new Error("session snapshot was not created");
    const target = snapshot.threads[index - 1];
    if (!target) {
      throw new ControlCommandRejected("会话编号无效，请按当前 s 列表选择。");
    }
    if (
      !this.#codex?.resumeThread ||
      !this.#codex.readThread ||
      (target.archived && !this.#codex.unarchiveThread)
    ) {
      throw new Error("session resume is not configured");
    }
    if (target.archived) {
      await this.#codex.unarchiveThread?.(target.threadId);
    }
    let resumed: Record<string, unknown> | undefined;
    let desktopRead: { thread: Record<string, unknown> } | undefined;
    try {
      resumed = await this.#codex.resumeThread(target.threadId);
    } catch (error) {
      if (!isThreadWriterConflict(error, target.threadId) ||
          !await canQueueOnDesktop(this.#codex, target.threadId, this.#newId())) throw error;
      // Navigation needs a verified target, not a second writer. Don't
      // change the old binding if the requested history can't be read.
      desktopRead = await this.#codex.readThread({ includeTurns: true, threadId: target.threadId });
      if (desktopRead.thread.id !== target.threadId) throw error;
    }
    this.#state.setBindingForNavigation({
      expiresAtMs: nowMs + this.#state.getBridgeSettings().sessionTimeoutMinutes * 60_000,
      projectPath: target.projectPath,
      threadId: target.threadId,
      updatedAtMs: nowMs,
    });
    let preview: ThreadPreview | null = null;
    try {
      const read = desktopRead ?? await this.#codex.readThread({
        includeTurns: true,
        threadId: target.threadId,
      });
      preview = buildThreadPreview(read, resumed);
    } catch {
      // Resume is already committed. A missing preview must not make the user
      // believe that navigation itself failed.
    }
    return [
      ...(target.archived ? ["Unarchived"] : []),
      this.#formatThreadPreview(preview, target.threadId),
      ...(desktopRead ? ["电脑正开着这条聊天，可以直接发消息接着聊。"] : []),
      `${String(this.#state.getBridgeSettings().sessionTimeoutMinutes)} 分钟无活动后自动退出。`,
    ].join("\n");
  }

  #formatThreadPreview(preview: ThreadPreview | null, threadId: string): string {
    if (!preview) return `已进入会话：${threadId}`;
    return [
      `已进入会话：${preview.title ?? preview.id}`,
      `状态：${preview.status ?? "未知"}`,
      `模型：${preview.model ? compactModelName(preview.model, " ") : "未知"}`,
      `强度：${preview.reasoningEffort ?? "未知"}`,
      `权限：${preview.approvalsReviewer ?? "未知"}`,
      "",
      `最近提问：${preview.latestUserText ?? "（无）"}`,
      `最近回复：${preview.finalAgentText ?? "（无）"}`,
    ].join("\n");
  }

  async listThreadPages(archived: boolean): Promise<unknown[]> {
    const listThreads = this.#codex?.listThreads;
    if (!listThreads) throw new Error("thread listing is not configured");
    const pages: unknown[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    for (;;) {
      const page = await listThreads.call(this.#codex, {
        archived,
        ...(cursor ? { cursor } : {}),
      });
      pages.push(page);
      if (!page.nextCursor) return pages;
      if (seenCursors.has(page.nextCursor)) {
        throw new Error("thread list cursor cycle");
      }
      seenCursors.add(page.nextCursor);
      cursor = page.nextCursor;
    }
  }
}

export function sameWindowsPath(left: string, right: string): boolean {
  return windowsPathKey(left) === windowsPathKey(right);
}

function windowsPathKey(path: string): string {
  const normalized = win32.normalize(path);
  const root = win32.parse(normalized).root;
  const withoutTrailing =
    normalized === root ? normalized : normalized.replace(/[\\/]+$/u, "");
  return withoutTrailing.toLocaleLowerCase("en-US");
}
