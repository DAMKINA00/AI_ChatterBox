// Claude Code driver: one long-lived `claude -p` stream-json process per chat.
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { bridgeServerConfig, textResult, type LocalBridge } from "../local-bridge";
import { claudeToolDiffs, claudeToolPaths } from "../diffs";
import { READ_ONLY_TOOLS } from "../approvals";
import { isReadCommand } from "../execution-policy";
import { closeConfirmed, readLines, shutdown } from "../proc";
import { fileNote, IMAGE_MIMES, MAX_IMAGE_BYTES, type AgentDriver, type AgentInput, type DriverHost, type DriverOptions } from "./types";
import { ClaudeSessionArchive } from "./claude-archive";
import { bridgeConnected, bridgeDenyNotice, findBridgeDenyRules, missingBridgeTools } from "../claude-settings";

const AUTH_HINT =
  "Claude Code에 로그인되어 있지 않습니다. 터미널에서 claude 를 실행하고 /login 으로 로그인한 뒤 다시 시도하세요.";

/** Read-only tools Claude's default permission mode already allows; never routed to us. */
const SHELL_TOOLS = new Set(["Bash", "PowerShell"]);
const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
export const NATIVE_AGENT_TOOLS = ["Agent", "Task", "TeamCreate", "TeamDelete", "SendMessage"];

interface PermissionRequest {
  tool_name: string;
  input: unknown;
  tool_use_id?: string;
}
type PermissionResult = { behavior: "allow"; updatedInput: unknown } | { behavior: "deny"; message: string };

export interface ClaudeEnv {
  bridge: LocalBridge;
  bridgeScript: string;
  tmpDir: string;
  /** Extra MCP servers to load (e.g. the orchestrator's consult tools). */
  mcpServers?: () => Record<string, unknown>;
  /** Tools the CLI must not use in this session. */
  disallowedTools?: string[];
  /** Tools allowed without a permission prompt (the orchestrator's consult tools). */
  allowedTools?: string[];
  /** Built-in tool set (--tools); [] = no tools at all (the approval judge). */
  tools?: string[];
  /** Load only our MCP servers, not the user's. */
  strictMcp?: boolean;
  /** Suppress user hooks for tool-free, one-shot helpers. Managed policy still applies. */
  disableHooks?: boolean;
  extraArgs?: string[];
  /** Bridge tools this session must see; a session start without them is reported (deny rules). */
  expectedTools?: () => string[];
  /** Scope of the one-time missing-tool warning (the chat). */
  warnKey?: string;
}

/** Missing bridge tool warnings already shown, per chat, rule files and tools. */
const warnedBridge = new Set<string>();

export class ClaudeDriver implements AgentDriver {
  private startedAt = 0;
  private metricsTurnId = "";
  readonly agent = "claude" as const;
  private child?: ChildProcess;
  private nativeId: string | null;
  private _running = false;
  private stopping = false;
  private noWrites = false;
  private bridgeKey?: string;
  private readonly coordinatorTools?: string[];
  private toolInputs = new Map<string, { name: string; input: any }>();
  private canSteer = false;
  private pendingSteers = new Set<string>();
  /** Every process this driver started that has not reported its exit yet (closeStrict checks them all). */
  private processes = new Set<ChildProcess>();
  private closed = false;

  constructor(
    private opts: DriverOptions,
    private env: ClaudeEnv,
    private host: DriverHost,
  ) {
    this.nativeId = opts.nativeId;
    if (opts.bridgeOnly) {
      // A coordinator delegates through the app, never through built-in tools.
      if (!opts.readOnly || !env.strictMcp || env.tools?.length !== 0)
        throw new Error("프로젝트 대화에는 전용 도구 설정이 필요합니다.");
      this.coordinatorTools = (env.expectedTools?.() ?? []).filter(name => name.startsWith("mcp__chatterbox_bridge__"));
    }
  }

