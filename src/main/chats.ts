// Owns the live drivers per chat (one per role: orchestrator, Claude worker, GPT worker),
// persists normalized events, tracks chat status, and forwards everything to the renderer.
// The Orchestrator (orchestrator.ts) plugs in through the hooks at the bottom.
import { mkdirSync, statSync } from "node:fs";
import { execFile, spawn } from "node:child_process";
import { homedir } from "node:os";
import { safeStorage } from "electron";
import { join, dirname } from "node:path";
import {
  chatOrchestrator,
  cliAccountKindForAgent,
  cliAccountKindOf,
  defaultCliAccountId,
  isCliAccountId,
  priorityOrder,
  type CliAccountId,
  type CliAccountKind,
  type CliAccountPolicies,
  type CliAccountStatus,
  type ProjectSettings,
  type ResolvedCliAccount,
  type AgentEvent,
  type AgentKind,
  type ApprovalDecision,
  type ApprovalRequest,
  type AttachmentRef,
  type Chat,
  type ChatAgent,
  type ChatForkOptions,
  type CliInfo,
  type Consult,
  type NodeId,
  type Project,
  type Role,
  type TimelineEvent,
  type UsageInfo,
  type ModelOption,
} from "../shared/types";
import type { ChatPatch, Store } from "./db";
import { LocalBridge } from "./local-bridge";
import { ApprovalService, type ApprovalInput, type JudgeAnswer } from "./approvals";
import { findClaude, findCodex, findGrok, findGemini } from "./locate";
import { GrokDriver, listGrokModels, readGrokAuth, readGrokUsage } from "./drivers/grok";
import { readClaudeAuthDetail } from "./cli-auth";
import { CLI_LOGIN_ARGS, CLI_LOGOUT_ARGS, CliAccounts, accountEnv, cliRemaining, priorityFailure, priorityFailureActive, priorityRecovered, prioritySkipReason, resolveAccountPolicy, sanitizePolicies, type PriorityEvidence, type PriorityFailure, type PriorityFailureReason } from "./cli-accounts";
import type { UsageHistory } from "./usage-history";
import { GeminiDriver } from "./drivers/gemini";
import { listGeminiModels, clearGeminiModels } from "./drivers/gemini-protocol";
import { readGeminiUsage } from "./drivers/gemini-usage";
import { AGY_BACKGROUND_ENV } from "./antigravity-profile";
import { ClaudeDriver, claudeUsageText, listClaudeModels } from "./drivers/claude";
import { resolveEffort, workerEffort } from "./effort";
import { parseClaudeUsageText } from "../shared/usage";
import { CodexDriver, CodexServer } from "./drivers/codex";
import { AttachmentStore } from "./attachments";
import { ForkError, buildForkSnapshot, parseForkOptions } from "./chat-fork";
import type { AgentDriver, AgentInput, DriverHost } from "./drivers/types";
import { ChatCompletionDriver, type StudioMessage } from "./drivers/aistudio";
import { DeepSeekService } from "./deepseek";
import { AISTUDIO_MODEL, isAIStudioModel } from "../shared/aistudio";
import { pendingProposal } from "../shared/plan-lifecycle";

export interface Sink {
  agents(chatId: number, agents: ChatAgent[]): void;
  event(e: TimelineEvent): void;
  chat(chat: Chat): void;
  consult(c: Consult): void;
  usage(u: UsageInfo): void;
}

/** Live-only events (not persisted). */
const TRANSIENT = new Set<AgentEvent["type"]>(["text_delta", "tool_progress"]);

interface Live {
  driver: AgentDriver;
  agent: AgentKind;
  model: string;
  effort: string;
  instructions?: string;
  /** CLI account the process runs on (Claude/Codex/Grok only). */
  accountId?: CliAccountId;
  accountToken?: string;
}

export interface RoleConfig {
  agent: AgentKind;
  model: string;
  effort: string;
}

export class ChatManager {
  readonly bridge = new LocalBridge();
  readonly approvals: ApprovalService;
  private live = new Map<number, Partial<Record<Role, Live>>>();
  /** One app-server per Codex account (CODEX_HOME); `gpt-1` is the CLI default. */
  private codexServers = new Map<CliAccountId, { server: CodexServer; token: string; closing?: Promise<void>; closeError?: Error }>();
  private accountChanges = new Set<CliAccountId>();
  private accountJudges = new Map<CliAccountId, number>();
  private monitorHandoffs = new Map<string, { chatId: number; role: Role; accountId: CliAccountId }>();
  releaseAccountJudges?: (id: CliAccountId) => Promise<void>;

  holdMonitorHandoff(chatId: number, role: Role, accountId: CliAccountId): () => void {
    const id = `${chatId}:${role}`;
    const state = { chatId, role, accountId };
    this.monitorHandoffs.set(id, state);
    return () => { if (this.monitorHandoffs.get(id) === state) this.monitorHandoffs.delete(id); };
  }

  holdJudgeAccount(id: CliAccountId): () => void {
    this.assertAccountAvailable(id);
    const account = this.cliAccountOrThrow(id);
    if (!account.enabled) throw new Error("배정에서 제외된 CLI 계정입니다.");
    this.accountJudges.set(id, (this.accountJudges.get(id) ?? 0) + 1);
    return () => { const count = this.accountJudges.get(id) ?? 0; if (count <= 1) this.accountJudges.delete(id); else this.accountJudges.set(id, count - 1); };
  }
  private cliAccountStore?: CliAccounts;
  /** Bumped by logout/removal; readings started under an older epoch are discarded. */
  private accountEpochs = new Map<CliAccountId, number>();
  private loginErrors = new Map<CliAccountId, string>();
  /** Opens a visible console running the CLI sign-in (replaceable in tests). */
  consoleLauncher: (exe: string, args: string[], env: Record<string, string>, cwd: string, onExit?: (code: number | null) => void) => void = (exe, args, env, cwd, onExit) => {
    const options = { cwd, env: { ...process.env, ...env }, detached: true, stdio: "ignore" as const, windowsHide: false };
    const terminalLogin = args[0] === "acp" && args.includes("--login");
    const child = process.platform === "win32" ? spawn(process.env.ComSpec || "cmd.exe", [terminalLogin ? "/c" : "/k", exe, ...args], options) : spawn(exe, args, options);
    child.on("error", () => undefined);
    child.once("close", code => onExit?.(code));
    child.unref();
  };
  /** Keyed by agent and, for CLI agents, the account (`codex:gpt-2`). */
  private modelLists = new Map<string, { expires: number; promise: Promise<ModelOption[]> }>();
  private authChecks = new Map<string, { expires: number; promise: Promise<CliInfo["authStatus"]> }>();
  readonly tmpDir: string;
  private usageState: UsageInfo = {};
  private grokUsageRefresh = new Map<CliAccountId, Promise<void>>();
  private deepseekBalanceRefresh?: { key: string | undefined; promise: Promise<void> };
  private deepseek?: DeepSeekService;
  private attachments: AttachmentStore;
  /** Where a role's events currently go (its own node, or a consult it is serving). */
  private routes = new Map<number, Partial<Record<Role, NodeId>>>();

  constructor(
    readonly store: Store,
    readonly sink: Sink,
    readonly dataDir: string,
    readonly bridgeScript: string,
    private readonly usageHistory?: UsageHistory,
  ) {
    this.attachments = new AttachmentStore(join(dataDir, "attachments"), store);
    this.tmpDir = join(dataDir, "tmp");
    mkdirSync(this.tmpDir, { recursive: true });
    try {
      this.usageState = JSON.parse(store.getSetting("usage") ?? "{}");
    } catch {
      this.usageState = {};
    }
    // API balances must be refreshed with the currently configured credential.
    delete this.usageState.deepseek;

    this.approvals = new ApprovalService({
      emit: (chatId, node, role, event) => this.emit(chatId, node, role, event),
      log: (chatId, role, action, risk, decision, scope, by, reason) =>
        this.store.logApproval(chatId, role, action, risk, decision, scope, by, reason),
      pendingChanged: (chatId, pending) => this.refreshStatus(chatId, pending),
      mode: (chatId) => {
        const chat = this.store.chat(chatId);
        const project = chat && this.store.project(chat.projectId);
        return {
          mode: chat?.approvalModeOverride ?? project?.settings.approvalMode ?? "orchestrator",
          delegateHighRisk: (chat?.approvalModeOverride ?? project?.settings.approvalMode) === "orchestrator-all",
        };
      },
      judge: (chatId, request, input) => this.judge?.(chatId, request, input) ?? Promise.resolve(null),
      guard: (chatId, input) => this.approvalGuard?.(chatId, input) ?? null,
      writeScope: (chatId, role) => {
        const s = this.writeScope?.(chatId, role);
        if (!s) return null;
        const chat = this.store.chat(chatId);
        const project = chat && this.store.project(chat.projectId);
        return project ? { ...s, folder: project.folder } : null;
      },
    });
  }

  start() {
    return this.bridge.start();
  }

  // ---------- CLIs
  cliInfo(): CliInfo[] {
    const claude = findClaude(this.store.getSetting("claudePath"));
    const codex = findCodex(this.store.getSetting("codexPath"));
    const gemini = findGemini(this.store.getSetting("geminiPath"));
    const grok = findGrok(this.store.getSetting("grokPath"));
    return [
      {
        agent: "claude",
        path: claude,
        error: claude ? undefined : "claude.exe를 찾지 못했습니다. PowerShell에서 irm https://claude.ai/install.ps1 | iex 로 설치하고 로그인하세요.",
      },
      { agent: "codex", path: codex, error: codex ? undefined : "codex.exe를 찾지 못했습니다. Codex 앱 또는 Codex CLI를 설치하세요." },
      { agent: "gemini", path: gemini, error: gemini ? undefined : "Antigravity CLI(agy)를 설치하고 로그인하세요." },
      { agent: "grok", path: grok, error: grok ? undefined : "Grok CLI를 찾지 못했습니다. npm install -g @xai-official/grok 설치 후 grok login을 실행하세요." },
      { agent: "deepseek", path: this.deepSeek().status().apiKeySet ? "DeepSeek API" : null, error: this.deepSeek().status().apiKeySet ? undefined : "DeepSeek API 설정에서 API 키를 저장하세요." },
    ];
  }

