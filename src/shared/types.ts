// Types shared by main, preload and renderer.
import { isAIStudioModel } from "./aistudio";
import type { ProviderUsage } from "./usage";
import type { DeepSeekAction, DeepSeekBalance, DeepSeekInput, DeepSeekStatus } from "./deepseek";
import type { RemoteWebAction, RemoteWebInput, RemoteWebStatus } from "./remote-web";
import type { EventPage, PendingApproval } from "./event-page";
import type { RunStats } from "./run-stats";
import type { UsageHistoryQuery, UsageHistoryResult } from "./usage-history";

/** Rows of the run statistics panel (see renderer/src/lib/run-stats-view.ts). */
export interface RunStatsRows { total: RunStats; roles: { key: string; label: string; stats: RunStats }[]; consults: { key: string; label: string; stats: RunStats }[] }

export type AgentKind = "claude" | "codex" | "gemini" | "grok" | "deepseek";
/** Retired AI Studio and Web selections migrate to the native CLI. */
export const ANTIGRAVITY_MODEL = "gemini-4-argon-medium";
export const normalizeGeminiModel = (model: string): string => !model || isAIStudioModel(model) || model.startsWith("gemini-web-") || !model.startsWith("gemini-") || model === "gemini-pro" ? ANTIGRAVITY_MODEL : model;
export const normalizeOrchestratorModel = (model: string): OrchestratorModel => (model.startsWith("gemini:") ? `gemini:${normalizeGeminiModel(model.slice(7))}` : model) as OrchestratorModel;
export const GEMINI_WRITING_INSTRUCTIONS = "기본 글쓰기 담당은 Gemini다. 사용자가 다른 작업을 명시적으로 지정하면 해당 요청을 수행한다. 사용 가능한 도구만 사용하고, 없는 기능이나 실행하지 않은 결과를 꾸며내지 않는다.";

/** CLI account families. Codex uses the worker kind "gpt". */
export const CLI_ACCOUNT_KINDS = ["claude", "gpt", "gemini", "grok"] as const;
export type CliAccountKind = (typeof CLI_ACCOUNT_KINDS)[number];
export type CliAccountId = `${CliAccountKind}-${1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10}`;
export const MAX_CLI_ACCOUNTS = 10;

export function isCliAccountId(value: unknown): value is CliAccountId {
  return typeof value === "string" && /^(claude|gpt|gemini|grok)-([1-9]|10)$/.test(value);
}
export function cliAccountKindOf(id: CliAccountId): CliAccountKind {
  return id.slice(0, id.lastIndexOf("-")) as CliAccountKind;
}
export const defaultCliAccountId = (kind: CliAccountKind): CliAccountId => `${kind}-1`;
/** Account family of a CLI agent; null for agents without CLI accounts. */
export function cliAccountKindForAgent(agent: AgentKind): CliAccountKind | null {
  return agent === "claude" ? "claude" : agent === "codex" ? "gpt" : agent === "grok" ? "grok" : agent === "gemini" ? "gemini" : null;
}

export interface CliAccount {
  accountId: CliAccountId;
  kind: CliAccountKind;
  label: string;
  /** null = the CLI's own default directory (~/.claude, ~/.codex, ~/.grok); only `*-1`. */
  configDir: string | null;
  enabled: boolean;
  createdAt: number;
  auth?: { loggedIn: boolean; checkedAt: number; email?: string };
  usage?: ProviderUsage & { checkedAt: number };
}

export interface CliActivity { id: string; master: boolean }

export interface CliAccountStatus extends CliAccount {
  isDefault: boolean;
  authStatus: "authenticated" | "required" | "unknown";
  /** authStatus comes from a check made before this app run (not yet confirmed again). */
  authStale?: boolean;
  loginError?: string;
  /** Lowest remaining percent of the 5-hour and weekly windows; undefined when unknown or stale. */
  remainingPercent?: number;
  /** Busy count for account guards, including queued approval and council requests. */
  runningWorkers: number;
  /** Roles shown by the monitor, including assignments whose driver is switching accounts. */
  runningRoles?: CliActivity[];
}

/**
 * fixed: the policy account only. auto: the master picks by remaining usage. priority: the app
 * always starts from the first usable account of `order` and, when it fails (limit, sign-in,
 * no response), continues the same assignment on the next one.
 */
