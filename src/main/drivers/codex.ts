// Codex driver: one shared `codex app-server` process (JSON-RPC over stdio, one JSON object per line),
// one CodexDriver per thread.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import { unwrapPowerShell } from "../execution-policy";
import type { ProjectListResponse } from "../codex-schema/v2/ProjectListResponse";
import type { ProjectCreateParams } from "../codex-schema/v2/ProjectCreateParams";
import type { FileDiff, ModelOption, UsageInfo, TokenCounts, AgentMetrics } from "../../shared/types";
import { readLines } from "../proc";
import { classifyWindow, type UsageWindow } from "../../shared/usage";
import { rebindCodexRollout } from "./codex-rollout";
import { fileNote, IMAGE_MIMES, type AgentDriver, type AgentInput, type DriverHost, type DriverOptions } from "./types";
import type { RequestId, ServerNotification, ServerRequest, InitializeResponse, ClientRequest } from "../codex-schema";
import type {
  ThreadItem,
  ThreadStartParams,
  ThreadStartResponse,
  ThreadResumeParams,
  ThreadForkParams,
  ThreadForkResponse,
  TurnStartParams,
  TurnStartResponse,
  TurnInterruptParams,
  UserInput,
  CommandExecutionApprovalDecision,
  FileChangeApprovalDecision,
  FileUpdateChange,
  RateLimitSnapshot,
} from "../codex-schema/v2";

export const CODEX_DISPOSE_TIMEOUT_MS = 3000;
const CODEX_KILL_TIMEOUT_MS = 2000;

type Method = ClientRequest["method"] | "project/list" | "project/create";

// App workers own all delegation; native children have no app approval/history route.
export const APP_CODEX_CONFIG = { "features.multi_agent": false, "features.multi_agent_v2": false, "features.multi_agent_v2_dynamic_tools": false };

/** Routes app-server traffic to the CodexDriver that owns each thread. */
export class CodexServer {
  private child?: ChildProcess;
  private ready?: Promise<void>;
  private closing?: Promise<void>;
  private closeError?: Error;

  get stopping() { return !!this.closing || !!this.closeError; }
  /** The app-server process is running (cleared by its exit/error handlers). */
  get processAlive() { return !!this.child; }
  private nextId = 1;
  private pending = new Map<RequestId, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private threads = new Map<string, CodexDriver>();
  /** Threads already started or resumed in the current process. */
  readonly loaded = new Set<string>();
  stderrTail = "";
  /** startedAt: when an explicit read began; live notifications omit it (they report the present). */
  onUsage?: (u: UsageInfo, startedAt?: number) => void;
  private workerProject?: Promise<string>;

  /** `env` selects the account (CODEX_HOME); one server per account, never shared across accounts. */
  constructor(private exePath: string, readonly env: Record<string, string> = {}) {}

