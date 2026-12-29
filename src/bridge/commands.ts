export class ControlCommandRejected extends Error {
  readonly reply: string;

  constructor(reply: string) {
    super(reply);
    this.name = "ControlCommandRejected";
    this.reply = reply;
  }
}

export type AtomicControlIntent =
  | { code: string | null; kind: "approve" }
  | { confirmationCode: string | null; kind: "approveAll" }
  | { code: string | null; kind: "deny" }
  | { confirmationCode: string | null; kind: "denyAll" }
  | { kind: "clearSession" }
  | { kind: "compactSession" }
  | { kind: "enterSession"; index: number }
  | { kind: "exitSession" }
  | { kind: "efforts" }
  | { kind: "help" }
  | { kind: "models" }
  | { kind: "newSession" }
  | { kind: "permissions" }
  | { kind: "projects" }
  | { effort: string; kind: "selectEffort" }
  | { index: number; kind: "selectEffort" }
  | { id: string; kind: "selectModel" }
  | { index: number; kind: "selectModel" }
  | { kind: "selectProject"; index: number }
  | { kind: "sessions"; page: "archived" | "first" | "next" }
  | { kind: "status" }
  | { kind: "stats" }
  | { kind: "stopTurn" };

export type ControlSequenceIntent = {
  intents: readonly AtomicControlIntent[];
  kind: "controlSequence";
};

export type InboundIntent =
  | AtomicControlIntent
  | ControlSequenceIntent
  | { kind: "message"; text: string }
  | { kind: "unknownCommand"; text: string };

export type RoutedControlIntent = AtomicControlIntent | ControlSequenceIntent;

export const COMMAND_HELP = [
  "微信命令",
  "直接发送命令。示例中的 2 可以换成列表上的编号。",
  "",
  "【项目和任务】",
  "长按任务结果选「引用」后回复，直接继续该任务。引用后发 st 只核对目标。",
  "p　查看项目列表",
  "p2　选择第 2 个项目",
  "s　查看任务列表，选了项目就显示该项目的任务",
  "s2　打开列表里的第 2 个任务",
  "s+　查看任务列表的下一页",
  "sarc　查看已归档的任务",
  "",
  "【管理会话】",
  "new　新建一个空白会话",
  "clear　换成空白会话，并归档原会话",
  "compact　把前面的对话压缩成摘要，在原会话继续",
  "stop　停止当前会话里正在运行的微信任务",
  "exit　退出当前项目，返回微信主会话",
  "st　查看当前会话和任务状态",
  "stats　查看最近 24 小时的投递和排队统计",
  "",
  "【模型和权限】",
  "model　查看可用模型，发 model2 选择第 2 个",
  "effort　查看推理强度，发 effort2 选择第 2 档",
  "perm　查看当前会话的权限（只读）",
  "",
  "【审批】",
  "只有一项待审批时，发 y 同意，发 n 拒绝。",
  "有多项时，把审批码接在 y 或 n 后面，例如 yA7C9E2。",
  "发 ya 批量同意，发 na 批量拒绝。先核对清单，再按提示在两分钟内发确认命令，例如 ya#B12345。",
  "",
  "发送 help 或「帮助」可查看这份列表。",
  "也可以直接发「查看项目」「打开第 2 个任务」或「返回主会话」。",
].join("\n");

export function parseInboundText(text: string): InboundIntent {
  const command = text.trim();
  const foldedCommand = command.toLowerCase();

  switch (foldedCommand) {
    case "p":
      return { kind: "projects" };
    case "s":
      return { kind: "sessions", page: "first" };
    case "s+":
      return { kind: "sessions", page: "next" };
    case "sarc":
      return { kind: "sessions", page: "archived" };
    case "new":
      return { kind: "newSession" };
    case "clear":
      return { kind: "clearSession" };
    case "compact":
      return { kind: "compactSession" };
    case "stop":
      return { kind: "stopTurn" };
    case "exit":
      return { kind: "exitSession" };
    case "st":
      return { kind: "status" };
    case "stats":
      return { kind: "stats" };
    case "perm":
      return { kind: "permissions" };
    case "model":
      return { kind: "models" };
    case "effort":
      return { kind: "efforts" };
    case "ya":
      return { confirmationCode: null, kind: "approveAll" };
    case "na":
      return { confirmationCode: null, kind: "denyAll" };
    case "help":
      return { kind: "help" };
  }

  const direct = /^(model|effort):([a-z\d][a-z\d._-]*)$/u.exec(foldedCommand);
  if (direct) {
    return direct[1] === "model"
      ? { id: direct[2] as string, kind: "selectModel" }
      : { effort: direct[2] as string, kind: "selectEffort" };
  }

  const approval = /^(y|n|ok|no)([a-f][a-f\d]{5})?$/u.exec(foldedCommand);
  if (approval) {
    return {
      code: approval[2]?.toUpperCase() ?? null,
      kind:
        approval[1] === "y" || approval[1] === "ok" ? "approve" : "deny",
    };
  }

  const batchApproval = /^(ya|na)#(b[a-f\d]{5})$/u.exec(foldedCommand);
  if (batchApproval) {
    return {
      confirmationCode: batchApproval[2]!.toUpperCase(),
      kind: batchApproval[1] === "ya" ? "approveAll" : "denyAll",
    };
  }

  const indexed = /^(p|s|perm|model|effort)([1-9]\d*)$/u.exec(foldedCommand);
  if (indexed) {
    const index = Number(indexed[2]);
    if (!Number.isSafeInteger(index)) return { kind: "unknownCommand", text };

    switch (indexed[1]) {
      case "p":
        return { index, kind: "selectProject" };
      case "s":
        return { index, kind: "enterSession" };
      case "perm":
        return { kind: "permissions" };
      case "model":
        return { index, kind: "selectModel" };
      case "effort":
        return { index, kind: "selectEffort" };
      default:
        return { kind: "unknownCommand", text };
    }
  }

  const sequence = parseNaturalControlSequence(command);
  if (sequence) return sequence;
  const natural = parseNaturalControl(command);
  if (natural) return natural;
  return isReservedCommandShape(command)
    ? { kind: "unknownCommand", text }
    : { kind: "message", text };
}

