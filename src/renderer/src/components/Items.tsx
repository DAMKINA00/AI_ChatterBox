import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  ChevronRight,
  CircleAlert,
  FileText,
  Hand,
  KeyRound,
  Loader2,
  MessageCircleQuestion,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Wrench,
  X,
} from "lucide-react";
import { artifactFileLabel } from "../../../shared/artifact-markdown";
import { EXPIRED_ASK_ANSWER } from "../../../shared/ask-lifecycle";
import { CONSULT_KIND_LABEL, MASTER_LABEL, roleName, roleTone, type AgentExpression, type ApprovalRequest, type AttachmentRef, type FileDiff, type Role } from "../../../shared/types";
import { api, cn, errorMessage, formatBytes } from "../lib/utils";
import { useStore } from "../store";
import { eventText, type Item } from "../timeline";
import { needsAttention, windowItems } from "../timeline-window";
import { loadFullEvent } from "../lib/full-event";
import { Markdown, CopyButton } from "./Markdown";
import { FileLink } from "./FileLink";
import { isLocalArtifactImage } from "../../../shared/artifact-markdown";
import { ArtifactPreview, PreviewImage } from "./ArtifactPreview";
import { DiffList, Stats } from "./DiffView";
import { AgentAvatar, type AvatarSize } from "./AgentAvatar";
import { effortLabel } from "./EffortPicker";
import { Badge, Button, Input } from "./ui";
import { WorkingIndicator } from "./WorkingIndicator";
import { ItemTime, ConsultTime } from "./ItemTime";
import { formatElapsed } from "../lib/time";
import { ChatSearchQuery } from "./ChatSearch";
import { ReviewResultView } from "./ReviewResult";
import { attachmentSrc, isRemote, useMobile } from "../lib/remote-mode";
import { ForkContextCard, ForkMessageButton } from "./Fork";
import { forkEventId } from "../lib/fork";
import { consultCardReview, consultCardStatus } from "../lib/review-summary";
import { consultReason } from "../../../shared/room-message";
import { WORKER_ACCEPTANCE } from "../lib/worker-activity";

/**
 * The unified main view reads as the group chat: long texts fold, consult summaries and work logs open on
 * request. Every other view shows the full originals as before.
 */
export const MainTimeline = createContext(false);
const Conversation = createContext(false);

export type Tone = "orch" | "claude" | "gpt" | "gemini" | "grok" | "deepseek";
const TONE_TEXT: Record<Tone, string> = { orch: "text-orch", claude: "text-claude", gpt: "text-gpt", gemini: "text-gemini", grok: "text-grok", deepseek: "text-deepseek" };

/** Name + color of a role in a chat: 마스터, 클로드 2호, 지피티 1호 … */
export function useRole(chatId: number, role: Role | null | undefined) {
  const agents = useStore((s) => s.agents[chatId]);
  return { name: roleName(role, agents), tone: roleTone(role, agents) as Tone };
}

export function RoleName({ chatId, role, size = 24, expression, avatar = true }: { chatId: number; role: Role; size?: AvatarSize; expression?: AgentExpression | string | null; avatar?: boolean }) {
  const { name, tone } = useRole(chatId, role);
  return (
    <span className={cn("inline-flex items-center gap-1.5 text-[12px] font-semibold whitespace-nowrap", TONE_TEXT[tone])} data-testid="role-name">
      {avatar && <AgentAvatar kind={tone} expression={expression} size={size} alt={`${name} 캐릭터`} />}
      {name}
    </span>
  );
}

export function AttachmentChip({ a, onRemove, preview = false }: { a: AttachmentRef; onRemove?: () => void; preview?: boolean }) {
  const isImage = a.mime.startsWith("image/");
  const chatId = useStore((s) => s.selection?.chatId);
  // Remote web: the file comes from the authenticated download route instead of the PC path.
  const remote = isRemote();
  const src = attachmentSrc(a.id, chatId);
  if (preview && isImage) return (
    <div className="chat-attachment-image" data-testid="attachment" title={a.name}>
      <PreviewImage src={src} alt={a.name} />
      <span data-chat-search-text className="text-xs text-muted-foreground">
        {remote ? <a download={a.name} href={src}>{a.name}</a> : <FileLink href={a.path}>{a.name}</FileLink>}
      </span>
    </div>
  );
  const name = remote
    ? <a href={src} download={a.name} className="text-primary underline underline-offset-2">{a.name}</a>
    : <FileLink href={a.path}>{a.name}</FileLink>;
  return (
    <div
      className="group relative flex items-center gap-2 overflow-hidden rounded-lg border bg-card text-[12px]"
      title={`${a.name} · ${formatBytes(a.size)}`}
      data-testid="attachment"
    >
      {isImage ? (
        <div className="flex min-w-0 items-center gap-2">
          <button type="button" onClick={() => remote ? void window.open(src, "_blank", "noopener") : void api.openPath(a.path).catch((e) => useStore.getState().toast(errorMessage(e)))} className="block shrink-0" aria-label={`${a.name} 열기`}>
            <img src={src} alt={a.name} className="size-16 object-cover" draggable={false} />
          </button>
          <div className="min-w-0 py-2 pr-3">
            <span data-chat-search-text>{name}</span>
            <div className="text-[11px] text-muted-foreground">{formatBytes(a.size)}</div>
          </div>
        </div>
      ) : (
        <div className="flex items-center gap-2 py-2 pr-3 pl-2.5 text-left">
          <FileText className="size-4 text-muted-foreground" />
          <span className="max-w-40 truncate"><span data-chat-search-text>{name}</span></span>
          <span className="text-muted-foreground">{formatBytes(a.size)}</span>
        </div>
      )}
      {onRemove && (
        <button
          data-chat-search-ignore
          onClick={onRemove}
          aria-label={`${a.name} 첨부 삭제`}
          className="absolute top-1 right-1 rounded-full bg-black/60 p-0.5 text-white opacity-0 transition-opacity group-hover:opacity-100 focus:opacity-100"
        >
          <X className="size-3" />
        </button>
      )}
    </div>
  );
}

type ArtifactItem = Extract<Item, { kind: "artifacts" }>;
type ToolItem = Extract<Item, { kind: "tool" }>;
type ItemEntry =
  | { kind: "item"; item: Item }
  | { kind: "tool-group"; items: ToolItem[] }
  | { kind: "work"; items: Item[]; elapsed?: number };

// Measure completed turns only. A queued clarification doesn't restart the clock, and
// an older page missing the user's start must never fabricate a duration.
function workMetadata(events: readonly import("../../../shared/types").TimelineEvent[]) {
  const times = new Map<string, number>();
  const dispatches = new Set<string>();
  let start: number | undefined, first: string | undefined;
  for (const e of events) {
    if (e.event.type === "user" && !e.event.queued) { start = e.at; first = undefined; }
    if (e.node !== "orch" || (e.role != null && e.role !== "orch")) continue;
    const key = "e" + e.id;
    if (e.event.type === "dispatch") {
      if (e.event.brief) continue;
      dispatches.add(key);
      // Keep the master’s brief visible. Fold only the internal routing details.
      if (!first || !dispatches.has(first)) first = key;
    } else if (e.event.type === "tool_call" && !e.event.name.includes("chatterbox_bridge") && e.event.name !== "set_expression") first ??= key;
    if (e.event.type === "turn_end") {
      if (first && start !== undefined && e.at > start && e.event.ok && !e.event.interrupted)
        times.set(first, e.at - start);
      start = first = undefined;
    }
  }
  return { times, dispatches };
}