  ensure(): Promise<void> {
    if (this.closing) return Promise.reject(new Error("Codex 서버 종료 중입니다."));
    if (this.closeError) return Promise.reject(this.closeError);
    if (this.ready && this.child) return this.ready;
    this.loaded.clear();
    const child = spawn(this.exePath, ["app-server", ...Object.entries(APP_CODEX_CONFIG).flatMap(([k, v]) => ["-c", `${k}=${v}`])], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: { ...process.env, ...this.env } });
    this.child = child;
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (d: string) => (this.stderrTail = (this.stderrTail + d).slice(-4000)));
    readLines(child, (line) => this.onLine(line));
    const fail = (why: string) => {
      if (this.child === child) {
        this.child = undefined;
        this.ready = undefined;
      }
      for (const p of this.pending.values()) p.reject(new Error(why));
      this.pending.clear();
      for (const d of this.threads.values()) d.onServerExit(why);
    };
    child.on("error", (e) => fail(`codex 실행 실패: ${e.message}`));
    child.on("exit", (code) => fail(`codex app-server 종료됨 (code ${code})`));
    this.ready = (async () => {
      await this.request<InitializeResponse>("initialize", {
        clientInfo: { name: "ai_chatterbox", title: "AI_ChatterBox", version: "0.3.5" },
        capabilities: { experimentalApi: true, requestAttestation: false },
      });
      this.write({ method: "initialized" });
    })();
    return this.ready;
  }

  attach(threadId: string, driver: CodexDriver) {
    this.threads.set(threadId, driver);
  }
  detach(threadId: string) {
    this.threads.delete(threadId);
  }

  private write(msg: object) {
    this.child?.stdin!.write(JSON.stringify(msg) + "\n", "utf8");
  }

  request<R>(method: Method, params: unknown): Promise<R> {
    if (this.stopping) return Promise.reject(new Error("Codex 서버 종료 중이거나 종료 확인에 실패했습니다."));
    if (!this.child) return Promise.reject(new Error("codex app-server가 실행 중이 아닙니다."));
    const id = this.nextId++;
    this.write({ id, method, params });
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }

  respond(id: RequestId, result: unknown) {
    this.write({ id, result });
  }

  async models(): Promise<ModelOption[]> {
    await this.ensure();
    const r = await this.request<any>("model/list", {});
    return (r.data ?? []).map((m: any) => ({
      id: m.id,
      label: m.displayName ?? m.id,
      isDefault: !!m.isDefault,
      hidden: !!m.hidden,
      deprecated: !!m.upgrade,
      reasoningEfforts: (m.supportedReasoningEfforts ?? []).map((e: any) => e.reasoningEffort).filter((e: unknown) => typeof e === "string"),
      defaultReasoningEffort: m.defaultReasoningEffort,
    }));
  }

  async readUsage(): Promise<void> {
    // When the read began: a late answer must not count as a check made after a later failure.
    const startedAt = Date.now();
    await this.ensure();
    const r = await this.request<any>("account/rateLimits/read", {}).catch(() => null);
    if (r?.rateLimits) this.onUsage?.(toUsage(r.rateLimits), startedAt);
  }

  /** The native project is display metadata; thread cwd always stays the user's project. */
  agentProject(root: string): Promise<string> {
    return this.workerProject ??= (async () => {
      let cursor: string | null = null;
      do {
        const page: ProjectListResponse = await this.request("project/list", { cursor, limit: 100 });
        const found = page.data.find((p) => p.name === "AI AGENT");
        if (found) return found.id;
        cursor = page.nextCursor;
      } while (cursor);
      mkdirSync(root, { recursive: true });
      const params: ProjectCreateParams = { name: "AI AGENT", roots: [{ path: root }], metadata: { owner: "AI_ChatterBox" }, idempotencyKey: "ai-chatterbox-workers-v1" };
      const result = await this.request<{ project: { id: string } }>("project/create", params);
      return result.project.id;
    })().catch((error) => { this.workerProject = undefined; throw error; });
  }

  private onLine(line: string) {
    if (!line.trim()) return;
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.id !== undefined && msg.method === undefined) {
      const p = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.error) p?.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
      else p?.resolve(msg.result);
      return;
    }
    if (msg.id !== undefined) {
      const req = msg as ServerRequest;
      const threadId = (req.params as any)?.threadId ?? (req.params as any)?.conversationId;
      const driver = threadId ? this.threads.get(threadId) : undefined;
      if (!driver || !driver.onServerRequest(req)) {
        // Unanswered requests block the turn; always reply.
        this.write({ id: req.id, error: { code: -32601, message: `AI_ChatterBox does not handle ${req.method}` } });
      }
      return;
    }
    const n = msg as ServerNotification;
    if (n.method === "account/rateLimits/updated") {
      this.onUsage?.(toUsage(n.params.rateLimits));
      return;
    }
    const threadId = (n.params as any)?.threadId;
    if (threadId) this.threads.get(threadId)?.onNotification(n);
  }

  /** Never report disposal complete until the process has actually exited. */
  dispose(force = false): Promise<void> {
    if (this.closing) return this.closing;
    const child = this.child;
    if (!child) return Promise.resolve();
    this.ready = undefined;
    this.closing = this.closeProcess(child, force).then(() => {
      if (this.child === child) this.child = undefined;
      this.closeError = undefined;
      this.loaded.clear();
      this.workerProject = undefined;
      for (const p of this.pending.values()) p.reject(new Error("Codex 서버가 종료되었습니다."));
      this.pending.clear();
    }).catch((error: unknown) => {
      this.closeError = new Error(`Codex 서버 종료를 확인하지 못했습니다. 계정 변경을 중단했습니다: ${error instanceof Error ? error.message : String(error)}`);
      throw this.closeError;
    }).finally(() => { this.closing = undefined; });
    return this.closing;
  }

  private async closeProcess(child: ChildProcess, force: boolean): Promise<void> {
    let exited = child.exitCode !== null || child.signalCode !== null;
    let onExit!: () => void;
    const exit = new Promise<void>(resolve => { onExit = () => { exited = true; resolve(); }; });
    child.once("exit", onExit);
    const waitForExit = async (ms: number) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try { if (!exited) await Promise.race([exit, new Promise<void>(resolve => { timer = setTimeout(resolve, ms); })]); }
      finally { clearTimeout(timer); }
      return exited;
    };
    try {
      if (exited) return;
      if (!force) {
        try { child.stdin?.end(); } catch { /* stdin may already be closed */ }
        if (await waitForExit(CODEX_DISPOSE_TIMEOUT_MS)) return;
      }
      if (process.platform === "win32" && child.pid !== undefined) {
        await new Promise<void>((resolve, reject) => execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"],
          { windowsHide: true, timeout: CODEX_KILL_TIMEOUT_MS }, error => error ? reject(error) : resolve()));
      } else if (!child.kill("SIGKILL")) {
        throw new Error("프로세스 강제 종료 요청에 실패했습니다.");
      }
      if (!await waitForExit(CODEX_KILL_TIMEOUT_MS)) throw new Error("강제 종료 후에도 프로세스 종료 응답이 없습니다.");
    } finally { child.removeListener("exit", onExit); }
  }
}