export type CliAccountMode = "fixed" | "auto" | "priority";
export const CLI_ACCOUNT_MODE_LABEL: Record<CliAccountMode, string> = { fixed: "특정 계정 지정", auto: "잔여 사용량 판단", priority: "계정 우선 할당" };
export interface CliAccountPolicy {
  mode: CliAccountMode;
  accountId?: CliAccountId;
  /** priority only: same-family accounts, most preferred first. Empty → accountId, then `*-1`. */
  order?: CliAccountId[];
}
export type CliAccountPolicies = Partial<Record<CliAccountKind, CliAccountPolicy>>;
export interface ResolvedCliAccount {
  kind: CliAccountKind;
  mode: CliAccountMode;
  accountId: CliAccountId;
  source: "explicit" | "project" | "global" | "default";
  /** priority: the effective account order (after the empty-list fallback). */
  order?: CliAccountId[];
  /** priority: why earlier accounts were passed over for this selection. */
  note?: string;
  /** priority: no account of the order is usable now; why, per account. */
  unavailable?: string;
}

/** Account order a priority policy tries: its list, or the policy account then `*-1` when empty. */
export function priorityOrder(kind: CliAccountKind, policy: Pick<CliAccountPolicy, "accountId" | "order"> | undefined): CliAccountId[] {
  const list: unknown[] = policy?.order?.length ? policy.order : [policy?.accountId, defaultCliAccountId(kind)];
  return [...new Set(list.filter((id): id is CliAccountId => isCliAccountId(id) && cliAccountKindOf(id) === kind))];
}

export interface TokenCounts {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
}
export interface AgentMetrics extends TokenCounts {
  turnId: string;
  elapsedMs: number;
  model?: string;
  /** The option sent to the CLI; provider-side policy can further cap it. */
  reasoningEffort?: string;
  approximate?: boolean;
  /** Native thread cumulative counters, used only as a resume baseline. */
  nativeId?: string;
  total?: TokenCounts;
}

export const AGENT_EXPRESSIONS = ["neutral", "thinking", "speaking", "happy", "confident", "surprised", "embarrassed", "worried", "sad", "angry", "tired", "waiting"] as const;
export type AgentExpression = (typeof AGENT_EXPRESSIONS)[number];
export function isAgentExpression(value: unknown): value is AgentExpression {
  return typeof value === "string" && (AGENT_EXPRESSIONS as readonly string[]).includes(value);
}

export const AGENT_LABEL: Record<AgentKind, string> = { claude: "클로드", codex: "지피티", gemini: "제미나이", grok: "그록", deepseek: "딥시크" };

/**
 * Who said / did something in a chat: "orch" = the master (마스터), or "w<agent id>" = a worker
 * (클로드 N호 / 지피티 N호). Workers are created and released by the master as the work needs.
 */
export type Role = "orch" | `w${number}`;

export const MASTER_LABEL = "마스터";

export type WorkerKind = "claude" | "gpt" | "gemini" | "grok" | "deepseek";
export const WORKER_KIND_LABEL: Record<WorkerKind, string> = { claude: "클로드", gpt: "지피티", gemini: "제미나이", grok: "그록", deepseek: "딥시크" };
export const WORKER_AGENT: Record<WorkerKind, AgentKind> = { claude: "claude", gpt: "codex", gemini: "gemini", grok: "grok", deepseek: "deepseek" };

export interface ChatAgent {
  id: number;
  chatId: number;
  /** Role key used in events: `w${id}` */
  key: Role;
  kind: WorkerKind;
  /** Stable per chat/kind; reactivation keeps the same worker identity and number. */
  number: number;
  /** "클로드 2호" */
  nickname: string;
  /** What the master spawned it for. */
  job: string;
  sessionId: string | null;
  /** Gemini web account explicitly selected by the master; absent on legacy/unbound workers. */
  /** CLI account explicitly assigned by the master; absent = project/global policy. */
  cliAccountId?: CliAccountId;
  /** CLI account that created `sessionId`; a different account never resumes it. */
  sessionAccountId?: CliAccountId;
  /** `createdAt` of that account when the session was made; -1 = the account was removed. */
  sessionAccountGeneration?: number;
  status: "active" | "released";
  createdAt: number;
}

export const workerKey = (id: number): Role => `w${id}`;
export const isWorkerKey = (r: string): r is `w${number}` => /^w\d+$/.test(r);

