import { app } from "electron";
import { existsSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { BUSY_STATUSES, chatApprovalChange, checkRemoteSend, listRemoteUploads, mergeProjectSettings, remoteError, removeRemoteUpload, saveRemoteUpload } from "./remote-core";
import { REMOTE_UPLOAD_BUDGET, REMOTE_UPLOAD_STORAGE, type RemoteUploadKey } from "../shared/remote-web";
import { ForkError } from "./chat-fork";
import { connect } from "node:net";
import { execFileSync } from "node:child_process";
import { CLI_ACCOUNT_KINDS, type AgentKind, type ApprovalDecision, type ChatForkOptions, type CliAccountId, type CliAccountKind, type CliAccountPolicies, type ProjectSettings, type Theme } from "../shared/types";
import { Store } from "./db";
import { RunStatsCache } from "./run-stats-cache";
import { ChatManager } from "./chats";
import { AttachmentStore } from "./attachments";
import { Orchestrator } from "./orchestrator";
import { resolveLink } from "./file-links";
import { previewImage } from "./artifact-preview";
import { CoreRpc } from "./core-rpc";
import { CharacterChat } from "./character-chat";
import { CharacterMeeting } from "./character-meeting";
import { BoardroomMemory } from "./boardroom-memory";
import { BoardroomHistory } from "./boardroom-history";
import { CHARACTER_PROVIDERS, meetingRequestId, parseCharacterModels, parseMeetingRequest } from "../shared/character-meeting";
import { parseCharacterAsk, type CharacterAnswer } from "../shared/usage-companion";
import { parseUsageHistoryQuery } from "../shared/usage-history";
import { startUsageSampling, UsageHistory } from "./usage-history";

let store: Store;
let runStats: RunStatsCache;
let usageHistory: UsageHistory;
let chats: ChatManager;
let attachments: AttachmentStore;
let orchestrator: Orchestrator;
let characterChat: CharacterChat;
let characterMeeting: CharacterMeeting;
let preparingUpdate = false;
/** Chats being deleted from the remote web; no new work may start on them. */
const remoteDeleting = new Set<number>();
let pendingCalls = 0;

function characterModels() {
  try { return parseCharacterModels(JSON.parse(store.getSetting("characterChatModels") ?? "{}")); }
  catch { return {}; }
}

function withAccountPolicy(settings: ProjectSettings): ProjectSettings {
  if (!settings || settings.accountPolicy === undefined) return settings;
  return { ...settings, accountPolicy: chats.sanitizeAccountPolicy(settings.accountPolicy) };
}

function registerHandlers(rpc: CoreRpc) {
  const channels: string[] = [];
  const ipcMain = { handle(channel: string, handler: (...args: any[]) => unknown) {
    channels.push(channel);
    rpc.handle(channel, async (...args) => {
      if (preparingUpdate && channel !== "window:save" && channel !== "monitor:meeting-cancel") throw new Error("업데이트 적용을 준비하고 있습니다. 새 작업은 재시작 후 보내 주세요.");
      const backgroundRead = ["usage:get", "cli:info", "models:list", "cli-accounts:startup-check"].includes(channel);
      if (!backgroundRead) pendingCalls++;
      try { return await handler(undefined, ...args); }
      finally { if (!backgroundRead) pendingCalls--; }
    });
  } };
  // projects
  ipcMain.handle("projects:list", () => store.listProjects());
  ipcMain.handle("projects:create", (_e, input: { name: string; folder: string; settings: ProjectSettings }) => {
    if (!input.folder || !existsSync(input.folder) || !statSync(input.folder).isDirectory()) throw new Error("작업 폴더가 없습니다.");
    return store.createProject(input.name.trim() || basename(input.folder) || "새 프로젝트", input.folder, withAccountPolicy(input.settings));
  });
  ipcMain.handle("projects:update", async (_e, id: number, patch) => {
    if (patch.folder !== undefined && (!patch.folder || !existsSync(patch.folder) || !statSync(patch.folder).isDirectory()))
      throw new Error("작업 폴더가 없습니다.");
    // A stale form must not write back a removed account or a malformed policy.
    if (patch.settings) patch = { ...patch, settings: withAccountPolicy(patch.settings) };
    const before = store.project(id);
    const p = store.updateProject(id, patch);
    if (patch.settings || patch.folder) {
      for (const c of store.listChats().filter((c) => c.projectId === id)) chats.approvals.invalidate(c.id);
    }
    // A new folder means new working directories for every CLI conversation.
    if (before && patch.folder && patch.folder !== before.folder)
      for (const c of store.listChats().filter((c) => c.projectId === id)) await chats.resetDrivers(c.id);
    return p;
  });
  // Remote-upload files live as long as a record references them: deleting chats drops their records,
  // so their remote uploads (sent or not) are collected right after. Desktop attachment files are kept.
  const remoteUploadsOf = (chatIds: number[]) => chatIds.flatMap((c) => store.attachmentPaths(c)).filter((p) => attachments.isRemoteUpload(p));
  ipcMain.handle("projects:delete", async (_e, id: number) => {
    const ids = store.listChats().filter((c) => c.projectId === id).map((c) => c.id);
    for (const c of ids) await chats.resetDrivers(c);
    const released = remoteUploadsOf(ids);
    store.deleteProject(id);
    attachments.gcRemoteUploads({ released });
  });

  // chats
  ipcMain.handle("chats:list", () => store.listChats());
  ipcMain.handle("chats:create", (_e, projectId: number, coordinator?: boolean) => coordinator === true ? store.projectConversation(projectId) : store.createDraftChat(projectId));
  ipcMain.handle("chats:reorder", (_e, id: number, targetId: number, placement: "before" | "after") => chats.reorderChat(id, targetId, placement));
  ipcMain.handle("chats:update", (_e, id: number, patch) => chats.updateChat(id, patch));
  ipcMain.handle("chats:delete", async (_e, id: number) => {
    await orchestrator.stop(id);
    orchestrator.forget(id);
    runStats.forget(id);
    const released = remoteUploadsOf([id]);
    await chats.deleteChat(id);
    attachments.gcRemoteUploads({ released });
  });
  ipcMain.handle("chats:viewed", (_e, id: number) => {
    if (store.chat(id)?.unread) chats.updateChat(id, { unread: false });
  });
  ipcMain.handle("chats:consults", (_e, id: number) => store.listConsults(id));
  ipcMain.handle("chats:agents", (_e, id: number) => store.listAgents(id));
  ipcMain.handle("chats:events", (_e, id: number) => store.events(id));
  // Windows open chats page by page; one long chat can exceed the 128MB core frame (see shared/event-page.ts).
  ipcMain.handle("chats:eventsPage", (_e, id: number, before?: number) => store.eventsPage(id, before));
  ipcMain.handle("chats:event", (_e, id: number, eventId: number) => store.event(id, eventId));
  ipcMain.handle("chats:eventText", (_e, id: number, eventId: number) => store.eventText(id, eventId));
  ipcMain.handle("chats:pendingApprovals", (_e, id: number, before: number, offset?: number) => store.pendingApprovals(id, before, offset));
  // Aggregated here: the rows, not tens of thousands of events, cross the RPC (now = live clock or none).
  ipcMain.handle("chats:runStats", (_e, id: number, now?: number) => runStats.rows(id, typeof now === "number" ? now : undefined));
  ipcMain.handle("chats:hasAttachment", (_e, id: number, attachmentId: number) => store.chatHasAttachment(id, attachmentId));
  ipcMain.handle("chats:search", (_e, q: string) => (q.trim() ? store.searchChats(q.trim()) : []));
  const notDeleting = (id: number) => { if (remoteDeleting.has(id)) throw new Error("채팅을 삭제하는 중입니다."); };
  ipcMain.handle("chats:send", (_e, id: number, text: string, attachmentIds: number[], delivery?: "now" | "next", clientMessageId?: string) => {
    notDeleting(id); return chats.submit(id, text, attachmentIds, delivery, clientMessageId);
  });
  ipcMain.handle("monitor:character-question", async (_e, value: unknown): Promise<CharacterAnswer> => {
    const ask = parseCharacterAsk(value);
    if (!ask) return { status: "error" };
    return characterChat.ask(ask);
  });
  ipcMain.handle("monitor:meeting-start", (_e, value: unknown) => {
    const request = parseMeetingRequest(value);
    if (!request) throw new Error("회의 요청이 올바르지 않습니다.");
    void characterMeeting.start(request).catch(() => undefined);
  });
  ipcMain.handle("monitor:meeting-interrupt", (_e, value: unknown) => {
    const request = parseMeetingRequest(value);
    return !!request && characterMeeting.interrupt(request);
  });
  ipcMain.handle("monitor:meeting-cancel", (_e, value: unknown) => {
    if (meetingRequestId(value)) characterMeeting.cancel(value);
  });
  ipcMain.handle("monitor:meeting-snapshot", () => characterMeeting.snapshot());
  ipcMain.handle("monitor:meeting-submit", (_e, value: unknown) => {
    const request = parseMeetingRequest(value);
    if (!request) return false;
    try {
      void characterMeeting.start({ requestId: request.requestId, text: request.text }).catch(() => undefined);
      return true;
    } catch { return false; }
  });
  ipcMain.handle("character-models:get", () => characterModels());
  ipcMain.handle("character-models:list", (_e, agent: AgentKind) => (Object.values(CHARACTER_PROVIDERS) as AgentKind[]).includes(agent)
    ? characterChat.modelOptions(agent) : []);
  ipcMain.handle("character-models:save", (_e, value: unknown) => {
    const models = parseCharacterModels(value);
    store.setSetting("characterChatModels", JSON.stringify(models));
    return models;
  });
  ipcMain.handle("chats:fork", (_e, id: number, options: ChatForkOptions) => { notDeleting(id); return chats.forkChat(id, options); });
  ipcMain.handle("chats:stop", (_e, id: number) => orchestrator.emergencyStop(id));
  ipcMain.handle("chats:pause", (_e, id: number) => orchestrator.pause(id));
  ipcMain.handle("chats:resume", (_e, id: number) => { notDeleting(id); return orchestrator.resume(id); });
  ipcMain.handle("chats:command", (_e, id: number, name: string, arg: string) => { notDeleting(id); return orchestrator.command(id, name, arg); });
  ipcMain.handle("chats:setPlanMode", (_e, id: number, on: boolean) => { notDeleting(id); return orchestrator.setPlanMode(id, on === true); });
  ipcMain.handle("chats:dismissInterrupted", (_e, id: number) => orchestrator.dismissInterrupted(id));
  ipcMain.handle("chats:approve", (_e, id: number, approvalId: string, decision: ApprovalDecision) =>
    chats.answerApproval(id, approvalId, decision),
  );
  ipcMain.handle("chats:answerAsk", (_e, id: number, askId: string, answer: string) => orchestrator.answerAsk(id, askId, answer));

  // ---- remote web: check-and-change in one synchronous step (no await between reading and writing),
  // so a desktop change in between cannot be overwritten or bypassed. Errors carry "HTTP<status>:".
  ipcMain.handle("remote:chat-patch", (_e, id: number, patch: Record<string, unknown>, confirm: boolean) => {
    const chat = store.chat(id);
    if (!chat) throw remoteError(404, "채팅이 없습니다.");
    const approvalChange = chatApprovalChange(chat, store.project(chat.projectId)!.settings, patch, confirm === true);
    return { chat: chats.updateChat(id, patch), approvalChange };
  });
  ipcMain.handle("remote:project-patch", (_e, id: number, patch: { name?: string; archived?: boolean; settings?: Record<string, unknown> }, confirm: boolean) => {
    const project = store.project(id);
    if (!project) throw remoteError(404, "프로젝트가 없습니다.");
    const merged = patch.settings ? mergeProjectSettings(project.settings, patch.settings, confirm === true) : undefined;
    const settings = merged?.settings, approvalChange = merged?.approvalChange;
    const updated = store.updateProject(id, { name: patch.name, archived: patch.archived, settings });
    if (settings) for (const c of store.listChats().filter((c) => c.projectId === id)) chats.approvals.invalidate(c.id);
    return { project: updated, approvalChange };
  });
  ipcMain.handle("remote:chat-delete", async (_e, id: number, title: string, expected?: { createdAt: number; projectId: number }) => {
    const validateTarget = () => {
      const chat = store.chat(id);
      if (!chat) throw remoteError(404, "채팅이 없습니다.");
      if (expected && (chat.title !== title || chat.createdAt !== expected.createdAt || chat.projectId !== expected.projectId))
        throw remoteError(412, "삭제할 채팅이 바뀌었습니다. 다시 확인하세요.");
      if (chat.title !== title) throw remoteError(400, "삭제하려면 채팅 제목을 정확히 입력하세요.");
      if (BUSY_STATUSES.includes(chat.status) || chats.isBusy(id)) throw remoteError(409, "작업 중인 채팅은 삭제할 수 없습니다. 먼저 중지하세요.");
    };
    if (remoteDeleting.has(id)) throw remoteError(409, "채팅을 삭제하는 중입니다.");
    validateTarget();
    remoteDeleting.add(id);
    try {
      const released = remoteUploadsOf([id]);
      await chats.deleteChat(id, () => {
        validateTarget(); // A desktop rename or deletion can arrive while drivers are closing.
        orchestrator.forget(id);
      });
      // The chat folder is kept; only the chat's remote-upload files (sent or not) go.
      attachments.gcRemoteUploads({ released });
    } finally { remoteDeleting.delete(id); }
  });
  ipcMain.handle("remote:fork-anchor", (_e, id: number) => store.latestForkAnchor(id));
  ipcMain.handle("remote:chat-fork", (_e, id: number, options: ChatForkOptions) => {
    if (remoteDeleting.has(id)) throw remoteError(409, "채팅을 삭제하는 중입니다.");
    try { return chats.forkChat(id, options, { maxBytes: REMOTE_UPLOAD_BUDGET.totalBytes, minFreeBytes: REMOTE_UPLOAD_STORAGE.minFreeBytes }); }
    catch (error) {
      if (error instanceof ForkError) throw remoteError(error.status, error.message);
      throw error;
    }
  });
  // Remote uploads: remote-pending/<UUID><ext>, sent or not; the only file cleanup is gcRemoteUploads()
  // (no tracking state). Remove and send name an upload by {id, uuid}.
  ipcMain.handle("remote:att-bytes", (_e, chatId: number, name: string, mime: string, bytes: Uint8Array, storageBytes: number) => {
    notDeleting(chatId);
    return saveRemoteUpload(store, attachments, chatId, name, mime, bytes, storageBytes);
  });
  ipcMain.handle("remote:uploads", (_e, chatId?: number) => listRemoteUploads(store, attachments, chatId));
  ipcMain.handle("remote:attachment-remove", (_e, chatId: number, key: RemoteUploadKey) => removeRemoteUpload(store, attachments, chatId, key));
  ipcMain.handle("remote:send", (_e, chatId: number, text: string, keys: RemoteUploadKey[], delivery?: "now" | "next", clientMessageId?: string) => {
    notDeleting(chatId);
    return chats.submit(chatId, text, checkRemoteSend(store, attachments, chatId, keys), delivery, clientMessageId);
  });

  // attachments
  ipcMain.handle("artifacts:previewImage", (_e, chatId: number, href: string) => previewImage(store, attachments, chatId, href));
  ipcMain.handle("att:paths", (_e, chatId: number, paths: string[]) => paths.map((p) => attachments.fromPath(chatId, p)));
  ipcMain.handle("att:bytes", (_e, chatId: number, name: string, mime: string, bytes: Uint8Array) =>
    attachments.fromBytes(chatId, name, mime, bytes),
  );
  ipcMain.handle("att:remove", (_e, id: number) => store.deleteAttachment(id));

  // misc
  ipcMain.handle("cli:info", (_e, checkAuth?: boolean, agent?: AgentKind) => checkAuth ? chats.checkedCliInfo(agent) : chats.cliInfo().filter(info => !agent || info.agent === agent));
  ipcMain.handle("models:list", (_e, agent: AgentKind) => chats.models(agent));
  ipcMain.handle("deepseek", async (_e, action, input = {}) => {
    const service = chats.deepSeek();
    if (action === "save") { service.save(input); chats.resetDeepSeekBalance(); }
    else if (action === "remove") { service.remove(); chats.resetDeepSeekBalance(); }
    else if (action === "check") return service.check();
    else if (action === "balance") await chats.refreshDeepSeekBalance();
    else if (action !== "status") throw new Error("지원하지 않는 DeepSeek 설정 작업입니다.");
    return service.status();
  });
  ipcMain.handle("cli-accounts:list", () => chats.listCliAccounts());
  ipcMain.handle("cli-accounts:create", (_e, kind: CliAccountKind, label?: string) => {
    if (!(CLI_ACCOUNT_KINDS as readonly string[]).includes(kind)) throw new Error("지원하지 않는 CLI 계열입니다.");
    return chats.createCliAccount(kind, label);
  });
  ipcMain.handle("cli-accounts:login", (_e, id: CliAccountId) => { chats.loginCliAccount(id); });
  ipcMain.handle("cli-accounts:logout", (_e, id: CliAccountId) => chats.logoutCliAccount(id));
  ipcMain.handle("cli-accounts:refresh", (_e, id?: CliAccountId) => chats.refreshCliAccount(id ?? undefined));
  ipcMain.handle("cli-accounts:startup-check", () => chats.checkCliAccountsOnStartup());
  ipcMain.handle("cli-accounts:update", (_e, id: CliAccountId, patch: { label?: string; enabled?: boolean }) => chats.updateCliAccount(id, patch ?? {}));
  ipcMain.handle("cli-accounts:remove", (_e, id: CliAccountId) => chats.removeCliAccount(id));
  ipcMain.handle("cli-accounts:get-policy", () => chats.getCliAccountPolicy());
  ipcMain.handle("cli-accounts:set-policy", (_e, policies: CliAccountPolicies) => chats.setCliAccountPolicy(policies));
  ipcMain.handle("theme:get", () => (store.getSetting("theme") as Theme) ?? "dark");
  ipcMain.handle("theme:set", (_e, theme: Theme) => {
    store.setSetting("theme", theme);
  });
  ipcMain.handle("usage:get", async (_e, wait = false) => {
    const refresh = chats.refreshUsage();
    if (wait === true) await refresh;
    return chats.usage();
  });
  for (const channel of ["usage:history", "usage:history-remote"]) ipcMain.handle(channel, (_e, value: unknown) => {
    const query = parseUsageHistoryQuery(value);
    if (!query) throw new Error("조회 기간이나 계정을 확인해 주세요.");
    return usageHistory.read(query, chats.cliAccounts().list(), chats.deepSeek().status().apiKeySet, channel === "usage:history-remote");
  });
  ipcMain.handle("files:resolve-link", (_e, chatId: number, href: string) => {
    const chat = store.chat(chatId);
    const project = chat && store.project(chat.projectId);
    if (!project) throw new Error("대화의 프로젝트를 찾을 수 없습니다.");
    return resolveLink(href, project.folder);
  });
  ipcMain.handle("attachment:info", (_e, id: number) => store.attachment(id));
  ipcMain.handle("window:save", (_e, bounds: unknown) => store.setSetting("window", JSON.stringify(bounds)));
  return channels;
}

export async function runCore(dataDir: string, pipe: string, token: string, test: boolean) {
  const socket = connect(pipe);
  const rpc = new CoreRpc(socket, token, true);
  let stopping = false;
  let stopUsageSampling: (() => void) | undefined;
  let disposing: Promise<void> | undefined;
  const boot = (async () => {
    await rpc.ready;
    const elevated = process.platform === "win32" && execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)"], { windowsHide: true, timeout: 15_000, encoding: "utf8" }).trim() === "True";
    if (process.platform === "win32" && !test && !elevated) throw new Error("코어는 관리자 권한으로 실행해야 합니다.");
    store = new Store(join(dataDir, "chatterbox.db"));
    runStats = new RunStatsCache(store);
    usageHistory = new UsageHistory(store);
    attachments = new AttachmentStore(join(dataDir, "attachments"), store);
    // Remote-upload collection at start and every 10 minutes (unref: never keeps the core alive).
    attachments.gcRemoteUploads();
    setInterval(() => attachments.gcRemoteUploads(), 10 * 60_000).unref();
    chats = new ChatManager(store, {
      agents: (id, list) => rpc.emit("agents:updated", id, list),
      event: event => rpc.emit("chat:event", event),
      chat: chat => rpc.emit("chat:updated", chat),
      consult: consult => rpc.emit("consult:updated", consult),
      usage: usage => rpc.emit("usage", usage),
    }, dataDir, join(import.meta.dirname, "bridge-mcp.js").replace(/app\.asar([\\/])/, "app.asar.unpacked$1"), usageHistory);
    orchestrator = new Orchestrator(chats);
    orchestrator.restoreQuestions();
    characterChat = new CharacterChat(chats, undefined, characterModels);
    characterMeeting = new CharacterMeeting(characterChat, characterModels, event => rpc.emit("monitor:meeting-event", event), undefined, {
      web: (input, signal) => characterChat.meetingWeb(input, signal),
      memory: new BoardroomMemory(store),
      history: new BoardroomHistory(store),
    });
    const channels = registerHandlers(rpc);
    await chats.start();
    if (!test && !stopping) stopUsageSampling = startUsageSampling(() => stopping || preparingUpdate ? Promise.resolve() : chats.refreshUsage());
    orchestrator.startRecovery();
    return { channels, elevated, pid: process.pid, version: app.getVersion(), window: store.getSetting("window"), theme: store.getSetting("theme") ?? "dark", chats: store.listChats() };
  })();
  void boot.catch(() => undefined);
  const dispose = () => disposing ??= (async () => {
    stopping = true;
    stopUsageSampling?.();
    orchestrator?.stopRecovery();
    await boot.catch(() => undefined);
    await Promise.all([characterChat?.dispose(), characterMeeting?.dispose()]);
    await orchestrator?.council.dispose().catch(() => undefined);
    await orchestrator?.judge.dispose().catch(() => undefined);
    await chats?.dispose().catch(() => undefined);
    try { store?.close(); } catch { /* already closed */ }
  })();
  rpc.handle("core:boot", () => boot);
  rpc.handle("core:prepare-update", async () => {
    if (preparingUpdate || chats.isBusyForUpdate()) return false;
    preparingUpdate = true;
    orchestrator.stopRecovery();
    const deadline = Date.now() + 5_000;
    while ((pendingCalls || orchestrator.recovering) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
    if (pendingCalls || orchestrator.recovering || chats.isBusyForUpdate() || characterMeeting.snapshot().requestId) {
      preparingUpdate = false;
      orchestrator.startRecovery();
      return false;
    }
    return true;
  });
  rpc.handle("core:cancel-update", () => {
    preparingUpdate = false;
    orchestrator.startRecovery();
  });
  rpc.handle("core:shutdown", async () => {
    await dispose();
    setTimeout(() => app.exit(0), 50);
    return true;
  });
  rpc.onClose = () => { void dispose().finally(() => app.exit(0)); };
  app.on("before-quit", event => {
    if (stopping) return;
    event.preventDefault();
    void dispose().finally(() => app.exit(0));
  });
  await boot;
}