function toUsage(r: RateLimitSnapshot): UsageInfo {
  const out: { fiveHour?: UsageWindow; weekly?: UsageWindow } = {};
  for (const w of [r.primary, r.secondary]) {
    if (!w) continue;
    const kind = classifyWindow(w.windowDurationMins) ?? (w === r.primary ? "fiveHour" : "weekly");
    out[kind] = { usedPercent: w.usedPercent, resetsAt: w.resetsAt };
  }
  return { codex: out };
}

/** Strip Codex's Windows wrapper: "powershell.exe" -Command '…' → … */
export function innerCommand(cmd: string): string {
  return unwrapPowerShell(cmd) ?? cmd;
}

function toDiffs(changes: FileUpdateChange[]): FileDiff[] {
  return changes.map((c) => ({ path: c.path, kind: c.kind.type, diff: c.diff, ...(c.kind.type === "update" && c.kind.move_path ? { movePath: c.kind.move_path } : {}) }));
}

export interface CodexTurnResult {
  text: string;
  files: string[];
  status: "completed" | "interrupted" | "failed";
  error?: string;
}

export class CodexDriver implements AgentDriver {
  private startedAt = 0;
  private tokenTotal?: TokenCounts;
  private tokenBase?: TokenCounts;
  private metrics?: AgentMetrics;
  private turnEffort?: string;
  private noWrites = false;
  private imageFailure?: string;
  readonly agent = "codex" as const;
  private threadId: string | null;
  private turnId?: string;
  private _running = false;
  private approvals = new Map<string, { requestId: RequestId; kind: "command" | "file" }>();
  private fileItems = new Map<string, FileDiff[]>();
  private turnText = "";
  private turnFiles = new Set<string>();
  private turnWaiters: ((r: CodexTurnResult) => void)[] = [];

  constructor(
    private opts: DriverOptions,
    private server: CodexServer,
    private host: DriverHost,
  ) {
    this.threadId = opts.nativeId;
    this.tokenTotal = opts.tokenBaseline ?? (opts.nativeId ? undefined : { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0 });
    if (this.threadId) server.attach(this.threadId, this);
  }

  get running() {
    return this._running;
  }