/** Display name for a role key. */
export function roleName(role: Role | null | undefined, agents: ChatAgent[] | undefined): string {
  if (!role || role === "orch") return MASTER_LABEL;
  return agents?.find((a) => a.key === role)?.nickname ?? "작업자";
}

/** "claude" | "gpt" | "orch" — for colors. */
export function roleTone(role: Role | null | undefined, agents: ChatAgent[] | undefined): "orch" | WorkerKind {
  if (!role || role === "orch") return "orch";
  return agents?.find((a) => a.key === role)?.kind ?? "claude";
}

/** Orchestrator model, encoded as "<agent>:<model id>", e.g. "claude:opus" or "codex:gpt-6-astra". */
export type OrchestratorModel = `${AgentKind}:${string}`;

/** The orchestrator model a chat uses (its own override, else the project's). */
export function chatOrchestrator(chat: { orchestratorModelOverride: string | null }, project: { settings: { orchestratorModel: string } }) {
  return parseOrchestrator(chat.orchestratorModelOverride ?? project.settings.orchestratorModel);
}

export function parseOrchestrator(m: string): { agent: AgentKind; model: string } {
  const i = m.indexOf(":");
  const prefix = m.slice(0, i);
  const agent: AgentKind = ["claude", "codex", "gemini", "grok", "deepseek"].includes(prefix) ? prefix as AgentKind : "claude";
  return { agent, model: agent === "gemini" ? normalizeGeminiModel(m.slice(i + 1)) : m.slice(i + 1) };
}

export interface ProjectSettings {
  claudeStrengths: string;
  claudeCautions: string;
  gptStrengths: string;
  gptCautions: string;
  geminiStrengths: string;
  geminiCautions: string;
  orchestratorModel: OrchestratorModel;
  /** Claude worker --model value (alias or id). */
  claudeModel: string;
  /** GPT worker model id (Codex model/list). */
  codexModel: string;
  /** Native Antigravity CLI model ID. */
  geminiModel: string;
  grokModel: string;
  grokStrengths: string;
  grokCautions: string;
  deepseekModel: string;
  deepseekStrengths: string;
  deepseekCautions: string;
  /** Empty/auto = model default for the master; auto = master chooses each worker assignment. */
  orchestratorEffort: string;
  claudeEffort: string;
  codexEffort: string;
  geminiEffort: string;
  grokEffort: string;
  deepseekEffort: string;
  /** Lead must get a Codex/Claude review before finishing code changes. */
  reviewGate: boolean;
  /** Planning reference for consults; does not stop unfinished work. */
  maxConsults: number;
  /** Planning reference for review round-trips. */
  maxReviews: number;
  /** Suggested worker counts; zero disables an optional provider. */
  maxClaudeWorkers: number;
  maxGptWorkers: number;
  maxGeminiWorkers: number;
  maxGrokWorkers: number;
  maxDeepseekWorkers: number;
  /** Who answers workers' approval requests. */
  approvalMode: ApprovalMode;
  /** Let the orchestrator also allow high-risk requests (otherwise they go to the user). */
  delegateHighRisk: boolean;
  /** Per-family CLI account policy; a missing family follows the app-wide policy. */
  accountPolicy?: CliAccountPolicies;
}

export type ApprovalMode = "orchestrator-all" | "orchestrator" | "user";
export const APPROVAL_MODE_LABEL: Record<ApprovalMode, string> = {
  "orchestrator-all": "전체 위험 승인",
  orchestrator: "마스터 자동 승인",
  user: "관리자 직접 승인",
};