function groupItems(items: Item[], work?: ReturnType<typeof workMetadata>): ItemEntry[] {
  const entries: ItemEntry[] = [];
  for (let index = 0; index < items.length; ) {
    const item = items[index];
    // Fold successful master activity only. Unresolved approvals, errors, file diffs,
    // worker reports and requests for user input never go into the disclosure.
    if (work && ((item.kind === "tool" && item.role === "orch" && item.result?.ok && !item.diffs?.length) ||
        (item.kind === "auto" && item.decision === "allow") || (item.kind === "peer" && item.to === "orch") || work.dispatches.has(item.key))) {
      const last = entries.at(-1);
      const elapsed = work.times.get(item.key);
      if (last?.kind === "work" && !elapsed) last.items.push(item);
      else entries.push({ kind: "work", items: [item], elapsed });
      index++;
      continue;
    }
    if (item.kind !== "tool") {
      entries.push({ kind: "item", item });
      index += 1;
      continue;
    }
    const tools: ToolItem[] = [item];
    while (index + tools.length < items.length) {
      const next = items[index + tools.length];
      if (next.kind !== "tool" || next.role !== item.role ||
          (work && next.role === "orch" && next.result?.ok && !next.diffs?.length)) break;
      tools.push(next);
    }
    entries.push(tools.length >= 2 ? { kind: "tool-group", items: tools } : { kind: "item", item });
    index += tools.length;
  }
  return entries;
}

/** Older history still on disk (chats load page by page); `load` fetches the page before the loaded ones. */
export interface OlderHistory { loading: boolean; load: () => void }

export const ItemList = memo(function ItemList({ items, chatId, nested = false, live = false, paginate = true, older, conversation = false }: { conversation?: boolean; items: Item[]; chatId: number; nested?: boolean; live?: boolean; paginate?: boolean; older?: OlderHistory }) {
  const searching = !!useContext(ChatSearchQuery).trim();
  const pageSize = nested ? 20 : 100;
  const root = useRef<HTMLDivElement>(null);
  const anchor = useRef<{ element: Element; top: number } | null>(null);
  // Keep the first visible item stable while new messages arrive above/below it.
  // shortcut: the window grows during an uninterrupted visit; virtualize if long visits become costly.
  const [first, setFirst] = useState(() => {
    const index = Math.max(0, items.length - pageSize);
    return { key: items[index]?.key, index };
  });
  const firstIndex = items.findIndex(item => item.key === first.key);
  // shortcut: DOM-based search needs full history; use a data index if large searches become costly.
  const start = paginate && !searching ? Math.min(items.length, firstIndex >= 0 ? firstIndex : first.index) : 0;
  const { visible, hidden } = useMemo(() => windowItems(items, start, live), [items, start, live]);
  const events = useStore(s => conversation ? s.events[chatId] : undefined);
  const entries = useMemo(() => groupItems(visible, events && workMetadata(events)), [visible, events]);
  const showEarlier = useCallback(() => {
    const scroll = root.current?.closest('[data-testid="timeline"]');
    const top = scroll?.getBoundingClientRect().top ?? 0;
    const element = [...(root.current?.children ?? [])].find(child => child.hasAttribute("data-history-entry") && child.getBoundingClientRect().bottom > top);
    if (element) anchor.current = { element, top: element.getBoundingClientRect().top };
    const index = Math.max(0, start - pageSize);
    setFirst({ key: items[index]?.key, index });
  }, [items, start, pageSize]);
  useLayoutEffect(() => {
    const saved = anchor.current;
    const scroll = root.current?.closest('[data-testid="timeline"]');
    if (saved?.element.isConnected && scroll) scroll.scrollTop += saved.element.getBoundingClientRect().top - saved.top;
    anchor.current = null;
  }, [first]);
  // Scrolling up to the top shows earlier loaded items first, then loads the page before them.
  const loadOlder = !hidden && older && !older.loading ? older.load : undefined;
  useEffect(() => {
    if (nested || (!hidden && !loadOlder)) return;
    const scroll = root.current?.closest('[data-testid="timeline"]');
    if (!scroll) return;
    let previousTop = scroll.scrollTop;
    const onScroll = () => {
      if (scroll.scrollTop < previousTop && scroll.scrollTop < 120) (hidden ? showEarlier : loadOlder)?.();
      previousTop = scroll.scrollTop;
    };
    scroll.addEventListener("scroll", onScroll);
    return () => scroll.removeEventListener("scroll", onScroll);
  }, [nested, hidden, showEarlier, loadOlder]);
  return (
    <Conversation.Provider value={conversation}>
    <div ref={root} className={cn("flex flex-col", nested ? "gap-0.5" : conversation ? "chat-conversation" : "gap-1")} data-testid={nested ? "nested-history" : "history-list"}>
      {hidden > 0 && <Button variant="ghost" size="sm" data-testid="load-earlier" onClick={showEarlier}>이전 기록 더 보기 · {hidden}개</Button>}
      {!hidden && older && (
        <Button variant="ghost" size="sm" data-testid="load-older" disabled={older.loading} onClick={older.load}>
          {older.loading ? <><Loader2 className="animate-spin" /> 이전 기록을 불러오는 중…</> : "이전 기록 불러오기"}
        </Button>
      )}
      {entries.map((entry) =>
        <div key={entry.kind === "item" ? entry.item.key : entry.items[0].key} data-history-entry>
          {entry.kind === "work" ? (
            <WorkLog items={entry.items} elapsed={entry.elapsed} chatId={chatId} />
          ) : entry.kind === "tool-group" ? (
            <ToolGroup items={entry.items} chatId={chatId} nested={nested} />
          ) : (
            <ItemView item={entry.item} chatId={chatId} nested={nested} />
          )}
        </div>
      )}
    </div>
    </Conversation.Provider>
  );
});

function WorkLog({ items, chatId, elapsed }: { items: Item[]; chatId: number; elapsed?: number }) {
  const [open, setOpen] = useState(false);
  const searching = !!useContext(ChatSearchQuery).trim();
  const expanded = open || searching;
  const duration = elapsed && elapsed >= 1000 ? (elapsed < 60000 ? Math.floor(elapsed / 1000) + "초" : formatElapsed(elapsed)) : "";
  return <div className="chat-work" data-testid="task-list-group" data-role="orch">
    <button type="button" aria-expanded={expanded} disabled={searching} onClick={() => setOpen(!open)}
      data-testid="task-list-toggle" className="flex items-center gap-1 py-1 text-[13px] text-muted-foreground hover:text-foreground">
      {duration ? `${duration} 작업함` : `작업 기록 ${items.length}개`}
      <ChevronRight className={cn("size-3.5 transition-transform", expanded && "rotate-90")} />
    </button>
    {expanded && <div className="mt-1 space-y-1.5 border-l pl-3">
      {items.map(item => <ItemView key={item.key} item={item} chatId={chatId} nested />)}
    </div>}
  </div>;
}