  private async ensureThread(): Promise<string> {
    await this.server.ensure();
    let projectId: string | undefined;
    if (this.opts.workerSession) {
      try { projectId = await this.server.agentProject(this.opts.workerSession.projectRoot); }
      catch (error) { this.host.emit({ type: "notice", text: `Codex AI AGENT 분류를 적용하지 못했습니다: ${error instanceof Error ? error.message : String(error)}` }); }
    }
    let config: Record<string, unknown> = { ...this.opts.codexConfig, ...APP_CODEX_CONFIG,
      ...(this.opts.allowImages === false || this.noWrites ? { "features.image_generation": false } : {}) };
    if (this.opts.readOnly && !this.judgeConfigured) {
      const inherited = await this.server.request<any>("config/read", { includeLayers: false, cwd: this.opts.cwd });
      config = { ...config, "web_search": this.opts.ephemeral && this.opts.publicWebResearch ? "live" : "disabled", "project_doc_max_bytes": 0 };
      for (const feature of ["shell_tool", "multi_agent", "multi_agent_v2", "apps", "plugins", "browser_use", "computer_use", "image_generation", "view_image", "hooks", "tool_suggest", "sleep_tool"])
        config[`features.${feature}`] = false;
      for (const name of Object.keys(inherited?.config?.mcp_servers ?? {})) config[`mcp_servers.${name}.enabled`] = false;
      // Keep the current chat's own registration even if an inherited server has the same name.
      if (this.opts.bridgeOnly && this.opts.codexConfig?.["mcp_servers.chatterbox_bridge.command"])
        config["mcp_servers.chatterbox_bridge.enabled"] = true;
      this.opts.codexConfig = config;
      this.judgeConfigured = true;
    }
    if (!this.threadId) {
      const params: ThreadStartParams & { projectId?: string } = {
        cwd: this.opts.cwd,
        projectId,
        ...this.policy(),
        model: this.opts.model || null,
        developerInstructions: this.opts.instructions ?? null,
        config: config as ThreadStartParams["config"],
        ephemeral: this.opts.ephemeral ?? null,
      };
      const r = await this.server.request<ThreadStartResponse>("thread/start", params);
      this.threadId = r.thread.id;
      this.server.attach(this.threadId, this);
      this.server.loaded.add(this.threadId);
      if (!this.opts.ephemeral) this.host.nativeId(this.threadId);
    } else if (!this.server.loaded.has(this.threadId)) {
      const params: ThreadResumeParams = {
        threadId: this.threadId,
        cwd: this.opts.cwd,
        excludeTurns: true,
        ...this.policy(),
        model: this.opts.model || null,
        developerInstructions: this.opts.instructions ?? null,
        config: config as ThreadResumeParams["config"],
      };
      this.server.attach(this.threadId, this);
      const threadId = this.threadId;
      const resume = async () => {
        // Unarchive before resume, including after a restart. Writer conflicts use the same fork recovery.
        if (this.opts.workerSession) await this.server.request("thread/unarchive", { threadId });
        if (projectId) await this.server.request("thread/metadata/update", { threadId, projectId });
        if (this.opts.workerSession) await this.server.request("thread/name/set", { threadId, name: this.opts.workerSession.name });
        await this.server.request("thread/resume", params);
        this.server.loaded.add(threadId);
      };
      try {
        await resume();
      } catch (e) {
        let error = e;
        const home = this.opts.accountEnv?.CODEX_HOME;
        if (home && /no rollout found for thread id/i.test(String(error)) && rebindCodexRollout(home, threadId)) {
          try {
            await resume();
            this.host.emit({ type: "notice", text: "Codex 세션 경로를 복구해 기존 대화에서 이어갑니다." });
            return threadId;
          } catch (retryError) {
            error = retryError;
          }
        }
        // Another program (usually the Codex desktop app, which lists our threads) holds the writer
        // lock. Continue on a fork: same history, new thread id.
        if (!/active writer|thread-store conflict/i.test(String(error))) throw error;
        const old = this.threadId;
        const fork: ThreadForkParams = {
          threadId: old,
          cwd: this.opts.cwd,
          ...this.policy(),
          model: this.opts.model || null,
          developerInstructions: this.opts.instructions ?? null,
          config: config as ThreadForkParams["config"],
          excludeTurns: true,
        };
        const r = await this.server.request<ThreadForkResponse>("thread/fork", fork);
        this.server.detach(old);
        this.threadId = r.thread.id;
        this.server.attach(this.threadId, this);
        this.server.loaded.add(this.threadId);
        this.host.nativeId(this.threadId);
        this.host.emit({
          type: "notice",
          text: "다른 프로그램(Codex 앱 등)이 이 대화를 열고 있어서, 같은 기록을 복사한 새 대화로 이어서 진행합니다.",
        });
      }
    }
    return this.threadId;
  }

  private judgeConfigured = false;

  /** The judge cannot escalate. Other roles route writes through the client's approval gate. */
  private policy(): Pick<ThreadStartParams, "approvalPolicy" | "approvalsReviewer" | "sandbox"> {
    return this.opts.readOnly
      ? { approvalPolicy: "never", approvalsReviewer: "user", sandbox: "read-only" }
      : { approvalPolicy: "on-request", approvalsReviewer: "user", sandbox: "read-only" };
  }

  /** Model for the next turn (turn/start applies it to this and later turns). */
  setModel(model: string | undefined) {
    this.opts.model = model;
  }

  setEffort(effort: string) { this.opts.effort = effort; }

  async send(input: AgentInput): Promise<void> {
    if (this._running) throw new Error("이전 응답이 아직 진행 중입니다.");
    this._running = true;
    this.stopRequested = false;
    this.turnText = "";
    this.turnFiles.clear();
    this.startedAt = Date.now();
    this.tokenBase = this.tokenTotal;
    this.metrics = undefined;
    this.imageFailure = undefined;
    if (this.noWrites !== !!input.noWrites) {
      this.noWrites = !!input.noWrites;
      if (this.threadId) this.server.loaded.delete(this.threadId);
    }
    try {
      const threadId = await this.ensureThread();
      // A prior turn's effort persists on resumed threads. Explicitly reset it when the user chooses CLI default.
      let effort = this.opts.effort || undefined;
      if (this.opts.effort === "") {
        const config = await this.server.request<any>("config/read", { cwd: this.opts.cwd, includeLayers: false });
        const models = await this.server.models();
        const selected = this.opts.model || config.config?.model;
        const model = models.find((m) => m.id === selected) ?? models.find((m) => m.isDefault);
        const configured = config.config?.model_reasoning_effort;
        effort = model?.reasoningEfforts?.includes(configured) ? configured : model?.defaultReasoningEffort;
        if (!effort) throw new Error("Codex 기본 추론 수준을 확인하지 못했습니다. 추론 수준을 직접 선택하세요.");
      }
      const images = input.attachments.filter((a) => IMAGE_MIMES.has(a.mime));
      const others = input.attachments.filter((a) => !images.includes(a));
      const items: UserInput[] = images.map((a) => ({ type: "localImage", path: a.path }));
      items.push({ type: "text", text: (input.text || "(첨부 파일을 확인해 주세요)") + fileNote(others), text_elements: [] });
      const params: TurnStartParams = {
        threadId,
        input: items,
        model: this.opts.model || null,
        effort,
        // The OS token may be elevated; sandbox writes still require our approval on every role.
        approvalPolicy: this.opts.readOnly || input.noWrites ? "never" : "on-request",
        approvalsReviewer: "user",
        sandboxPolicy: { type: "readOnly", networkAccess: false },
      };
      this.turnEffort = effort;
      if (this.stopRequested) {
        this._running = false;
        this.host.emit({ type: "turn_end", ok: false, interrupted: true });
        this.finishTurn({ text: "", files: [], status: "interrupted" });
        return;
      }
      const r = await this.server.request<TurnStartResponse>("turn/start", params);
      this.turnKnown(r.turn.id);
    } catch (e) {
      this._running = false;
      const raw = e instanceof Error ? e.message : String(e);
      const message = /active writer|thread-store conflict/i.test(raw)
        ? "다른 프로그램(Codex 앱 등)이 이 대화를 열고 있습니다. Codex 앱에서 이 대화를 닫은 뒤 다시 보내 주세요."
        : raw;
      this.host.emit({ type: "error", kind: "process", message: message === raw ? `${raw} ${this.server.stderrTail.slice(-300)}`.trim() : message });
      this.host.emit({ type: "turn_end", ok: false, error: message });
      this.finishTurn({ text: "", files: [], status: "failed", error: message });
    }
  }