export const MAX_CONSULTS = 999;
export const MAX_REVIEWS = 99;
/** Defaults for new projects and settings absent in older project records. */
export const DEFAULT_SETTINGS: ProjectSettings = {
  claudeStrengths: "기술 업무의 기본 담당. 소스 분석·원인 조사·구현·테스트·문서의 기술 검증과 파일 제작·모션그래픽·애니메이션 제작을 우선 배정합니다. 문서 본문과 대사 작성·문장 다듬기는 제미나이에게 맡깁니다.",
  claudeCautions: "이미지는 도구를 사용할 수 있는 지피티에게 맡깁니다. 중요한 버그·오류는 지피티와 각각 조사합니다. 사용 한도·작업량으로 지연되면 재배정합니다.",
  gptStrengths: "이미지 생성·편집, 중요한 버그·오류의 독립 조사 및 필요한 교차검증.",
  gptCautions: "일반 분석·구현·테스트·문서 파일 제작과 모션그래픽은 클로드 우선입니다. 글쓰기는 제미나이에게 맡깁니다. 이미지 도구가 필요하거나 교차검증의 필요성이 크거나 클로드가 실행 불가·과부하일 때 배정합니다.",
  orchestratorModel: "claude:opus",
  claudeModel: "opus",
  codexModel: "gpt-6-astra",
  geminiModel: ANTIGRAVITY_MODEL,
  grokModel: "",
  grokStrengths: "사용자가 지정한 작업, 조사·구현·이미지 생성과 동료 협업.",
  grokCautions: "실제 CLI·모델·도구 제공 여부를 확인하고 불가능한 기능은 실행한 것처럼 보고하지 않습니다.",
  deepseekModel: "deepseek-flash",
  deepseekStrengths: "사용자가 지정한 분석·코딩·테스트와 동료 협업.",
  deepseekCautions: "DeepSeek API 사용량은 별도 과금됩니다. 이미지·영상 생성은 지원하지 않습니다. 실제 도구 실행 결과만 보고합니다.",
  orchestratorEffort: "auto",
  claudeEffort: "auto",
  codexEffort: "auto",
  geminiEffort: "auto",
  grokEffort: "auto",
  deepseekEffort: "auto",
  geminiStrengths: "문장 다듬기, 대사·시나리오, 문서 작성·요약·번역을 우선 배정하며 명시적으로 지정한 다른 작업도 수행합니다.",
  geminiCautions: "Antigravity CLI는 승인과 작업 범위 안에서 로컬 도구를 사용합니다. 실제 CLI 계정에서 제공되는 모델과 도구만 사용합니다.",
  reviewGate: true,
  maxConsults: 100,
  maxReviews: 20,
  maxClaudeWorkers: 3,
  maxGptWorkers: 3,
  maxGeminiWorkers: 1,
  maxGrokWorkers: 3,
  maxDeepseekWorkers: 3,
  approvalMode: "orchestrator",
  delegateHighRisk: false,
};

export interface Project {
  id: number;
  name: string;
  folder: string;
  settings: ProjectSettings;
  createdAt: number;
  archived: boolean;
}

/** interrupted = the app was quit or crashed mid-run; the chat offers "이어서 진행". */
export type ChatStatus = "idle" | "working" | "approval" | "pausing" | "paused" | "done" | "error" | "interrupted";

export interface Chat {
  id: number;
  projectId: number;
  title: string;
  /** Orchestrator conversations, one per CLI (the project may switch the orchestrator's CLI). */
  orchClaudeSessionId: string | null;
  orchCodexThreadId: string | null;
  /** Worker conversations. */
  claudeSessionId: string | null;
  codexThreadId: string | null;
  /** Per-chat model overrides; null = follow the project. */
  orchestratorModelOverride: OrchestratorModel | null;
  claudeModelOverride: string | null;
  codexModelOverride: string | null;
  geminiModelOverride: string | null;
  grokModelOverride: string | null;
  deepseekModelOverride: string | null;
  orchestratorEffortOverride: string | null;
  claudeEffortOverride: string | null;
  codexEffortOverride: string | null;
  geminiEffortOverride: string | null;
  grokEffortOverride: string | null;
  deepseekEffortOverride: string | null;
  /** Per-chat approval mode; null = follow the project. */
  approvalModeOverride: ApprovalMode | null;
  goal: ChatGoal | null;
  status: ChatStatus;
  unread: boolean;
  archived: boolean;
  createdAt: number;
  lastActiveAt: number;
  /** Dedicated project-level routing conversation. Never a worker target. */
  projectCoordinator?: boolean;
  /** Unsent composer, hidden from chat lists until its first user message. */
  draft?: boolean;
  /** Persisted sidebar position, independent of message activity (higher first). */
  sidebarOrder?: number;
  /** Set on a chat branched from another conversation; stays valid after the source is deleted. */
  fork?: { sourceChatId: number; sourceEventId: number; sourceTitle: string; range: "through" | "from"; includeAttachments: boolean };
  /** Plan mode toggle: an idle send starts a read-only planning turn that ends in propose_plan. */
  planMode?: boolean;
}

/** through = the conversation up to and including the message; from = that message onward. */
export type ChatDeleteTarget = Pick<Chat, "id" | "title" | "createdAt" | "projectId">;