function ToolGroup({ items, chatId, nested }: { items: ToolItem[]; chatId: number; nested: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const searching = !!useContext(ChatSearchQuery).trim();
  const showExpanded = expanded || searching;
  const runningCount = items.filter((item) => !item.result).length;
  const errorCount = items.filter((item) => item.result && !item.result.ok).length;
  return (
    <div className={cn("overflow-hidden rounded-lg border bg-card", !nested && "ml-3.5")} data-testid="task-list-group" data-role={items[0].role}>
      <button
        type="button"
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-accent/60"
        data-testid="task-list-toggle"
        aria-expanded={showExpanded}
        aria-label={`작업 목록 ${items.length}개`}
        disabled={searching}
        onClick={() => setExpanded(!expanded)}
      >
        <ChevronRight className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", showExpanded && "rotate-90")} />
        <Terminal className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="shrink-0 text-[12.5px] font-medium">작업 목록</span>
        <span className="text-[12px] text-muted-foreground">({items.length})</span>
        <span className="min-w-0 flex-1" />
        {runningCount > 0 && (
          <span className="flex shrink-0 items-center gap-1 text-[12px] text-primary">
            <WorkingIndicator chatId={chatId} role={items[0].role} className="size-3.5" />
            {runningCount}개 진행 중
          </span>
        )}
        {errorCount > 0 && (
          <span className="flex shrink-0 items-center gap-1 text-[12px] text-destructive">
            <X className="size-3.5" />
            {errorCount}개 오류
          </span>
        )}
      </button>
      {showExpanded && (
        <div className="space-y-1.5 border-t p-2">
          {items.map((item) => (
            <ToolCard key={item.key} item={item} chatId={chatId} nested />
          ))}
        </div>
      )}
    </div>
  );
}

/** Inside an item a history page shortened: loads the original text (shared by the copy button and the bar). */
const ClipContext = createContext<(() => Promise<string>) | undefined>(undefined);

const ItemView = memo(function ItemView({ item, chatId, nested }: { item: Item; chatId: number; nested: boolean }) {
  return item.clippedEventIds?.length ? <ClippedItem item={item} chatId={chatId} nested={nested} /> : <ItemBody item={item} chatId={chatId} nested={nested} />;
});

/** A shortened item: shown as sent, marked, with its original one click away (copy uses the original). */
function ClippedItem({ item, chatId, nested }: { item: Item; chatId: number; nested: boolean }) {
  const [full, setFull] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const pending = useRef<Promise<string> | null>(null);
  const load = useCallback(() => {
    pending.current ??= Promise.all((item.clippedEventIds ?? []).map((id) => loadFullEvent(api.loadEvent, chatId, id)))
      .then((events) => events.flatMap((e) => (e ? [eventText(e.event)] : [])).join("\n\n"))
      .then((text) => { setFull(text); return text; })
      .catch((e) => { pending.current = null; useStore.getState().toast(errorMessage(e)); throw e; });
    return pending.current;
  }, [chatId, item.clippedEventIds]);
  const open = async () => {
    setLoading(true);
    try { await load(); } catch { /* toast shown */ } finally { setLoading(false); }
  };
  return (
    <ClipContext.Provider value={load}>
      <ItemBody item={item} chatId={chatId} nested={nested} />
      <div className={cn("mt-1 rounded-md border border-dashed px-3 py-1.5 text-[12px] text-muted-foreground", !nested && "ml-12")} data-testid="clipped-item" data-chat-search-ignore>
        {full === null ? (
          <div className="flex flex-wrap items-center gap-2">
            <span>내용이 길어 일부만 표시했습니다.</span>
            <Button variant="outline" size="xs" data-testid="clipped-full" disabled={loading} onClick={() => void open()}>
              {loading ? <Loader2 className="animate-spin" /> : null} 원문 불러오기
            </Button>
          </div>
        ) : (
          <div className="relative">
            <div className="mb-1 flex items-center gap-2"><span>원문</span><CopyButton text={full} label="원문 복사" /></div>
            <pre data-testid="clipped-original" className="max-h-96 overflow-auto rounded-md bg-code-bg p-2.5 font-mono text-[12px] whitespace-pre-wrap text-foreground select-text">{full}</pre>
          </div>
        )}
      </div>
    </ClipContext.Provider>
  );
}

const ItemBody = memo(function ItemBody({ item, chatId, nested }: { item: Item; chatId: number; nested: boolean }) {
  const clipFull = useContext(ClipContext);
  const conversation = useContext(Conversation) && !nested;
  const agents = useStore((s) => s.agents[chatId]);
  const forkId = nested ? undefined : forkEventId(item);
  switch (item.kind) {
    case "peer":
      return <div className="rounded-md border border-dashed px-3 py-2" data-testid="peer-message">
        <div className="mb-1 text-[12px] font-medium">{roleName(item.from, agents)} → {roleName(item.to, agents)} · 협업 메시지 <ItemTime at={item.at} /></div>
        <div data-chat-search-text><Markdown text={item.text} /></div>
      </div>;
    case "user":
      if (conversation) return (
        <div className="chat-user group" data-testid="user-message" aria-label="관리자">
          {!!item.attachments.length && <div className="chat-user-files">
            {item.attachments.map(a => <AttachmentChip key={a.id} a={a} preview />)}
          </div>}
          {item.text && <div className="chat-bubble" data-chat-search-text>{item.text}</div>}
          <div className="chat-meta">
            {item.submission ? <span role="status" className={item.submission === "failed" ? "text-destructive" : ""} title={item.failure}>
              {item.submission === "failed" ? "전송 실패" : "보내는 중"}
            </span> : item.queued && item.delivery === "next" ? <span>다음 단계 전달</span> : null}
            <span className="chat-actions">
              {item.text && <CopyButton text={item.text} full={clipFull} label="내 메시지 복사" />}
              {forkId && <ForkMessageButton chatId={chatId} eventId={forkId} preview={item.text} />}
            </span>
            <ItemTime at={item.at} />
          </div>
        </div>
      );
      return (
        <div className="group grid grid-cols-[36px_minmax(0,1fr)_auto] items-start gap-x-3 rounded-md px-2 py-1.5 transition-colors hover:bg-accent/30" data-testid="user-message">
          <AgentAvatar kind="admin" size={36} alt="관리자 캐릭터" />
          <div className="min-w-0">
            <div className="mb-0.5 flex min-w-0 items-center gap-2">
              <span className="text-[12px] font-semibold text-foreground">관리자</span>
              {item.submission && <span className={item.submission === "failed" ? "text-[11px] text-destructive" : "text-[11px] text-muted-foreground"}
                title={item.failure}>{item.submission === "failed" ? "전송 실패" : "보내는 중"}</span>}
              {item.queued && <span className="text-[11px] text-muted-foreground">{item.delivery === "now" ? "즉시 전달 요청" : "다음 단계 추가 지시"}</span>}
              {forkId && <ForkMessageButton chatId={chatId} eventId={forkId} preview={item.text} className={FORK_ACTION} />}
            </div>
            {item.attachments.length > 0 && (
              <div className="mb-1.5 flex flex-wrap gap-1.5">
                {item.attachments.map((a) => (
                  <AttachmentChip key={a.id} a={a} />
                ))}
              </div>
            )}
            {item.text && <div data-chat-search-text className="whitespace-pre-wrap text-[13px] text-foreground select-text">{item.text}</div>}
          </div>
          <ItemTime at={item.at} />
        </div>
      );
    case "message":
      if (conversation && item.role === "orch") return (
        <div className="chat-answer group" data-testid="agent-message" data-role={item.role} data-expression={item.expression} aria-label={MASTER_LABEL}>
          <MessageBody text={item.text} streaming={item.streaming} fold={false} />
          {item.streaming && <span className="inline-block size-2 animate-pulse-dot rounded-full bg-foreground" />}
          <div className="chat-meta">
            <ItemTime at={item.at} />
            {!item.streaming && <span className="chat-actions">
              <CopyButton text={item.text} full={clipFull} label="메시지 복사" />
              {forkId && <ForkMessageButton chatId={chatId} eventId={forkId} preview={item.text} />}
            </span>}
          </div>
        </div>
      );
      return (
        <div className="group grid grid-cols-[36px_minmax(0,1fr)_auto] items-start gap-x-3 rounded-md px-2 py-1.5 transition-colors hover:bg-accent/30" data-testid="agent-message" data-role={item.role} data-expression={item.expression} data-origin={item.origin}>
          <AgentAvatar kind={roleTone(item.role, agents) as Tone} expression={item.expression} size={36} alt={`${roleName(item.role, agents)} 캐릭터`} />
          <div className="min-w-0">
            <div className="flex min-w-0 items-center gap-2">
              <RoleName chatId={chatId} role={item.role} expression={item.expression} avatar={false} />
              {item.origin === "result" && <Badge title="앱이 협의 결과를 그룹 채팅에 옮긴 사본입니다. 작업자가 직접 쓴 발언이 아닙니다.">자동 결과</Badge>}
              {forkId && <ForkMessageButton chatId={chatId} eventId={forkId} preview={item.text} className={FORK_ACTION} />}
            </div>
            <div className="group relative mt-0.5">
              <MessageBody text={item.text} streaming={item.streaming} fold={!!item.room} />
              {item.streaming && <span className="ml-0.5 inline-block h-4 w-1.5 animate-pulse-dot rounded-sm bg-primary align-text-bottom" />}
              {!item.streaming && (
                <CopyButton text={item.text} full={clipFull} className="absolute -top-6 right-0 opacity-0 group-hover:opacity-100" label="메시지 복사" />
              )}
            </div>
          </div>
          <ItemTime at={item.at} />
        </div>
      );
    case "worker-acceptance":
      return <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg px-2 py-1.5 text-[12px]" data-testid="worker-acceptance">
        <RoleName chatId={chatId} role={item.role} />
        <span data-chat-search-text>{WORKER_ACCEPTANCE}</span>
        <span className="text-[11px] text-muted-foreground" title="에이전트 실행기에 작업이 전달됐습니다.">자동 확인</span>
        <ItemTime at={item.at} />
      </div>;
    case "tool":
      return <ToolCard item={item} chatId={chatId} nested={nested} />;
    case "files":
      return (
        <div className={cn("space-y-1.5", !nested && "pl-3.5")}>
          <div className="flex items-center gap-2 text-[12px] text-muted-foreground">
            <FileText className="size-3.5" />
            파일 변경 {item.files.length}개 {!item.ok && <Badge className="border-destructive/40 text-destructive">적용 안 됨</Badge>}
          </div>
          <DiffList files={item.files} />
        </div>
      );
    case "approval":
      return <ApprovalCard item={item} chatId={chatId} />;
    case "auto":
      return <AutoApproval item={item} chatId={chatId} />;
    case "consult":
      return <ConsultCard item={item} chatId={chatId} />;
    case "image":
      return <ImageCard item={item} chatId={chatId} />;
    case "ask":
      return <AskCard item={item} chatId={chatId} />;
    case "artifacts":
      return <ArtifactCard item={item} nested={nested} />;
    case "notice":
      if (item.threadId && item.threadUpdate) return <ThreadUpdate at={item.at} chatId={chatId} threadId={item.threadId} update={item.threadUpdate} text={item.text} />;
      if (item.brief) return <div className="min-w-0 space-y-1.5" data-testid="master-brief">
        <div className="flex items-center gap-2"><RoleName chatId={chatId} role="orch" /><ItemTime at={item.at} /></div>
        <div className="select-text text-[14px] leading-relaxed [overflow-wrap:anywhere]" data-chat-search-text>{item.brief}</div>
        {!item.text.endsWith(" · " + item.brief) && <details className="text-xs text-muted-foreground">
          <summary className="cursor-pointer">배정 근거</summary><div className="mt-1 select-text">{item.text}</div>
        </details>}
      </div>;
      if (item.detail) return <SystemNotice at={item.at} text={item.text} detail={item.detail} />;
      return <Notice tone={item.tone}><span data-chat-search-text>{item.text}</span> <ItemTime at={item.at} /></Notice>;
    case "fork":
      return <ForkContextCard item={item} />;
  }
});

const THREAD_LABEL = { assigned: "작업 배정", queued: "다음 단계", delegated: "담당 지정", result: "작업 결과", error: "오류", stopped: "중지", plan: "계획 확인" };

function ThreadUpdate({ at, chatId, threadId, update, text }: {
  at: number;
  chatId: number; threadId: number; update: NonNullable<Extract<Item, { kind: "notice" }>["threadUpdate"]>; text: string;
}) {
  const select = useStore(s => s.select);
  const available = useStore(s => {
    const parent = s.chats.find(c => c.id === chatId);
    return parent?.projectCoordinator && s.chats.some(c => c.id === threadId && c.projectId === parent.projectId && !c.archived);
  });
  const result = update.state === "result";
  return <section data-testid="thread-update" data-state={update.state}
    className={cn("min-w-0 rounded-xl border bg-card/70 px-3.5 py-3", result && "border-success/30", update.state === "error" && "border-destructive/40")}>
    <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
      <span className={cn("font-semibold text-orch", result && "text-success", update.state === "error" && "text-destructive")}>
        {update.worker ? "마스터 → " + update.worker : THREAD_LABEL[update.state]}
      </span>
      <button type="button" disabled={!available} onClick={() => void select({ chatId: threadId })}
        className="flex min-w-0 max-w-full items-center gap-1 rounded text-muted-foreground enabled:hover:text-foreground enabled:hover:underline"
        title={available ? "작업 채팅 열기" : "채팅을 열 수 없습니다"}>
        <span className="shrink-0 tabular-nums">#{threadId}</span><span className="truncate">{update.title}</span>
        {available && <ChevronRight className="size-3.5 shrink-0" />}
      </button>
      <ItemTime at={at} />
    </div>
    <div className="min-w-0 select-text text-[13px] leading-relaxed [overflow-wrap:anywhere]">
      {result || update.state === "plan" ? <MessageBody text={text} streaming={false} fold /> :
        <div data-chat-search-text className="whitespace-pre-wrap">{text}</div>}
    </div>
  </section>;
}

const LONG_MESSAGE_CHARS = 700;
const LONG_MESSAGE_LINES = 12;

/**
 * Main view only: a long message shows its beginning and its last line (where a question or blocker usually
 * is) until the reader opens it. Nothing is cut: the full text stays in the DOM (screen readers read it),
 * opens by keyboard, opens while searching, and is shown unfolded in the master/worker views.
 */
function MessageBody({ text, streaming, fold }: { text: string; streaming: boolean; fold: boolean }) {
  const main = useContext(MainTimeline);
  const searching = !!useContext(ChatSearchQuery).trim();
  const [open, setOpen] = useState(false);
  // Only group chat lines fold; the master's own answers to the user stay whole.
  const long = main && fold && !streaming && (text.length > LONG_MESSAGE_CHARS || text.split("\n").length > LONG_MESSAGE_LINES);
  if (!long) return <div data-chat-search-text><Markdown text={text} streaming={streaming} /></div>;
  const shown = open || searching;
  const last = text.trimEnd().split("\n").findLast((line) => line.trim())?.trim() ?? "";
  return (
    <div data-testid="message-long" data-open={shown}>
      <div className={cn(!shown && "relative max-h-48 overflow-hidden")}>
        <div data-chat-search-text><Markdown text={text} /></div>
        {!shown && <div className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-background to-transparent" />}
      </div>
      {!shown && last && (
        <div className="mt-1 truncate text-[12.5px] text-muted-foreground" data-testid="message-tail" title={last}>
          끝부분 · {last.length > 200 ? `${last.slice(0, 199)}…` : last}
        </div>
      )}
      {!searching && (
        <button type="button" className="mt-1 flex items-center gap-1 text-[12px] text-muted-foreground hover:text-foreground" data-testid="message-expand" aria-expanded={shown} onClick={() => setOpen(!open)}>
          <ChevronRight className={cn("size-3.5", shown && "rotate-90")} /> {shown ? "접기" : `전체 보기 · ${text.length.toLocaleString()}자`}
        </button>
      )}
    </div>
  );
}

/** An app status line from the group chat: never shown as something a worker said. */
function SystemNotice({ at, text, detail }: { at: number; text: string; detail: string }) {
  const searching = !!useContext(ChatSearchQuery).trim();
  const [open, setOpen] = useState(false);
  const shown = open || searching;
  return (
    <div className="text-[11.5px] text-muted-foreground" data-testid="room-system-notice">
      <div className="flex items-center gap-3">
        <span className="h-px flex-1 bg-border" />
        <span data-chat-search-text>{text}</span>
        <ItemTime at={at} />
        {!searching && (
          <button type="button" className="shrink-0 underline-offset-2 hover:text-foreground hover:underline" data-testid="room-system-expand" aria-expanded={shown} onClick={() => setOpen(!open)}>
            {shown ? "접기" : "자세히"}
          </button>
        )}
        <span className="h-px flex-1 bg-border" />
      </div>
      {shown && <div className="mx-auto mt-1 max-w-[640px] whitespace-pre-wrap select-text" data-chat-search-text>{detail}</div>}
    </div>
  );
}

/** Next to the speaker name (the copy button owns the top-right corner); shown on row hover or keyboard focus. */
const FORK_ACTION = "opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100";

function ArtifactCard({ item, nested }: { item: ArtifactItem; nested: boolean }) {
  const [open, setOpen] = useState(false);
  const searching = !!useContext(ChatSearchQuery).trim();
  const paths = open || searching ? item.paths : item.paths.slice(0, 4);
  const gallery = paths.length > 1 && paths.some(path => isLocalArtifactImage(path));
  return (
    <div className={cn("min-w-0 text-[13px]", nested && "rounded-md border bg-card px-3 py-2")} data-testid="artifacts">
      <div className="mb-1.5 flex items-center gap-2 text-[12px] font-medium text-muted-foreground">
        <FileText className="size-3.5" />
        결과물 {item.paths.length > 1 && item.paths.length + "개"}
      </div>
      <div className={cn("gap-x-4 gap-y-2", gallery ? "grid grid-cols-2" : "flex flex-wrap")}>
        {paths.map((path, index) => (
          <span key={`${path}-${index}`} className="min-w-0 max-w-full" data-chat-search-text><ArtifactPreview href={path} label={artifactFileLabel(path)} /></span>
        ))}
      </div>
      {!searching && item.paths.length > 4 && <button type="button" className="mt-2 text-muted-foreground hover:text-foreground" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? "접기" : `${item.paths.length - 4}개 더 보기`}
      </button>}
    </div>
  );
}

export function Notice({ tone, children }: { tone: "error" | "auth" | "info"; children: ReactNode }) {
  if (tone === "info")
    return (
      <div className="flex items-center gap-3 text-[11.5px] text-muted-foreground">
        <span className="h-px flex-1 bg-border" />
        {children}
        <span className="h-px flex-1 bg-border" />
      </div>
    );
  return (
    <div
      className={cn(
        "flex items-start gap-2 rounded-lg border px-3 py-2 text-[12.5px] select-text",
        tone === "auth" ? "border-warning/40 bg-warning/10" : "border-destructive/40 bg-destructive/10",
      )}
    >
      {tone === "auth" ? <KeyRound className="mt-0.5 size-4 shrink-0 text-warning" /> : <CircleAlert className="mt-0.5 size-4 shrink-0 text-destructive" />}
      <div className="min-w-0 break-words whitespace-pre-wrap">{children}</div>
    </div>
  );
}

function ImageCard({ item, chatId }: { item: Extract<Item, { kind: "image" }>; chatId: number }) {
  return (
    <div className="space-y-2 rounded-lg border bg-card px-3 py-2" data-testid="image-generation" data-role={item.role} data-status={item.status}>
      <div className="flex items-center gap-2 text-[12.5px]">
        <RoleName chatId={chatId} role={item.role} size={24} />
        <span className="font-medium">이미지 생성</span>
        <span className={cn("ml-auto flex items-center gap-1 text-[12px]", item.status === "done" ? "text-success" : item.status === "error" ? "text-destructive" : "text-primary")}>
          {item.status === "running" ? <WorkingIndicator chatId={chatId} role={item.role} className="size-3.5" /> : item.status === "done" ? <Check className="size-3.5" /> : <AlertTriangle className="size-3.5" />}
          {item.status === "running" ? "생성 중" : item.status === "done" ? "완료" : "오류"}
        </span>
      </div>
      {item.prompt && <div data-chat-search-text><Markdown text={item.prompt} className="text-[12px] text-muted-foreground" /></div>}
      {item.error && <div data-chat-search-text className="text-[12.5px] text-destructive select-text">{item.error}</div>}
      {item.attachment && <AttachmentChip a={item.attachment} preview />}
    </div>
  );
}

const ToolCard = memo(function ToolCard({ item, chatId, nested }: { item: Extract<Item, { kind: "tool" }>; chatId: number; nested: boolean }) {
  const [open, setOpen] = useState(false);
  const searching = !!useContext(ChatSearchQuery).trim();
  const showOpen = open || searching;
  const state = !item.result ? "running" : item.result.ok ? "ok" : "fail";
  const shell = item.name === "Bash" || item.name === "PowerShell" || item.name === "명령";
  const brief = item.input.split("\n").find((l) => l.trim() && l.trim() !== "{") ?? "";
  // History pages shorten long input/output and diffs; the full call/result is one event away.
  const [full, setFull] = useState<{ input?: string; diffs?: FileDiff[]; output?: string; loaded?: boolean }>({});
  const [loadingFull, setLoadingFull] = useState(false);
  const clipped = !full.loaded && (!!item.callEventId || !!item.result?.eventId);
  const loadFull = async () => {
    setLoadingFull(true);
    try {
      const [call, result] = await Promise.all([
        item.callEventId ? loadFullEvent(api.loadEvent, chatId, item.callEventId) : undefined,
        item.result?.eventId ? loadFullEvent(api.loadEvent, chatId, item.result.eventId) : undefined,
      ]);
      setFull({
        input: call?.event.type === "tool_call" ? call.event.input : undefined,
        diffs: call?.event.type === "tool_call" ? call.event.diffs : undefined,
        output: result?.event.type === "tool_result" ? result.event.output : undefined,
        loaded: true,
      });
    } catch (e) {
      useStore.getState().toast(errorMessage(e));
    } finally {
      setLoadingFull(false);
    }
  };
  const input = full.input ?? item.input;
  const diffs = full.diffs ?? item.diffs;
  const output = full.output ?? item.result?.output ?? "";
  return (
    <div className={cn("overflow-hidden rounded-lg border bg-card", !nested && "ml-3.5")} data-testid="tool-card">
      <button type="button" className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-accent/60" aria-expanded={showOpen} disabled={searching} onClick={() => setOpen(!open)}>
        <ChevronRight className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", showOpen && "rotate-90")} />
        {shell ? <Terminal className="size-3.5 shrink-0 text-muted-foreground" /> : <Wrench className="size-3.5 shrink-0 text-muted-foreground" />}
        <span className="shrink-0 text-[12.5px] font-medium">{item.name}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-muted-foreground">{brief.trim()}</span>
        {item.diffs?.[0] && <Stats diff={item.diffs.map((d) => d.diff).join("\n")} />}
        {state === "running" && <WorkingIndicator chatId={chatId} role={item.role} className="size-3.5" />}
        {state === "ok" && <Check className="size-3.5 shrink-0 text-success" />}
        {state === "fail" && <X className="size-3.5 shrink-0 text-destructive" />}
      </button>
      {showOpen && (
        <div className="space-y-2 border-t p-2.5">
          {diffs?.length ? (
            <DiffList files={diffs} defaultOpen />
          ) : (
            <pre data-chat-search-text className="max-h-64 overflow-auto rounded-md bg-code-bg p-2.5 font-mono text-[12px] whitespace-pre-wrap select-text">{input}</pre>
          )}
          {item.result && (
            <div className="relative">
              <pre
                data-chat-search-text
                className={cn(
                  "max-h-72 overflow-auto rounded-md bg-code-bg p-2.5 font-mono text-[12px] whitespace-pre-wrap select-text",
                  !item.result.ok && "text-destructive",
                )}
              >
                {output || "(출력 없음)"}
              </pre>
              {output && !clipped && <CopyButton text={output} className="absolute top-1 right-1" />}
            </div>
          )}
          {clipped && (
            <Button variant="outline" size="xs" data-testid="tool-full" disabled={loadingFull} onClick={() => void loadFull()}>
              {loadingFull ? <Loader2 className="animate-spin" /> : null}
              전체 내용 불러오기{item.inputClipped || item.result?.clipped ? ` (${Math.max(item.inputClipped ?? 0, item.result?.clipped ?? 0).toLocaleString("ko-KR")}자)` : ""}
            </Button>
          )}
        </div>
      )}
    </div>
  );
});

function ApprovalCard({ item, chatId }: { item: Extract<Item, { kind: "approval" }>; chatId: number }) {
  // A history page may have shortened a very large request; the full one loads on demand.
  const [fullRequest, setFullRequest] = useState<ApprovalRequest>();
  const [loadingFull, setLoadingFull] = useState(false);
  const r = fullRequest ?? item.request;
  const { decision } = item;
  const loadFull = async () => {
    if (!item.eventId) return;
    setLoadingFull(true);
    try {
      const e = await loadFullEvent(api.loadEvent, chatId, item.eventId);
      if (e?.event.type === "approval_request") setFullRequest(e.event.request);
    } catch (err) {
      useStore.getState().toast(errorMessage(err));
    } finally {
      setLoadingFull(false);
    }
  };
  const [busy, setBusy] = useState(false);
  const mobile = useMobile();
  const [pendingDecision, setPendingDecision] = useState<"once" | "chat" | "deny" | null>(null);
  const [localDecision, setLocalDecision] = useState<"once" | "chat" | "deny" | "expired" | null>(null);
  const selection = useStore((s) => s.selection);
  const select = useStore((s) => s.select);
  const masterView = !selection?.node || selection.node === "orch";
  const toast = useStore((s) => s.toast);
  const answer = async (d: "once" | "chat" | "deny") => {
    setBusy(true);
    setPendingDecision(d);
    try {
      const effective = await api.answerApproval(chatId, r.id, d);
      const receipt = effective === null ? "expired" : effective === "once" || effective === "chat" || effective === "deny" ? effective : null;
      if (!receipt) return;
      setLocalDecision(receipt);
      setBusy(false);
      setPendingDecision(null);
    } catch (e) {
      toast(errorMessage(e));
      setBusy(false);
      setPendingDecision(null);
    }
  };
  const shownDecision = decision ?? localDecision;
  const status =
    shownDecision === "once" ? "이번만 허용함" : shownDecision === "chat" ? "이 채팅 동안 허용함" : shownDecision === "deny" ? "거부함" : shownDecision === "expired" ? "만료됨" : shownDecision === "auto" ? "자동 허용" : null;
  const receiptText = busy && !decision ? (pendingDecision === "deny" ? "거부 전달 중…" : "승인 전달 중…") : null;
  const high = r.risk === "high";
  return (
    <div
      data-testid="approval"
      data-state={status ? "done" : "pending"}
      data-request-role={r.role}
      className={cn(
        "space-y-2.5 rounded-xl border p-3",
        status ? "bg-card/60 opacity-80" : high ? "border-destructive/50 bg-destructive/8" : "border-warning/50 bg-warning/8",
      )}
    >
      <div className="flex items-center gap-2">
        {high ? <ShieldAlert className="size-4 text-destructive" /> : <Hand className="size-4 text-warning" />}
        <span className="text-[13px] font-semibold">승인 요청</span>
        <RoleName chatId={chatId} role="orch" size={24} />
        <Badge className="font-mono"><span data-chat-search-text>{r.title}</span></Badge>
        {high && <Badge className="border-destructive/40 text-destructive"><span data-chat-search-text>위험 · {r.riskReason}</span></Badge>}
        {receiptText ? (
          <span className="ml-auto flex items-center gap-1 text-[12px] text-primary" data-testid="approval-receipt" role="status" aria-live="polite">
            <Loader2 className="size-3.5 animate-spin" />
            {receiptText}
          </span>
        ) : status ? (
          <span className="ml-auto flex items-center gap-1 text-[12px] text-muted-foreground">
            {shownDecision === "deny" || shownDecision === "expired" ? <X className="size-3.5" /> : <ShieldCheck className="size-3.5" />}
            {status}
          </span>
        ) : null}
      </div>
      {r.role !== "orch" && (
        <div className="flex items-center gap-2 text-[12.5px] text-muted-foreground" data-testid="approval-source">
          <span>마스터가 전달한 작업자 요청</span>
          <RoleName chatId={chatId} role={r.role} size={24} />
        </div>
      )}
      {r.judgeReason && (
        <div className="rounded-md bg-orch/10 px-2.5 py-1.5 text-[12.5px] select-text" data-testid="judge-reason" data-chat-search-text>
          {r.judgeReason}
        </div>
      )}
      {r.reason && <div data-chat-search-text className="text-[12.5px] text-muted-foreground select-text">{r.reason}</div>}
      {r.diffs?.length ? (
        <DiffList files={r.diffs} defaultOpen={!status} />
      ) : (
        <pre data-chat-search-text className="max-h-56 overflow-auto rounded-md bg-code-bg p-2.5 font-mono text-[12px] whitespace-pre-wrap select-text">{r.detail}</pre>
      )}
      {item.eventId && !fullRequest && (
        <Button variant="outline" size="xs" data-testid="approval-full" disabled={loadingFull} onClick={() => void loadFull()}>
          {loadingFull ? <Loader2 className="animate-spin" /> : null} 요청 전체 내용 불러오기
        </Button>
      )}
      {!status && !masterView && (
        <Button size="sm" onClick={() => void select({ chatId })} data-testid="approval-open-master">메인 대화에서 확인</Button>
      )}
      {!status && masterView && (
        // Phones (remote web): 44px buttons.
        <div className={cn("flex flex-wrap gap-2", mobile && "[&_button]:h-11")}>
          <Button size="sm" onClick={() => answer("once")} disabled={busy} data-testid="approve-once">
            이번만 허용
          </Button>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => answer("chat")}
            disabled={busy || high}
            title={high ? "위험한 작업은 매번 확인합니다" : "이 채팅에서 같은 종류의 요청을 자동으로 허용합니다"}
            data-testid="approve-chat"
          >
            이 채팅 동안 허용
          </Button>
          <Button size="sm" variant="outline" onClick={() => answer("deny")} disabled={busy} data-testid="approve-deny">
            거부
          </Button>
        </div>
      )}
    </div>
  );
}

