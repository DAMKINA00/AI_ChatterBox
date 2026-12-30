// Remote web UI served by src/main/remote-web.ts: chats (create, rename, archive, delete, search), live
// timeline, instructions and commands, approvals, uploads, projects, usage and the page theme.
// Reuses the desktop timeline fold (buildItems/planOf/appendEvent); Markdown is rendered without raw HTML.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft, BarChart3, Flag, FolderKanban, LoaderCircle, LogOut, Monitor, Moon, Pause, Play,
  MessageCircleQuestion, Pencil, Plus, Search, Settings2, Square, Sun, X,
} from "lucide-react";
import { REMOTE_EVENTS, REMOTE_LIMITS, type RemoteChatResponse, type RemoteSearchResponse } from "../../../shared/remote-web";
import { CONSULT_KIND_LABEL, roleName, type AttachmentRef, type Chat, type ChatAgent, type ChatStatus, type Consult, type ConsultStatus, type RunStatsRows, type TimelineEvent } from "../../../shared/types";
import { ItemTime, ConsultTime } from "../components/ItemTime";
import { buildItems, markClipped, planOf, projectTimeline, type Item } from "../timeline";
import { forkEventId } from "../lib/fork";
import { consultCardReview, consultCardStatus } from "../lib/review-summary";
import { needsAttention } from "../timeline-window";
import { EXPIRED_ASK_ANSWER } from "../../../shared/ask-lifecycle";
import { consultReason } from "../../../shared/room-message";
import { cn } from "../lib/utils";
import { ApiError, AuthError, logout as logoutRequest, request, setCsrf, url } from "./api";
import { Login } from "./Login";
import { BoardroomTabs } from "./Boardroom";
import { ChatSettings } from "./ChatSettings";
import { Composer } from "./Composer";
import { chatGroups, formatBytes, INLINE_IMAGE, nextTheme, remoteAskOpen, THEME_LABEL, withoutDeleted, type ProjectRef } from "./logic";
import { ProjectsSheet, useProjects } from "./Projects";
import { applyChatUpdate, applyMessage, detailStateEvents, mergeChats, mergeSnapshot, prependOlder, type Detail, type StreamMessage } from "./stream";
import type { EventPage } from "../../../shared/event-page";
import { useTheme } from "./theme";
import { Btn, Card, Clip, ConfirmHost, errorText, FIELD, Md } from "./ui";
import { UsageSheet } from "./Usage";
import { planHistory } from "../lib/plan-history";
import { isPlanChangedError, PLAN_CHANGED_TEXT, planActionsAvailable, planRunArg, planVersion } from "../lib/plan-view";
import { planAskId } from "../lib/plan-mode";
import { consultCardDomId, ForkAction, ForkContext, ForkOriginBar, PlanHistoryList, PlanSteps, PlanSummary, ReviewBlock, ReviewTotalsLine, RunStatsSheet } from "./Improvements";
import { pendingWorkerApprovals, runningAssignments, WORKER_ACCEPTANCE } from "../lib/worker-activity";

const STATUS_LABEL: Record<ChatStatus, string> = {
  idle: "대기", working: "작업 중", approval: "승인 대기", pausing: "일시정지 중", paused: "일시정지", done: "완료", error: "오류", interrupted: "중단됨",
};
const CONSULT_STATUS_LABEL: Record<ConsultStatus, string> = { running: "진행 중", done: "완료", error: "오류", stopped: "중지", limited: "한도 도달" };
const DECISION_LABEL: Record<string, string> = { once: "한 번 허용함", chat: "이 채팅에서 허용함", deny: "거부함", auto: "자동 처리됨", expired: "만료됨" };
const busyStatus = (s: ChatStatus) => s === "working" || s === "approval" || s === "pausing" || s === "paused";



export function RemoteApp() {
  const [auth, setAuth] = useState<"checking" | "login" | "ok">("checking");
  useEffect(() => {
    request<{ csrf: string }>("/api/session").then(s => { setCsrf(s.csrf); setAuth("ok"); }).catch(() => setAuth("login"));
  }, []);
  if (auth === "checking") return <div className="flex h-dvh items-center justify-center text-muted-foreground"><LoaderCircle className="size-5 animate-spin" /></div>;
  if (auth === "login") return <Login onDone={() => setAuth("ok")} />;
  return <BoardroomTabs><Workspace onLoggedOut={() => { setCsrf(""); setAuth("login"); }} /></BoardroomTabs>;
}