export interface ChatForkOptions {
  eventId: number;
  range: "through" | "from";
  includeAttachments: boolean;
}

export interface ReviewResult {
  verdict: "pass" | "changes_requested" | "inconclusive";
  /** What was reviewed (commit, working-tree description), as reported by the reviewer. */
  revision: string;
  summary: string;
  findings: Array<{ severity: "high" | "medium" | "low"; message: string; path?: string; line?: number }>;
  tests: Array<{ name: string; status: "passed" | "failed" | "not_run"; detail?: string }>;
}

export type ConsultKind = "implement" | "review" | "opinion" | "writing";
export type ConsultStatus = "running" | "done" | "error" | "stopped" | "limited";

export const CONSULT_KIND_LABEL: Record<ConsultKind, string> = { implement: "구현", review: "리뷰", opinion: "의견", writing: "글쓰기" };

export interface Consult {
  /** Requested by the master and actually applied, retained with this assignment. */
  requestedEffort?: string;
  effort?: string;
  /** Failed assignment this retry/reassignment replaces. */
  supersedes?: number;
  /** User instruction event id; absent in records before 0.3.2. */
  instructionId?: number;
  reason?: string;
  id: number;
  chatId: number;
  seq: number;
  fromRole: Role;
  toRole: Role;
  /** implement: path globs the worker may write (relative to the project folder). */
  scope: string[];
  kind: ConsultKind;
  request: string;
  responseSummary: string | null;
  filesChanged: string[];
  status: ConsultStatus;
  startedAt: number;
  endedAt: number | null;
  /** Structured result the reviewer itself submitted; absent = none submitted (never read as a pass). */
  review?: ReviewResult;
  /** Set when the app quit or crashed while this assignment ran (unlike a user stop). */
  interruptedBy?: "app_exit";
}

/** Which conversation an event belongs to; worker turns run on behalf of a consult carry its node. */
export type NodeId = Role | `consult:${number}`;

export interface AttachmentRef {
  id: number;
  name: string;
  mime: string;
  size: number;
  path: string;
}

export interface FileDiff {
  path: string;
  /** Rename destination; both source and destination must pass scope checks. */
  movePath?: string;
  kind: "add" | "update" | "delete";
  /** Unified diff text (may be empty when unknown). */
  diff: string;
}

export type Risk = "low" | "high";

export interface ApprovalRequest {
  id: string;
  role: Role;
  /** e.g. "Write", "명령 실행", "파일 변경" */
  title: string;
  /** Command line, path, or JSON of the input. */
  detail: string;
  reason?: string;
  risk: Risk;
  riskReason?: string;
  diffs?: FileDiff[];
  /** Why the orchestrator handed this one to the user. */
  judgeReason?: string;
}

export type ApprovalDecision = "once" | "chat" | "deny";

export type RoomMessageKind = "chat" | "result" | "system";