/** An approval the orchestrator answered: one compact line, details on click. */
function AutoApproval({ item, chatId }: { item: Extract<Item, { kind: "auto" }>; chatId: number }) {
  const who = useRole(chatId, item.request.role).name;
  const [open, setOpen] = useState(false);
  const searching = !!useContext(ChatSearchQuery).trim();
  const showOpen = open || searching;
  const r = item.request;
  const allowed = item.decision === "allow";
  const brief = r.detail.split("\n").find((l) => l.trim() && l.trim() !== "{")?.trim() ?? "";
  return (
    <div className="text-[12px]" data-testid="auto-approval" data-decision={item.decision}>
      <button
        className="flex w-full min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-muted-foreground hover:bg-accent/60"
        aria-expanded={showOpen}
        disabled={searching}
        onClick={() => setOpen(!open)}
      >
        {allowed ? <ShieldCheck className="size-3.5 shrink-0 text-success" /> : <X className="size-3.5 shrink-0 text-destructive" />}
        <span className={cn("shrink-0 font-medium", allowed ? "text-success" : "text-destructive")}>
          {MASTER_LABEL} {allowed ? "승인" : "거부"}
        </span>
        <span className="shrink-0">· {who} · <span data-chat-search-text>{r.title}</span></span>
        <span className="min-w-0 truncate font-mono">{brief}</span>
        <span className="min-w-0 shrink truncate">— <span data-chat-search-text>{item.reason}</span></span>
      </button>
      {showOpen && (
        <div className="mt-1 ml-6 space-y-1.5">
          {r.diffs?.length ? (
            <DiffList files={r.diffs} />
          ) : (
            <pre data-chat-search-text className="max-h-48 overflow-auto rounded-md bg-code-bg p-2 font-mono text-[12px] whitespace-pre-wrap select-text">{r.detail}</pre>
          )}
          {r.riskReason && <div className="text-muted-foreground">자동 분류: <span data-chat-search-text>{r.riskReason}</span></div>}
        </div>
      )}
    </div>
  );
}