  async checkedCliInfo(agent?: AgentKind): Promise<CliInfo[]> {
    return Promise.all(this.cliInfo().filter(info => !agent || info.agent === agent).map(async info => {
      if (!info.path) return info;
      if (info.agent === "deepseek") {
        const status = await this.deepSeek().check();
        return { ...info, authStatus: status.state === "ready" ? "authenticated" as const : "unknown" as const, error: status.error };
      }
      const account = cliAccountKindForAgent(info.agent);
      const key = `${info.agent}:${info.path}:${account ? defaultCliAccountId(account) : "-"}`;
      let cached = this.authChecks.get(key);
      if (!cached || cached.expires <= Date.now()) {
        // The CLI's default account answers through the same shared check as the startup login check,
        // so the two never run the CLI twice for one account. Only an answer from this run counts.
        const check = async (): Promise<CliInfo["authStatus"]> => {
          if (!account) return "unknown";
          const id = defaultCliAccountId(account);
          await this.checkAccountAuth(id);
          const status = this.getCliAccount(id);
          return status && !status.authStale ? status.authStatus : "unknown";
        };
        const promise = (async () => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            return await Promise.race([check(), new Promise<"unknown">(resolve => { timer = setTimeout(() => resolve("unknown"), 15000); })]);
          } catch { return "unknown" as const; }
          finally { clearTimeout(timer); }
        })();
        cached = { expires: Date.now() + 30000, promise };
        this.authChecks.set(key, cached);
      }
      return { ...info, authStatus: await cached.promise };
    }));
  }

  claudeExe(): string {
    const exe = findClaude(this.store.getSetting("claudePath"));
    if (!exe) throw new Error(this.cliInfo()[0].error);
    return exe;
  }

  geminiExe(): string {
    const exe = findGemini(this.store.getSetting("geminiPath"));
    if (!exe) throw new Error("Antigravity CLI(agy)를 찾지 못했습니다. 설치 경로를 확인하세요.");
    return exe;
  }

  grokExe(): string {
    const exe = findGrok(this.store.getSetting("grokPath"));
    if (!exe) throw new Error("Grok CLI를 찾지 못했습니다. npm install -g @xai-official/grok 설치 후 로그인하세요.");
    return exe;
  }

  deepSeek() {
    return this.deepseek ??= new DeepSeekService(this.store, {
      encrypt: value => {
        if (!safeStorage.isEncryptionAvailable()) throw new Error("Windows 보안 저장소를 사용할 수 없습니다.");
        return safeStorage.encryptString(value).toString("base64");
      },
      decrypt: value => safeStorage.decryptString(Buffer.from(value, "base64")),
    });
  }

  /** Model list as the given CLI account sees it; no account = the default (`*-1`) account. */
  async models(agent: AgentKind, accountId?: CliAccountId): Promise<ModelOption[]> {
    if (agent === "deepseek") return this.deepSeek().models();
    const kind = cliAccountKindForAgent(agent);
    if (kind && accountId !== undefined && !(isCliAccountId(accountId) && cliAccountKindOf(accountId) === kind)) throw new Error(`${String(accountId)}은(는) ${agent} 계정이 아닙니다.`);
    const account = kind ? accountId ?? defaultCliAccountId(kind) : undefined;
    if (account) this.assertAccountAvailable(account);
    const key = account ? `${agent}:${account}` : agent;
    const cached = this.modelLists.get(key);
    if (cached && cached.expires > Date.now()) return cached.promise;
    const env = account ? this.cliAccounts().env(account) : {};
    const promise = agent === "grok" ? listGrokModels(this.grokExe(), this.tmpDir, env) : agent === "codex" ? this.codex(account).models() : agent === "gemini" ? listGeminiModels(this.geminiExe(), this.tmpDir, env)
      : listClaudeModels(this.claudeExe(), this.tmpDir, env).then((list) => list.map((m) => ({
        id: m.value, label: m.displayName, isDefault: m.value === "opus",
        reasoningEfforts: m.supportsEffort ? m.supportedEffortLevels ?? [] : [],
      })));
    this.modelLists.set(key, { expires: Date.now() + 60_000, promise });
    try { return await promise; }
    catch (error) { if (this.modelLists.get(key)?.promise === promise) this.modelLists.delete(key); throw error; }
  }

  async assignmentEffort(chatId: number, role: Role, requested?: string, assignmentModel?: string): Promise<{ requestedEffort: string; effort: string }> {
    const chat = this.store.chat(chatId)!;
    const cfg = this.roleConfig(chat, this.store.project(chat.projectId)!, role);
    if (assignmentModel) cfg.model = assignmentModel;
    const choice = role === "orch" ? cfg.effort === "auto" ? "" : cfg.effort : workerEffort(cfg.effort, requested);
    if (!choice) return { requestedEffort: requested ?? "", effort: "" };
    // Validate against the account that will actually run the role.
    const models = await this.models(cfg.agent, this.roleAccount(chatId, role)?.accountId);
    const model = cfg.model ? models.find((m) => m.id === cfg.model) : models.find((m) => m.isDefault);
    if (!model) throw new Error("선택한 모델의 추론 수준을 확인하지 못했습니다. 모델을 다시 선택하세요.");
    if (!model.reasoningEfforts?.length) return { requestedEffort: requested ?? choice, effort: "" };
    return { requestedEffort: requested ?? choice, effort: resolveEffort(choice, model) };
  }

  async teamCapabilities(chat: Chat) {
    const project = this.store.project(chat.projectId)!;
    const installed = this.cliInfo();
    const geminiInstalled = !!installed.find(c => c.agent === "gemini")?.path;
    const gptModel = chat.codexModelOverride ?? project.settings.codexModel;
    let imageGeneration: boolean | null = null;
    let codexAuthenticated: boolean | null = null;
    if (installed.find((c) => c.agent === "codex")?.path) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          (async () => {
            const s = this.codex();
            await s.ensure();
            const [caps, config, models, account] = await Promise.all([
              s.request<any>("modelProvider/capabilities/read", {}),
              s.request<any>("config/read", { cwd: project.folder, includeLayers: false }),
              s.request<any>("model/list", { includeHidden: true }),
              s.request<any>("account/read", { refreshToken: false }),
            ]);
            codexAuthenticated = !!account.account || account.requiresOpenaiAuth === false;
            const model = models.data?.find((m: any) => m.id === gptModel || m.model === gptModel);
            imageGeneration = !!caps.imageGeneration && config.config?.features?.image_generation !== false
              && account.account?.planType !== "free" && !!codexAuthenticated && !!model?.inputModalities?.includes("image");
          })(),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("capabilities timeout")), 15000); }),
        ]);
      } catch { /* Unknown is not a confirmed capability. */ }
      finally { if (timer) clearTimeout(timer); }
    }
    const effortLevels: Partial<Record<AgentKind, string[]>> = {};
    const availableModels: Partial<Record<AgentKind, ModelOption[]>> = {};
    await Promise.all(installed.filter((c) => c.path).map(async ({ agent }) => {
      try {
        const models = await this.models(agent);
        availableModels[agent] = models.filter(m => !m.hidden && !m.deprecated);
        const id = agent === "claude" ? chat.claudeModelOverride ?? project.settings.claudeModel : agent === "codex" ? gptModel : agent === "grok" ? chat.grokModelOverride ?? project.settings.grokModel : agent === "deepseek" ? chat.deepseekModelOverride ?? project.settings.deepseekModel : chat.geminiModelOverride ?? project.settings.geminiModel;
        const model = id ? models.find((m) => m.id === id) : models.find((m) => m.isDefault);
        effortLevels[agent] = model?.reasoningEfforts ?? [];
      } catch { /* Unknown levels remain unavailable, never invent support. */ }
    }));
    return {
      availableModels,
      deepseek: { installed: this.deepSeek().status().apiKeySet, model: chat.deepseekModelOverride ?? project.settings.deepseekModel, reasoningEfforts: effortLevels.deepseek, effortSetting: project.settings.deepseekEffort, imageGeneration: false, videoGeneration: false, authentication: this.deepSeek().status(), localTools: true, fileWrites: true, enabled: project.settings.maxDeepseekWorkers > 0 },
      claude: { installed: !!installed.find((c) => c.agent === "claude")?.path, model: chat.claudeModelOverride ?? project.settings.claudeModel, reasoningEfforts: effortLevels.claude, effortSetting: project.settings.claudeEffort, imageGeneration: false, authentication: "실행 시 확인", usage: this.usageState.claude },
      gpt: { installed: !!installed.find((c) => c.agent === "codex")?.path, model: gptModel, reasoningEfforts: effortLevels.codex, effortSetting: project.settings.codexEffort, imageGeneration, authenticated: codexAuthenticated, usage: this.usageState.codex },
      grok: { installed: !!installed.find(c => c.agent === "grok")?.path, model: chat.grokModelOverride ?? project.settings.grokModel, reasoningEfforts: effortLevels.grok, effortSetting: project.settings.grokEffort, imageGeneration: null, authentication: "Grok 로그인과 도구는 실행 시 확인", usage: this.usageState.grok },
      gemini: { installed: geminiInstalled, model: chat.geminiModelOverride ?? project.settings.geminiModel, reasoningEfforts: effortLevels.gemini, effortSetting: project.settings.geminiEffort, usage: this.usageState.gemini, authentication: "CLI 계정 관리에서 Antigravity 로그인·상태 확인", enabled: geminiInstalled && project.settings.maxGeminiWorkers > 0, localTools: true, fileWrites: true, supportedKinds: ["implement", "writing", "opinion", "review"] },
    };
  }

  /** The app-server of one Codex account; the default argument is the CLI's own CODEX_HOME. */
  codex(accountId: CliAccountId = defaultCliAccountId("gpt")): CodexServer {
    this.assertAccountAvailable(accountId);
    const token = this.accountToken(accountId);
    let current = this.codexServers.get(accountId);
    if (current?.closing) throw new Error("이전 Codex 서버 종료 중입니다. 완료 후 다시 시도하세요.");
    if (current?.closeError) throw current.closeError;
    if (current?.server.stopping) throw new Error("Codex 서버 종료가 확인되지 않았습니다. 계정 변경을 다시 시도하세요.");
    if (current && current.token !== token) {
      // Keep the only server reference until exit is confirmed; a synchronous caller must retry.
      void this.closeCodexServer(accountId).catch(() => undefined);
      throw new Error("계정이 변경되어 이전 Codex 서버 종료 중입니다. 완료 후 다시 시도하세요.");
    }
    if (!current) {
      const exe = findCodex(this.store.getSetting("codexPath"));
      if (!exe) throw new Error(this.cliInfo()[1].error);
      const server = new CodexServer(exe, this.cliAccounts().env(accountId));
      server.onUsage = (u, startedAt) => this.mergeUsage(u, accountId, token, startedAt);
      current = { server, token };
      this.codexServers.set(accountId, current);
    }
    return current.server;
  }

  /**
   * `accountId` names the CLI account that reported the reading. The family keys keep the default
   * (`*-1`) account's values so a single-account setup reads exactly as before.
   */
  mergeUsage(u: UsageInfo, accountId?: CliAccountId, token?: string, startedAt = Date.now()) {
    const family = { claude: "claude", codex: "gpt", gemini: "gemini", grok: "grok" } as const;
    if (accountId && !isCliAccountId(accountId)) accountId = undefined;
    // A reading that started before the account was logged out, removed or re-created is dropped.
    if (accountId && token !== undefined && !this.isCurrentAccount(accountId, token)) return;
    const isDefault = !accountId || accountId === defaultCliAccountId(cliAccountKindOf(accountId));
    for (const k of ["claude", "codex", "gemini", "grok"] as const) {
      const next = u[k];
      if (!next) continue;
      const id = accountId && cliAccountKindOf(accountId) === family[k] ? accountId : defaultCliAccountId(family[k]);
      // Claude/Codex live updates can be partial (one window only); Grok is a complete snapshot.
      const partial = k === "claude" || k === "codex";
      const accounts = { ...this.usageState.accounts };
      const cur = partial ? accounts[id] ?? {} : {};
      accounts[id] = partial && !next.error ? { ...cur, ...next, fiveHour: next.fiveHour ?? cur.fiveHour, weekly: next.weekly ?? cur.weekly, error: undefined } : next;
      if (accounts[id]!.error === undefined) delete accounts[id]!.error;
      this.usageState = { ...this.usageState, accounts };
      this.cliAccounts().setUsage(id, next, partial);
      if (!this.disposing && this.usageHistory && !next.error) {
        const account = this.cliAccounts().get(id);
        try { if (account) this.usageHistory.recordCli(account, next, Date.now()); }
        catch { console.warn("Could not persist CLI usage history"); }
      }
      // Live events report the present (startedAt = arrival); explicit reads pass when they began.
      // Only windows this response actually carries can prove recovery; cached ones may only veto it.
      const read = responseRemaining(next);
      if (!next.error && read !== undefined) this.priorityEvidence(id, { startedAt, remaining: Math.min(read, cliRemaining(this.cliAccounts().get(id)) ?? read) });
      if (!isDefault && id === accountId) continue;
      if (partial) {
        const old = this.usageState[k] ?? {};
        this.usageState = { ...this.usageState, [k]: { fiveHour: next.fiveHour ?? old.fiveHour, weekly: next.weekly ?? old.weekly } };
      } else this.usageState = { ...this.usageState, [k]: next };
    }
    if (u.deepseek) this.usageState = { ...this.usageState, deepseek: u.deepseek };
    if (!this.disposing && u.deepseek?.state === "ready") {
      try { this.usageHistory?.recordDeepSeek(u.deepseek, u.deepseek.updatedAt ?? Date.now()); }
      catch { console.warn("Could not persist DeepSeek balance history"); }
    }
    // Remember the last values so the sidebar isn't empty on the next launch.
    if (!this.disposing) this.store.setSetting("usage", JSON.stringify(this.usageState));
    this.sink.usage(this.usageState);
  }
  usage(): UsageInfo {
    return this.usageState;
  }

  /** Claude reports limits only inside a model turn; ask its local /usage command instead (0 tokens). */
  async refreshClaudeUsage(accountId: CliAccountId = defaultCliAccountId("claude")) {
    const exe = findClaude(this.store.getSetting("claudePath"));
    if (!exe) return;
    const token = this.accountToken(accountId);
    const startedAt = Date.now();
    const text = await claudeUsageText(exe, this.tmpDir, this.cliAccounts().env(accountId)).catch(() => null);
    const parsed = text ? parseClaudeUsageText(text) : null;
    if (parsed) this.mergeUsage({ claude: parsed }, accountId, token, startedAt);
  }

  refreshGrokUsage(accountId: CliAccountId = defaultCliAccountId("grok")): Promise<void> {
    const running = this.grokUsageRefresh.get(accountId);
    if (running) return running;
    const exe = findGrok(this.store.getSetting("grokPath"));
    if (!exe) {
      this.mergeUsage({ grok: { error: "Grok CLI를 찾지 못했습니다. 설치 경로를 확인해 주세요." } }, accountId);
      return Promise.resolve();
    }
    const token = this.accountToken(accountId);
    const startedAt = Date.now();
    const promise = readGrokUsage(exe, this.tmpDir, this.cliAccounts().env(accountId))
      .then(usage => { if (!this.disposing) this.mergeUsage({ grok: { ...usage, updatedAt: Date.now() } }, accountId, token, startedAt); })
      .catch(error => { if (!this.disposing) this.mergeUsage({ grok: { error: error instanceof Error ? error.message : "Grok 사용량 조회에 실패했습니다." } }, accountId, token, startedAt); })
      .finally(() => { this.grokUsageRefresh.delete(accountId); });
    this.grokUsageRefresh.set(accountId, promise);
    return promise;
  }

  private geminiUsageRefresh = new Map<CliAccountId, Promise<void>>();
  refreshGeminiUsage(id: CliAccountId = defaultCliAccountId("gemini")): Promise<void> {
    const running = this.geminiUsageRefresh.get(id);
    if (running) return running;
    const token = this.accountToken(id), startedAt = Date.now();
    const promise = Promise.resolve().then(() => readGeminiUsage(this.geminiExe(), this.tmpDir, this.cliAccounts().env(id)))
      .then(usage => {
        if (this.disposing || !this.isCurrentAccount(id, token)) return;
        this.cliAccounts().setAuth(id, { loggedIn: true, checkedAt: Date.now() });
        this.loginErrors.delete(id);
        this.mergeUsage({ gemini: { ...usage, updatedAt: Date.now() } }, id, token, startedAt);
      })
      .catch(error => {
        if (this.disposing) return;
        // Same rule as the explicit status check: only a login error proves the account is signed out.
        if (/로그인/.test(String(error)) && this.isCurrentAccount(id, token)) this.cliAccounts().setAuth(id, { loggedIn: false, checkedAt: Date.now() });
        this.mergeUsage({ gemini: { error: error instanceof Error ? error.message : "Antigravity 사용량 조회에 실패했습니다." } }, id, token, startedAt);
      })
      .finally(() => { if (this.geminiUsageRefresh.get(id) === promise) this.geminiUsageRefresh.delete(id); });
    this.geminiUsageRefresh.set(id, promise);
    return promise;
  }

  resetDeepSeekBalance() {
    this.mergeUsage({ deepseek: { state: this.deepSeek().status().apiKeySet ? "loading" : "unconfigured", balances: [] } });
  }

  refreshDeepSeekBalance(): Promise<void> {
    const key = this.store.getSetting("deepseekApiKey");
    if (this.deepseekBalanceRefresh && this.deepseekBalanceRefresh.key === key) return this.deepseekBalanceRefresh.promise;
    const promise = this.deepSeek().balance().then(balance => {
      if (!this.disposing && this.store.getSetting("deepseekApiKey") === key) this.mergeUsage({ deepseek: balance });
    }).finally(() => { if (this.deepseekBalanceRefresh?.promise === promise) this.deepseekBalanceRefresh = undefined; });
    this.deepseekBalanceRefresh = { key, promise };
    return promise;
  }

  /** Providers refresh independently, even when another CLI is missing. */
  refreshUsage(): Promise<void> {
    if (this.usageRun) return this.usageRun;
    const run = this.refreshUsageOnce();
    this.usageRun = run;
    const clear = () => { if (this.usageRun === run) this.usageRun = undefined; };
    void run.then(clear, clear);
    return run;
  }
  /** The usage read in flight; the startup login check waits for it instead of overlapping it. */
  private usageRun?: Promise<void>;
  private async refreshUsageOnce(): Promise<void> {
    await Promise.allSettled([
      Promise.resolve().then(() => this.codex().readUsage()),
      Promise.resolve().then(() => this.refreshClaudeUsage()),
      Promise.resolve().then(() => this.refreshGrokUsage()),
      Promise.resolve().then(() => this.refreshGeminiUsage()),
      Promise.resolve().then(() => this.refreshDeepSeekBalance()),
      // Added CLI accounts: only enabled ones; each reads its own directory.
      ...this.cliAccounts().list().filter(a => a.configDir && a.enabled).map(a => Promise.resolve().then(() => this.refreshAccountUsage(a.accountId))),
    ]);
  }

  // ---------- CLI accounts
  cliAccounts(): CliAccounts {
    return this.cliAccountStore ??= new CliAccounts(join(this.dataDir, "cli-accounts"), this.store);
  }

  /** Identifies one incarnation of an account plus its login epoch; captured when a reading starts. */
  accountToken(id: CliAccountId): string {
    return `${this.cliAccounts().generation(id) ?? "none"}:${this.accountEpochs.get(id) ?? 0}`;
  }
  private isCurrentAccount(id: CliAccountId, token: string): boolean {
    return !this.accountChanges.has(id) && this.cliAccounts().generation(id) !== undefined && this.accountToken(id) === token;
  }
  private assertAccountAvailable(id: CliAccountId) {
    if (this.accountChanges.has(id)) throw new Error(`CLI 계정 ${id} 변경 중입니다. 완료 후 다시 시도하세요.`);
  }

  private beginAccountChange(id: CliAccountId) {
    this.assertAccountAvailable(id);
    if (this.getCliAccount(id)!.runningWorkers > 0) throw new Error("이 계정으로 실행 중인 작업자가 있습니다. 작업을 마친 뒤 다시 시도하세요.");
    this.accountChanges.add(id);
    this.bumpAccount(id);
  }

  /** Invalidates every reading in flight for the account (login/logout/removal start and end). */
  private bumpAccount(id: CliAccountId) {
    this.loginErrors.delete(id);
    if (cliAccountKindOf(id) === "gemini") clearGeminiModels(this.cliAccounts().get(id)?.configDir ?? null);
    this.accountEpochs.set(id, (this.accountEpochs.get(id) ?? 0) + 1);
    this.grokUsageRefresh.delete(id);
    this.geminiUsageRefresh.delete(id);
    this.clearAccountAuthCheck(id);
    for (const key of [...this.modelLists.keys()]) if (key.endsWith(`:${id}`)) this.modelLists.delete(key);
  }

  private clearAccountAuthCheck(id: CliAccountId) {
    for (const key of this.authChecks.keys()) if (key.endsWith(`:${id}`)) this.authChecks.delete(key);
  }

  /** Project policies keep only well-formed entries naming registered accounts. */
  sanitizeAccountPolicy(value: unknown): CliAccountPolicies {
    const policies = sanitizePolicies(value);
    for (const kind of Object.keys(policies) as CliAccountKind[]) {
      const policy = policies[kind]!;
      if (policy.accountId && !this.cliAccounts().get(policy.accountId)) { delete policies[kind]; continue; }
      // A priority list just loses accounts that no longer exist (the empty fallback still applies).
      if (policy.order) {
        const order = policy.order.filter(id => this.cliAccounts().get(id));
        if (order.length) policies[kind] = { ...policy, order };
        else { const { order: _drop, ...rest } = policy; policies[kind] = rest; }
      }
    }
    return policies;
  }

  /** priority: accounts that recently failed (limit / sign-in / no response) and when they may be tried again. */
  private priorityFailures = new Map<CliAccountId, PriorityFailure>();
  /** priority: account fixed for a role while its assignment runs ("chatId:role"). */
  private accountPins = new Map<string, ResolvedCliAccount>();

  markPriorityFailure(id: CliAccountId, reason: PriorityFailureReason, now = Date.now()) {
    this.priorityFailures.set(id, priorityFailure(reason, this.cliAccounts().get(id), now));
  }

  /** A check that began after the failure and shows recovery removes the record (it never revives). */
  priorityEvidence(id: CliAccountId, evidence: PriorityEvidence) {
    const failure = this.priorityFailures.get(id);
    if (failure && priorityRecovered(failure, evidence)) this.priorityFailures.delete(id);
  }

  /** Current failure record, for display and tests; expired records are dropped. */
  priorityFailureOf(id: CliAccountId, now = Date.now()): PriorityFailure | undefined {
    const failure = this.priorityFailures.get(id);
    if (failure && !priorityFailureActive(failure, now)) { this.priorityFailures.delete(id); return undefined; }
    return failure;
  }

  /** Keeps an assignment on its account until it ends; a recovered first account applies to the next one. */
  pinRoleAccount(chatId: number, role: Role, account: ResolvedCliAccount | undefined) {
    if (account) this.accountPins.set(`${chatId}:${role}`, account);
    else this.accountPins.delete(`${chatId}:${role}`);
  }

  /** priority: the candidates in order, each with why it would be passed over (undefined = usable). */
  priorityCandidates(order: CliAccountId[], now = Date.now()): { accountId: CliAccountId; skip?: string }[] {
    return order.map(accountId => {
      const skip = this.accountChanges.has(accountId) ? "계정 변경 중" : prioritySkipReason(this.cliAccounts().get(accountId), this.priorityFailureOf(accountId, now), now);
      return skip ? { accountId, skip } : { accountId };
    });
  }

  /** The first usable account of a priority order after `tried`; the note lists what was passed over. */
  nextPriorityAccount(base: ResolvedCliAccount, tried: CliAccountId[] = [], now = Date.now()): ResolvedCliAccount | undefined {
    const skipped: string[] = [];
    for (const c of this.priorityCandidates(base.order ?? priorityOrder(base.kind, base), now)) {
      if (tried.includes(c.accountId)) continue;
      if (c.skip) { skipped.push(`${c.accountId} 건너뜀(${c.skip})`); continue; }
      return { ...base, accountId: c.accountId, ...(skipped.length ? { note: skipped.join(", ") } : {}) };
    }
    return undefined;
  }

  /** Why every untried priority account is unusable, for the failure report. */
  priorityUnavailable(order: CliAccountId[], tried: CliAccountId[] = []): string {
    return this.priorityCandidates(order).filter(c => !tried.includes(c.accountId)).map(c => `${c.accountId}(${c.skip ?? "사용 가능"})`).join(", ");
  }

  private cliStatus(account: ReturnType<CliAccounts["list"]>[number]): CliAccountStatus {
    const judges = this.accountJudges.get(account.accountId) ?? 0;
    const runningRoles: NonNullable<CliAccountStatus["runningRoles"]> = [];
    for (const [chatId, slot] of this.live) for (const [role, live] of Object.entries(slot)) {
      if (live?.accountId === account.accountId && live.driver.running) runningRoles.push({ id: `${chatId}:${role}`, master: role === "orch" });
    }
    // Approval and council requests hold the account, but have no worker avatar.
    const runningWorkers = runningRoles.length + judges;
    for (const [id, handoff] of this.monitorHandoffs) {
      if (handoff.accountId === account.accountId && !this.live.get(handoff.chatId)?.[handoff.role]?.driver.running)
        runningRoles.push({ id, master: handoff.role === "orch" });
    }
    const remainingPercent = cliRemaining(account);
    return {
      ...account,
      isDefault: account.accountId === defaultCliAccountId(account.kind),
      authStatus: account.auth ? account.auth.loggedIn ? "authenticated" : "required" : "unknown",
      ...(account.auth && account.auth.checkedAt < this.startedAt ? { authStale: true } : {}),
      ...(this.loginErrors.has(account.accountId) ? { loginError: this.loginErrors.get(account.accountId) } : {}),
      ...(remainingPercent === undefined ? {} : { remainingPercent }),
      runningWorkers,
      ...(runningRoles.length ? { runningRoles } : {}),
    };
  }

  listCliAccounts(kind?: CliAccountKind): CliAccountStatus[] {
    return this.cliAccounts().list(kind).map(a => this.cliStatus(a));
  }

  getCliAccount(id: CliAccountId): CliAccountStatus | undefined {
    const a = isCliAccountId(id) ? this.cliAccounts().get(id) : undefined;
    return a && this.cliStatus(a);
  }

  /** Explicit > project > app-wide > fixed `*-1`. */
  resolveAccountPolicy(kind: CliAccountKind, projectSettings: ProjectSettings | undefined, explicitId?: CliAccountId): ResolvedCliAccount {
    return resolveAccountPolicy(kind, projectSettings?.accountPolicy, this.cliAccounts().policies(), explicitId);
  }

  /** For explicit assignments only: unknown login state passes; a confirmed logout does not. */
  assertCliAccount(id: unknown, kind: CliAccountKind): CliAccountStatus {
    if (!isCliAccountId(id)) throw new Error(`CLI 계정 ID 형식이 올바르지 않습니다: ${String(id)} (예: ${kind}-1)`);
    if (cliAccountKindOf(id) !== kind) throw new Error(`${id}은(는) ${kind} 계열 계정이 아닙니다.`);
    const account = this.getCliAccount(id);
    if (!account) throw new Error(`등록되지 않은 CLI 계정입니다: ${id}. cli_accounts로 등록된 계정을 확인하세요.`);
    this.assertAccountAvailable(id);
    if (!account.enabled) throw new Error(`CLI 계정 ${id}은(는) 배정에서 제외되어 있습니다.`);
    if (account.authStatus === "required") throw new Error(`CLI 계정 ${id}에 로그인되어 있지 않습니다. 사용자에게 CLI 계정 관리에서 로그인한 뒤 상태 새로고침 또는 cli_accounts(refresh=true)를 실행하도록 알리세요.`);
    return account;
  }

  /** The master's explicit choice for a worker; null returns it to the project/global policy. */
  setWorkerAccount(chatId: number, role: Role, accountId: CliAccountId | null) {
    const agent = this.store.agentByKey(chatId, role);
    if (!agent) throw new Error("작업자를 찾지 못했습니다.");
    if (accountId !== null) {
      const kind = cliAccountKindForAgent(this.roleConfig(this.store.chat(chatId)!, this.store.project(this.store.chat(chatId)!.projectId)!, role).agent);
      if (!kind || cliAccountKindOf(accountId) !== kind) throw new Error(`${agent.nickname}에게는 ${accountId} 계정을 지정할 수 없습니다.`);
    }
    this.store.updateAgent(agent.id, { cliAccountId: accountId });
    this.agentsChanged(chatId);
  }

  /**
   * Account the role would run on now; null for agents without CLI accounts. A user's fixed policy
   * (project or app-wide) always wins; a stored master assignment applies only under auto or the
   * default policy.
   */
  roleAccount(chatId: number, role: Role): ResolvedCliAccount | null {
    const chat = this.store.chat(chatId);
    const project = chat && this.store.project(chat.projectId);
    if (!chat || !project) return null;
    const config = this.roleConfig(chat, project, role);
    const kind = cliAccountKindForAgent(config.agent);
    if (!kind) return null;
    const policy = this.resolveAccountPolicy(kind, project.settings);
    if (policy.mode === "fixed" && policy.source !== "default") return policy;
    const stored = role === "orch" ? undefined : this.store.agentByKey(chatId, role)?.cliAccountId;
    if (policy.mode !== "priority") return stored && cliAccountKindOf(stored) === kind ? this.resolveAccountPolicy(kind, project.settings, stored) : policy;
    // priority: an assignment in progress keeps its account; otherwise the master's explicit choice
    // when still usable, else the first usable account of the order (unknown usage is tried).
    const pinned = this.accountPins.get(`${chatId}:${role}`);
    if (pinned && pinned.kind === kind) return pinned;
    const skipped: string[] = [];
    if (stored && cliAccountKindOf(stored) === kind) {
      const explicit = this.resolveAccountPolicy(kind, project.settings, stored);
      const skip = this.priorityCandidates([stored])[0].skip;
      if (!skip) return explicit;
      skipped.push(`지정 계정 ${stored} 사용 불가(${skip})`);
    }
    const next = this.nextPriorityAccount(policy);
    if (!next) return { ...policy, ...(skipped.length ? { note: skipped.join(", ") } : {}), unavailable: this.priorityUnavailable(policy.order ?? []) };
    const note = [...skipped, next.note].filter(Boolean).join(", ");
    return { ...next, ...(note ? { note } : {}) };
  }

  /** Account of the role's live CLI process, if any. */
  runningAccount(chatId: number, role: Role): CliAccountId | undefined {
    return this.live.get(chatId)?.[role]?.accountId;
  }

  private cliExe(kind: CliAccountKind): string {
    if (kind === "claude") return this.claudeExe();
    if (kind === "grok") return this.grokExe();
    if (kind === "gemini") return this.geminiExe();
    const exe = findCodex(this.store.getSetting("codexPath"));
    if (!exe) throw new Error(this.cliInfo()[1].error);
    return exe;
  }

  private withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([promise, new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); })]).finally(() => clearTimeout(timer));
  }

  private async refreshAccountUsage(id: CliAccountId) {
    this.assertAccountAvailable(id);
    const kind = cliAccountKindOf(id);
    if (kind === "claude") await this.refreshClaudeUsage(id);
    else if (kind === "grok") await this.refreshGrokUsage(id);
    else if (kind === "gemini") await this.refreshGeminiUsage(id);
    else await this.codex(id).readUsage();
  }

  private async refreshAccountAuth(id: CliAccountId, token: string) {
    this.assertAccountAvailable(id);
    const startedAt = Date.now();
    const accounts = this.cliAccounts();
    const kind = cliAccountKindOf(id);
    const env = accounts.env(id);
    let auth: { loggedIn: boolean; email?: string } | null = null;
    if (kind === "claude") {
      const detail = await readClaudeAuthDetail(this.claudeExe(), this.tmpDir, env);
      if (detail.status !== "unknown") auth = { loggedIn: detail.status === "authenticated", ...(detail.email ? { email: detail.email } : {}) };
    } else if (kind === "gemini") {
      clearGeminiModels(accounts.get(id)?.configDir ?? null);
      try { await readGeminiUsage(this.geminiExe(), this.tmpDir, env); auth = { loggedIn: true }; }
      catch (error) { if (/로그인/.test(String(error))) auth = { loggedIn: false }; }
    } else if (kind === "grok") {
      const status = await readGrokAuth(this.grokExe(), this.tmpDir, env);
      if (status !== "unknown") auth = { loggedIn: status === "authenticated" };
    } else {
      const server = this.codex(id);
      await server.ensure();
      const account = await server.request<any>("account/read", { refreshToken: false });
      const email = typeof account?.account?.email === "string" ? account.account.email : undefined;
      auth = { loggedIn: !!account?.account || account?.requiresOpenaiAuth === false, ...(email ? { email } : {}) };
    }
    // Logged out, removed or re-created meanwhile: the answer belongs to an earlier incarnation.
    if (!this.isCurrentAccount(id, token)) return null;
    if (auth) accounts.setAuth(id, { ...auth, checkedAt: Date.now() });
    if (auth?.loggedIn) {
      this.loginErrors.delete(id);
      this.priorityEvidence(id, { startedAt, loggedIn: true });
    }
    return auth;
  }

  /** Login state and usage of one account (or all); failures are recorded per account, never thrown. */
  async refreshCliAccount(id?: CliAccountId): Promise<CliAccountStatus[]> {
    const ids = id ? [this.cliAccountOrThrow(id).accountId] : this.cliAccounts().list().map(a => a.accountId);
    await Promise.allSettled(ids.map(async accountId => {
      if (this.accountChanges.has(accountId)) return;
      this.clearAccountAuthCheck(accountId);
      const token = this.accountToken(accountId);
      let auth: { loggedIn: boolean } | null = null;
      try { auth = await this.withTimeout(this.refreshAccountAuth(accountId, token), 20_000, "로그인 상태 확인 시간 초과"); }
      catch { /* unknown stays unknown */ }
      if (!this.isCurrentAccount(accountId, token)) return;
      if (auth && !auth.loggedIn) {
        this.mergeUsage({ [{ claude: "claude", gpt: "codex", gemini: "gemini", grok: "grok" }[cliAccountKindOf(accountId)]]: { error: "로그인이 필요합니다." } } as UsageInfo, accountId, token);
        return;
      }
      try { await this.withTimeout(this.refreshAccountUsage(accountId), 45_000, "사용량 조회 시간 초과"); }
      catch { /* readings already record their own errors */ }
    }));
    if (!this.disposing) this.sink.usage(this.usageState);
    return this.listCliAccounts();
  }

  /**
   * One read-only login check of an account, shared by every caller while it runs (startup check, the
   * CLI status check). The answer is stored on the account with its time; a late answer after the
   * timeout is still stored and announced. Never opens a login console.
   */
  private checkAccountAuth(id: CliAccountId): Promise<void> {
    let work = this.authInFlight.get(id);
    if (!work) {
      // Antigravity confirms login with its usage read; share an in-flight periodic read.
      const started = Promise.resolve().then(() => cliAccountKindOf(id) === "gemini" ? this.refreshGeminiUsage(id) : this.refreshAccountAuth(id, this.accountToken(id)).then(() => undefined));
      // The CLI stays registered until it really ends, so a caller that gave up waiting never
      // starts a second one for the same account, and answers cannot arrive out of order.
      work = started.catch(() => undefined).finally(() => {
        if (this.authInFlight.get(id) === work) this.authInFlight.delete(id);
        if (!this.disposing) this.sink.usage(this.usageState);
      });
      this.authInFlight.set(id, work);
    }
    // Each caller waits at most the timeout; the shared run continues and still records its answer.
    return this.withTimeout(work, cliAccountKindOf(id) === "gemini" ? this.geminiAuthTimeoutMs : this.authTimeoutMs, "로그인 상태 확인 시간 초과").catch(() => undefined);
  }
  private authInFlight = new Map<CliAccountId, Promise<void>>();
  authTimeoutMs = 20_000;
  geminiAuthTimeoutMs = 45_000;

  /** Checks the given accounts, at most `concurrency` at a time; returns those left for later (busy or being changed). */
  private async checkAccountsLimited(ids: CliAccountId[], concurrency: number): Promise<CliAccountId[]> {
    const later: CliAccountId[] = [];
    let next = 0;
    const worker = async () => {
      while (next < ids.length && !this.disposing) {
        const id = ids[next++];
        const account = this.getCliAccount(id);
        if (!account || !account.enabled) continue;
        if (this.accountChanges.has(id) || account.runningWorkers > 0) { later.push(id); continue; }
        if (!account.authStale && account.auth) continue; // already confirmed during this run
        await this.checkAccountAuth(id);
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, ids.length)) }, worker));
    return later;
  }

  /**
   * Read-only login check of every enabled CLI account, once per app run (later calls share the first
   * run). Starts after the usage read in flight, so the two never overlap; at most `concurrency` CLIs at
   * a time. Accounts busy with workers or being changed are checked once they are free (retried every
   * `startupRetryMs`, up to `startupRetryLimit` times). Never opens a login console.
   */
  checkCliAccountsOnStartup(concurrency = 2): Promise<CliAccountStatus[]> {
    this.startupAuthCheck ??= (async () => {
      // Wait for the usage read in flight, but not forever: a hung read must not hold back the others.
      if (this.usageRun) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([this.usageRun.catch(() => undefined), new Promise<void>(resolve => { timer = setTimeout(resolve, this.usageWaitMs); })]);
        clearTimeout(timer);
      }
      const ids = this.cliAccounts().list().filter(a => a.enabled).map(a => a.accountId);
      const later = await this.checkAccountsLimited(ids, concurrency);
      if (!this.disposing) this.sink.usage(this.usageState);
      this.retryStartupCheck(later, concurrency, this.startupRetryLimit);
    })();
    return this.startupAuthCheck.then(() => this.listCliAccounts());
  }
  private retryStartupCheck(ids: CliAccountId[], concurrency: number, attempts: number) {
    if (!ids.length || attempts <= 0 || this.disposing) return;
    this.startupRetryTimer = setTimeout(() => {
      this.startupRetryTimer = undefined;
      void this.checkAccountsLimited(ids, concurrency).then(left => this.retryStartupCheck(left, concurrency, attempts - 1));
    }, this.startupRetryMs);
    this.startupRetryTimer.unref?.();
  }
  startupRetryMs = 30_000;
  usageWaitMs = 60_000;
  startupRetryLimit = 60;
  private startupRetryTimer?: ReturnType<typeof setTimeout>;
  private startupAuthCheck?: Promise<void>;
  /** Login states recorded before this time came from an earlier run and are shown as such. */
  private readonly startedAt = Date.now();

  private cliAccountOrThrow(id: unknown) {
    const account = isCliAccountId(id) ? this.cliAccounts().get(id) : undefined;
    if (!account) throw new Error(`등록되지 않은 CLI 계정입니다: ${String(id)}`);
    return account;
  }

  createCliAccount(kind: CliAccountKind, label?: string): CliAccountStatus[] {
    const created = this.cliAccounts().create(kind, label);
    // A fresh incarnation: nothing cached for an earlier account with this ID survives.
    this.bumpAccount(created.accountId);
    const accounts = { ...this.usageState.accounts };
    delete accounts[created.accountId];
    this.usageState = { ...this.usageState, accounts };
    return this.listCliAccounts();
  }

  updateCliAccount(id: CliAccountId, patch: { label?: string; enabled?: boolean }): CliAccountStatus[] {
    this.cliAccountOrThrow(id);
    if (patch.enabled === false && this.getCliAccount(id)!.runningWorkers > 0) throw new Error("작업 중인 계정은 배정에서 제외할 수 없습니다. 작업을 마친 뒤 변경하세요.");
    this.cliAccounts().update(id, { label: patch?.label, enabled: patch?.enabled });
    return this.listCliAccounts();
  }

  /** New console with the account's CLAUDE_CONFIG_DIR / CODEX_HOME / GROK_HOME; returns immediately. */
  loginCliAccount(id: CliAccountId) {
    const account = this.cliAccountOrThrow(id);
    this.beginAccountChange(id);
    let loginToken = "";
    try {
      this.consoleLauncher(this.cliExe(account.kind), CLI_LOGIN_ARGS[account.kind], accountEnv(account), account.configDir ?? homedir(), account.kind !== "gemini" ? undefined : code => {
        if (this.disposing || !this.isCurrentAccount(id, loginToken)) return;
        if (code !== 0) {
          this.loginErrors.set(id, `Antigravity 로그인 콘솔이 종료되었습니다(종료 코드 ${code ?? "미확인"}). 인증을 완료하지 못했습니다. 다시 로그인하세요.`);
          this.sink.usage(this.usageState);
          return;
        }
        void this.refreshCliAccount(id).then(() => {
          if (!this.isCurrentAccount(id, loginToken)) return;
          if (this.getCliAccount(id)?.authStatus !== "authenticated") this.loginErrors.set(id,
            "로그인 콘솔이 종료됐지만 이 계정의 로그인을 확인하지 못했습니다. 다시 로그인하거나 상태를 새로고침하세요.");
          this.sink.usage(this.usageState);
        }).catch(() => undefined);
      });
      this.cliAccounts().setAuth(id, undefined, account.createdAt);
    } finally {
      this.bumpAccount(id);
      this.accountChanges.delete(id);
      loginToken = this.accountToken(id);
    }
  }

  private closeCodexServer(id: CliAccountId): Promise<void> {
    const entry = this.codexServers.get(id);
    if (!entry) return Promise.resolve();
    if (entry.closing) return entry.closing;
    entry.closing = Promise.resolve().then(() => entry.server.dispose()).then(() => {
      if (this.codexServers.get(id) === entry) this.codexServers.delete(id);
    }).catch((error: unknown) => {
      entry.closeError = new Error(`Codex 서버 종료를 확인하지 못했습니다. 계정 변경을 중단했습니다: ${error instanceof Error ? error.message : String(error)}`);
      throw entry.closeError;
    }).finally(() => { entry.closing = undefined; });
    return entry.closing;
  }

  private async releaseAccountProcesses(id: CliAccountId) {
    await this.releaseAccountJudges?.(id);
    await this.codexServers.get(id)?.closing;
    for (const [chatId, slot] of this.live) for (const [role, l] of Object.entries(slot)) if (l?.accountId === id) await this.disposeRole(chatId, role as Role, true);
    await this.closeCodexServer(id);
  }

  async logoutCliAccount(id: CliAccountId): Promise<CliAccountStatus[]> {
    const account = this.cliAccountOrThrow(id);
    this.beginAccountChange(id);
    try {
      await this.releaseAccountProcesses(id);
      if (account.kind === "gemini" && account.configDir) this.cliAccounts().clearAntigravityCredentials(id);
      else {
        const exe = this.cliExe(account.kind);
        await new Promise<void>((resolve, reject) => execFile(exe, CLI_LOGOUT_ARGS[account.kind], { cwd: account.configDir ?? this.tmpDir, windowsHide: true, timeout: 30_000, env: { ...process.env, ...accountEnv(account), ...(account.kind === "gemini" ? AGY_BACKGROUND_ENV : {}) } },
        (error, _stdout, stderr) => error ? reject(new Error(`로그아웃에 실패했습니다: ${String(stderr || error.message).trim().slice(0, 300)}`)) : resolve()));
      }
      this.cliAccounts().setAuth(id, { loggedIn: false, checkedAt: Date.now() }, account.createdAt);
      return this.listCliAccounts();
    } finally {
      this.bumpAccount(id);
      this.accountChanges.delete(id);
    }
  }

  /** Added accounts only; the app deletes just the directory it created. */
  async removeCliAccount(id: CliAccountId): Promise<CliAccountStatus[]> {
    const account = this.cliAccountOrThrow(id);
    if (!account.configDir) throw new Error("기본 계정은 삭제할 수 없습니다.");
    this.beginAccountChange(id);
    try {
      await this.releaseAccountProcesses(id);
      this.cliAccounts().remove(id);
      this.store.clearCliAccount(id);
      // A policy naming the account is dropped; a priority order only loses that entry.
      const without = (policies: CliAccountPolicies): CliAccountPolicies | undefined => {
        let changed = false;
        const next = { ...policies };
        for (const kind of Object.keys(next) as CliAccountKind[]) {
          const policy = next[kind]!;
          if (policy.accountId === id) { delete next[kind]; changed = true; }
          else if (policy.order?.includes(id)) {
            const order = policy.order.filter(x => x !== id);
            const { order: _drop, ...rest } = policy;
            next[kind] = order.length ? { ...rest, order } : rest;
            changed = true;
          }
        }
        return changed ? next : undefined;
      };
      this.cliAccounts().setPolicies(without(this.cliAccounts().policies()) ?? this.cliAccounts().policies());
      for (const project of this.store.listProjects()) {
        const next = without(project.settings.accountPolicy ?? {});
        if (next) this.store.updateProject(project.id, { settings: { ...project.settings, accountPolicy: next } });
      }
      this.priorityFailures.delete(id);
      const accounts = { ...this.usageState.accounts };
      delete accounts[id];
      this.usageState = { ...this.usageState, accounts };
      this.store.setSetting("usage", JSON.stringify(this.usageState));
      this.sink.usage(this.usageState);
      for (const chat of this.store.listChats()) this.agentsChanged(chat.id);
      return this.listCliAccounts();
    } finally {
      this.bumpAccount(id);
      this.accountChanges.delete(id);
    }
  }

  getCliAccountPolicy(): CliAccountPolicies {
    return this.cliAccounts().policies();
  }

  setCliAccountPolicy(policies: CliAccountPolicies): CliAccountPolicies {
    return this.cliAccounts().setPolicies(policies);
  }

  /** Owner of the role's stored session: account and its generation ("id@generation" for masters). */
  private sessionAccountOf(chat: Chat, role: Role, agent: AgentKind): { accountId: CliAccountId; generation?: number } | undefined {
    if (role === "orch") {
      const [id, generation] = (this.store.getSetting(`orchSessionAccount:${chat.id}:${agent}`) ?? "").split("@");
      if (!isCliAccountId(id)) return undefined;
      return generation !== undefined && generation !== "" && Number.isFinite(Number(generation)) ? { accountId: id, generation: Number(generation) } : { accountId: id };
    }
    const agentRow = this.store.agentByKey(chat.id, role);
    if (!agentRow?.sessionAccountId) return undefined;
    return { accountId: agentRow.sessionAccountId, ...(agentRow.sessionAccountGeneration !== undefined ? { generation: agentRow.sessionAccountGeneration } : {}) };
  }

  /** The stored session unless it belongs to another account; then sessionAccount says whose it was. */
  private sessionForAccount(chat: Chat, role: Role, agent: AgentKind, accountId: CliAccountId | undefined, account: { createdAt: number } | undefined): { nativeId: string | null; sessionAccount?: CliAccountId; staleGeneration?: boolean } {
    let nativeId = this.nativeIdOf(chat, role, agent);
    // Old AI Studio ids are not native agy conversations. Keep the chat history and start with a handoff.
    if (agent === "gemini" && accountId) nativeId = nativeId?.startsWith("agy:") ? nativeId.slice(4) : null;
    if (!accountId || !nativeId) return { nativeId };
    const owner = this.sessionAccountOf(chat, role, agent);
    const sessionAccount = owner?.accountId ?? defaultCliAccountId(cliAccountKindOf(accountId));
    const staleGeneration = owner?.generation !== undefined && owner.generation !== account?.createdAt;
    return sessionAccount === accountId && !staleGeneration ? { nativeId } : { nativeId: null, sessionAccount, staleGeneration };
  }

  private completionContextKey(chatId: number, role: Role, agent: AgentKind, model: string) {
    return `${agent === "deepseek" ? "deepseek" : "aistudio"}-context:${chatId}:${role}:${model}`;
  }

  /** True when the role's next turn opens a conversation with none of this chat's earlier turns. */
  startsFreshSession(chatId: number, role: Role): boolean {
    const chat = this.store.chat(chatId)!;
    const cfg = this.roleConfig(chat, this.store.project(chat.projectId)!, role);
    if (cfg.agent === "deepseek") {
      try {
        const saved = JSON.parse(this.store.getSetting(this.completionContextKey(chatId, role, cfg.agent, cfg.model)) ?? "[]");
        return !Array.isArray(saved) || !saved.length;
      } catch { return true; }
    }
    const accountId = this.roleAccount(chatId, role)?.accountId;
    return this.sessionForAccount(chat, role, cfg.agent, accountId, accountId ? this.cliAccounts().get(accountId) : undefined).nativeId === null;
  }

  /** Context for a new session on another account: recent requests and answers, no CLI transcript copy. */
  private handoffText(chatId: number, role: Role, from: string, to: CliAccountId): string {
    const clip = (text: string, n: number) => text.length > n ? `${text.slice(0, n)}…` : text;
    let turns: string[];
    if (role === "orch") {
      const events = this.store.events(chatId).filter(e => e.node === "orch" && (e.event.type === "user" || (e.role === "orch" && e.event.type === "text")));
      turns = events.slice(-8).map(e => e.event.type === "user" ? `사용자: ${clip(e.event.text, 1200)}` : `마스터: ${clip((e.event as { text: string }).text, 1200)}`);
    } else {
      turns = this.store.listConsults(chatId).filter(c => c.toRole === role && c.status === "done").slice(-4)
        .map((c, i) => `${i + 1}. 요청: ${clip(c.request, 1500)}\n   응답 요약: ${clip(c.responseSummary ?? "(요약 없음)", 1500)}`);
    }
    return [`[AI_ChatterBox 계정 전환 인계 — CLI 계정 ${from} → ${to}]`,
      "이전 대화를 현재 실행 환경에서 직접 이어 열 수 없어 새 세션으로 시작합니다. 아래는 지난 요청·응답 요약입니다. 필요한 사실은 파일과 결과로 다시 확인하세요.",
      turns.length ? turns.join("\n") : "(인계할 완료 기록이 없습니다.)", "[인계 끝]"].join("\n");
  }

  /** Set by the orchestrator: what a worker may write right now (its implement scope). */
  writeScope?: (chatId: number, role: Role) => { globs: string[] | null; why: string } | null;
  approvalGuard?: (chatId: number, input: import("./approvals").ApprovalInput) => string | null;
  /** Set by the orchestrator: the chat's approval judge. */
  judge?: (chatId: number, request: ApprovalRequest, input: ApprovalInput) => Promise<JudgeAnswer | null>;
  /** Quitting: processes are being torn down; don't record their exits as errors. */
  private disposing = false;
  get quitting() { return this.disposing; }

  // ---------- events and status
  emit(chatId: number, node: NodeId, role: Role | null, event: AgentEvent): void {
    if (this.disposing || !this.store.chat(chatId)) return; // quitting, or deleted meanwhile
    // The master's native plan tools report without a plan: attach them to the current one as they arrive.
    if (event.type === "plan_update" && role === "orch" && node === "orch" && event.planId === undefined && this.attributePlan) event = this.attributePlan(chatId, event);
    const e: TimelineEvent = TRANSIENT.has(event.type)
      ? { id: 0, chatId, node, role, at: Date.now(), event }
      : this.store.addEvent(chatId, node, role, event);
    this.sink.event(e);
    // Streaming can be frequent; persist activity at most every 15s until a full event arrives.
    if (event.type !== "agent_usage" && event.type !== "expression"
      && (!TRANSIENT.has(event.type) || e.at - (this.store.chat(chatId)?.lastActiveAt ?? 0) >= 15_000))
      this.updateChat(chatId, { touch: true });
  }

  updateChat(chatId: number, patch: ChatPatch): Chat {
    // While quitting, keep the stored status ("working" → "interrupted" on next launch).
    if (this.disposing) return this.store.chat(chatId)!;
    const chat = this.store.updateChat(chatId, patch);
    if (patch.approvalModeOverride !== undefined || patch.orchestratorModelOverride !== undefined || patch.orchestratorEffortOverride !== undefined)
      this.approvals.invalidate(chatId);
    this.sink.chat(chat);
    if (patch.status && this.pendingReports.has(chatId) && !this.isBusy(chatId)) {
      const report = this.pendingReports.get(chatId)!;
      this.pendingReports.delete(chatId);
      if (["done", "error", "idle"].includes(patch.status)) report();
    }
    return chat;
  }

  reorderChat(id: number, targetId: number, placement: "before" | "after"): Chat[] {
    const ordered = this.store.reorderChat(id, targetId, placement);
    for (const chat of ordered) this.sink.chat(chat);
    return ordered;
  }

  private refreshStatus(chatId: number, pending = this.approvals.pendingCount(chatId)) {
    const chat = this.store.chat(chatId);
    if (!chat) return;
    if (chat.status === "pausing" || chat.status === "paused") return;
    if (pending > 0 || this.awaitingUser?.(chatId)) this.updateChat(chatId, { status: "approval" });
    else if (chat.status === "approval") this.updateChat(chatId, { status: this.isBusy(chatId) ? "working" : "idle" });
  }

  isBusy(chatId: number): boolean {
    return Object.values(this.live.get(chatId) ?? {}).some((l) => l?.driver.running);
  }

  isBusyForUpdate(): boolean {
    return this.followups.size > 0 || this.store.listChats().some(chat => ["working", "approval", "pausing"].includes(chat.status) || this.isBusy(chat.id));
  }

  // ---------- roles and drivers
  /** Agent + model a role uses right now (orchestrator follows the project; workers may be overridden per chat). */
  roleConfig(chat: Chat, project: Project, role: Role): RoleConfig {
    if (role === "orch") return { ...chatOrchestrator(chat, project), effort: chat.orchestratorEffortOverride ?? project.settings.orchestratorEffort };
    const worker = this.store.agentByKey(chat.id, role);
    if (worker?.kind === "gpt") return { agent: "codex", model: chat.codexModelOverride ?? project.settings.codexModel, effort: project.settings.codexEffort };
    if (worker?.kind === "grok") return { agent: "grok", model: chat.grokModelOverride ?? project.settings.grokModel, effort: project.settings.grokEffort };
    if (worker?.kind === "deepseek") return { agent: "deepseek", model: chat.deepseekModelOverride ?? project.settings.deepseekModel, effort: project.settings.deepseekEffort };
    if (worker?.kind === "gemini") return { agent: "gemini", model: chat.geminiModelOverride ?? project.settings.geminiModel, effort: project.settings.geminiEffort };
    return { agent: "claude", model: chat.claudeModelOverride ?? project.settings.claudeModel, effort: project.settings.claudeEffort };
  }

  private nativeIdOf(chat: Chat, role: Role, agent: AgentKind): string | null {
    if (role === "orch") return agent === "claude" ? chat.orchClaudeSessionId : agent === "codex" ? chat.orchCodexThreadId : this.store.getSetting(`orchSession:${chat.id}:${agent}`) ?? null;
    return this.store.agentByKey(chat.id, role)?.sessionId ?? null;
  }

  private saveNativeId(chatId: number, role: Role, agent: AgentKind, id: string, accountId?: CliAccountId, generation?: number) {
    if (agent === "gemini" && accountId) id = `agy:${id}`;
    if (role === "orch") {
      if (agent === "gemini" || agent === "grok" || agent === "deepseek") this.store.setSetting(`orchSession:${chatId}:${agent}`, id);
      else this.updateChat(chatId, agent === "claude" ? { orchClaudeSessionId: id } : { orchCodexThreadId: id });
      if (accountId) this.store.setSetting(`orchSessionAccount:${chatId}:${agent}`, generation === undefined ? accountId : `${accountId}@${generation}`);
      return;
    }
    const w = this.store.agentByKey(chatId, role);
    if (w) {
      this.store.updateAgent(w.id, { sessionId: id, ...(accountId ? { sessionAccountId: accountId, ...(generation !== undefined ? { sessionAccountGeneration: generation } : {}) } : {}) });
      this.agentsChanged(chatId);
    }
  }

  agentsChanged(chatId: number) {
    this.sink.agents(chatId, this.store.listAgents(chatId));
  }

  route(chatId: number, role: Role): NodeId {
    return this.routes.get(chatId)?.[role] ?? role;
  }
  setRoute(chatId: number, role: Role, node: NodeId | undefined) {
    const r = this.routes.get(chatId) ?? {};
    if (node) r[role] = node;
    else delete r[role];
    this.routes.set(chatId, r);
  }

  generatedImage(chatId: number, image: { id: string; path?: string; base64?: string }) {
    return this.attachments.generatedImage(chatId, image);
  }

  /** Hooks for the orchestrator. */
  onDriverEvent?: (chatId: number, role: Role, event: AgentEvent) => void;
  /** Stamps a new unattributed master plan_update with the plan it belongs to (before it is stored). */
  attributePlan?: (chatId: number, event: Extract<AgentEvent, { type: "plan_update" }>) => Extract<AgentEvent, { type: "plan_update" }>;
  beforeMasterEnd?: (chatId: number, event: Extract<AgentEvent, { type: "turn_end" }>) => Extract<AgentEvent, { type: "turn_end" }> | null;
  instructionsFor?: (chat: Chat, project: Project, role: Role, agent: AgentKind) => string | undefined;
  /** Extra MCP servers for a role: Claude --mcp-config entries and the same entries as Codex config. */
  toolsFor?: (chat: Chat, role: Role, agent: AgentKind) => Record<string, any> | undefined;
  /** A role's tool call was refused or cancelled at approval (releases its command lock). */
  approvalDenied?: (chatId: number, role: Role, toolId?: string) => void;
  /** Native names of the bridge tools a role's Claude session must see (deny-rule warning). */
  bridgeToolNames?: (chatId: number, role: Role) => string[];

  /**
   * Driver for a role, created on demand. If the role's CLI or model changed since the driver was
   * made (project/chat settings), the old one is replaced; the CLI session is resumed, so context stays.
   */
  async driver(chatId: number, role: Role, assignmentEffort?: string, assignmentModel?: string): Promise<AgentDriver> {
    const chat = this.store.chat(chatId)!;
    const project = this.store.project(chat.projectId)!;
    const cfg = this.roleConfig(chat, project, role);
    if (assignmentModel) cfg.model = assignmentModel;
    const effort = assignmentEffort ?? (await this.assignmentEffort(chatId, role)).effort;
    const instructions = this.instructionsFor?.(chat, project, role, cfg.agent);
    const resolved = this.roleAccount(chatId, role);
    const accountId = resolved?.accountId;
    const account = accountId ? this.cliAccounts().get(accountId) : undefined;
    if (accountId && !account) throw new Error(`CLI 계정 ${accountId}이(가) 등록되어 있지 않습니다. 계정 정책 또는 지정 계정을 확인하세요.`);
    if (accountId) this.assertAccountAvailable(accountId);
    const usageToken = accountId ? this.accountToken(accountId) : undefined;
    if (account && !account.enabled) throw new Error(`CLI 계정 ${accountId}은(는) 배정에서 제외되어 있어 실행하지 않았습니다. CLI 계정 관리에서 배정을 다시 허용하거나 계정 정책을 바꾸세요.`);
    const slot = this.live.get(chatId) ?? {};
    this.live.set(chatId, slot);
    const cur = slot[role];
    if (cur && !cur.driver.running) {
      if (cur.agent !== cfg.agent || cur.accountId !== accountId || cur.accountToken !== usageToken || cur.instructions !== instructions || (cur.agent !== "codex" && (cur.model !== cfg.model || cur.effort !== effort))) {
        await cur.driver.dispose();
        delete slot[role];
      } else if (cur.agent === "codex" && (cur.model !== cfg.model || cur.effort !== effort)) {
        (cur.driver as CodexDriver).setModel(cfg.model || undefined);
        (cur.driver as CodexDriver).setEffort(effort);
        cur.model = cfg.model;
        cur.effort = effort;
      }
    }
    if (slot[role]) return slot[role]!.driver;

    const host: DriverHost = {
      emit: (event) => {
        // The confirmed-stop path publishes the final event only after checking for exit.
        if (this.closingDrivers.has(driver)) return;
        if (role === "orch" && event.type === "turn_end" && this.beforeMasterEnd) {
          const checked = this.beforeMasterEnd(chatId, event);
          if (!checked) return;
          event = checked;
        }
        this.emit(chatId, this.route(chatId, role), role, event);
        this.onDriverEvent?.(chatId, role, event);
        if (role === "orch" && event.type === "turn_end") this.orchTurnEnded(chatId, event);
        // A worker that outlived the orchestrator settles the chat when it ends.
        else if (event.type === "turn_end" && this.pendingFinal.has(chatId) && !this.isBusy(chatId) && this.store.chat(chatId)?.status === "working") {
          const final = this.pendingFinal.get(chatId) ?? "idle";
          this.pendingFinal.delete(chatId);
          this.updateChat(chatId, { status: final, unread: final !== "idle", touch: true });
        }
      },
      nativeId: (id) => this.saveNativeId(chatId, role, cfg.agent, id, accountId, account?.createdAt),
      approve: async (input) => {
        if (this.closingDrivers.has(driver)) return { verdict: "deny", cancelled: true, reason: "작업이 중지되었습니다." };
        const result = await this.approvals.request(chatId, project.folder, { ...input, role, node: this.route(chatId, role) });
        // A refused or cancelled call never runs: anything held for it ends now.
        if (result.verdict === "deny") this.approvalDenied?.(chatId, role, input.toolId);
        return result;
      },
      usage: (u) => this.mergeUsage(u, accountId, usageToken),
      image: (image) => this.generatedImage(chatId, image),
    };
    // A session belongs to the account incarnation that created it (legacy sessions: the default
    // account). Another account, or a removed and re-created one, starts fresh with a handoff.
    const stored = this.sessionForAccount(chat, role, cfg.agent, accountId, account);
    const nativeId = stored.nativeId, sessionAccount = stored.sessionAccount;
    const priorGemini = cfg.agent === "gemini" && accountId ? this.nativeIdOf(chat, role, cfg.agent) : null;
    const legacyGemini = priorGemini && !priorGemini.startsWith("agy:");
    const handoff = legacyGemini ? this.handoffText(chatId, role, "이전 Gemini 연결", accountId!)
      : sessionAccount ? this.handoffText(chatId, role, stored.staleGeneration && sessionAccount === accountId ? `${sessionAccount}(삭제된 이전 계정)` : sessionAccount, accountId!) : undefined;
    const opts = {
      cwd: project.folder,
      nativeId,
      accountEnv: accountEnv(account),
      exePath: "",
      model: cfg.model || undefined,
      effort,
      instructions,
      readOnly: !!chat.projectCoordinator,
      bridgeOnly: !!chat.projectCoordinator,
      allowImages: role !== "orch",
      workerSession: role === "orch" ? undefined : {
        projectRoot: join(this.tmpDir, "..", "AI AGENT"),
        name: `[AI AGENT] ${project.name} · ${chat.title} · ${this.store.agentByKey(chatId, role)?.nickname ?? role}`,
      },
      tokenBaseline: nativeId ? this.store.events(chatId).findLast((e) => e.role === role && e.event.type === "agent_usage" && e.event.metrics.nativeId === nativeId)?.event : undefined,
    };
    const baseline = opts.tokenBaseline;
    const driverOpts = { ...opts, tokenBaseline: baseline?.type === "agent_usage" ? baseline.metrics.total : undefined };
    let driver: AgentDriver;
    if (cfg.agent === "claude") {
      driver = new ClaudeDriver(
        { ...driverOpts, exePath: this.claudeExe() },
        {
          bridge: this.bridge,
          bridgeScript: this.bridgeScript,
          tmpDir: this.tmpDir,
          mcpServers: () => this.toolsFor?.(this.store.chat(chatId)!, role, "claude") ?? {},
          // Bridge tools (master: spawn/ask/…; workers: ask/agents) never need a permission prompt.
          allowedTools: ["mcp__chatterbox_bridge"],
          ...(chat.projectCoordinator ? { tools: [], strictMcp: true } : {}),
          expectedTools: () => this.bridgeToolNames?.(chatId, role) ?? [],
          warnKey: `chat-${chatId}`,
        },
        host,
      );
    } else if (cfg.agent === "grok") {
      driver = new GrokDriver({ ...driverOpts, exePath: this.grokExe() }, () => this.toolsFor?.(this.store.chat(chatId)!, role, "grok") ?? {}, host);
    } else if (cfg.agent === "gemini") {
      driver = new GeminiDriver({ ...driverOpts, exePath: this.geminiExe() }, { bridge: this.bridge, hookScript: join(dirname(this.bridgeScript), "antigravity-hook.js"), tmpDir: this.tmpDir, sessionKey: `${chatId}-${role}`, mcpServers: () => this.toolsFor?.(this.store.chat(chatId)!, role, "gemini") ?? {} }, host);
    } else if (cfg.agent === "deepseek") {
      const key = this.completionContextKey(chatId, role, cfg.agent, cfg.model);
      driver = new ChatCompletionDriver(driverOpts, {
        provider: cfg.agent,
        service: this.deepSeek(),
        bridgeUrl: () => this.toolsFor?.(this.store.chat(chatId)!, role, cfg.agent)?.chatterbox_bridge?.env?.CHATTERBOX_URL,
        context: {
          load: (): StudioMessage[] => {
            try { const value = JSON.parse(this.store.getSetting(key) ?? "[]"); return Array.isArray(value) ? value : []; }
            catch { return []; }
          },
          save: messages => this.store.setSetting(key, JSON.stringify(messages)),
        },
      }, host);
    } else {
      const servers = this.toolsFor?.(chat, role, "codex");
      driver = new CodexDriver(
        { ...driverOpts, codexConfig: servers ? codexMcpConfig(servers) : undefined },
        this.codex(accountId),
        host,
      );
    }
    if (handoff) withHandoff(driver, handoff);
    slot[role] = { driver, agent: cfg.agent, model: cfg.model, effort, instructions, ...(accountId ? { accountId, accountToken: usageToken } : {}) };
    // Single-account setups stay silent; another account or a switch is always visible.
    if (accountId && (handoff || accountId !== defaultCliAccountId(cliAccountKindOf(accountId))))
      this.emit(chatId, this.route(chatId, role), role, { type: "notice", cliAccountId: accountId,
        text: `CLI 계정 ${accountId}(${account!.label})로 실행합니다${handoff ? ` · 이전 대화는 ${sessionAccount} 계정에 있어 새 세션으로 시작하고 지난 요청·응답 요약을 인계합니다` : ""}.` });
    return driver;
  }

  liveDriver(chatId: number, role: Role): AgentDriver | undefined {
    return this.live.get(chatId)?.[role]?.driver;
  }

  async archiveWorker(chatId: number, role: Role): Promise<void> {
    if (role === "orch") return;
    const driver = this.liveDriver(chatId, role);
    if (!driver || driver.running) return;
    try { await driver.archive?.(); }
    catch (error) {
      this.emit(chatId, role, role, { type: "notice", text: `CLI 대화 보관 실패: ${error instanceof Error ? error.message : String(error)}. ChatterBox 기록은 유지됩니다.` });
    }
  }

  /** Dispose one role's conversation process (a released worker). */
  async disposeRole(chatId: number, role: Role, propagateError = false) {
    const slot = this.live.get(chatId);
    const l = slot?.[role];
    if (slot) delete slot[role];
    this.setRoute(chatId, role, undefined);
    const cleanup = l?.driver.dispose();
    if (propagateError) await cleanup;
    else await cleanup?.catch(() => undefined);
  }

  /** Drop a chat's drivers (deleted chat, project folder changed). */
  async resetDrivers(chatId: number) {
    const slot = this.live.get(chatId);
    this.live.delete(chatId);
    this.routes.delete(chatId);
    this.approvals.cancelChat(chatId);
    await Promise.all(Object.values(slot ?? {}).map((l) => l?.driver.dispose().catch(() => undefined)));
  }

  // ---------- user actions
  /**
   * Branch the conversation into a new idle chat of the same project. Synchronous from the first read to
   * the last write. On any failure no chat remains and the files this attempt copied are removed.
   */
  forkChat(chatId: number, raw: ChatForkOptions, limits: { maxBytes?: number; minFreeBytes?: number } = {}): Chat {
    const source = this.store.chat(chatId);
    if (!source) throw new ForkError(404, "채팅이 없습니다.");
    if (this.store.project(source.projectId)?.archived) throw new ForkError(409, "보관된 프로젝트에는 채팅을 만들 수 없습니다.");
    const options = parseForkOptions(raw);
    const snapshot = buildForkSnapshot(this.store.events(chatId), this.store.listAgents(chatId), options);
    const failure = (name: string) => new ForkError(409, `첨부 "${name}"을(를) 복사하지 못해 분기를 만들지 않았습니다. 첨부를 제외하고 다시 시도하세요.`);
    const sources = snapshot.attachments.map(a => {
      const record = this.store.chatAttachment(chatId, a.id);
      if (!record) throw failure(a.name);
      try { return { record, size: statSync(record.path).size }; }
      catch { throw failure(a.name); }
    });
    const bytes = sources.reduce((sum, s) => sum + s.size, 0);
    if (limits.maxBytes !== undefined && bytes > limits.maxBytes) throw new ForkError(507, "복사할 첨부 용량이 너무 큽니다. 첨부를 제외하고 다시 시도하세요.");
    if (limits.minFreeBytes !== undefined && sources.length) {
      let free: number;
      try { free = this.attachments.diskFree(); }
      catch { throw new ForkError(507, "PC 디스크 여유 공간을 확인할 수 없어 분기를 만들지 않았습니다."); }
      if (free - bytes < limits.minFreeBytes) throw new ForkError(507, "PC 디스크 여유 공간이 부족해 분기를 만들지 않았습니다. 첨부를 제외하고 다시 시도하세요.");
    }
    const written: string[] = [];
    let chat: Chat;
    try {
      chat = this.store.createForkChat(source, `${source.title} (분기)`.slice(0, 200), {
        sourceChatId: source.id, sourceEventId: options.eventId, sourceTitle: source.title, range: options.range, includeAttachments: options.includeAttachments,
      }, newChatId => ({
        type: "fork_context",
        text: snapshot.text,
        attachments: sources.map(({ record }) => {
          let copy: AttachmentRef;
          try { copy = this.attachments.copyForFork(newChatId, record); }
          catch { throw failure(record.name); }
          written.push(copy.path);
          return copy;
        }),
      }));
    } catch (error) {
      this.attachments.discardForkCopies(written);
      throw error;
    }
    // SQLite can reuse a deleted chat's id; grants remembered for it must not reach this chat.
    this.approvals.invalidate(chat.id);
    this.sink.chat(chat);
    return chat;
  }

  /** Replaced by the orchestrator; default: plain turn on the orchestrator conversation. */
  sendHandler: (chat: Chat, input: AgentInput) => Promise<void> = async (chat, input) => {
    await (await this.driver(chat.id, "orch")).send(input);
  };

  /** A message to a pending proposal starts a revision even if the plan toggle is off. */
  private plansNextInput(chat: Chat): boolean {
    return !!chat.planMode || pendingProposal(this.store.events(chat.id, "plan")) !== undefined;
  }

  /** Called instead of sendHandler while the chat is working (extra instructions). */
  busySend?: (chat: Chat, input: AgentInput, delivery: "now" | "next") => Promise<void>;

  /** App-level chat commands must be handled before a new user event supersedes a proposal. */
  beforeSend?: (chat: Chat, input: AgentInput, delivery: "now" | "next") => Promise<boolean>;
  awaitingUser?: (chatId: number) => boolean;

  /** A stop request must not wait behind a submitted message, plan or steering request. */
  emergencyStop?: (chatId: number, target?: string) => Promise<void>;
  private readonly closingDrivers = new WeakSet<AgentDriver>();
  private readonly followups = new Map<number, Promise<void>>();
  private readonly stoppedFollowupEpoch = new Map<number, number>();
  private readonly startingTurns = new Set<number>();
  private readonly submissions = new Map<number, Promise<number | null>>();

  /** The UI waits for durable acceptance, while delivery to the driver continues in the core. */
  submit(chatId: number, text: string, attachmentIds: number[], delivery?: "now" | "next", clientMessageId?: string, onAccepted?: (id: number) => void) {
    const epoch = this.stoppedFollowupEpoch.get(chatId);
    const accept = () => new Promise<number | null>((resolve, reject) => {
      if (epoch !== this.stoppedFollowupEpoch.get(chatId)) return reject(new Error("중지 전에 대기하던 지시를 취소했습니다."));
      let accepted = false;
      const token = typeof clientMessageId === "string" && /^[a-zA-Z0-9-]{1,80}$/.test(clientMessageId) ? clientMessageId : undefined;
      void this.send(chatId, text, attachmentIds, delivery, token, id => {
        onAccepted?.(id);
        accepted = true;
        resolve(id);
      }).then(() => { resolve(null); }, error => {
        if (!accepted) { reject(error); return; }
        if (!this.disposing && this.store.chat(chatId))
          this.emit(chatId, "orch", null, { type: "notice", text: `저장된 추가 지시의 전달이 지연되거나 실패했습니다. ${error instanceof Error ? error.message : String(error)}` });
      });
    });
    if (this.emergencyStop && !attachmentIds.length && stopRequest(text)) return accept();
    const previous = this.submissions.get(chatId);
    const ticket = previous ? previous.then(accept, accept) : accept();
    this.submissions.set(chatId, ticket);
    return ticket.finally(() => { if (this.submissions.get(chatId) === ticket) this.submissions.delete(chatId); });
  }

  async send(chatId: number, text: string, attachmentIds: number[], delivery: "now" | "next" = "now",
    clientMessageId?: string, accepted?: (eventId: number) => void) {
    if (!["now", "next"].includes(delivery)) throw new Error("지원하지 않는 전달 방식입니다.");
    let chat = this.store.chat(chatId);
    if (!chat) throw new Error("채팅이 없습니다.");
    const attachments = this.store.attachmentsFor(attachmentIds);
    if (!text.trim() && !attachments.length) throw new Error("메시지나 첨부 파일을 입력하세요.");
    const stop = !attachmentIds.length && stopRequest(text);
    if (stop && this.emergencyStop) {
      const event = this.store.addUserEvent(chatId, { type: "user", text, attachments: [], queued: true, delivery: "now", ...(clientMessageId ? { clientMessageId } : {}) }, []);
      this.sink.event(event);
      const flight = this.emergencyStop(chatId, stop.target);
      accepted?.(event.id);
      await flight;
      return;
    }
    if (chat.status === "pausing") throw new Error("중지 확인 중입니다. 종료를 확인한 뒤 다시 보내 주세요.");
    const before = this.stoppedFollowupEpoch.get(chatId);
    if (await this.beforeSend?.(chat, { text, attachments }, delivery)) return;
    if (before !== this.stoppedFollowupEpoch.get(chatId)) throw new Error("작업이 중지되었습니다.");
    chat = this.store.chat(chatId);
    if (!chat) throw new Error("채팅이 없습니다.");
    if (chat.status === "pausing") throw new Error("마스터와 작업자의 중지 확인을 기다리고 있습니다.");
    if (chat.status === "working" || chat.status === "approval" || chat.status === "paused" || this.isBusy(chatId)) {
      if (!this.busySend) throw new Error("작업이 진행 중입니다. 끝나거나 중지한 뒤 보내 주세요.");
      const ev = this.store.addUserEvent(chatId, { type: "user", text, attachments, queued: true, delivery, ...(clientMessageId ? { clientMessageId } : {}) }, attachmentIds);
      this.sink.event(ev);
      this.updateChat(chatId, { touch: true });
      if (!accepted) {
        await this.busySend(chat, { text, attachments }, delivery);
        return;
      }
      const current = chat;
      const epoch = this.stoppedFollowupEpoch.get(chatId);
      const sendFollowup = () => {
        if (this.disposing || this.stoppedFollowupEpoch.get(chatId) !== epoch)
          throw new Error("작업이 중지되어 전달하지 않았습니다.");
        return this.busySend!(current, { text, attachments }, delivery);
      };
      const previous = this.followups.get(chatId);
      const task = previous ? previous.then(sendFollowup, sendFollowup) : Promise.resolve().then(sendFollowup);
      this.followups.set(chatId, task);
      accepted(ev.id);
      try { await task; }
      finally { if (this.followups.get(chatId) === task) this.followups.delete(chatId); }
      return;
    }
    // Plan mode, or a proposal waiting for approval: the message asks for a plan (or revises the proposal).
    const current = chat;
    await this.startTurn(chatId, text, attachmentIds, () => this.sendHandler(current, { text, attachments }), this.plansNextInput(chat), clientMessageId, accepted);
  }

  /**
   * Record the user's message (as shown) and start an orchestrator run. Commands (/plan, /goal …)
   * use this with their own run; errors end the run with a visible message.
   */
  async startTurn(chatId: number, display: string, attachmentIds: number[], run: () => Promise<void>, plan = false,
    clientMessageId?: string, accepted?: (eventId: number) => void) {
    const attachments = this.store.attachmentsFor(attachmentIds);
    const current = this.store.chat(chatId);
    const isFirst = !current?.projectCoordinator && !this.store.hasUserEvent(chatId) && !current?.fork;
    const userEvent = this.store.addUserEvent(chatId, { type: "user", text: display, attachments,
      ...(plan ? { plan: true as const } : {}), ...(clientMessageId ? { clientMessageId } : {}) }, attachmentIds);
    this.sink.event(userEvent);
    this.updateChat(chatId, {
      status: "working",
      touch: true,
      title: isFirst ? titleFrom(display, attachments.length) : undefined,
    });
    accepted?.(userEvent.id);
    this.startingTurns.add(chatId);
    try {
      await run();
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      await this.disposeRole(chatId, "orch");
      this.emit(chatId, "orch", "orch", { type: "error", kind: "process", message });
      const end = { type: "turn_end", ok: false, error: message } as const;
      this.emit(chatId, "orch", "orch", end);
      this.onDriverEvent?.(chatId, "orch", end);
      this.orchTurnEnded(chatId, end);
    } finally { this.startingTurns.delete(chatId); }
  }

  /** A child may still have an active worker after its master finishes. */
  private pendingReports = new Map<number, () => void>();

  afterWorkers(chatId: number, publish: () => void) {
    if (this.isBusy(chatId)) this.pendingReports.set(chatId, publish);
    else publish();
  }

  /** Final status to apply once still-running workers finish (orchestrator ended first). */
  private pendingFinal = new Map<number, "done" | "error" | "idle">();

  reconcileIdleChat(chat: Chat, now: number) {
    if (!["working", "approval"].includes(chat.status)) return;
    const waiting = this.approvals.pendingCount(chat.id) > 0 || this.awaitingUser?.(chat.id);
    if (waiting) {
      if (chat.status !== "approval") this.updateChat(chat.id, { status: "approval" });
      return;
    }
    if (this.isBusy(chat.id) || this.startingTurns.has(chat.id) || this.followups.has(chat.id)) return;
    const pending = this.pendingFinal.get(chat.id);
    if (!pending && now - chat.lastActiveAt < 60_000) return;
    const end = pending ? undefined : this.store.latestMasterEnd(chat.id);
    const status = pending ?? (end ? end.interrupted ? "idle" : end.ok ? "done" : "error" : "interrupted");
    this.pendingFinal.delete(chat.id);
    if (status === "interrupted")
      this.emit(chat.id, "orch", null, { type: "notice", text: "실행 중인 작업이 없어서 작업 상태를 중단됨으로 정리했습니다. 기존 기록은 보존됩니다." });
    this.updateChat(chat.id, { status, unread: status !== "idle", touch: true });
  }

  orchTurnEnded(chatId: number, end: Extract<AgentEvent, { type: "turn_end" }>) {
    if (["pausing", "paused"].includes(this.store.chat(chatId)?.status ?? "")) return;
    // A worker is still running (stop winding down, or a consult the orchestrator lost track of):
    // keep showing "working" until it ends.
    if (this.isBusy(chatId)) {
      this.pendingFinal.set(chatId, end.interrupted ? "idle" : end.ok ? "done" : "error");
      return;
    }
    this.pendingFinal.delete(chatId);
    this.approvals.cancelChat(chatId);
    this.updateChat(chatId, {
      status: end.interrupted ? "idle" : end.ok ? "done" : "error",
      unread: true,
      touch: true,
    });
  }

  cancelFollowups(chatId: number) {
    this.pendingReports.delete(chatId);
    this.submissions.delete(chatId);
    this.pendingFinal.delete(chatId);
    this.stoppedFollowupEpoch.set(chatId, (this.stoppedFollowupEpoch.get(chatId) ?? 0) + 1);
  }

  /** End a single dedicated process tree or just its turn on a shared server. Keep failed handles for retry. */
  async closeRole(chatId: number, role: Role) {
    const slot = this.live.get(chatId);
    const live = slot?.[role];
    if (!slot || !live) return;
    const driver = live.driver;
    this.closingDrivers.add(driver);
    if (driver.closeStrict) await driver.closeStrict();
    else { await driver.stop(); await driver.dispose(); }
    if (driver.running) throw new Error("실행 종료를 확인하지 못했습니다.");
    if (slot[role] === live) delete slot[role];
  }

  async stop(chatId: number) {
    this.cancelFollowups(chatId);
    this.approvals.cancelChat(chatId);
    await Promise.allSettled(Object.values(this.live.get(chatId) ?? {}).map((l) => l?.driver.stop()));
    this.pendingFinal.delete(chatId);
  }

  answerApproval(chatId: number, id: string, decision: ApprovalDecision) {
    return this.approvals.answer(chatId, id, decision);
  }

  async deleteChat(chatId: number, beforeDelete?: () => void) {
    await this.resetDrivers(chatId);
    beforeDelete?.();
    this.pendingReports.delete(chatId);
    this.store.deleteChat(chatId);
  }

  async dispose() {
    this.disposing = true;
    clearTimeout(this.startupRetryTimer);
    const all = [...this.live.values()].flatMap((s) => Object.values(s));
    this.live.clear();
    this.pendingReports.clear();
    await Promise.all(all.map((l) => l?.driver.dispose().catch(() => undefined)));
    await Promise.all([...this.codexServers.keys()].map(id => this.closeCodexServer(id).catch(() => undefined)));
    this.codexServers.clear();
    this.bridge.stop();
  }
}