/** Normalized event stream. Every event also carries the agent that produced it (see TimelineEvent). */
export type AgentEvent =
  /**
   * Group chat line. kind is display provenance only (absent = a real message someone wrote):
   * "result" is the app's copy of a finished consult, "system" an app notice. Delivery to the team is the same.
   */
  | { type: "room_message"; from: Role; text: string; kind?: RoomMessageKind; consultId?: number; status?: ConsultStatus }
  | { type: "peer_message"; from: Role; to: Role; text: string }
  | { type: "artifacts"; paths: string[] }
  | { type: "agent_usage"; metrics: AgentMetrics }
  | { type: "dispatch"; brief?: string; instructionId: number; mode: "direct" | "delegated"; reason: string; dualInvestigation?: boolean; reviewReason?: string }
  | { type: "image_generation"; id: string; status: "running" | "done" | "error"; prompt?: string; attachment?: AttachmentRef; error?: string }
  | { type: "expression"; expression: AgentExpression }
  /** plan: sent while plan mode was on (a planning request or a revision of the waiting proposal). */
  | { type: "user"; text: string; attachments: AttachmentRef[]; queued?: boolean; delivery?: "now" | "next"; plan?: true; clientMessageId?: string }
  | { type: "text_delta"; text: string }
  | { type: "text"; text: string }
  /** clipped: original length when a history page sent a shortened input/output (see shared/event-page.ts). */
  | { type: "tool_call"; id: string; name: string; input: string; diffs?: FileDiff[]; clipped?: number }
  | { type: "tool_progress"; id: string; name?: string; delta?: string; elapsedSeconds?: number }
  | { type: "tool_result"; id: string; ok: boolean; output: string; clipped?: number }
  | { type: "file_change"; id: string; files: FileDiff[]; ok: boolean }
  | { type: "approval_request"; request: ApprovalRequest }
  | { type: "approval_resolved"; id: string; decision: ApprovalDecision | "auto" | "expired" }
  /** An approval the orchestrator (or a remembered decision) answered without the user. */
  | { type: "approval_auto"; request: ApprovalRequest; decision: "allow" | "deny"; reason: string; reused?: boolean }
  | { type: "consult_start"; consultId: number; kind: ConsultKind; from: Role; to: Role; request: string; attachments: AttachmentRef[]; scope?: string[]; instructionId?: number; reason?: string }
  /** App receipt that the assignment was handed to the worker's driver. */
  | { type: "consult_ack"; consultId: number }
  | { type: "consult_end"; consultId: number; status: ConsultStatus; summary: string; files: string[] }
  | { type: "review_result"; consultId: number; review: ReviewResult }
  /** Read-only transcript a branched chat starts from; the first native session receives it as reference. */
  | { type: "fork_context"; text: string; attachments: AttachmentRef[] }
  /** planConfirm: the app's [진행/수정/취소] card for a submitted plan; it stays answerable after the turn ends. */
  | { type: "ask_user"; id: string; question: string; options: string[]; planConfirm?: true }
  | { type: "ask_user_answer"; id: string; answer: string }
  /** Checklist from the orchestrator's native plan tool (Claude TodoWrite / Codex update_plan). */
  /**
   * planId: the instruction the plan belongs to (the /plan instruction for a proposal and its run, otherwise
   * the instruction itself); instructionId: the instruction during which it was updated. Absent on older
   * records and on native plan tools.
   */
  /** stepsTotal: set when a history page or snapshot sent only the first steps (shared/event-page.ts). */
  | { type: "plan_update"; steps: PlanStep[]; explanation?: string; planId?: number; instructionId?: number; stepsTotal?: number }
  /** Plan lifecycle (see PlanState); reason explains incomplete/failed/stopped/cancelled. */
  | { type: "plan_state"; state: PlanState; planId?: number; reason?: string; version?: number }
  | { type: "goal_update"; goal: ChatGoal | null }
  | { type: "turn_end"; ok: boolean; error?: string; interrupted?: boolean }
  | { type: "notice"; text: string; cliAccountId?: CliAccountId; threadId?: number; sourceInstruction?: number; threadEventId?: number;
      threadUpdate?: { title: string; state: "assigned" | "queued" | "delegated" | "result" | "error" | "stopped" | "plan"; worker?: string } }
  | { type: "error"; message: string; kind?: "auth" | "missing_cli" | "process" };

/**
 * proposed → running → done (no open step left) / incomplete (steps still open after the one repair) /
 * failed (the run errored) / stopped (the user stopped it). cancelled: only an idle proposal the user cancelled.
 */
export type PlanState = "proposed" | "running" | "done" | "cancelled" | "incomplete" | "failed" | "stopped";

export interface PlanStep {
  title: string;
  /** cancelled is never completed: it does not count as done and does not unblock dependents. */
  status: "pending" | "inProgress" | "completed" | "cancelled";
  /** Why a cancelled step was dropped; filled with a default by the validator when missing. */
  cancelReason?: string;
  /** Needed only by steps that others depend on; unique within one checklist. */
  id?: string;
  /** Display nickname of the assignee. Recorded as given; the app never assigns work from it. */
  owner?: string;
  /** Ids of steps that must be completed first. */
  dependsOn?: string[];
  /** Assignments connected to this step, shown with their current status. */
  consultIds?: number[];
  /** Plan-mode task fields (propose_plan); absent on ordinary checklists. */
  kind?: ConsultKind;
  agentKind?: WorkerKind;
  /** Write globs relative to the project folder; [] = no file changes. */
  scope?: string[];
  /** Parallel wave, 1-based: steps of one group start together once their dependencies are done. */
  group?: number;
  /** Completion criterion. */
  done?: string;
  /** Id of the step this review checks. */
  reviewOf?: string;
}

export type GoalStatus = "active" | "complete" | "blocked" | "paused";