function ConsultTargetName({ chatId, role }: { chatId: number; role: Role }) {
  return <>{useRole(chatId, role).name}</>;
}

const STATUS_LABEL = { running: "진행 중", done: "완료", error: "오류", stopped: "중지됨", limited: "한도 도달" } as const;

function ConsultCard({ item, chatId }: { item: Extract<Item, { kind: "consult" }>; chatId: number }) {
  const [expanded, setExpanded] = useState(false);
  const main = useContext(MainTimeline);
  const [summaryOpen, setSummaryOpen] = useState(false);
  const searchQuery = useContext(ChatSearchQuery);
  const searching = !!searchQuery.trim();
  const showRequest = expanded || searching;
  const select = useStore((s) => s.select);
  const consult = useStore((s) => s.consults[chatId]?.find((c) => c.id === item.consultId));
  const status = consultCardStatus(item, consult);
  // Main view: the work log stays folded even while running; a pending approval/question inside still opens it.
  const [progressExpanded, setProgressExpanded] = useState(status === "running" && !main);
  const attention = main ? item.children.some((child) => needsAttention(child, false)) : needsAttention(status === item.status ? item : { ...item, status }, true);
  // Main view: the free-text report and the full structured review open together on request.
  const showSummary = !main || summaryOpen || searching;
  const reviewData = consultCardReview(item, consult);
  const hasReport = (status !== "running" && !!item.summary?.trim()) || (item.consultKind === "review" && !!reviewData.review);
  // A failure stays readable in the main view without opening the full report (account metadata skipped).
  const reason = main && status !== "running" && status !== "done" ? consultReason(item.summary) : undefined;
  const masterAssignment = main && item.from === "orch";
  const requestBrief = item.request.split("\n").find((line) => line.trim())?.trim() ?? "(요청 내용 없음)";
  const actualEffort = consult?.effort;
  const effortTitle = `CLI에 전달한 설정입니다. 서비스 정책에 따라 조정될 수 있습니다.${consult?.requestedEffort && consult.requestedEffort !== actualEffort ? ` 마스터 요청: ${consult.requestedEffort}` : ""}`;
  return (
    <div className="overflow-hidden rounded-xl border bg-card" data-testid="consult-card" data-status={status}>
      <div className="flex items-center gap-2 px-3 py-2">
        <button
          type="button"
          className="flex min-w-0 flex-1 flex-wrap items-center gap-2 text-left"
          data-testid="consult-request-toggle"
          aria-expanded={showRequest}
          aria-label={searching ? "검색 중 요청 펼침" : `요청 ${showRequest ? "접기" : "펼치기"}`}
          disabled={searching}
          onClick={() => setExpanded(!expanded)}
        >
          <ChevronRight className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", showRequest && "rotate-90")} />
          <RoleName chatId={chatId} role={item.from} size={24} />
          <ArrowRight className="size-3.5 text-muted-foreground" />
          <RoleName chatId={chatId} role={item.to} size={24} />
          <Badge>{CONSULT_KIND_LABEL[item.consultKind]}</Badge>
          <ConsultTime at={item.at} endedAt={item.endedAt} />
          {actualEffort !== undefined && (
            <Badge data-testid="consult-effort" data-effort={actualEffort} aria-label={`CLI 추론 설정 ${effortLabel(actualEffort)}`} title={effortTitle}>
              추론 {effortLabel(actualEffort)}
            </Badge>
          )}
          {item.scope && item.scope.length > 0 && (
            <span className="min-w-0 max-w-full truncate font-mono text-[11px] text-muted-foreground" title={item.scope.join(", ")}>
              {item.scope.join(", ").slice(0, 40)}
            </span>
          )}
          {!masterAssignment && <><span className="shrink-0 text-[11px] text-muted-foreground">요청</span>
          <span data-testid="consult-request-brief" className="min-w-0 flex-1 truncate text-[12.5px] text-muted-foreground">
            {requestBrief}
          </span></>}
          {item.attachments.length > 0 && <span className="shrink-0 text-[11px] text-muted-foreground">첨부 {item.attachments.length}개</span>}
        </button>
        {item.files && item.files.length > 0 && <Badge>파일 {item.files.length}개</Badge>}
        <span data-testid="consult-status" title={status === "done" ? "이 협의의 응답이 끝났습니다. 전체 작업의 완료 여부는 마스터 답변과 계획에서 확인하세요." : undefined} className={cn("flex items-center gap-1 text-[12px]", status === "done" ? "text-success" : status === "running" ? "text-primary" : "text-muted-foreground")}>
          {status === "running" ? <WorkingIndicator chatId={chatId} role={item.to} /> : status === "done" ? <Check className="size-3.5" /> : <AlertTriangle className="size-3.5" />}
          {STATUS_LABEL[status]}
        </span>
        <Button variant="ghost" size="xs" onClick={() => select({ chatId, node: `consult:${item.consultId}` })}>
          열기
        </Button>
      </div>
      {masterAssignment && !showRequest && <div className="px-3 pb-2.5">
        <div data-testid="consult-request-brief" className="line-clamp-3 select-text whitespace-pre-wrap text-[13px] leading-relaxed [overflow-wrap:anywhere]">{item.request}</div>
      </div>}
      {item.reason && (
        <div className="border-t px-3 py-1.5 text-[11.5px] text-muted-foreground select-text" data-testid="consult-reason">
          배정 이유 · <span data-chat-search-text>{item.reason}</span>
        </div>
      )}
      {reason && (
        <div className="border-t px-3 py-1.5 text-[12px] text-destructive select-text" data-testid="consult-error-line">
          <span data-chat-search-text>{reason}</span>
        </div>
      )}
      {hasReport && main && !searching && (
        <div className="border-t px-3 py-1.5">
          <button type="button" className="flex items-center gap-1 text-[12px] text-muted-foreground hover:text-foreground" data-testid="consult-summary-toggle" aria-expanded={summaryOpen} onClick={() => setSummaryOpen(!summaryOpen)}>
            <ChevronRight className={cn("size-3.5", summaryOpen && "rotate-90")} /> 결과 보고 {summaryOpen ? "접기" : "펼치기"}
          </button>
        </div>
      )}
      {status !== "running" && item.summary?.trim() && showSummary && (
        <div className="border-t px-3 py-2 text-[12px]" data-testid="consult-summary">
          <div className="mb-1 text-[11px] font-medium text-muted-foreground">결과 요약</div>
          <div data-chat-search-text><Markdown text={item.summary} className="text-[12.5px]" /></div>
        </div>
      )}
      {item.consultKind === "review" && <ReviewResultView {...reviewData} compact={!showSummary} />}
      {showRequest && (
        <div className="border-t bg-background/40 p-3" data-testid="consult-request-details">
          <div className="rounded-lg border bg-card px-3 py-2">
            <div className="mb-1 text-[11px] font-medium text-muted-foreground">요청</div>
            <div data-testid="consult-request-body" data-chat-search-text>
              <Markdown text={item.request} className="text-[13px]" />
            </div>
            {item.attachments.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1.5" data-testid="consult-request-attachments">
                {item.attachments.map((a) => (
                  <AttachmentChip key={a.id} a={a} />
                ))}
              </div>
            )}
          </div>
        </div>
      )}
      {item.children.length > 0 ? (
        <div className="border-t p-3" data-testid="consult-progress">
          {!attention && !searching && <button type="button" className="mb-1 flex items-center gap-1 text-[12px] text-muted-foreground hover:text-foreground" data-testid="consult-progress-toggle" aria-expanded={progressExpanded} onClick={() => setProgressExpanded(!progressExpanded)}>
            <ChevronRight className={cn("size-3.5", progressExpanded && "rotate-90")} /> 작업 기록 {item.children.length}개 · {progressExpanded ? "접기" : "펼치기"}
          </button>}
          {(attention || progressExpanded || searching) && <ItemList items={item.children} chatId={chatId} nested live={status === "running"} />}
        </div>
      ) : (
        status === "running" && (
          <div className="flex items-center gap-2 border-t p-3 text-[12px] text-muted-foreground" data-testid="consult-progress">
            <WorkingIndicator chatId={chatId} role={item.to} /> <ConsultTargetName chatId={chatId} role={item.to} /> 작업 시작 중…
          </div>
        )
      )}
      {item.files && item.files.length > 0 && (
        <div className="border-t px-3 py-2 text-[12px] text-muted-foreground">
          변경한 파일: <span data-chat-search-text className="font-mono">{item.files.join(", ")}</span>
        </div>
      )}
    </div>
  );
}