/** Lowest remaining percent among the 5-hour/weekly windows present in one usage response. */
export function responseRemaining(usage: { fiveHour?: { usedPercent: number }; weekly?: { usedPercent: number } } | undefined): number | undefined {
  const values = [usage?.fiveHour?.usedPercent, usage?.weekly?.usedPercent]
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100).map(v => 100 - v);
  return values.length ? Math.min(...values) : undefined;
}

/** Prepends the account handoff to the first input the new session accepts. */
function withHandoff(driver: AgentDriver, handoff: string) {
  const send = driver.send.bind(driver);
  let pending: string | undefined = handoff;
  driver.send = async (input: AgentInput) => {
    if (!pending) return send(input);
    await send({ ...input, text: `${pending}\n\n${input.text}` });
    pending = undefined;
  };
}

/** Claude --mcp-config server entries → Codex config overrides (mcp_servers.<name>.*). */
function codexMcpConfig(servers: Record<string, any>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, s] of Object.entries(servers)) {
    out[`mcp_servers.${name}.command`] = s.command;
    out[`mcp_servers.${name}.args`] = s.args ?? [];
    if (s.env) out[`mcp_servers.${name}.env`] = s.env;
    // App-owned bridge tools enforce their role and scope rules themselves.
    out[`mcp_servers.${name}.default_tools_approval_mode`] = "approve";
    // Consults can run for a long time.
    out[`mcp_servers.${name}.tool_timeout_sec`] = 24 * 3600;
    out[`mcp_servers.${name}.startup_timeout_sec`] = 30;
  }
  return out;
}

function titleFrom(text: string, files: number): string {
  const t = text.replace(/\s+/g, " ").trim();
  if (t) return t.length > 40 ? t.slice(0, 40) + "…" : t;
  return files ? `첨부 ${files}개` : "새 채팅";
}

/** Only standalone imperatives. Quoted examples, negations and questions go to the master. */
export function stopRequest(text: string): { target?: string } | undefined {
  const line = text.trim().replace(/[.!。！]+$/u, "").replace(/\s+/gu, "");
  if (line.length > 80) return undefined;
  if (/^\/stop$/i.test(line)) return {};
  const match = /^(?:지금|즉시|당장|긴급|모두|다|전부|전체|모든|하고있는|진행중인|이채팅의?|작업자들?[을를]?|작업을?|에이전트들?를?)*(?:(?<target>(?:클로드|지피티|제미나이|그록|딥시크)\d+호)[만를을]?(?:작업을?)?)?(?:중지|중단|정지|멈춰|그만)(?:해|해줘요?|해주세요|하세요|해라|시켜줘?|줘|주세요)?$/u.exec(line);
  if (!match) return undefined;
  return { target: match.groups?.target?.replace(/\s*(\d+호)$/, " $1") };
}