export function looksLikeControlRequest(text: string): boolean {
  const normalized = normalizeNaturalControl(text);
  return (
    /(?:项目|任务|会话|上下文|回合|状态|权限|模型|推理强度|推理级别|审批|命令|帮助)/u.test(
      normalized,
    ) &&
    /(?:查看|显示|列出|切换|选择|进入|打开|返回|回到|退出|新建|创建|清空|清除|重置|压缩|停止|中止|终止|批准|同意|拒绝|否决|下一页|归档|帮助)/u.test(
      normalized,
    )
  );
}

export function routedControlIntent(value: unknown): RoutedControlIntent | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  const kind = input.kind;
  const index =
    typeof input.index === "number" &&
    Number.isSafeInteger(input.index) &&
    input.index > 0
      ? input.index
      : null;
  const code =
    typeof input.code === "string" && /^[a-f][a-f\d]{5}$/iu.test(input.code)
      ? input.code.toUpperCase()
      : null;
  const confirmationCode =
    typeof input.confirmationCode === "string" &&
    /^b[a-f\d]{5}$/iu.test(input.confirmationCode)
      ? input.confirmationCode.toUpperCase()
      : null;

  if (kind === "controlSequence") {
    if (
      !Array.isArray(input.intents) ||
      input.intents.length < 2 ||
      input.intents.length > 4
    ) {
      return null;
    }
    const intents: AtomicControlIntent[] = [];
    for (const value of input.intents) {
      const intent = routedControlIntent(value);
      if (!intent || intent.kind === "controlSequence") return null;
      if (intent.kind === "approveAll" || intent.kind === "denyAll") {
        return null;
      }
      intents.push(intent);
    }
    return {
      intents,
      kind: "controlSequence",
    };
  }

  switch (kind) {
    case "approve":
    case "approveAll":
    case "deny":
    case "denyAll":
      if (kind === "approveAll" || kind === "denyAll") {
        if (input.confirmationCode !== undefined && confirmationCode === null) {
          return null;
        }
        return { confirmationCode, kind };
      }
      if (input.code !== undefined && code === null) return null;
      return { code, kind };
    case "clearSession":
    case "compactSession":
    case "efforts":
    case "exitSession":
    case "help":
    case "models":
    case "newSession":
    case "permissions":
    case "projects":
    case "status":
    case "stopTurn":
      return { kind };
    case "enterSession":
    case "selectProject":
      return index === null ? null : { index, kind };
    case "selectModel":
      if (index !== null) return { index, kind };
      return typeof input.id === "string" && /^[a-z\d][a-z\d._-]*$/iu.test(input.id)
        ? { id: input.id.toLowerCase(), kind }
        : null;
    case "selectEffort":
      if (index !== null) return { index, kind };
      return typeof input.effort === "string" &&
        /^(?:low|medium|high|xhigh|max|ultra)$/iu.test(input.effort)
        ? { effort: input.effort.toLowerCase(), kind }
        : null;
    case "sessions":
      return input.page === "archived" ||
        input.page === "first" ||
        input.page === "next"
        ? { kind, page: input.page }
        : null;
    default:
      return null;
  }
}

const NATURAL_INDEX = "([1-9]\\d*|[零一二两三四五六七八九十百千]+)";