function AskCard({ item, chatId }: { item: Extract<Item, { kind: "ask" }>; chatId: number }) {
  const [text, setText] = useState("");
  const [pending, setPending] = useState(false);
  const [submitted, setSubmitted] = useState<string>();
  const [rejected, setRejected] = useState(false);
  const sending = useRef(false);
  const toast = useStore((s) => s.toast);
  const live = useStore(s => s.chats.some(c => c.id === chatId && ["working", "approval"].includes(c.status)));
  const response = item.answer ?? submitted;
  const expired = response === EXPIRED_ASK_ANSWER || (response === undefined && (rejected || !live && !item.planConfirm));
  const answer = async (a: string) => {
    if (sending.current || expired || response !== undefined) return;
    sending.current = true;
    setPending(true);
    try {
      if (await api.answerAskUser(chatId, item.id, a)) setSubmitted(a);
      else { setRejected(true); toast("이미 답변했거나 만료된 질문입니다. 현재 질문에 답변해 주세요."); }
    } catch (e) { toast(errorMessage(e)); }
    finally { sending.current = false; setPending(false); }
  };
  return (
    <div className={cn("space-y-2.5 rounded-xl border p-3", expired ? "border-border bg-muted/20" : "border-primary/40 bg-primary/6")} data-testid="ask-card" data-ask-id={item.id} data-expired={expired || undefined} tabIndex={-1}>
      <div className="flex items-center gap-2 text-[13px] font-semibold">
        <MessageCircleQuestion className="size-4 text-primary" />
        마스터의 질문 <ItemTime at={item.at} />
        {expired && <span className="text-[12px] font-normal text-muted-foreground">종료됨</span>}
      </div>
      <div data-chat-search-text><Markdown text={item.question} /></div>
      {expired ? <div className="text-[12.5px] text-muted-foreground">이미 종료되었거나 만료된 질문입니다.</div> : response !== undefined ? (
        <div className="text-[12.5px] text-muted-foreground">
          답변: <span data-chat-search-text className="text-foreground">{response}</span> {item.answeredAt !== undefined && <ItemTime at={item.answeredAt} />}
        </div>
      ) : (
        <>
          {item.options.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {item.options.map((o) => (
                <Button key={o} size="sm" variant="secondary" disabled={pending} onClick={() => void answer(o)}>
                  {o}
                </Button>
              ))}
            </div>
          )}
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (text.trim()) void answer(text.trim());
            }}
          >
            <Input value={text} onChange={(e) => setText(e.target.value)} disabled={pending} placeholder="직접 답하기" className="h-8" />
            <Button size="sm" type="submit" disabled={pending || !text.trim()}>
              {pending ? "전달 중…" : "답하기"}
            </Button>
          </form>
        </>
      )}
    </div>
  );
}