  get running() {
    return this._running;
  }

  /**
   * Warns when a session whose bridge server connected still lacks some bridge tools (Claude deny rules),
   * once per chat (env.warnKey) and finding: every worker of the chat starts its own session.
   */
  private checkBridgeTools(sessionTools: unknown, mcpServers: unknown) {
    const expected = this.env.expectedTools?.() ?? [];
    if (!expected.length || !bridgeConnected(mcpServers)) return;
    const missing = missingBridgeTools(sessionTools, expected);
    if (!missing.length) return;
    let rules: ReturnType<typeof findBridgeDenyRules> = [];
    try { rules = findBridgeDenyRules(this.opts.cwd); } catch { /* the notice still names the missing tools */ }
    const key = `${this.env.warnKey ?? this.opts.cwd}|${rules.map((r) => r.file).join(",")}|${missing.join(",")}`;
    if (warnedBridge.has(key)) return;
    const notice = bridgeDenyNotice(missing, rules);
    if (!notice) return;
    warnedBridge.add(key);
    this.host.emit({ type: "notice", text: notice });
  }

  private start(): ChildProcess {
    if (this.opts.workerSession && this.nativeId) this.archiveStore().restore(this.nativeId);
    const { key, url } = this.env.bridge.register({
      tools: [
        {
          name: "approve",
          description: "AI_ChatterBox permission prompt: asks the user to allow or deny a tool call",
          inputSchema: {
            type: "object",
            properties: { tool_name: { type: "string" }, input: { type: "object" }, tool_use_id: { type: "string" } },
            required: ["tool_name", "input"],
          },
        },
      ],
      call: async (_name, args) => textResult(JSON.stringify(await this.onPermission(args as PermissionRequest))),
    });
    this.bridgeKey = key;
    const mcpFile = join(this.env.tmpDir, `mcp-${key}.json`);
    writeFileSync(
      mcpFile,
      JSON.stringify({
        mcpServers: {
          chatterbox_approver: bridgeServerConfig(this.env.bridgeScript, url),
          ...(this.env.mcpServers?.() ?? {}),
        },
      }),
      "utf8",
    );
    const args = [
      "-p",
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--mcp-config", mcpFile,
      "--permission-prompt-tool", "mcp__chatterbox_approver__approve",
      // Claude's plan mode also blocks handing work to a separate chat.
      "--permission-mode", !this.coordinatorTools && (this.noWrites || this.opts.readOnly) ? "plan" : "default",
      // Ask rules precede user allow rules. Keep every mutation behind the app's current policy.
      "--settings", JSON.stringify({ permissions: { ask: [...WRITE_TOOLS, ...SHELL_TOOLS] }, ...(this.env.disableHooks ? { disableAllHooks: true } : {}) }),
    ];
    if (this.opts.model) args.push("--model", this.opts.model);
    if (this.opts.effort) args.push("--effort", this.opts.effort);
    if (this.opts.workerSession) args.push("--name", this.opts.workerSession.name);
    if (this.opts.instructions) args.push("--append-system-prompt", this.opts.instructions);
    const disallowed = [...NATIVE_AGENT_TOOLS, ...(this.env.disallowedTools ?? []), ...(this.noWrites ? [...WRITE_TOOLS] : [])];
    if (disallowed.length) args.push("--disallowedTools", disallowed.join(","));
    const allowed = this.coordinatorTools ?? this.env.allowedTools;
    if (allowed?.length) args.push("--allowedTools", allowed.join(","));
    if (this.env.tools) args.push("--tools", this.env.tools.join(","));
    if (this.env.strictMcp) args.push("--strict-mcp-config");
    if (this.env.extraArgs) args.push(...this.env.extraArgs);
    if (this.nativeId) args.push("--resume", this.nativeId);

    const child = spawn(this.opts.exePath, args, {
      cwd: this.opts.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      // Approvals and consults can take a long time; don't let MCP calls time out.
      env: { ...process.env, ...this.opts.accountEnv, MCP_TOOL_TIMEOUT: String(24 * 3600 * 1000), ...(this.opts.effort ? { CLAUDE_CODE_EFFORT_LEVEL: this.opts.effort } : {}) },
    });
    this.processes.add(child);
    child.once("exit", () => this.processes.delete(child));
    child.stderr!.setEncoding("utf8");
    let stderr = "";
    child.stderr!.on("data", (d: string) => (stderr = (stderr + d).slice(-4000)));
    readLines(child, (line) => this.onLine(line));
    child.on("error", (e) => {
      // A process that never started has nothing to end.
      if (child.pid === undefined) this.processes.delete(child);
      this.env.bridge.unregister(key);
      if (this.child !== child) return;
      this.child = undefined;
      const running = this._running;
      this._running = false;
      this.pendingSteers.clear();
      const message = `claude 실행 실패: ${e.message}`;
      this.host.emit({ type: "error", kind: "process", message });
      if (running) this.host.emit({ type: "turn_end", ok: false, error: message, interrupted: this.stopping });
      this.stopping = false;
    });
    child.on("exit", (code) => {
      this.env.bridge.unregister(key);
      if (this.child !== child) return;
      this.child = undefined;
      if (this._running) {
        this._running = false;
        if (this.stopping) this.host.emit({ type: "turn_end", ok: false, interrupted: true });
        else {
          this.host.emit({ type: "error", kind: "process", message: `claude 프로세스가 종료됨 (code ${code}) ${stderr.trim().slice(-800)}` });
          this.host.emit({ type: "turn_end", ok: false, error: `exit ${code}` });
        }
      }
      this.stopping = false;
    });
    return child;
  }