/** /goal: a persistent objective the orchestrator keeps working toward across turns. */
export interface ChatGoal {
  objective: string;
  status: GoalStatus;
  /** Latest progress note from the orchestrator. */
  progress: string;
  /** Turns spent on it so far (auto-continuation is bounded). */
  turns: number;
  updatedAt: number;
}

export interface TimelineEvent {
  id: number;
  chatId: number;
  node: NodeId;
  /** Role that produced the event (null for the user). */
  role: Role | null;
  at: number;
  event: AgentEvent;
  /** A history page shortened the payload (shared/event-page.ts); the full event loads by id. */
  clipped?: boolean;
}

export interface CliInfo {
  agent: AgentKind;
  path: string | null;
  authStatus?: "authenticated" | "required" | "unknown";
  error?: string;
}

export interface ModelOption {
  id: string;
  label: string;
  isDefault?: boolean;
  /** The CLI hides it from pickers. */
  hidden?: boolean;
  /** The CLI offers an upgrade (a newer model replaces it). */
  deprecated?: boolean;
  reasoningEfforts?: string[];
  defaultReasoningEffort?: string;
}

export type Theme = "dark" | "light";

/** Subscription limits and API balances are separate measures. */
export interface UsageInfo {
  claude?: ProviderUsage;
  codex?: ProviderUsage;
  gemini?: ProviderUsage;
  grok?: ProviderUsage;
  deepseek?: DeepSeekBalance;
  /** Per CLI account; the family keys above keep the `*-1` values. */
  accounts?: Partial<Record<CliAccountId, ProviderUsage>>;
}

export interface CliAccountsApi {
  list(): Promise<CliAccountStatus[]>;
  create(kind: CliAccountKind, label?: string): Promise<CliAccountStatus[]>;
  /** Opens a new console with the account's environment and returns immediately; refresh afterwards. */
  login(id: CliAccountId): Promise<void>;
  logout(id: CliAccountId): Promise<CliAccountStatus[]>;
  refresh(id?: CliAccountId): Promise<CliAccountStatus[]>;
  /** Read-only login check of enabled accounts, run once per app start; never opens a login console. */
  startupCheck(): Promise<CliAccountStatus[]>;
  update(id: CliAccountId, patch: { label?: string; enabled?: boolean }): Promise<CliAccountStatus[]>;
  remove(id: CliAccountId): Promise<CliAccountStatus[]>;
  getPolicy(): Promise<CliAccountPolicies>;
  /** Replaces the whole app-wide policy. */
  setPolicy(policies: CliAccountPolicies): Promise<CliAccountPolicies>;
}