  /** Resolves when the current (or next) turn completes, with its final text and changed files. */
  waitTurn(): Promise<CodexTurnResult> {
    return new Promise((resolve) => this.turnWaiters.push(resolve));
  }

  async steer(input: AgentInput): Promise<boolean> {
    if (!this._running || !this.threadId || !this.turnId || this.stopRequested) return false;
    const images = input.attachments.filter((a) => IMAGE_MIMES.has(a.mime));
    const items: UserInput[] = images.map((a) => ({ type: "localImage", path: a.path }));
    items.push({ type: "text", text: input.text + fileNote(input.attachments.filter((a) => !images.includes(a))), text_elements: [] });
    await this.server.request("turn/steer", { threadId: this.threadId, expectedTurnId: this.turnId, input: items });
    return true;
  }

  private finishTurn(r: CodexTurnResult) {
    const waiters = this.turnWaiters;
    this.turnWaiters = [];
    for (const w of waiters) w(r);
  }

  async stop(): Promise<void> {
    if (!this._running) return;
    this.stopRequested = true;
    // Stop pressed before turn/start answered: interrupt as soon as the turn id is known.
    if (!this.threadId || !this.turnId) {
      return;
    }
    const params: TurnInterruptParams = { threadId: this.threadId, turnId: this.turnId };
    await this.server.request("turn/interrupt", params).catch(() => undefined);
  }

  private stopRequested = false;

  private turnKnown(id: string) {
    this.turnId = id;
    if (this.stopRequested) {
      void this.stop();
    }
  }

  private approvalDenied(turnId: string, title: string, target: string, reason: string, cancelled?: boolean) {
    if (cancelled) return;
    const text = `[AI ChatterBox 승인 거절 사유] ${title}${target ? ` (${target.slice(0, 300)})` : ""}: ${reason}`;
    this.host.emit({ type: "notice", text });
    // The native decline response has no reason field; steer only the turn that requested approval.
    if (this.turnId === turnId) void this.steer({ text, attachments: [] }).catch(() => undefined);
  }