function Workspace({ onLoggedOut }: { onLoggedOut: () => void }) {
  const [chats, setChats] = useState<Chat[]>([]);
  const [projects, setProjects] = useState<ProjectRef[]>([]);
  const [selected, setSelected] = useState<number | null>(() => Number(/^#chat=(\d+)$/.exec(location.hash)?.[1]) || null);
  const [detail, setDetail] = useState<Detail>();
  const [error, setError] = useState<string>();
  const [sheet, setSheet] = useState<"projects" | "usage" | "chat" | null>(null);
  const [theme, setTheme] = useTheme();
  // seq each held chat object came from; older snapshots never undo newer chat:updated messages.
  const versions = useRef(new Map<number, number>()).current;
  const deleted = useRef(new Map<number, number>()).current;
  const forgetChat = useCallback((id: number, seq: number) => {
    if ((versions.get(id) ?? -1) > seq) return false;
    versions.set(id, seq);
    deleted.set(id, seq);
    setChats(list => withoutDeleted(list, deleted, versions));
    return true;
  }, [deleted, versions]);
  const fail = useCallback((e: unknown) => { if (e instanceof AuthError) onLoggedOut(); else setError(errorText(e)); }, [onLoggedOut]);
  const projectData = useProjects(fail);
  const reloadProjects = projectData.reload;
  const loadChats = useCallback(() => request<{ seq: number; chats: Chat[]; projects: ProjectRef[] }>(url("/api/chats")).then(r => {
    setChats(list => withoutDeleted(mergeChats(list, versions, r.chats, r.seq), deleted, versions));
    setProjects(r.projects);
  }).catch(fail), [fail, versions, deleted]);

  useEffect(() => { void loadChats(); }, [loadChats]);
  useEffect(() => {
    history.replaceState(null, "", `${location.pathname}${location.search}${selected ? `#chat=${selected}` : ""}`);
    setDetail(undefined);
    let closed = false;
    // Messages that arrive while a snapshot loads wait here and are replayed on top of it (see stream.ts).
    let buffer: StreamMessage[] | null = null;
    let latest = 0;
    const loadDetail = (id: number) => {
      buffer = [];
      const attempt = ++latest;
      request<Detail & { seq: number; chat: Chat }>(url("/api/chats/:id", id)).then(r => {
        // A reconnect started a newer snapshot; that one owns the buffer.
        if (closed || attempt !== latest) return;
        setDetail(mergeSnapshot(r, buffer ?? [], id));
        buffer = null;
        setChats(list => withoutDeleted(mergeChats(list, versions, [r.chat], r.seq, true), deleted, versions));
      }).catch(e => { if (attempt === latest) buffer = null; fail(e); });
    };
    const source = new EventSource(selected ? `${url("/api/stream")}?chat=${selected}` : url("/api/stream"));
    // Every (re)connect reloads the snapshots so nothing missed while offline stays missing.
    source.onopen = () => { setError(undefined); void loadChats(); void reloadProjects(); if (selected) loadDetail(selected); };
    source.onerror = () => { void request(url("/api/session")).catch(fail); };
    source.addEventListener(REMOTE_EVENTS.chatUpdated, e => {
      const [chat] = JSON.parse((e as MessageEvent).data) as [Chat];
      const seq = Number((e as MessageEvent).lastEventId);
      if ((deleted.get(chat.id) ?? -1) >= seq) return;
      setChats(list => applyChatUpdate(list, versions, chat, seq));
    });
    source.addEventListener(REMOTE_EVENTS.chatDeleted, e => {
      const [id] = JSON.parse((e as MessageEvent).data) as [number];
      if (forgetChat(id, Number((e as MessageEvent).lastEventId)) && id === selected) {
        setSelected(null);
        setSheet(s => (s === "chat" ? null : s));
      }
    });
    source.addEventListener(REMOTE_EVENTS.projectsUpdated, () => { void reloadProjects(); void loadChats(); });
    for (const channel of [REMOTE_EVENTS.chatEvent, REMOTE_EVENTS.agentsUpdated, REMOTE_EVENTS.consultUpdated]) source.addEventListener(channel, e => {
      const message: StreamMessage = { seq: Number((e as MessageEvent).lastEventId), channel, args: JSON.parse((e as MessageEvent).data) };
      if (buffer) buffer.push(message);
      else if (selected) setDetail(d => (d ? applyMessage(d, selected, message) : d));
    });
    return () => { closed = true; source.close(); };
  }, [selected, loadChats, reloadProjects, fail, versions, deleted, forgetChat]);

  const chat = chats.find(c => c.id === selected);
  const chatVersion = chat ? versions.get(chat.id) ?? 0 : 0;
  // Opening a chat marks it read (the desktop does the same on select); replies that arrive while it is open too.
  useEffect(() => {
    if (chat?.unread) void request(url("/api/chats/:id/viewed", chat.id), {}).catch(fail);
  }, [chat?.id, chat?.unread, fail]);

  // Back to the login page only when the session really ended (or had already ended, 401); otherwise
  // the session may still be alive: show the failure and keep the button for another try.
  const logout = async () => {
    try { await logoutRequest(); }
    catch (e) { setError(`로그아웃하지 못했습니다: ${errorText(e)} 다시 시도하세요.`); return; }
    onLoggedOut();
  };
  const newChat = async (projectId: number) => {
    try { const r = await request<RemoteChatResponse>(url("/api/chats"), { projectId }); setSelected(r.chat.id); void loadChats(); }
    catch (e) { fail(e); }
  };
  const ThemeIcon = theme === "dark" ? Moon : theme === "light" ? Sun : Monitor;
  return (
    <div className="flex h-full bg-background text-foreground">
      <aside className={cn("flex w-full flex-col border-r bg-sidebar md:w-[320px] md:shrink-0", selected && "hidden md:flex")}>
        <div className="flex items-center gap-1 border-b px-3 py-2">
          <div className="min-w-0 flex-1 truncate font-semibold">AI ChatterBox</div>
          <Btn variant="ghost" onClick={() => setTheme(nextTheme(theme))} aria-label={`테마: ${THEME_LABEL[theme]} (눌러서 변경)`} title={`테마: ${THEME_LABEL[theme]}`}><ThemeIcon /></Btn>
          <Btn variant="ghost" onClick={() => setSheet("projects")} aria-label="프로젝트" title="프로젝트"><FolderKanban /></Btn>
          <Btn variant="ghost" onClick={() => setSheet("usage")} aria-label="사용량" title="사용량"><BarChart3 /></Btn>
          <Btn variant="ghost" onClick={() => void logout()} aria-label="로그아웃" title="로그아웃"><LogOut /></Btn>
        </div>
        {error && <div role="alert" className="flex items-start gap-2 border-b px-4 py-2 text-[12.5px] text-destructive"><span className="flex-1">{error}</span><button type="button" aria-label="오류 닫기" onClick={() => setError(undefined)}><X className="size-3.5" /></button></div>}
        <ChatList chats={chats} projects={projects} selected={selected} onSelect={setSelected} onNewChat={id => void newChat(id)} onError={fail} />
      </aside>
      <main className={cn("min-w-0 flex-1", !selected && "hidden md:block")}>
        {chat ? <ChatPane key={chat.id} chat={chat} detail={detail} onOlder={page => setDetail(d => (d ? prependOlder(d, page) : d))} sourceExists={!!chat.fork && chats.some(c => c.id === chat.fork!.sourceChatId)}
          onOpenChat={id => { setSelected(id); void loadChats(); }} onBack={() => setSelected(null)} onSettings={() => setSheet("chat")} onError={fail} />
          : <div className="flex h-full items-center justify-center text-muted-foreground">채팅을 선택하세요.</div>}
      </main>
      {sheet === "chat" && chat && <ChatSettings chat={chat} project={projectData.projects.find(p => p.id === chat.projectId)} onClose={() => setSheet(null)}
        onDeleted={() => { if (!forgetChat(chat.id, chatVersion)) void loadChats(); setSheet(null); setSelected(null); }} onAuthError={fail} />}
      {sheet === "projects" && <ProjectsSheet data={projectData} onClose={() => setSheet(null)} onChanged={() => { void reloadProjects(); void loadChats(); }}
        onOpenChat={id => { setSheet(null); setSelected(id); void loadChats(); }} onAuthError={fail} />}
      {sheet === "usage" && <UsageSheet onClose={() => setSheet(null)} onAuthError={fail} />}
      <ConfirmHost />
    </div>
  );
}

function ChatList({ chats, projects, selected, onSelect, onNewChat, onError }: {
  chats: Chat[]; projects: ProjectRef[]; selected: number | null; onSelect: (id: number) => void; onNewChat: (projectId: number) => void; onError: (e: unknown) => void;
}) {
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<Set<number> | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  useEffect(() => {
    const q = query.trim();
    if (!q) { setMatches(null); return; }
    let alive = true;
    const timer = setTimeout(() => {
      request<RemoteSearchResponse>(url("/api/search", undefined, { q: q.slice(0, REMOTE_LIMITS.search) }))
        .then(r => { if (alive) setMatches(new Set(r.chatIds)); }).catch(onError);
    }, 300);
    return () => { alive = false; clearTimeout(timer); };
  }, [query, onError]);
  // Search covers archived chats too, so their matches are listed.
  const groups = chatGroups(chats, projects, showArchived || !!matches, matches);
  return (
    <>
      <div className="grid gap-1.5 border-b px-3 py-2">
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <input type="search" value={query} maxLength={REMOTE_LIMITS.search} onChange={e => setQuery(e.target.value)} placeholder="채팅 검색 (제목·내용)" aria-label="채팅 검색" className={cn(FIELD, "h-9 pl-8 text-[13.5px]")} />
        </div>
        <label className="flex items-center gap-2 text-[12px] text-muted-foreground"><input type="checkbox" checked={showArchived} onChange={e => setShowArchived(e.target.checked)} /> 보관된 채팅 보기</label>
      </div>
      {!groups.length ? <div className="p-4 text-[13px] text-muted-foreground">{matches ? "검색 결과가 없습니다." : "표시할 채팅이 없습니다."}</div> : (
        <nav className="flex-1 overflow-y-auto p-2" aria-label="채팅 목록">
          {groups.map(({ project, chats }) => (
            <section key={project.id} className="mb-3">
              <div className="flex items-center gap-1 px-2">
                <h2 className="min-w-0 flex-1 truncate py-1 text-[11.5px] font-medium text-muted-foreground">{project.name}{project.archived ? " (보관됨)" : ""}</h2>
                {!project.archived && <button type="button" onClick={() => onNewChat(project.id)} aria-label={`${project.name}에 새 채팅`} title="새 채팅" className="rounded p-1.5 text-muted-foreground hover:bg-accent"><Plus className="size-4" /></button>}
              </div>
              {chats.map(c => (
                <button key={c.id} type="button" onClick={() => onSelect(c.id)} aria-current={c.id === selected}
                  className={cn("flex w-full items-center gap-2 rounded-md px-2 py-2.5 text-left text-[13.5px] hover:bg-accent", c.id === selected && "bg-accent", c.archived && "opacity-60")}>
                  {c.unread ? <span className="size-2 shrink-0 rounded-full bg-primary" role="img" aria-label="읽지 않음" /> : <span className="size-2 shrink-0" />}
                  <span className={cn("min-w-0 flex-1 truncate", c.unread && "font-semibold")}>{c.title}</span>
                  {!c.projectCoordinator && <span className="text-xs tabular-nums text-muted-foreground">#{c.id}</span>}
                  <StatusBadge status={c.status} />
                </button>
              ))}
              {!chats.length && <div className="px-2 py-1.5 text-[12px] text-muted-foreground">채팅 없음</div>}
            </section>
          ))}
        </nav>
      )}
    </>
  );
}

function StatusBadge({ status }: { status: ChatStatus }) {
  return <span className={cn("shrink-0 rounded-md border px-1.5 py-0.5 text-[11px]",
    status === "working" && "border-primary/50 text-primary", (status === "approval" || status === "interrupted") && "border-warning/60 text-warning",
    status === "error" && "border-destructive/50 text-destructive", status === "done" && "text-success")}>{STATUS_LABEL[status]}</span>;
}

function ChatPane({ chat, detail, onOlder, sourceExists, onOpenChat, onBack, onSettings, onError }: { chat: Chat; detail?: Detail; onOlder: (page: EventPage) => void; sourceExists: boolean; onOpenChat: (id: number) => void; onBack: () => void; onSettings: () => void; onError: (e: unknown) => void }) {
  const [statsOpen, setStatsOpen] = useState(false);
  const live = chat.status === "working" || chat.status === "approval";
  const items = useMemo(() => {
    const timeline = detail ? markClipped(buildItems(detail.events, undefined, live), detail.events) : [];
    return chat.projectCoordinator ? projectTimeline(timeline) : timeline;
  }, [detail, live, chat.projectCoordinator]);
  // Pinned state (plan, worker state) covers the whole history: loaded pages plus the older context.
  const all = useMemo(() => detailStateEvents(detail), [detail]);
  const plan = useMemo(() => (detail ? planOf(all) : null), [detail, all]);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  // Height before an older page went in on top, so the reader stays where they were.
  const before = useRef<number | null>(null);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && before.current !== null) { el.scrollTop += el.scrollHeight - before.current; before.current = null; return; }
    if (stick.current) el?.scrollTo({ top: el.scrollHeight });
  }, [items]);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const loadOlder = async () => {
    if (!detail?.hasMore || detail.start === undefined || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const page = await request<EventPage>(url("/api/chats/:id", chat.id, { before: String(detail.start) }));
      if (page.events.length) before.current = scroller.current?.scrollHeight ?? null;
      onOlder(page);
    } catch (e) { onError(e); } finally { setLoadingOlder(false); }
  };
  const [pending, setPending] = useState(false);
  const act = async (path: string, body: unknown = {}) => {
    setPending(true);
    try { await request(path, body); }
    catch (e) { onError(isPlanChangedError(e) && !(e instanceof AuthError) ? new Error(`${PLAN_CHANGED_TEXT} (${errorText(e)})`) : e); }
    finally { setPending(false); }
  };
  const command = (name: string, arg = "") => act(url("/api/chats/:id/command", chat.id), { name, arg });
  const agents = detail?.agents ?? [];
  const running = runningAssignments(chat.status, detail?.consults, pendingWorkerApprovals(all));
  const working = agents.filter(agent => agent.status === "active" && running.has(agent.key));
  return (
    <div className="flex h-full flex-col">
      <header className="flex items-center gap-1.5 border-b px-2 py-2 md:px-3">
        <Btn variant="ghost" className="md:hidden" onClick={onBack} aria-label="채팅 목록"><ArrowLeft /></Btn>
        <h1 className="min-w-0 flex-1 truncate font-semibold">{chat.title}{chat.archived && <span className="ml-1.5 text-[11.5px] font-normal text-muted-foreground">(보관됨)</span>}</h1>
        <StatusBadge status={chat.status} />
        {live && <Btn variant="ghost" disabled={pending} onClick={() => void act(url("/api/chats/:id/pause", chat.id))} aria-label="일시정지" title="일시정지"><Pause /></Btn>}
        {chat.status === "pausing" && <Btn variant="ghost" disabled aria-label="일시정지하는 중"><LoaderCircle className="animate-spin" /></Btn>}
        {chat.status === "paused" && <Btn variant="ghost" disabled={pending} onClick={() => void act(url("/api/chats/:id/resume", chat.id))} aria-label="재개" title="재개"><Play /></Btn>}
        {busyStatus(chat.status) && <Btn variant="destructive" disabled={pending} onClick={() => void act(url("/api/chats/:id/stop", chat.id))} aria-label="중지"><Square /><span className="hidden sm:inline">중지</span></Btn>}
        <Btn variant="ghost" disabled={!detail} onClick={() => setStatsOpen(true)} aria-label="실행 통계" title="실행 통계"><BarChart3 /></Btn>
        <Btn variant="ghost" onClick={onSettings} aria-label="채팅 설정" title="채팅 설정"><Settings2 /></Btn>
      </header>
      {statsOpen && detail && <PagedRunStats chat={chat} detail={detail} agents={agents} onError={onError} onClose={() => setStatsOpen(false)} />}
      <ForkOriginBar chat={chat} exists={sourceExists} onOpen={onOpenChat} />
      {chat.status === "interrupted" && (
        <div className="flex flex-wrap items-center gap-2 border-b border-warning/50 bg-warning/10 px-3 py-2 text-[13px] md:px-6">
          <span className="min-w-0 flex-1">앱이 종료되어 작업이 중단되었습니다.</span>
          <Btn disabled={pending} onClick={() => void act(url("/api/chats/:id/resume", chat.id))}><Play /> 이어서 진행</Btn>
          <Btn variant="ghost" disabled={pending} onClick={() => void act(url("/api/chats/:id/dismiss-interrupted", chat.id))} aria-label="중단 알림 닫기"><X /></Btn>
        </div>
      )}
      <GoalBar chat={chat} pending={pending} onClear={() => void command("goal", "clear")} />
      <TeamPanel chat={chat} consults={detail?.consults ?? []} events={all} items={items} plan={plan} pending={pending} version={plan?.version ?? planVersion(all, plan?.planId)}
        onPlan={(name, arg = "") => void command(name, arg)}
        onRevise={() => { const box = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="지시 입력"]'); box?.focus(); box?.scrollIntoView({ block: "nearest" }); }} />
      <div ref={scroller} onScroll={e => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; }} className="flex-1 overflow-y-auto px-3 py-4 md:px-6">
        {!detail ? <div className="flex justify-center p-6 text-muted-foreground"><LoaderCircle className="size-5 animate-spin" /></div>
          : <div className="mx-auto grid max-w-3xl gap-3">
            {detail.hasMore && <Btn variant="ghost" className="justify-self-center" disabled={loadingOlder} onClick={() => void loadOlder()}>{loadingOlder ? <LoaderCircle className="animate-spin" /> : null} 이전 기록 불러오기</Btn>}
            {items.map(item => <ItemView key={item.key} item={item} chat={chat} onOpenChat={onOpenChat} agents={agents} consults={detail?.consults ?? []} live={live} onError={onError} onForked={c => onOpenChat(c.id)} />)}</div>}
      </div>
      {working.length > 0 && <div className="mx-auto flex w-full max-w-3xl shrink-0 gap-2 overflow-x-auto px-3 py-1" aria-label="작업 중인 에이전트" data-testid="running-workers">
        {working.map(agent => <button type="button" key={agent.id} data-role={agent.key} data-testid="running-worker"
          className="shrink-0 rounded-full border border-primary/30 bg-primary/8 px-2.5 py-1 text-[12px] text-primary hover:bg-primary/15"
          onClick={() => {
            const card = document.getElementById(consultCardDomId(running.get(agent.key)!.id));
            card?.scrollIntoView({ block: "center", behavior: "smooth" });
            card?.focus({ preventScroll: true });
          }}>{agent.nickname} · 작업 중</button>)}
      </div>}
      <Composer chat={chat} onError={onError} />
    </div>
  );
}

/** Run statistics need every event; a chat loaded in pages fetches them in the minimal timing form. */
function PagedRunStats({ chat, detail, agents, onError, onClose }: { chat: Chat; detail: Detail; agents: ChatAgent[]; onError: (e: unknown) => void; onClose: () => void }) {
  // A chat loaded in pages is measured on the server; a running one refreshes every few seconds.
  const live = chat.status === "working" || chat.status === "approval" || chat.status === "pausing";
  const [rows, setRows] = useState<RunStatsRows | null>(null);
  useEffect(() => {
    if (!detail.hasMore) return;
    let alive = true;
    const load = () => request<{ rows: RunStatsRows }>(url("/api/chats/:id/run-stats", chat.id, live ? { live: "1" } : undefined))
      .then(r => { if (alive) setRows(r.rows); })
      // Asked again too soon (the server allows one request every few seconds): try once more shortly.
      .catch(e => { if (e instanceof ApiError && e.status === 429) { if (alive) window.setTimeout(() => { if (alive) void load(); }, 3000); } else onError(e); });
    void load();
    const timer = live ? window.setInterval(() => void load(), 5000) : undefined;
    return () => { alive = false; window.clearInterval(timer); };
  }, [chat.id, detail.hasMore, live, onError]);
  if (detail.hasMore && !rows) return null;
  return <RunStatsSheet chat={chat} events={detail.events} rows={detail.hasMore ? rows ?? undefined : undefined} agents={agents} consults={detail.consults} onClose={onClose} />;
}

const GOAL_LABEL = { active: "진행 중", complete: "완료", blocked: "막힘", paused: "멈춤" } as const;

function GoalBar({ chat, pending, onClear }: { chat: Chat; pending: boolean; onClear: () => void }) {
  const g = chat.goal;
  if (!g) return null;
  return (
    <div className="flex items-start gap-2 border-b bg-primary/5 px-3 py-2 text-[12.5px] md:px-6">
      <Flag className="mt-0.5 size-4 shrink-0 text-primary" />
      <div className="min-w-0 flex-1">
        <div><span className="font-medium">목표</span> · {GOAL_LABEL[g.status]} · {g.turns}번째 진행</div>
        <div className="break-words">{g.objective}</div>
        {g.progress && <div className="text-muted-foreground">{g.progress}</div>}
      </div>
      <Btn variant="ghost" disabled={pending} onClick={onClear} aria-label="목표 지우기" title="목표 지우기"><X /></Btn>
    </div>
  );
}

/** Attachments of a sent instruction: images inline, other files as downloads (served by the remote server). */
function AttachmentLinks({ chatId, attachments }: { chatId: number; attachments: Pick<AttachmentRef, "id" | "name" | "mime" | "size">[] }) {
  return (
    <div className="mt-1.5 grid gap-1.5">
      {attachments.map(a => {
        // ?chat= lets the server check the attachment belongs to this chat.
        const href = url("/api/attachments/:id", a.id, { chat: String(chatId) });
        return INLINE_IMAGE.test(a.mime)
          ? <a key={a.id} href={href} target="_blank" rel="noopener noreferrer"><img src={href} alt={a.name} loading="lazy" className="max-h-48 max-w-full rounded-md border bg-background object-contain" /></a>
          : <a key={a.id} href={href} download={a.name} className="text-[12px] underline underline-offset-2">{a.name} ({formatBytes(a.size)})</a>;
      })}
    </div>
  );
}

function TeamPanel({ chat, consults, events, items, plan, pending, version, onPlan, onRevise }: {
  chat: Chat; consults: Consult[]; events: TimelineEvent[]; items: Item[]; plan: ReturnType<typeof planOf>; pending: boolean;
  /** Version of the proposal on screen; approval sends it so a newer one is never run unseen. */
  version: number; onPlan: (name: "plan-run" | "plan-cancel", arg?: string) => void; onRevise: () => void;
}) {
  // Cancelled, incomplete, failed and stopped plans stay listed with their state and reason.
  const shownPlan = plan;
  const proposed = shownPlan?.state === "proposed";
  const actions = !!shownPlan && planActionsAvailable(shownPlan.state, chat.status);
  const history = useMemo(() => planHistory(events), [events]);
  const reviews = consults.filter(c => c.kind === "review").length;
  // The master's unanswered question while planning (live turn only).
  const askId = useMemo(() => planAskId(events, chat.status, !!chat.planMode, !!shownPlan), [chat.status, chat.planMode, shownPlan, events]);
  const revealAsk = () => {
    const card = [...document.querySelectorAll<HTMLElement>("[data-ask-id]")].find(el => el.dataset.askId === askId);
    for (let p = card?.parentElement; p; p = p.parentElement) if (p instanceof HTMLDetailsElement) p.open = true;
    card?.scrollIntoView({ block: "center", behavior: "smooth" });
    card?.focus({ preventScroll: true });
  };
  if (!shownPlan && !reviews && !history.length && !askId) return null;
  return (
    <details className="border-b bg-muted/30 px-3 py-2 text-[12.5px] md:px-6" open={proposed || (!!shownPlan && busyStatus(chat.status))}>
      <summary className="flex cursor-pointer flex-wrap items-center gap-x-2 font-medium">
        <span>{shownPlan || history.length || askId ? "작업 계획" : "리뷰"}{reviews ? ` · ${reviews}건` : ""}</span>
        {shownPlan && <PlanSummary plan={shownPlan} />}
        {/* In the summary so it shows while the panel is folded (a plan-mode turn asks before any proposal). */}
        {askId && <span role="button" tabIndex={0} data-plan-ask-wait
          onClick={e => { e.preventDefault(); e.stopPropagation(); revealAsk(); }}
          onKeyDown={e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); e.stopPropagation(); revealAsk(); } }}
          className="inline-flex items-center gap-1 rounded-md border border-primary/50 bg-primary/10 px-2 py-0.5 text-[12px] font-medium text-primary">
          <MessageCircleQuestion className="size-3.5" /> 마스터 질문 답변 대기
        </span>}
      </summary>
      {/* A long plan scrolls inside the folded panel instead of pushing the conversation away. */}
      <div className="mt-2 grid max-h-[min(55vh,520px)] gap-2 overflow-y-auto overscroll-contain" data-plan-scroll>
        {shownPlan?.explanation && <div className="text-muted-foreground">{shownPlan.explanation}</div>}
        {shownPlan && <PlanSteps plan={shownPlan} consults={consults} items={items} />}
        <ReviewTotalsLine consults={consults} events={events} />
        {actions ? <div className="flex flex-wrap gap-2">
          <Btn disabled={pending} onClick={() => onPlan("plan-run", planRunArg(shownPlan?.planId, version))} data-plan-version={version}><Play /> v{version} 승인하고 실행</Btn>
          <Btn variant="outline" disabled={pending} onClick={onRevise}><Pencil /> 수정 요청</Btn>
          <Btn variant="outline" disabled={pending} onClick={() => onPlan("plan-cancel")}><X /> 계획 취소</Btn>
          <span className="self-center text-[12px] text-muted-foreground">수정할 점을 아래 입력창에 적어 보내면 새 계획으로 다시 제안됩니다.</span>
        </div> : proposed && <div className="text-[12px] text-muted-foreground">작업이 끝나면 이 계획을 실행하거나 취소할 수 있습니다.</div>}
        <PlanHistoryList history={history} />
      </div>
    </details>
  );
}