export interface ChatterBoxApi {
  cliAccounts: CliAccountsApi;
  deepSeek(action: DeepSeekAction, input?: DeepSeekInput): Promise<DeepSeekStatus>;
  // projects
  listProjects(): Promise<Project[]>;
  createProject(input: { name: string; folder: string; settings: ProjectSettings }): Promise<Project>;
  updateProject(id: number, patch: { name?: string; folder?: string; settings?: ProjectSettings; archived?: boolean }): Promise<Project>;
  deleteProject(id: number): Promise<void>;
  pickFolder(): Promise<string | null>;
  // chats
  listChats(): Promise<Chat[]>;
  createChat(projectId: number, coordinator?: boolean): Promise<Chat>;
  reorderChat(id: number, targetId: number, placement: "before" | "after"): Promise<Chat[]>;
  /** New idle chat in the same project holding a read-only copy of the conversation; files are shared. */
  forkChat(chatId: number, options: ChatForkOptions): Promise<Chat>;
  updateChat(
    id: number,
    patch: {
      title?: string;
      archived?: boolean;
      orchestratorModelOverride?: OrchestratorModel | null;
      claudeModelOverride?: string | null;
      codexModelOverride?: string | null;
      geminiModelOverride?: string | null;
      grokModelOverride?: string | null;
      deepseekModelOverride?: string | null;
      orchestratorEffortOverride?: string | null;
      claudeEffortOverride?: string | null;
      codexEffortOverride?: string | null;
      geminiEffortOverride?: string | null;
      grokEffortOverride?: string | null;
      deepseekEffortOverride?: string | null;
      approvalModeOverride?: ApprovalMode | null;
    },
  ): Promise<Chat>;
  deleteChat(id: number, target?: ChatDeleteTarget): Promise<void>;
  markViewed(id: number): Promise<void>;
  /** Desktop only: the explicitly selected chat for the local usage monitor. */
  listConsults(chatId: number): Promise<Consult[]>;
  listAgents(chatId: number): Promise<ChatAgent[]>;
  /** Whole history at once (tests and small chats only; windows use loadEventsPage). */
  loadEvents(chatId: number): Promise<TimelineEvent[]>;
  /** Newest page (with context) when `before` is omitted, else the page before that event id. */
  loadEventsPage(chatId: number, before?: number): Promise<EventPage>;
  /** One event with its full payload. */
  loadEvent(chatId: number, eventId: number): Promise<TimelineEvent | undefined>;
  /** Unanswered approval requests older than `before` (newest first, from `offset`) and their total. */
  pendingApprovals(chatId: number, before: number, offset?: number): Promise<{ items: PendingApproval[]; total: number }>;
  /** Run statistics rows aggregated in the core (`now` = measure running work up to this time). */
  runStats(chatId: number, now?: number): Promise<RunStatsRows>;
  /** Chat ids whose messages contain the text. */
  searchChats(q: string): Promise<number[]>;
  send(chatId: number, text: string, attachmentIds: number[], delivery?: "now" | "next", clientMessageId?: string): Promise<number | null | void>;
  stop(chatId: number): Promise<void>;
  pause(chatId: number): Promise<void>;
  /** Continue a run the app quit or crashed in the middle of. */
  resume(chatId: number): Promise<void>;
  /** Slash command from the composer: /plan, /goal, /review, /compact … */
  command(chatId: number, name: string, arg: string): Promise<void>;
  /** Plan mode toggle (IPC chats:setPlanMode); the updated chat arrives through onChatUpdated. */
  setPlanMode(chatId: number, on: boolean): Promise<void>;
  dismissInterrupted(chatId: number): Promise<void>;
  answerApproval(chatId: number, approvalId: string, decision: ApprovalDecision): Promise<ApprovalDecision | null>;
  /** false when the question was already answered or is gone. */
  answerAskUser(chatId: number, askId: string, answer: string): Promise<boolean>;
  // attachments
  attachFromPaths(chatId: number, paths: string[]): Promise<AttachmentRef[]>;
  attachFromBytes(chatId: number, name: string, mime: string, bytes: Uint8Array): Promise<AttachmentRef>;
  pickAttachments(chatId: number): Promise<AttachmentRef[]>;
  removeAttachment(id: number): Promise<void>;
  pathForFile(file: File): string;
  // misc
  cliInfo(checkAuth?: boolean, agent?: AgentKind): Promise<CliInfo[]>;
  models(agent: AgentKind): Promise<ModelOption[]>;
  characterModels?(): Promise<import("./character-meeting").CharacterModels>;
  characterModelOptions?(agent: AgentKind): Promise<ModelOption[]>;
  saveCharacterModels?(choices: import("./character-meeting").CharacterModels): Promise<import("./character-meeting").CharacterModels>;
  remoteWeb(action: RemoteWebAction, input?: RemoteWebInput): Promise<RemoteWebStatus>;
  getTheme(): Promise<Theme>;
  setTheme(theme: Theme): Promise<void>;
  usage(wait?: boolean): Promise<UsageInfo>;
  usageHistory(query: UsageHistoryQuery): Promise<UsageHistoryResult>;
  openPath(path: string): Promise<void>;
  previewImage(chatId: number, href: string): Promise<AttachmentRef | null>;
  linkAction(chatId: number, href: string, action: "open" | "reveal" | "save"): Promise<{ canceled?: boolean; path?: string }>;
  // push events
  onEvent(cb: (e: TimelineEvent) => void): () => void;
  onChatUpdated(cb: (chat: Chat) => void): () => void;
  onConsultUpdated(cb: (consult: Consult) => void): () => void;
  onAgentsUpdated(cb: (chatId: number, agents: ChatAgent[]) => void): () => void;
  onUsage(cb: (u: UsageInfo) => void): () => void;
  /** Main asks to show a chat (tray notification clicked). */
  onSelectChat(cb: (chatId: number) => void): () => void;
  /** A chat was deleted from the remote web. */
  onChatDeleted(cb: (chatId: number) => void): () => void;
  /** Projects were created or changed from the remote web. */
  onProjectsUpdated(cb: () => void): () => void;
}