  onServerRequest(req: ServerRequest): boolean {
    switch (req.method) {
      case "item/commandExecution/requestApproval": {
        const p = req.params;
        const cmd = innerCommand(p.command ?? "");
        void this.host
          .approve({
            title: "명령 실행",
            detail: cmd || JSON.stringify(p.commandActions),
            reason: p.reason ?? undefined,
            key: `cmd:${cmd.trim().split(/\s+/)[0] ?? ""}`,
            command: cmd,
            paths: p.cwd ? [p.cwd] : [],
            ...(p.itemId ? { toolId: p.itemId } : {}),
          })
          .then(({ verdict: v, reason, cancelled }) => {
            const decision: CommandExecutionApprovalDecision = v === "deny" ? "decline" : "accept";
            this.server.respond(req.id, { decision });
            if (v === "deny") this.approvalDenied(p.turnId, "명령 실행", cmd, reason || "승인 정책에서 요청을 거절했습니다. 앱의 승인 기록을 확인하세요.", cancelled);
          }).catch(error => {
            this.server.respond(req.id, { decision: "decline" });
            this.approvalDenied(p.turnId, "명령 실행", cmd, `승인 요청을 처리하지 못했습니다. 승인 처리 오류: ${error instanceof Error ? error.message : String(error)}`);
          });
        return true;
      }
      case "item/fileChange/requestApproval": {
        const p = req.params;
        const diffs = this.fileItems.get(p.itemId) ?? [];
        void this.host
          .approve({
            title: "파일 변경",
            detail: diffs.map((d) => `${d.kind} ${d.path}${d.movePath ? ` → ${d.movePath}` : ""}`).join("\n") || p.grantRoot || "",
            reason: p.reason ?? undefined,
            key: "fileChange",
            // grantRoot describes the approval root, not an additional file being modified.
            paths: diffs.length ? diffs.flatMap((d) => d.movePath ? [d.path, d.movePath] : [d.path]) : p.grantRoot ? [p.grantRoot] : [],
            diffs,
            writes: true,
          })
          .then(({ verdict: v, reason, cancelled }) => {
            const decision: FileChangeApprovalDecision = v === "deny" ? "decline" : "accept";
            this.server.respond(req.id, { decision });
            if (v === "deny") this.approvalDenied(p.turnId, "파일 변경", diffs.map(d => d.path).join(", "), reason || "승인 정책에서 요청을 거절했습니다. 앱의 승인 기록을 확인하세요.", cancelled);
          }).catch(error => {
            this.server.respond(req.id, { decision: "decline" });
            this.approvalDenied(p.turnId, "파일 변경", diffs.map(d => d.path).join(", "), `승인 요청을 처리하지 못했습니다. 승인 처리 오류: ${error instanceof Error ? error.message : String(error)}`);
          });
        return true;
      }
      case "item/permissions/requestApproval":
        // A broad grant would bypass later scope/policy checks. Approve the concrete command or patch instead.
        this.server.respond(req.id, { permissions: {}, scope: "turn" });
        this.host.emit({ type: "notice", text: "권한 일괄 부여 대신 실제 파일 변경·명령별로 승인합니다." });
        return true;
      case "mcpServer/elicitation/request": {
        const p = req.params;
        const reply = (action: "accept" | "decline" | "cancel", content: Record<string, string> | null = null) =>
          this.server.respond(req.id, { action, content, _meta: null });
        // This approval UI cannot collect credentials, arbitrary forms or URL authentication.
        const schema = p.mode === "form" ? p.requestedSchema : null;
        const content: Record<string, string> = {};
        let supported = !!schema && schema.type === "object" && !!schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
          && (schema.required === undefined || Array.isArray(schema.required) && schema.required.every(k => typeof k === "string"));
        for (const key of supported ? schema?.required ?? [] : []) {
          const field = schema?.properties?.[key];
          const choices = field && typeof field === "object" && "enum" in field && Array.isArray(field.enum) ? field.enum : [];
          const once = choices?.find((value: unknown) => typeof value === "string" && /^(once|allow_once|approve_once|accept_once)$/.test(value));
          if (typeof once !== "string") { supported = false; break; }
          Object.defineProperty(content, key, { value: once, enumerable: true });
        }
        if (!supported || this.opts.readOnly || this.noWrites) {
          reply("decline");
          this.host.emit({ type: "notice", text: `앱 접근 요청을 처리할 수 없습니다 (${p.serverName}, ${p.mode}). 읽기 전용 여부와 요청 양식을 확인하세요.` });
          return true;
        }
        void Promise.resolve().then(() => this.host.approve({
          title: "Computer Use · 앱 접근",
          detail: `${p.serverName}\n${p.message}`,
          key: `elicitation:${p.serverName}:${p.message}`,
          userOnly: true,
        })).then(result => reply(result.cancelled ? "cancel" : result.verdict === "deny" ? "decline" : "accept", result.verdict === "deny" || !Object.keys(content).length ? null : content))
          .catch(() => reply("cancel"));
        return true;
      }
      default:
        return false;
    }
  }