type ItemProps = { item: Item; onOpenChat?: (id: number) => void; chat: Chat; agents: ChatAgent[]; consults: Consult[]; live: boolean; onError: (e: unknown) => void; onForked: (chat: Chat) => void; nested?: boolean };

/** Items a history page shortened say so and can show their original text. */
function ItemView(props: ItemProps) {
  if (!props.item.clippedEventIds?.length) return <ItemBody {...props} />;
  return <div className="grid gap-1"><ItemBody {...props} /><ClippedOriginal chatId={props.chat.id} ids={props.item.clippedEventIds} onError={props.onError} /></div>;
}

function ClippedOriginal({ chatId, ids, onError }: { chatId: number; ids: number[]; onError: (e: unknown) => void }) {
  const [text, setText] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const load = async () => {
    setLoading(true);
    try {
      // One at a time: the server allows one original-text request per second per session.
      const texts: string[] = [];
      for (const id of ids) {
        if (texts.length) await new Promise(ok => setTimeout(ok, 1100));
        texts.push((await request<{ id: number; type: string; text: string }>(`${url("/api/chats/:id/events", chatId)}/${id}`)).text);
      }
      setText(texts.join("\n\n"));
    } catch (e) { onError(e); } finally { setLoading(false); }
  };
  return (
    <div className="rounded-md border border-dashed px-2.5 py-1.5 text-[12px] text-muted-foreground">
      {text === null
        ? <div className="flex flex-wrap items-center gap-2">내용이 길어 일부만 표시했습니다.<Btn variant="outline" className="min-h-8 px-2 text-[12px]" disabled={loading} onClick={() => void load()}>{loading ? <LoaderCircle className="animate-spin" /> : null} 원문 보기</Btn></div>
        : <><div className="mb-1">원문</div><pre className="max-h-96 overflow-auto rounded-md bg-code-bg p-2 font-mono text-[11.5px] whitespace-pre-wrap break-all text-foreground">{text}</pre></>}
    </div>
  );
}