  private onLine(line: string) {
    if (!line.trim()) return;
    let ev: any;
    try {
      ev = JSON.parse(line);
    } catch {
      return;
    }
    switch (ev.type) {
      case "system":
        if (ev.subtype === "init") {
          const v = String(ev.claude_code_version ?? "").match(/^(\d+)\.(\d+)\.(\d+)/);
          this.canSteer = !!v && (Number(v[1]) > 2 || (Number(v[1]) === 2 && (Number(v[2]) > 1 || Number(v[2]) === 1 && Number(v[3]) >= 286)));
          this.checkBridgeTools(ev.tools, ev.mcp_servers);
        }
        if (ev.subtype === "init" && ev.session_id && ev.session_id !== this.nativeId) {
          this.nativeId = ev.session_id;
          this.host.nativeId(ev.session_id);
        }
        break;
      case "stream_event": {
        const e = ev.event;
        if (ev.parent_tool_use_id) break;
        if (e?.type === "content_block_delta" && e.delta?.type === "text_delta")
          this.host.emit({ type: "text_delta", text: e.delta.text });
        const block = e?.type === "content_block_start" ? e.content_block : undefined;
        if (block?.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string")
          this.host.emit({ type: "tool_progress", id: block.id, name: block.name });
        break;
      }
      case "tool_progress": {
        if (!this._running || ev.parent_tool_use_id || typeof ev.tool_use_id !== "string" || typeof ev.tool_name !== "string"
          || !Number.isFinite(ev.elapsed_time_seconds)) break;
        this.host.emit({ type: "tool_progress", id: ev.tool_use_id, name: ev.tool_name, elapsedSeconds: Math.max(0, Math.floor(ev.elapsed_time_seconds)) });
        break;
      }
      case "assistant": {
        if (ev.error === "authentication_failed") {
          this.host.emit({ type: "error", kind: "auth", message: AUTH_HINT });
          break;
        }
        if (ev.parent_tool_use_id) break; // sub-agent traffic is summarized by its Task tool result
        for (const c of ev.message?.content ?? []) {
          if (c.type === "text" && c.text) this.host.emit({ type: "text", text: c.text });
          else if (c.type === "tool_use") {
            this.toolInputs.set(c.id, { name: c.name, input: c.input });
            // Claude's native checklist → plan card.
            if (c.name === "TodoWrite" && Array.isArray(c.input?.todos)) {
              this.host.emit({
                type: "plan_update",
                steps: c.input.todos.map((t: any) => ({
                  title: String(t.content ?? t.activeForm ?? ""),
                  status: t.status === "completed" ? "completed" : t.status === "in_progress" ? "inProgress" : "pending",
                })),
              });
              continue;
            }
            this.host.emit({
              type: "tool_call",
              id: c.id,
              name: c.name,
              input: formatInput(c.name, c.input),
              diffs: claudeToolDiffs(c.name, c.input, this.opts.cwd),
            });
          }
        }
        break;
      }
      case "user":
        if (ev.parent_tool_use_id) break;
        for (const c of ev.message?.content ?? []) {
          if (c.type !== "tool_result") continue;
          const out = typeof c.content === "string" ? c.content : (c.content ?? []).map((x: any) => x.text ?? "").join("\n");
          this.host.emit({ type: "tool_result", id: c.tool_use_id, ok: !c.is_error, output: out });
        }
        break;
      case "rate_limit_event": {
        const w = ev.rate_limit_info?.unifiedWindows ?? {};
        // utilization is 0–1
        const win = (x: any) => (x && typeof x.utilization === "number" ? { usedPercent: x.utilization * 100, resetsAt: x.resetsAt } : undefined);
        const fiveHour = win(w.five_hour);
        const weekly = win(w.seven_day);
        if (fiveHour || weekly) this.host.usage?.({ claude: { fiveHour, weekly } });
        break;
      }
      case "result": {
        for (const id of ev.user_message_uuids ?? [ev.user_message_uuid]) this.pendingSteers.delete(id);
        if (ev.usage) {
          const u = ev.usage;
          const number = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0;
          const cached = number(u.cache_read_input_tokens), written = number(u.cache_creation_input_tokens);
          this.host.emit({ type: "agent_usage", metrics: {
            turnId: this.metricsTurnId, inputTokens: number(u.input_tokens) + cached + written, outputTokens: number(u.output_tokens),
            cachedInputTokens: cached, cacheWriteInputTokens: written, elapsedMs: Date.now() - this.startedAt, model: this.opts.model, reasoningEffort: this.opts.effort || undefined,
          } });
        }
        // A priority=now input can interrupt the current answer before starting its continuation.
        // Do not report the entire app instruction complete while such an input is still pending.
        if (this.pendingSteers.size && !this.stopping) return;
        this.pendingSteers.clear();
        this._running = false;
        const interrupted = this.stopping;
        this.stopping = false;
        if (ev.is_error && !interrupted) {
          const msg = String(ev.result ?? ev.terminal_reason ?? "error");
          if (/log ?in/i.test(msg)) this.host.emit({ type: "error", kind: "auth", message: AUTH_HINT });
          this.host.emit({ type: "turn_end", ok: false, error: msg });
        } else this.host.emit({ type: "turn_end", ok: !interrupted, interrupted });
        break;
      }
    }
  }

  private async onPermission(req: PermissionRequest): Promise<PermissionResult> {
    // Claude can prompt even for an allowed MCP tool. The local bridge still checks
    // the active instruction, project, target, attachments and duplicate dispatches.
    if (this.coordinatorTools) {
      if (this._running && !this.stopping && !this.closed && this.coordinatorTools.includes(req.tool_name))
        return { behavior: "allow", updatedInput: req.input };
      return { behavior: "deny", message: "프로젝트 대화에서는 채팅 조회·배정과 사용자 질문만 가능합니다." };
    }
    const input: any = req.input ?? {};
    const command = SHELL_TOOLS.has(req.tool_name) && typeof input.command === "string" ? input.command : undefined;
    if ((this.noWrites || this.opts.readOnly) && (WRITE_TOOLS.has(req.tool_name) || (command && !isReadCommand(command))))
      return { behavior: "deny", message: "명시적인 읽기 전용 요청에서는 파일 수정이나 변경 명령을 실행할 수 없습니다." };
    const { verdict, reason } = await this.host.approve({
      title: req.tool_name,
      detail: command ?? formatInput(req.tool_name, input),
      reason: typeof input.description === "string" ? input.description : undefined,
      key: command ? `${req.tool_name}:${firstWord(command)}` : req.tool_name,
      command,
      paths: claudeToolPaths(input),
      diffs: claudeToolDiffs(req.tool_name, input, this.opts.cwd),
      readOnly: READ_ONLY_TOOLS.has(req.tool_name),
      writes: WRITE_TOOLS.has(req.tool_name),
      ...(req.tool_use_id ? { toolId: req.tool_use_id } : {}),
    });
    return verdict === "deny"
      ? { behavior: "deny", message: reason ?? "AI_ChatterBox에서 거부되었습니다." }
      : { behavior: "allow", updatedInput: req.input };
  }

  async send(input: AgentInput): Promise<void> {
    if (this._running) throw new Error("이전 응답이 아직 진행 중입니다.");
    this.startedAt = Date.now();
    this.metricsTurnId = randomUUID();
    if (this.noWrites !== !!input.noWrites) {
      await this.dispose();
      this.noWrites = !!input.noWrites;
    }
    if (this.closed) throw new Error("종료된 Claude 세션입니다.");
    if (!this.child) this.child = this.start();
    this._running = true;
    this.writeInput(input);
  }

  private writeInput(input: AgentInput, immediateId?: string) {
    const images = input.attachments.filter((a) => IMAGE_MIMES.has(a.mime) && a.size <= MAX_IMAGE_BYTES);
    const others = input.attachments.filter((a) => !images.includes(a));
    const content: unknown[] = images.map((a) => ({
      type: "image",
      source: { type: "base64", media_type: a.mime, data: readFileSync(a.path).toString("base64") },
    }));
    content.push({ type: "text", text: (input.text || "(첨부 파일을 확인해 주세요)") + fileNote(others) });
    const msg = { type: "user", message: { role: "user", content }, parent_tool_use_id: null,
      ...(immediateId ? { uuid: immediateId, priority: "now", origin: { kind: "human" }, client_composed: true } : {}) };
    if (!this.child?.stdin?.writable) throw new Error("Claude 입력 연결이 닫혔습니다.");
    this.child.stdin.write(JSON.stringify(msg) + "\n", "utf8");
  }

  async steer(input: AgentInput): Promise<boolean> {
    if (!this._running || !this.child?.stdin?.writable || this.stopping || !this.canSteer) return false;
    const id = randomUUID();
    this.pendingSteers.add(id);
    try { this.writeInput(input, id); }
    catch (error) { this.pendingSteers.delete(id); throw error; }
    return true;
  }

  async stop(): Promise<void> {
    if (!this._running || !this.child) return;
    this.stopping = true;
    const req = { type: "control_request", request_id: randomUUID(), request: { subtype: "interrupt", cancel_queued: true } };
    this.child.stdin!.write(JSON.stringify(req) + "\n", "utf8");
    // If the CLI ignores the interrupt, end the process; the next send resumes the session.
    const child = this.child;
    setTimeout(() => {
      if (this._running && this.stopping && this.child === child) void shutdown(child, 1000);
    }, 5000);
  }

  async dispose(): Promise<void> {
    const child = this.child;
    this.child = undefined;
    this._running = false;
    this.pendingSteers.clear();
    this.canSteer = false;
    if (child) await shutdown(child);
    if (this.bridgeKey) this.env.bridge.unregister(this.bridgeKey);
  }

  async closeStrict(): Promise<void> {
    this.closed = true;
    this.child = undefined;
    this._running = false;
    this.pendingSteers.clear();
    this.canSteer = false;
    // Includes processes an earlier ordinary dispose/stop left without a confirmed exit.
    const results = await Promise.allSettled([...this.processes].map(child => closeConfirmed(child).then(() => { this.processes.delete(child); })));
    const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (failed) throw failed.reason;
    if (this.bridgeKey) this.env.bridge.unregister(this.bridgeKey);
  }

  async archive(): Promise<void> {
    if (!this.opts.workerSession || !this.nativeId || this._running) return;
    await this.dispose();
    this.archiveStore().archive(this.nativeId);
  }

  /** The transcripts live in the account's own configuration directory. */
  private archiveStore() {
    return new ClaudeSessionArchive(this.opts.accountEnv?.CLAUDE_CONFIG_DIR || undefined);
  }

  /** Model the process was started with; a different one needs a restart (resume keeps the session). */
  get model() {
    return this.opts.model;
  }
}

/**
 * Claude's rate-limit usage without a model turn: the local "/usage" command answers from the CLI
 * (0 tokens). Returns its text, or null.
 */
export async function claudeUsageText(exePath: string, cwd: string, env: Record<string, string> = {}): Promise<string | null> {
  const child = spawn(
    exePath,
    ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--tools", "", "--strict-mcp-config", "--no-session-persistence"],
    { cwd, stdio: ["pipe", "pipe", "ignore"], windowsHide: true, env: { ...process.env, ...env } },
  );
  try {
    return await new Promise<string | null>((resolve) => {
      const t = setTimeout(() => resolve(null), 30000);
      readLines(child, (l) => {
        try {
          const ev = JSON.parse(l);
          if (ev.type === "result") {
            clearTimeout(t);
            resolve(typeof ev.result === "string" ? ev.result : null);
          }
        } catch {
          // ignore
        }
      });
      child.on("error", () => resolve(null));
      child.stdin!.write(JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: "/usage" }] } }) + "\n");
    });
  } finally {
    await shutdown(child, 2000);
  }
}