  onNotification(n: ServerNotification) {
    switch (n.method) {
      case "thread/tokenUsage/updated": {
        if (!this._running || (this.turnId && this.turnId !== n.params.turnId)) break;
        const { total, last } = n.params.tokenUsage;
        const fields = ["inputTokens", "outputTokens", "cachedInputTokens", "cacheWriteInputTokens"] as const;
        const reset = this.tokenBase && fields.some((k) => total[k] < this.tokenBase![k]);
        const approximate = !this.tokenBase || !!reset || this.metrics?.approximate;
        if (!this.tokenBase || reset) this.tokenBase = Object.fromEntries(fields.map((k) => [k, Math.max(0, total[k] - last[k])])) as unknown as TokenCounts;
        this.tokenTotal = { ...total };
        const counts = Object.fromEntries(fields.map((k) => [k, Math.max(0, total[k] - this.tokenBase![k])])) as unknown as TokenCounts;
        this.metrics = { ...counts, turnId: n.params.turnId, elapsedMs: Date.now() - this.startedAt, model: this.opts.model, reasoningEffort: this.turnEffort, approximate, total, nativeId: this.threadId ?? undefined };
        this.host.emit({ type: "agent_usage", metrics: this.metrics });
        break;
      }
      case "item/agentMessage/delta":
        this.host.emit({ type: "text_delta", text: n.params.delta });
        break;
      case "item/commandExecution/outputDelta":
      case "item/fileChange/outputDelta":
        if (this._running && (!this.turnId || n.params.turnId === this.turnId))
          this.host.emit({ type: "tool_progress", id: n.params.itemId, delta: n.params.delta.slice(-1200) });
        break;
      case "item/started":
        this.onItem(n.params.item, false);
        break;
      case "item/completed":
        this.onItem(n.params.item, true);
        break;
      case "turn/started":
        this.turnKnown(n.params.turn.id);
        break;
      case "turn/plan/updated":
        // Codex's native update_plan checklist → plan card.
        this.host.emit({
          type: "plan_update",
          steps: n.params.plan.map((p) => ({ title: p.step, status: p.status })),
          explanation: n.params.explanation ?? undefined,
        });
        break;
      case "turn/completed": {
        const t = n.params.turn;
        if (this.turnId && t.id !== this.turnId) break;
        this._running = false;
        if (this.metrics) this.host.emit({ type: "agent_usage", metrics: { ...this.metrics, elapsedMs: Date.now() - this.startedAt } });
        this.turnId = undefined;
        this.host.emit({ type: "turn_end", ok: t.status === "completed" && !this.imageFailure, interrupted: t.status === "interrupted", error: this.imageFailure ?? t.error?.message });
        this.finishTurn({
          text: this.turnText.trim(),
          files: [...this.turnFiles],
          status: t.status === "inProgress" || this.imageFailure ? "failed" : t.status,
          error: this.imageFailure ?? t.error?.message,
        });
        break;
      }
      case "error":
        if (!n.params.willRetry) this.host.emit({ type: "error", message: n.params.error.message });
        break;
    }
  }

  private onItem(item: ThreadItem, done: boolean) {
    switch (item.type) {
      case "webSearch": {
        if (!done || !this.opts.publicWebResearch || !this.host.webSource) break;
        if (item.action && "url" in item.action && item.action.url) this.host.webSource(item.action.url, { kind: "page" });
        // Some app-server releases deliver page opens in a completed result list instead of an action URL.
        const results = (item as ThreadItem & { results?: unknown }).results;
        if (!Array.isArray(results)) break;
        for (const result of results.slice(0, 24)) {
          if (result?.type !== "text_result" || typeof result.url !== "string") continue;
          const opened = typeof result.ref_id === "string" && /^turn\d+view\d+$/.test(result.ref_id);
          this.host.webSource(result.url, { kind: opened ? "page" : "search",
            title: typeof result.title === "string" ? result.title.slice(0, 150) : undefined,
            snippet: typeof result.snippet === "string" ? result.snippet.slice(0, 900) : undefined });
        }
        break;
      }
      case "imageGeneration": {
        if (!done) {
          this.host.emit({ type: "image_generation", id: item.id, status: "running", prompt: item.revisedPrompt ?? undefined });
          break;
        }
        try {
          if (item.failure || item.status === "failed" || item.status === "cancelled")
            throw new Error(item.failure?.type ?? `이미지 생성 ${item.status}`);
          const attachment = this.host.image?.({ id: item.id, path: item.savedPath, base64: item.result });
          if (!attachment) throw new Error("이미지 결과 파일을 저장하지 못했습니다.");
          this.turnFiles.add(attachment.path);
          this.host.emit({ type: "image_generation", id: item.id, status: "done", prompt: item.revisedPrompt ?? undefined, attachment });
        } catch (e) {
          this.imageFailure = e instanceof Error ? e.message : String(e);
          this.host.emit({ type: "image_generation", id: item.id, status: "error", error: this.imageFailure });
        }
        break;
      }
      case "collabAgentToolCall":
      case "subAgentActivity":
        if (!done) {
          this.host.emit({ type: "error", message: "앱 외부의 내부 작업자 호출이 감지되었습니다. 이 호출의 전체 대화는 앱에 저장되지 않습니다. 앱의 spawn/ask를 사용하세요." });
          void this.stop();
        }
        break;
      case "agentMessage":
        if (done && item.text) {
          this.turnText = item.text; // the last message of a turn is its answer
          this.host.emit({ type: "text", text: item.text });
        }
        break;
      case "commandExecution":
        if (!done) this.host.emit({ type: "tool_call", id: item.id, name: "명령", input: innerCommand(item.command) });
        else
          this.host.emit({
            type: "tool_result",
            id: item.id,
            ok: item.status === "completed" && (item.exitCode ?? 0) === 0,
            output: item.status === "declined" ? "(거부됨)" : (item.aggregatedOutput ?? ""),
          });
        break;
      case "fileChange": {
        const diffs = toDiffs(item.changes);
        this.fileItems.set(item.id, diffs);
        if (!done) this.host.emit({ type: "tool_call", id: item.id, name: "파일 변경", input: diffs.map((d) => d.path).join("\n"), diffs });
        if (done) {
          if (item.status === "completed") for (const d of diffs) {
            this.turnFiles.add(d.path);
            if (d.movePath) this.turnFiles.add(d.movePath);
          }
          this.host.emit({ type: "tool_result", id: item.id, ok: item.status === "completed", output: item.status === "completed" ? "파일 변경 적용" : "파일 변경 미적용" });
          this.host.emit({ type: "file_change", id: item.id, files: diffs, ok: item.status === "completed" });
        }
        break;
      }
      case "mcpToolCall":
        if (!done)
          this.host.emit({ type: "tool_call", id: item.id, name: `${item.server}.${item.tool}`, input: JSON.stringify(item.arguments, null, 2) });
        else
          this.host.emit({
            type: "tool_result",
            id: item.id,
            ok: !item.error,
            output: item.error ? JSON.stringify(item.error) : JSON.stringify(item.result?.content ?? []),
          });
        break;
    }
  }

