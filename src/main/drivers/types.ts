import type { AgentEvent, AgentKind, AttachmentRef, UsageInfo, TokenCounts } from "../../shared/types";
import type { ApprovalInput, VerdictResult } from "../approvals";
import type { WebObservation } from "../boardroom-web";

export interface AgentInput {
  text: string;
  attachments: AttachmentRef[];
  /** Explicit read-only request or provider capability limit. */
  noWrites?: boolean;
  /** Require an actual image result. */
  requiresImage?: boolean;
}

/** What a driver needs from the chat that owns it. */
export interface DriverHost {
  image?(image: { id: string; path?: string; base64?: string }): AttachmentRef;
  emit(event: AgentEvent): void;
  /** Claude session_id / Codex thread id, once known. */
  nativeId(id: string): void;
  approve(input: Omit<ApprovalInput, "role" | "node">): Promise<VerdictResult>;
  usage?(u: UsageInfo): void;
  webSource?(url: string, source: WebObservation): void;
}

/** One conversation backed by a CLI. Emits normalized AgentEvents through DriverHost. */
export interface AgentDriver {
  readonly agent: AgentKind;
  readonly running: boolean;
  /** Starts a turn. Resolves once the input is handed to the CLI, not when the turn ends. */
  send(input: AgentInput): Promise<void>;
  /** Deliver user input into the active master turn; false means it could not be accepted. */
  steer?(input: AgentInput): Promise<boolean>;
  /** Interrupts the running turn, if any. */
  stop(): Promise<void>;
  /** Ends the backing process (stdin EOF, then kill the tree). */
  dispose(): Promise<void>;
  /** Stop only this role and confirm it is idle before releasing its write scope. */
  recover?(): Promise<void>;
  /**
   * Before another CLI account continues this work (priority policy): end every process this driver
   * started and confirm the exit (tree kill, exit event, pid gone), or for a shared server confirm the
   * turn stopped and the conversation was released. Rejects when that is not confirmed; calling it
   * again retries whatever is still left.
   */
  closeStrict?(): Promise<void>;
  /** Hide a finished worker's native conversation while preserving it for resume. */
  archive?(): Promise<void>;
}

export interface DriverOptions {
  tokenBaseline?: TokenCounts;
  /** Master coordinates images through GPT workers. */
  allowImages?: boolean;
  cwd: string;
  /** Native worker list grouping; never substitutes the actual work cwd. */
  workerSession?: { projectRoot: string; name: string };
  /** Existing native id to resume, or null for a new conversation. */
  nativeId: string | null;
  exePath: string;
  model?: string;
  /** Empty string follows CLI configuration; workers receive the master's resolved choice. */
  effort?: string;
  /** Extra system instructions (Claude --append-system-prompt / Codex developerInstructions). */
  instructions?: string;
  /** Explicit read-only driver; independent of the session role. */
  readOnly?: boolean;
  /** Project conversations can only invoke the coordinator's restricted local MCP registration. */
  bridgeOnly?: boolean;
  /** Enable the Codex built-in web search only for an isolated read-only research turn. */
  publicWebResearch?: boolean;
  /** Codex thread config overrides (e.g. mcp_servers for the orchestrator's tools). */
  codexConfig?: Record<string, unknown>;
  /** Don't keep the conversation on disk (the approval judge). */
  ephemeral?: boolean;
  /** CLI account directory (CLAUDE_CONFIG_DIR / GROK_HOME); empty or absent = the CLI default. */
  accountEnv?: Record<string, string>;
}

export const IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
/** Anthropic API image limit. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/** Text appended to the prompt for attachments the CLI can't take inline. */
export function fileNote(files: AttachmentRef[]): string {
  if (!files.length) return "";
  return "\n\n[첨부 파일]\n" + files.map((f) => `- ${f.name}: ${f.path}`).join("\n") + "\n(필요하면 위 경로의 파일을 읽어서 참고하세요.)";
}