function parseNaturalControlSequence(
  command: string,
): ControlSequenceIntent | null {
  const parts = command.split(/\s*(?:，|,)?\s*(?:然后|接着|随后|再)\s*/u);
  if (parts.length < 2 || parts.length > 4) return null;
  const intents: AtomicControlIntent[] = [];
  for (const part of parts) {
    const intent = parseNaturalControl(part);
    if (!intent) return null;
    if (intent.kind === "approveAll" || intent.kind === "denyAll") {
      return null;
    }
    intents.push(intent);
  }
  return {
    intents,
    kind: "controlSequence",
  };
}

function parseNaturalControl(command: string): AtomicControlIntent | null {
  const normalized = normalizeNaturalControl(command);
  if (!normalized) return null;

  if (/^(?:帮助|查看帮助|命令列表|查看命令|有哪些命令)$/u.test(normalized)) {
    return { kind: "help" };
  }
  if (/^(?:查看|显示|列出)?(?:全部)?项目(?:列表|清单)?$|^有哪些项目$/u.test(normalized)) {
    return { kind: "projects" };
  }
  const project = new RegExp(
    `^(?:切换|进入|选择|打开)(?:到|至)?第?${NATURAL_INDEX}个?项目$`,
    "u",
  ).exec(normalized);
  if (project) return indexedNaturalIntent(project[1], "selectProject");

  if (/^(?:下一页|下页)(?:任务|会话)$|^(?:任务|会话)(?:下一页|下页)$/u.test(normalized)) {
    return { kind: "sessions", page: "next" };
  }
  if (/^(?:查看|显示|列出)?(?:已)?归档(?:的)?(?:任务|会话)(?:列表)?$|^(?:任务|会话)归档列表$/u.test(normalized)) {
    return { kind: "sessions", page: "archived" };
  }
  if (/^(?:查看|显示|列出)?(?:最近|当前)?(?:任务|会话)(?:列表|清单)?$|^(?:最近任务|最近会话|有哪些任务|有哪些会话)$/u.test(normalized)) {
    return { kind: "sessions", page: "first" };
  }
  const session = new RegExp(
    `^(?:切换|进入|选择|打开|回到|继续)(?:到|至)?第?${NATURAL_INDEX}个?(?:任务|会话)$`,
    "u",
  ).exec(normalized);
  if (session) return indexedNaturalIntent(session[1], "enterSession");
  const sessionSuffix = new RegExp(
    `^(?:切换|进入|选择|打开|回到|继续)(?:到|至)?(?:会话任务|任务会话|任务|会话)(?:编号)?第?${NATURAL_INDEX}$`,
    "u",
  ).exec(normalized);
  if (sessionSuffix) {
    return indexedNaturalIntent(sessionSuffix[1], "enterSession");
  }

  if (/^(?:新建|创建)(?:一个|新的?)?(?:任务|会话)$|^开一个新(?:任务|会话)$/u.test(normalized)) {
    return { kind: "newSession" };
  }
  if (/^(?:清空|清除|重置)(?:当前)?(?:任务|会话)?上下文$|^新建空白(?:任务|会话)$/u.test(normalized)) {
    return { kind: "clearSession" };
  }
  if (/^(?:压缩|整理)(?:当前)?(?:任务|会话)?上下文$/u.test(normalized)) {
    return { kind: "compactSession" };
  }
  if (/^(?:停止|中止|终止)(?:当前)?(?:微信|codex)(?:任务|回合)$/iu.test(normalized)) {
    return { kind: "stopTurn" };
  }
  if (
    /^(?:返回|回到|退出到)(?:微信)?主(?:任务|会话)(?:主(?:任务|会话))?$|^退出当前(?:任务|会话)$/u.test(
      normalized,
    )
  ) {
    return { kind: "exitSession" };
  }
  if (
    /^(?:查看|显示|看(?:一下)?)(?:当前)?(?:任务|会话|连接)?状态$|^(?:把|将)?(?:当前)?状态(?:查看|显示|看)$|^当前状态$/u.test(
      normalized,
    )
  ) {
    return { kind: "status" };
  }

  if (/^(?:查看|显示|列出)?(?:当前)?权限(?:列表|清单)?$|^有哪些权限$/u.test(normalized)) {
    return { kind: "permissions" };
  }
  const permission = new RegExp(
    `^(?:切换|选择|使用)(?:到|为)?第?${NATURAL_INDEX}个?权限(?:配置)?$`,
    "u",
  ).exec(normalized);
  if (permission) return { kind: "permissions" };

  if (/^(?:查看|显示|列出)?(?:可用)?模型(?:列表|清单)?$|^有哪些模型$/u.test(normalized)) {
    return { kind: "models" };
  }
  const modelIndex = new RegExp(
    `^(?:切换|选择|使用)(?:到|为)?第?${NATURAL_INDEX}个?模型$`,
    "u",
  ).exec(normalized);
  if (modelIndex) return indexedNaturalIntent(modelIndex[1], "selectModel");
  const model = /^(?:把|将)?(?:当前任务)?模型(?:切换|换|改|设)(?:为|成|到)?\s*([a-z\d][a-z\d._-]*)$/iu.exec(normalized);
  if (model) return { id: model[1]!.toLowerCase(), kind: "selectModel" };

  if (/^(?:查看|显示|列出)?(?:可用)?(?:推理强度|推理级别|effort)(?:列表|清单)?$|^有哪些(?:推理强度|推理级别)$/iu.test(normalized)) {
    return { kind: "efforts" };
  }
  const effortIndex = new RegExp(
    `^(?:切换|选择|使用)(?:到|为)?第?${NATURAL_INDEX}个?(?:推理强度|推理级别)$`,
    "u",
  ).exec(normalized);
  if (effortIndex) return indexedNaturalIntent(effortIndex[1], "selectEffort");
  const effort = /^(?:把|将)?(?:当前任务)?(?:推理强度|推理级别|effort)(?:切换|调|改|设)(?:为|成|到)?\s*(low|medium|high|xhigh|max|ultra)$/iu.exec(normalized);
  if (effort) {
    return { effort: effort[1]!.toLowerCase(), kind: "selectEffort" };
  }

  const approval = /^(批准|同意|拒绝|否决)(?:当前)?审批(?:码)?\s*([a-f][a-f\d]{5})?$/iu.exec(normalized);
  if (approval) {
    return {
      code: approval[2]?.toUpperCase() ?? null,
      kind: /^(批准|同意)$/u.test(approval[1]!) ? "approve" : "deny",
    };
  }
  if (
    /^(?:(?:全部|所有)(?:审批)?(?:批准|同意)(?:审批)?|(?:批准|同意)(?:全部|所有)(?:审批)?)$/u.test(
      normalized,
    )
  ) {
    return { confirmationCode: null, kind: "approveAll" };
  }
  if (
    /^(?:(?:全部|所有)(?:审批)?(?:拒绝|否决)(?:审批)?|(?:拒绝|否决)(?:全部|所有)(?:审批)?)$/u.test(
      normalized,
    )
  ) {
    return { confirmationCode: null, kind: "denyAll" };
  }
  return null;
}