  onServerExit(why: string) {
    this.approvals.clear();
    if (this._running) {
      this._running = false;
      this.host.emit({ type: "error", kind: "process", message: why });
      this.host.emit({ type: "turn_end", ok: false, error: why });
      this.finishTurn({ text: this.turnText, files: [...this.turnFiles], status: "failed", error: why });
    }
  }

  async dispose(): Promise<void> {
    if (this.threadId) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Error("Codex 대화 구독 해제 응답 시간이 초과되었습니다.");
      try {
        if (this.server.loaded.has(this.threadId)) await Promise.race([
          this.server.request("thread/unsubscribe", { threadId: this.threadId }),
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(timeout), CODEX_DISPOSE_TIMEOUT_MS); }),
        ]).catch(async error => {
          if (error !== timeout) throw error;
          // A deadline alone is insufficient: account directories must outlive the server.
          await this.server.dispose(true);
        });
      } finally {
        clearTimeout(timer);
        this.server.detach(this.threadId);
        this.server.loaded.delete(this.threadId);
      }
    }
  }

  /**
   * The app-server is shared by every thread of this account and is never closed here: the turn must
   * be confirmed stopped (recover) and the thread released by the server within the deadline. A late
   * or failed answer rejects (the switch is held) and keeps the thread attached so a retry can finish.
   */
  async closeStrict(timeoutMs = CODEX_DISPOSE_TIMEOUT_MS): Promise<void> {
    if (this._running) await this.recover();
    if (this._running) throw new Error("Codex 작업 중지를 확인하지 못했습니다.");
    if (!this.threadId) return;
    if (!this.server.processAlive) {
      // The server already exited: nothing of this thread is running any more.
      this.server.detach(this.threadId);
      this.server.loaded.delete(this.threadId);
      return;
    }
    if (this.server.loaded.has(this.threadId)) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          this.server.request("thread/unsubscribe", { threadId: this.threadId }),
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Codex 대화 해제 응답을 제한 시간 안에 받지 못했습니다. 공유 서버는 유지하고 전환을 보류합니다.")), timeoutMs); }),
        ]);
      } finally { clearTimeout(timer); }
    }
    this.server.detach(this.threadId);
    this.server.loaded.delete(this.threadId);
  }

  async recover(): Promise<void> {
    if (this._running) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let ended!: (result: CodexTurnResult) => void;
      const end = new Promise<void>(resolve => { ended = () => resolve(); this.turnWaiters.push(ended); });
      try {
        // This app-server is shared: a silent sibling must never terminate the other threads.
        await Promise.race([
          this.stop().then(() => end),
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Codex 작업 중지 완료를 확인하지 못했습니다. 공유 서버와 기존 쓰기 범위를 유지합니다.")), CODEX_DISPOSE_TIMEOUT_MS); }),
        ]);
      } finally {
        clearTimeout(timer);
        this.turnWaiters = this.turnWaiters.filter(waiter => waiter !== ended);
      }
    }
    // Keep the idle native session attached; the next assignment can resume it safely.
  }

  async archive(): Promise<void> {
    if (!this.opts.workerSession || !this.threadId || this._running) return;
    // New logs are buffered until the first turn ends; naming earlier can hit an empty rollout.
    await this.server.request("thread/name/set", { threadId: this.threadId, name: this.opts.workerSession.name })
      .catch((error) => this.host.emit({ type: "notice", text: `Codex 작업자 이름 저장 실패: ${error instanceof Error ? error.message : String(error)}` }));
    if (this.server.loaded.has(this.threadId)) await this.server.request("thread/unsubscribe", { threadId: this.threadId });
    this.server.loaded.delete(this.threadId);
    await this.server.request("thread/archive", { threadId: this.threadId });
  }
}