function ItemBody({ item, chat, agents, consults, live, onError, onForked, onOpenChat, nested = false }: ItemProps) {
  const forkId = nested ? undefined : forkEventId(item);
  switch (item.kind) {
    case "user":
      return (
        <div className="ml-auto grid max-w-[85%] justify-items-end gap-1">
          <div className="rounded-2xl bg-user-bubble px-3.5 py-2 text-[14px] whitespace-pre-wrap text-primary-foreground">
            {item.queued && <div className="mb-1 text-[11px] opacity-80">{item.delivery === "next" ? "다음 순서 예약" : "작업 중 추가 지시"}</div>}
            {item.text}
            {item.attachments.length > 0 && <AttachmentLinks chatId={chat.id} attachments={item.attachments} />}
          </div>
          <div className="flex items-center gap-2">
            {forkId && <ForkAction chat={chat} eventId={forkId} preview={item.text} onForked={onForked} onError={onError} />}
            <ItemTime at={item.at} />
          </div>
        </div>
      );
    case "message":
      return <div>
        <div className="mb-1 flex flex-wrap items-center gap-2 text-[12px] font-medium text-muted-foreground">
          <span>{roleName(item.role, agents)}{item.streaming ? " · 작성 중…" : ""}</span>
          <ItemTime at={item.at} />
          {forkId && <ForkAction chat={chat} eventId={forkId} preview={item.text} onForked={onForked} onError={onError} />}
        </div>
        {item.room && !nested ? <RoomText text={item.text} /> : <Md text={item.text} />}
      </div>;
    case "fork":
      return <ForkContext item={item} />;
    case "worker-acceptance":
      return <div className="flex flex-wrap gap-x-2 text-[12px]" data-testid="worker-acceptance">
        <span className="font-medium">{roleName(item.role, agents)}</span><span>{WORKER_ACCEPTANCE}</span><span className="text-muted-foreground">자동 확인</span>
        <ItemTime at={item.at} />
      </div>;
    case "tool":
      return (
        <details className="rounded-md border px-2.5 py-1.5 text-[12.5px]">
          <summary className="cursor-pointer truncate"><span className="text-muted-foreground">{roleName(item.role, agents)} · </span>{item.name}{item.result ? (item.result.ok ? " ✓" : " ✗") : " …"}</summary>
          <div className="mt-2 grid gap-2"><Clip text={item.input} />{item.result && <Clip text={item.result.output} />}</div>
        </details>
      );
    case "files":
      return <Card className="text-[12.5px]"><div className="mb-1 font-medium">{roleName(item.role, agents)} 파일 변경{item.ok ? "" : " (실패)"}</div><ul className="grid gap-0.5 font-mono text-[11.5px]">{item.files.map(f => <li key={f.path} className="break-all">{f.kind} {f.path}{f.movePath ? ` → ${f.movePath}` : ""}</li>)}</ul></Card>;
    case "approval":
      return <Approval item={item} chat={chat} agents={agents} live={live} onError={onError} />;
    case "auto":
      return <div className="text-[12px] text-muted-foreground">{roleName(item.request.role, agents)} · {item.request.title} → 마스터가 {item.decision === "allow" ? "허용" : "거부"}{item.reused ? " (기존 결정)" : ""} · {item.reason}</div>;
    case "consult": {
      const consult = consults.find(c => c.id === item.consultId);
      const status = consultCardStatus(item, consult);
      const reason = status !== "running" && status !== "done" ? consultReason(item.summary) : undefined;
      return (
        <div id={consultCardDomId(item.consultId)} tabIndex={-1} data-testid="remote-consult-card" data-status={status} className="rounded-lg outline-none focus:ring-2 focus:ring-primary">
        <Card>
          <div className="flex flex-wrap items-center gap-1.5 text-[12.5px]">
            <span className="font-medium">{roleName(item.from, agents)} → {roleName(item.to, agents)}</span>
            <span className="rounded border px-1.5 text-[11px]">{CONSULT_KIND_LABEL[item.consultKind]}</span>
            <ConsultTime at={item.at} endedAt={item.endedAt} />
            <span data-testid="remote-consult-status" className={cn("text-[11.5px]", status === "running" ? "text-primary" : status === "done" ? "text-success" : "text-destructive")}>{CONSULT_STATUS_LABEL[status]}</span>
          </div>
          <details open={item.from === "orch"} className="mt-1.5 text-[12.5px]"><summary className="cursor-pointer text-muted-foreground">요청 내용</summary><div className="mt-1.5"><Md text={item.request} /></div></details>
          {/* Remote is the short main chat: the full report stays in the desktop master view; a failure keeps its reason. */}
          {reason && <div data-testid="remote-consult-error" className="mt-1.5 break-words text-[12.5px] text-destructive">{reason}</div>}
          {item.consultKind === "review" && <ReviewBlock {...consultCardReview(item, consult)} />}
          {item.children.length > 0 && (
            <details className="mt-2 text-[12.5px]" open={item.children.some(child => needsAttention(child, false))}>
              <summary className="cursor-pointer text-muted-foreground">작업 과정 {item.children.length}개</summary>
              <div className="mt-2 grid gap-2 border-l pl-3">{item.children.map(child => <ItemView key={child.key} item={child} chat={chat} agents={agents} consults={consults} live={live} onError={onError} onForked={onForked} nested />)}</div>
            </details>
          )}
        </Card>
        </div>
      );
    }
    case "image":
      return <div className="text-[12.5px] text-muted-foreground">{roleName(item.role, agents)} · 이미지 생성 {item.status === "running" ? "중" : item.status === "done" ? "완료 (앱에서 확인)" : `실패 ${item.error ?? ""}`}</div>;
    case "ask":
      return <Ask item={item} chat={chat} live={live} onError={onError} />;
    case "peer":
      return <div className="rounded-md bg-muted/50 px-2.5 py-1.5 text-[12.5px]"><span className="font-medium">{roleName(item.from, agents)} → {roleName(item.to, agents)}</span> <ItemTime at={item.at} /> <span className="whitespace-pre-wrap text-muted-foreground">{item.text}</span></div>;
    case "notice":
      if (item.threadUpdate) return <Card><div className="mb-1 text-xs text-muted-foreground"><button className="hover:underline" type="button" onClick={() => item.threadId && onOpenChat?.(item.threadId)}>#{item.threadId} {item.threadUpdate.title}</button> · {item.threadUpdate.worker ?? (item.threadUpdate.state === "result" ? "작업 결과" : "작업 안내")} <ItemTime at={item.at} /></div><Md text={item.text} /></Card>;
      if (item.brief) return <div className="text-sm"><strong>마스터</strong> <ItemTime at={item.at} /> {item.brief}</div>;
      return <div className={cn("text-[12.5px]", item.tone === "info" ? "text-muted-foreground" : "text-destructive")}>{item.text} <ItemTime at={item.at} /></div>;
    case "artifacts":
      return <Card className="text-[12.5px]"><div className="mb-1 font-medium">산출물</div><ul className="font-mono text-[11.5px]">{item.paths.map(p => <li key={p} className="break-all">{p}</li>)}</ul></Card>;
  }
}