function normalizeNaturalControl(command: string): string {
  return command
    .trim()
    .toLowerCase()
    .replace(/^(?:请你?|帮我|麻烦你?)\s*/u, "")
    .replace(/(?:一下吧?|看看|吧)[。！!？?]*$/u, "")
    .replace(/[。！!？?]+$/u, "")
    .replace(/\s+/gu, "")
    .trim();
}

function indexedNaturalIntent(
  value: string | undefined,
  kind:
    | "enterSession"
    | "selectEffort"
    | "selectModel"
    | "selectProject",
): AtomicControlIntent | null {
  const index = naturalNumber(value);
  if (index === null) return null;
  switch (kind) {
    case "enterSession":
      return { index, kind: "enterSession" };
    case "selectEffort":
      return { index, kind: "selectEffort" };
    case "selectModel":
      return { index, kind: "selectModel" };
    case "selectProject":
      return { index, kind: "selectProject" };
  }
}

function naturalNumber(value: string | undefined): number | null {
  if (!value) return null;
  if (/^[1-9]\d*$/u.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  const digits: Record<string, number> = {
    零: 0,
    一: 1,
    二: 2,
    两: 2,
    三: 3,
    四: 4,
    五: 5,
    六: 6,
    七: 7,
    八: 8,
    九: 9,
  };
  const units: Record<string, number> = { 十: 10, 百: 100, 千: 1_000 };
  let total = 0;
  let digit = 0;
  for (const character of value) {
    if (character in digits) {
      digit = digits[character]!;
      continue;
    }
    const unit = units[character];
    if (!unit) return null;
    total += (digit || 1) * unit;
    digit = 0;
  }
  const result = total + digit;
  return result > 0 && Number.isSafeInteger(result) ? result : null;
}

function isReservedCommandShape(command: string): boolean {
  return (
    command.startsWith("/") ||
    /^go(?:$|\s*\d+$)/iu.test(command) ||
    /^perm(?:\s|[+\-.\d])/iu.test(command) ||
    /^model(?::|[+\-.\d])/iu.test(command) ||
    /^model\s+\S*[\d._-]\S*$/iu.test(command) ||
    /^effort(?::|[+\-.\d])/iu.test(command) ||
    /^effort\s+(?:low|medium|high|xhigh|max|ultra)$/iu.test(command) ||
    /^(?:p|s)(?:\s|[+\-.\d])/iu.test(command) ||
    /^(?:ya|na)#/iu.test(command) ||
    /^(?:y|n|ok|no)(?:\s|(?=[a-f\d]*\d)[a-f\d]+$)/iu.test(command)
  );
}