/** Model list from the CLI itself (stream-json control_request "initialize" → response.models). */
export async function listClaudeModels(exePath: string, cwd: string, env: Record<string, string> = {}): Promise<{ value: string; displayName: string; description?: string; supportsEffort?: boolean; supportedEffortLevels?: string[] }[]> {
  const child = spawn(exePath, ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"], {
    cwd,
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
    env: { ...process.env, ...env },
  });
  try {
    const models = await new Promise<any[]>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("claude model list timeout")), 20000);
      readLines(child, (l) => {
        try {
          const ev = JSON.parse(l);
          if (ev.type === "control_response") {
            clearTimeout(t);
            resolve(ev.response?.response?.models ?? []);
          }
        } catch {
          // ignore
        }
      });
      child.on("error", reject);
      child.stdin!.write(JSON.stringify({ type: "control_request", request_id: "models", request: { subtype: "initialize" } }) + "\n");
    });
    return models.filter((m) => m.value && m.value !== "default");
  } finally {
    await shutdown(child, 2000);
  }
}

function firstWord(cmd: string) {
  return cmd.trim().split(/\s+/)[0]?.replace(/^["']|["']$/g, "") ?? "";
}

function formatInput(tool: string, input: any): string {
  if (input && typeof input === "object") {
    if (SHELL_TOOLS.has(tool) && typeof input.command === "string") return input.command;
    if (tool === "Write" && typeof input.file_path === "string") return input.file_path;
    if ((tool === "Edit" || tool === "MultiEdit") && typeof input.file_path === "string") return input.file_path;
    if (typeof input.file_path === "string" && Object.keys(input).length <= 3 && !("content" in input)) return input.file_path;
  }
  return JSON.stringify(input, null, 2);
}