/** A long group chat line shows its start and its last line (a question or blocker) and opens in place. */
function RoomText({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  if (open || (text.length <= 700 && text.split("\n").length <= 12)) return <Md text={text} />;
  const last = text.trimEnd().split("\n").findLast(line => line.trim())?.trim() ?? "";
  return <div data-testid="remote-message-long">
    <div className="max-h-40 overflow-hidden"><Md text={text} /></div>
    {last && <div className="mt-1 truncate text-[12px] text-muted-foreground">끝부분 · {last}</div>}
    <button type="button" className="mt-1 text-[12px] text-muted-foreground underline underline-offset-2" data-testid="remote-message-expand" aria-expanded={false} onClick={() => setOpen(true)}>전체 보기</button>
  </div>;
}

function Approval({ item, chat, agents, live, onError }: { item: Extract<Item, { kind: "approval" }>; chat: Chat; agents: ChatAgent[]; live: boolean; onError: (e: unknown) => void }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const { request: r } = item;
  const answer = async (decision: "once" | "chat" | "deny") => {
    setPending(true);
    setError(undefined);
    try { await request(`/api/chats/${chat.id}/approve`, { approvalId: r.id, decision }); }
    catch (e) { if (e instanceof AuthError) onError(e); else setError(errorText(e)); }
    finally { setPending(false); }
  };
  const open = !item.decision && live;
  return (
    <Card className={cn(open && "border-warning/60")}>
      <div className="flex flex-wrap items-center gap-1.5 text-[13px]">
        <span className="font-medium">승인 요청 · {roleName(r.role, agents)}</span>
        <span className={cn("rounded border px-1.5 text-[11px]", r.risk === "high" ? "border-destructive/50 text-destructive" : "text-muted-foreground")}>{r.risk === "high" ? "고위험" : "일반"}</span>
        <span>{r.title}</span>
      </div>
      <div className="mt-2"><Clip text={r.detail} /></div>
      {(r.reason || r.riskReason || r.judgeReason) && <div className="mt-1.5 grid gap-0.5 text-[12px] text-muted-foreground">
        {r.reason && <div>사유: {r.reason}</div>}{r.riskReason && <div>위험: {r.riskReason}</div>}{r.judgeReason && <div>마스터: {r.judgeReason}</div>}
      </div>}
      {r.diffs?.length ? <ul className="mt-1.5 font-mono text-[11.5px]">{r.diffs.map(d => <li key={d.path} className="break-all">{d.kind} {d.path}</li>)}</ul> : null}
      {open ? (
        <div className="mt-2.5 flex flex-wrap gap-2">
          <Btn disabled={pending} onClick={() => void answer("once")}>한 번 허용</Btn>
          {r.risk !== "high" && <Btn variant="outline" disabled={pending} onClick={() => void answer("chat")}>이 채팅에서 허용</Btn>}
          <Btn variant="destructive" disabled={pending} onClick={() => void answer("deny")}>거부</Btn>
        </div>
      ) : <div className="mt-2 text-[12px] text-muted-foreground">{DECISION_LABEL[item.decision ?? "expired"]}</div>}
      {error && <div role="alert" className="mt-1.5 text-[12px] text-destructive">{error}</div>}
    </Card>
  );
}

function Ask({ item, chat, live, onError }: { item: Extract<Item, { kind: "ask" }>; chat: Chat; live: boolean; onError: (e: unknown) => void }) {
  const [text, setText] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const send = async (answer: string) => {
    setPending(true);
    setError(undefined);
    try { await request(`/api/chats/${chat.id}/answer`, { askId: item.id, answer }); setText(""); }
    catch (e) { if (e instanceof AuthError) onError(e); else setError(errorText(e)); }
    finally { setPending(false); }
  };
  const open = remoteAskOpen(item, live);
  return (
    <div data-ask-id={item.id} tabIndex={-1}>
    <Card className={cn(open && "border-warning/60")}>
      <div className="mb-1 text-[12px] font-medium text-muted-foreground">마스터의 질문 <ItemTime at={item.at} /></div>
      <Md text={item.question} />
      {item.answer === EXPIRED_ASK_ANSWER ? <div className="mt-2 text-[12px] text-muted-foreground">이미 종료되었거나 만료된 질문입니다.</div>
        : item.answer !== undefined ? <div className="mt-2 text-[13px]"><span className="text-muted-foreground">답변 · </span>{item.answer} {item.answeredAt !== undefined && <ItemTime at={item.answeredAt} />}</div>
        : open ? (
          <div className="mt-2.5 grid gap-2">
            {item.options.length > 0 && <div className="flex flex-wrap gap-2">{item.options.map(o => <Btn key={o} variant="outline" disabled={pending} onClick={() => void send(o)}>{o}</Btn>)}</div>}
            <form className="flex gap-2" onSubmit={e => { e.preventDefault(); if (text.trim()) void send(text); }}>
              <input value={text} onChange={e => setText(e.target.value)} placeholder="직접 답변" aria-label="직접 답변" className="h-9 min-w-0 flex-1 rounded-md border border-input bg-transparent px-3 text-[13.5px] outline-none" />
              <Btn type="submit" disabled={pending || !text.trim()}>답변</Btn>
            </form>
          </div>
        ) : <div className="mt-2 text-[12px] text-muted-foreground">답변하지 않은 채 종료됨</div>}
      {error && <div role="alert" className="mt-1.5 text-[12px] text-destructive">{error}</div>}
    </Card>
    </div>
  );
}
