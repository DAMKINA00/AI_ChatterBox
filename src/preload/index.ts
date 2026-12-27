import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from "electron";
import type { ChatterBoxApi } from "../shared/types";

function on<T extends unknown[]>(channel: string, cb: (...args: T) => void): () => void {
  const h = (_e: IpcRendererEvent, ...args: unknown[]) => cb(...(args as T));
  ipcRenderer.on(channel, h);
  return () => {
    ipcRenderer.removeListener(channel, h);
  };
}

const api: ChatterBoxApi = {
  listProjects: () => ipcRenderer.invoke("projects:list"),
  createProject: (input) => ipcRenderer.invoke("projects:create", input),
  updateProject: (id, patch) => ipcRenderer.invoke("projects:update", id, patch),
  deleteProject: (id) => ipcRenderer.invoke("projects:delete", id),
  pickFolder: () => ipcRenderer.invoke("projects:pickFolder"),

  listChats: () => ipcRenderer.invoke("chats:list"),
  createChat: (projectId, coordinator) => ipcRenderer.invoke("chats:create", projectId, coordinator),
  reorderChat: (id, targetId, placement) => ipcRenderer.invoke("chats:reorder", id, targetId, placement),
  forkChat: (chatId, options) => ipcRenderer.invoke("chats:fork", chatId, options),
  updateChat: (id, patch) => ipcRenderer.invoke("chats:update", id, patch),
  deleteChat: (id) => ipcRenderer.invoke("chats:delete", id),
  markViewed: (id) => ipcRenderer.invoke("chats:viewed", id),
  listConsults: (chatId) => ipcRenderer.invoke("chats:consults", chatId),
  listAgents: (chatId) => ipcRenderer.invoke("chats:agents", chatId),
  loadEvents: (chatId) => ipcRenderer.invoke("chats:events", chatId),
  loadEventsPage: (chatId, before) => ipcRenderer.invoke("chats:eventsPage", chatId, before),
  loadEvent: (chatId, eventId) => ipcRenderer.invoke("chats:event", chatId, eventId),
  pendingApprovals: (chatId, before, offset) => ipcRenderer.invoke("chats:pendingApprovals", chatId, before, offset),
  runStats: (chatId, now) => ipcRenderer.invoke("chats:runStats", chatId, now),
  searchChats: (q) => ipcRenderer.invoke("chats:search", q),
  send: (chatId, text, attachmentIds, delivery, clientMessageId) => ipcRenderer.invoke("chats:send", chatId, text, attachmentIds, delivery, clientMessageId),
  stop: (chatId) => ipcRenderer.invoke("chats:stop", chatId),
  pause: (chatId) => ipcRenderer.invoke("chats:pause", chatId),
  resume: (chatId) => ipcRenderer.invoke("chats:resume", chatId),
  command: (chatId, name, arg) => ipcRenderer.invoke("chats:command", chatId, name, arg),
  setPlanMode: (chatId, on) => ipcRenderer.invoke("chats:setPlanMode", chatId, on),
  dismissInterrupted: (chatId) => ipcRenderer.invoke("chats:dismissInterrupted", chatId),
  answerApproval: (chatId, approvalId, decision) => ipcRenderer.invoke("chats:approve", chatId, approvalId, decision),
  answerAskUser: (chatId, askId, answer) => ipcRenderer.invoke("chats:answerAsk", chatId, askId, answer),

  attachFromPaths: (chatId, paths) => ipcRenderer.invoke("att:paths", chatId, paths),
  attachFromBytes: (chatId, name, mime, bytes) => ipcRenderer.invoke("att:bytes", chatId, name, mime, bytes),
  pickAttachments: (chatId) => ipcRenderer.invoke("att:pick", chatId),
  removeAttachment: (id) => ipcRenderer.invoke("att:remove", id),
  pathForFile: (file) => webUtils.getPathForFile(file),

  cliInfo: (checkAuth, agent) => ipcRenderer.invoke("cli:info", checkAuth, agent),
  models: (agent) => ipcRenderer.invoke("models:list", agent),
  characterModels: () => ipcRenderer.invoke("character-models:get"),
  characterModelOptions: agent => ipcRenderer.invoke("character-models:list", agent),
  saveCharacterModels: choices => ipcRenderer.invoke("character-models:save", choices),
  cliAccounts: {
    list: () => ipcRenderer.invoke("cli-accounts:list"),
    create: (kind, label) => ipcRenderer.invoke("cli-accounts:create", kind, label),
    login: (id) => ipcRenderer.invoke("cli-accounts:login", id),
    logout: (id) => ipcRenderer.invoke("cli-accounts:logout", id),
    refresh: (id) => ipcRenderer.invoke("cli-accounts:refresh", id),
    startupCheck: () => ipcRenderer.invoke("cli-accounts:startup-check"),
    update: (id, patch) => ipcRenderer.invoke("cli-accounts:update", id, patch),
    remove: (id) => ipcRenderer.invoke("cli-accounts:remove", id),
    getPolicy: () => ipcRenderer.invoke("cli-accounts:get-policy"),
    setPolicy: (policies) => ipcRenderer.invoke("cli-accounts:set-policy", policies),
  },
  deepSeek: (action, input) => ipcRenderer.invoke("deepseek", action, input),
  remoteWeb: (action, input) => ipcRenderer.invoke("remote-web", action, input),
  getTheme: () => ipcRenderer.invoke("theme:get"),
  setTheme: (theme) => ipcRenderer.invoke("theme:set", theme),
  usage: (wait?: boolean) => ipcRenderer.invoke("usage:get", wait),
  usageHistory: query => ipcRenderer.invoke("usage:history", query),
  openPath: (p) => ipcRenderer.invoke("shell:openPath", p),
  previewImage: (chatId, href) => ipcRenderer.invoke("artifacts:previewImage", chatId, href),
  linkAction: (chatId, href, action) => ipcRenderer.invoke("shell:link", chatId, href, action),

  onEvent: (cb) => on("chat:event", cb),
  onChatUpdated: (cb) => on("chat:updated", cb),
  onConsultUpdated: (cb) => on("consult:updated", cb),
  onAgentsUpdated: (cb) => on("agents:updated", cb),
  onUsage: (cb) => on("usage", cb),
  onSelectChat: (cb) => on("select-chat", cb),
  onChatDeleted: (cb) => on("chat:deleted", cb),
  onProjectsUpdated: (cb) => on("projects:updated", cb),
};

contextBridge.exposeInMainWorld("chatterbox", api);
