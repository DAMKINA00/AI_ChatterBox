import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowDown, ArrowLeft, ArrowUp, BarChart3, Check, ChevronDown, History, ImagePlus, ListChecks, Loader2, Plus, Pause, Play, RotateCcw, Search, ShieldCheck, SlidersHorizontal, Square, Workflow, X } from "lucide-react";
import {
  APPROVAL_MODE_LABEL,
  AGENT_LABEL,
  parseOrchestrator,
  roleName,
  CONSULT_KIND_LABEL,
  type AgentExpression,
  type AgentKind,
  type AttachmentRef,
  type Chat,
  type ChatStatus,
  type ChatAgent,
  type Consult,
  type NodeId,
  type Project,
  type Role,
  type TimelineEvent,
} from "../../../shared/types";
import { api, cn, errorMessage } from "../lib/utils";
import { retryHistory, stateEventsOf, useStore } from "../store";
import type { PendingApproval } from "../../../shared/event-page";
import { withoutAnswered } from "../lib/history-load";
import { buildItems, chatTimelines, latestExpression, markClipped, planOf, projectTimeline } from "../timeline";
import { GoalBar, PlanAskNotice, PlanHistory, PlanPanel } from "./PlanGoal";
import { planHistory } from "../lib/plan-history";
import { planVersion } from "../lib/plan-view";
import { isPlanHotkey, PLAN_TOGGLE_SETTLE_MS, planAskId, planToggleSettled } from "../lib/plan-mode";
import { SLASH_COMMANDS, StatusDialog, type SlashCommand } from "./Commands";
import { AttachmentChip, ItemList, MainTimeline } from "./Items";
import { AgentAvatar } from "./AgentAvatar";
import { defaultEffortForModel, EffortPicker, effortLabel } from "./EffortPicker";
import { ModelPicker, useModelLabel } from "./ModelPicker";
import { formatElapsed, latestInstructionAt } from "../lib/time";
import { seenReplies, statusAnnouncement, unseenLabel, unseenReplies, type SeenReplies } from "../lib/new-responses";
import {
  Button,
  DropdownMenu,
  DropdownMenuCheckItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Kbd,
  Tooltip,
} from "./ui";
import { StatusIcon } from "./Sidebar";
import { WorkingIndicator } from "./WorkingIndicator";
import { ChatSearch, ChatSearchQuery } from "./ChatSearch";
import { ForkOrigin } from "./Fork";
import { ReviewTotalsBar } from "./ReviewResult";
import { RunStatsDialog } from "./RunStats";
import { isRemote, useMobile } from "../lib/remote-mode";
import { forgetOutgoing, sendOutgoing, useOutgoing } from "../lib/outgoing-messages";
import { pendingWorkerApprovals, runningAssignments, workerActivity, type WorkerActivity } from "../lib/worker-activity";

export function ChatView({ chat, project, node: selected }: { chat: Chat; project: Project; node?: NodeId }) {
  const node = selected === "orch" ? undefined : selected;
  const events = useStore((s) => s.events[chat.id]);
  const history = useStore((s) => s.history[chat.id]);
  const loadError = useStore((s) => s.loadErrors[chat.id]);
  // Pinned state reads the whole history: the loaded pages plus the older context events.
  const all = useMemo(() => stateEventsOf(events, history), [events, history]);
  const consults = useStore((s) => s.consults[chat.id]);
  const busy = chat.status === "working" || chat.status === "approval";
  const workerView = !!node;
  const waitingWorkers = useMemo(() => pendingWorkerApprovals(all), [all]);
  const running = useMemo(() => runningAssignments(chat.status, consults, waitingWorkers), [chat.status, consults, waitingWorkers]);
  const liveConsult = workerView && busy ? consults?.findLast(consult => consult.status === "running" &&
    (node === consult.toRole || node === `consult:${consult.id}`)) : undefined;
  const awaitingUser = workerView ? !!liveConsult && waitingWorkers.has(liveConsult.toRole) : chat.status === "approval";
  const streamBusy = workerView ? !!liveConsult : busy;
  const activity = useMemo(() => liveConsult ? workerActivity(all, liveConsult) : undefined, [liveConsult, all]);
  // Items a history page shortened are marked so the view can load their original.
  const outgoing = useOutgoing(chat.id);
  const confirmed = useMemo(() => new Set(outgoing.length ? events?.flatMap(e =>
    e.event.type === "user" && e.event.clientMessageId ? [e.event.clientMessageId] : []) ?? [] : []), [events, outgoing.length]);
  useEffect(() => { if (confirmed.size) forgetOutgoing(chat.id, confirmed); }, [chat.id, confirmed]);
  const items = useMemo(() => {
    const historyItems = events ? markClipped(chatTimelines.build(chat.id, events, node, streamBusy), events) : [];
    const persisted = chat.projectCoordinator ? projectTimeline(historyItems) : historyItems;
    if (!outgoing.length || node) return persisted;
    return [...persisted, ...outgoing.filter(message => !confirmed.has(message.id)).map(message => ({
      ...message, kind: "user" as const, key: `outgoing:${message.id}`, submission: message.failure ? "failed" as const : "sending" as const,
    }))];
  }, [chat.id, chat.projectCoordinator, events, node, streamBusy, outgoing, confirmed]);
  const instructionAt = useMemo(() => latestInstructionAt(all, chat.createdAt), [all, chat.createdAt]);
  const [dragging, setDragging] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const composer = useRef<ComposerHandle>(null);
  const plan = useMemo(() => planOf(all), [all]);
  // A long checklist arrives as its first steps plus the real count (history pages and the snapshot).
  const planOmitted = useMemo(() => {
    const last = all.findLast((e) => e.event.type === "plan_update" && e.role === "orch");
    return last?.event.type === "plan_update" && last.event.stepsTotal ? last.event.stepsTotal - last.event.steps.length : 0;
  }, [all]);
  const ended = useMemo(() => planHistory(all), [all]);
  // Only while the turn is live: a question left unanswered by an ended turn is no longer waited on.
  const askId = useMemo(() => planAskId(all, chat.status, !!chat.planMode, !!plan), [all, chat.status, chat.planMode, plan]);
  const canAttach = !node;

  useEffect(() => {
    const keydown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f" && !document.querySelector('[role="dialog"]')) {
        e.preventDefault();
        setSearchOpen(true);
        document.querySelector<HTMLInputElement>('[aria-label="대화에서 찾을 내용"]')?.select();
      }
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, []);
  useEffect(() => { setDragging(false); }, [node]);

  const agents = useStore((s) => s.agents[chat.id]);
  const nodeLabel = useMemo(() => {
    if (!node) return null;
    if (node.startsWith("consult:")) {
      const c = consults?.find((x) => x.id === Number(node.slice(8)));
      return c ? `협의 ${c.seq} · ${roleName(c.fromRole, agents)} → ${roleName(c.toRole, agents)} · ${CONSULT_KIND_LABEL[c.kind]}` : "협의";
    }
    return roleName(node as Role, agents);
  }, [node, consults, agents]);
  const streamRole: Role | undefined = node?.startsWith("consult:") ? consults?.find(c => c.id === Number(node.slice(8)))?.toRole : node as Role | undefined;
  const masterExpression = useMemo(() => latestExpression(all, "orch"), [all]);
  const announcement = useStatusAnnouncement(chat.status, all);
  // A consult view needs the consult's own start event; older pages load until it is there.
  useEffect(() => {
    const consultId = node?.startsWith("consult:") ? Number(node.slice(8)) : null;
    if (consultId === null || !history?.hasMore) return;
    void useStore.getState().loadUntil(chat.id, (list) => list.some((e) => e.event.type === "consult_start" && e.event.consultId === consultId));
  }, [chat.id, node, history?.hasMore]);

  return (
    <div
      className="relative flex h-full min-h-0 flex-col"
      data-testid="chat-view"
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes("Files")) {
          e.preventDefault();
          e.dataTransfer.dropEffect = canAttach ? "copy" : "none";
          setDragging(canAttach);
        }
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target || !e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false);
      }}
      onDrop={(e) => {
        if (!e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        setDragging(false);
        if (canAttach) composer.current?.addFiles([...e.dataTransfer.files]);
      }}
    >
      <ChatHeader chat={chat} project={project} nodeLabel={nodeLabel} masterExpression={masterExpression} onSearch={() => setSearchOpen(true)} />
      <div role="status" aria-live="polite" aria-atomic="true" className="sr-only" data-testid="chat-status-announcer">{announcement}</div>
      {chat.projectCoordinator && <ProjectThreads chat={chat} events={all} />}
      {!node && <ForkOrigin chat={chat} />}
      {!node && <GoalBar chat={chat} />}
      {!node && plan && <PlanPanel key={`${chat.id}:${plan.state === "proposed" ? plan.planId ?? "proposal" : "tasks"}`} chat={chat} plan={plan} askId={askId} version={plan.version ?? planVersion(all, plan.planId)} onRevise={() => composer.current?.focus()} />}
      {!node && !plan && chat.planMode && askId && <PlanAskNotice askId={askId} />}
      {!node && plan && planOmitted > 0 && (
        <div className="mx-auto mt-1 w-[min(860px,calc(100%-32px))] text-[11.5px] text-muted-foreground" data-testid="plan-steps-omitted">
          체크리스트가 길어 앞 {plan.steps.length}단계만 표시합니다 ({planOmitted}단계 생략).
        </div>
      )}
      {!node && <PlanHistory history={ended} />}
      {!node && <ReviewTotalsBar chatId={chat.id} />}
      {!node && history?.snapshot && history.snapshotAt !== undefined && history.snapshot.approvals.total > 0 && (
        <OlderApprovals chatId={chat.id} before={history.snapshotAt} first={history.snapshot.approvals.pending} total={history.snapshot.approvals.total} />
      )}
      <Timeline key={node ?? "all"} items={items} chatId={chat.id} role={streamRole} busy={streamBusy} awaitingUser={awaitingUser} lastActiveAt={liveConsult ? activity?.at ?? liveConsult.startedAt : chat.lastActiveAt} instructionAt={liveConsult?.startedAt ?? instructionAt} activity={activity} empty={!items.length && !history?.hasMore} loading={!events && !items.length} loadError={loadError}
        hasOlder={!!history?.hasMore} loadingOlder={!!history?.loadingOlder} masterView={!node} mainView={!node}
        searchOpen={searchOpen} searchQuery={searchQuery} onSearchQuery={setSearchQuery} onCloseSearch={() => { setSearchOpen(false); setSearchQuery(""); }} />
      {chat.status === "interrupted" && <InterruptedBanner chat={chat} />}
      {node ? (
        <div className="border-t px-6 py-2.5 text-center text-[12px] text-muted-foreground">
          {nodeLabel} 기록입니다. 지시는{" "}
          <button className="text-primary hover:underline" onClick={() => void useStore.getState().select({ chatId: chat.id })}>
            채팅 화면
          </button>
          에서 보내세요.
        </div>
      ) : (
        <>
          <RunningWorkers chatId={chat.id} agents={agents} running={running} events={all} />
          <Composer ref={composer} chat={chat} project={project} busy={busy} />
        </>
      )}
      {dragging && (
        <div data-testid="file-drop-overlay" className="pointer-events-none absolute inset-2 z-20 flex flex-col items-center justify-center gap-2 rounded-2xl border-2 border-dashed border-primary bg-background/95 text-primary">
          <ImagePlus className="size-8" />
          <div className="text-[14px] font-medium">파일을 여기에 놓아 첨부</div>
          <div className="text-[12px] text-muted-foreground">이미지·문서·코드 파일을 여러 개 한 번에 추가할 수 있습니다</div>
        </div>
      )}
    </div>
  );
}

function ProviderControls({ agent, apiProvider = agent === "deepseek", master = false, children }: { agent: AgentKind; apiProvider?: boolean; master?: boolean; children: ReactNode }) {
  const cli = useStore(s => s.cli.find(c => c.agent === agent));
  const refresh = useStore(s => s.refreshCli);
  const [checking, setChecking] = useState(false);
  const unavailable = agent === "gemini" && !cli?.path;
  const inactive = !apiProvider && (unavailable || cli?.authStatus !== "authenticated");
  const status = !cli?.path ? "CLI 미설치" : cli.authStatus === "required" ? "로그인 필요" : "로그인 확인 필요";
  return <div className="flex shrink-0 flex-nowrap items-center gap-1.5" data-testid={master ? "orch-badge" : "provider-controls"} data-provider={agent} data-state={apiProvider ? "api" : unavailable ? "disabled" : inactive ? "inactive" : "ready"}>
    <div className={cn("flex min-w-0 items-center gap-1.5", inactive && "opacity-45 grayscale")}>{children}</div>
    {inactive && !isRemote() && <button type="button" disabled={checking} className="rounded border px-1.5 py-0.5 text-[10px] text-muted-foreground hover:text-foreground" aria-label={`${master ? "마스터 " : ""}${AGENT_LABEL[agent]} 로그인 상태 다시 확인`} title={unavailable ? "Antigravity CLI(agy) 미설치로 비활성화되었습니다. 설치 후 눌러서 다시 확인하세요." : "로그인이 확인되지 않았습니다. 로그인 후 눌러서 다시 확인하세요. 모델 설정은 변경할 수 있습니다."} onClick={async () => {
      setChecking(true);
      try { await refresh(true, agent); } catch (error) { useStore.getState().toast(errorMessage(error)); }
      finally { setChecking(false); }
    }}>{checking ? "확인 중…" : status}</button>}
  </div>;
}

const threadStatus: Record<ChatStatus, string> = {
  idle: "대기", working: "작업 중", approval: "확인 필요", pausing: "중지 중",
  paused: "일시 정지", done: "완료", error: "오류", interrupted: "중단됨",
};

function ProjectThreads({ chat, events }: { chat: Chat; events: TimelineEvent[] }) {
  const chats = useStore(s => s.chats);
  const select = useStore(s => s.select);
  const [expanded, setExpanded] = useState(false);
  const threads = useMemo(() => {
    const assigned = new Map<number, number>();
    for (const { event, id } of events) {
      if (event.type === "notice" && event.threadId) assigned.set(event.threadId, id);
    }
    return chats.filter(c => c.projectId === chat.projectId && !c.archived && !c.draft && !c.projectCoordinator)
      .sort((a,b) => (assigned.get(b.id) ?? 0) - (assigned.get(a.id) ?? 0) || b.lastActiveAt - a.lastActiveAt);
  }, [chat.projectId, chats, events]);
  const working = threads.filter(c => c.status === "working").length;
  const waiting = threads.filter(c => c.status === "approval").length;
  return (
    <section className="shrink-0 border-b bg-card/50 px-4 py-2 text-[12px]" data-testid="project-threads">
      <div className="mx-auto max-w-[860px]">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="flex items-center gap-1.5 font-medium"><Workflow className="size-3.5 text-orch" />작업 채팅 {threads.length}</span>
          {working > 0 && <span className="text-orch">작업 중 {working}</span>}
          {waiting > 0 && <span className="text-amber-500">확인 필요 {waiting}</span>}
          {threads.length > 3 && <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
            className="ml-auto rounded px-2 py-1 text-muted-foreground hover:bg-accent">{expanded ? "접기" : "전체 보기"}</button>}
        </div>
        <div className="mt-1 grid max-h-[22vh] gap-1 overflow-y-auto sm:grid-cols-2 xl:grid-cols-3">
          {threads.slice(0, expanded ? threads.length : 3).map(t => (
            <button key={t.id} type="button" title={t.title} onClick={() => void select({ chatId: t.id })}
              className="flex min-w-0 items-center gap-1.5 rounded-md border bg-background px-2 py-1.5 text-left hover:border-orch/50 hover:bg-accent">
              <StatusIcon status={t.status} unread={t.unread} chatId={t.id} />
              <span className="text-muted-foreground">#{t.id}</span>
              <span className="min-w-0 flex-1 truncate">{t.title}</span>
              <span className={cn("shrink-0 text-[11px] text-muted-foreground", t.status === "working" && "text-orch", t.status === "approval" && "text-amber-500")}>{threadStatus[t.status]}</span>
            </button>
          ))}
        </div>
        <p className="mt-1 text-[11.5px] text-muted-foreground">관련 작업은 기존 채팅에 이어서, 독립적인 일은 새 채팅에 맡깁니다. 각 채팅에서 승인하거나 중지할 수 있습니다.</p>
      </div>
    </section>
  );
}

function ChatHeader({ chat, project, nodeLabel, masterExpression, onSearch }: { chat: Chat; project: Project; nodeLabel: string | null; masterExpression: AgentExpression; onSearch: () => void }) {
  const updateChat = useStore((s) => s.updateChat);
  const [statsOpen, setStatsOpen] = useState(false);
  const models = useStore((s) => s.models);
  const label = useModelLabel();
  const orch = parseOrchestrator(chat.orchestratorModelOverride ?? project.settings.orchestratorModel);
  const projectOrch = parseOrchestrator(project.settings.orchestratorModel);
  const orchEffort = chat.orchestratorEffortOverride ?? project.settings.orchestratorEffort ?? "auto";
  const claudeModel = chat.claudeModelOverride ?? project.settings.claudeModel;
  const codexModel = chat.codexModelOverride ?? project.settings.codexModel;
  const grokModel = chat.grokModelOverride ?? project.settings.grokModel;
  const deepseekModel = chat.deepseekModelOverride ?? project.settings.deepseekModel;
  const geminiModel = chat.geminiModelOverride ?? project.settings.geminiModel;
  // Phones (remote web): back to the chat list, and the model/approval rows fold into one toggle.
  const mobile = useMobile();
  const [controlsOpen, setControlsOpen] = useState(false);
  const showControls = !mobile || controlsOpen;
  const touch = mobile ? "size-11" : undefined;
  // The project folder is a PC path the remote page does not receive.
  const where = project.folder ? `${project.name} · ${project.folder}` : project.name;
  return (
    <header className={cn("flex w-full min-w-0 max-w-full flex-col gap-1.5 overflow-hidden border-b px-4 py-2", mobile && "px-2 py-1")}>
      <div className={cn("flex w-full min-w-0 max-w-full items-start gap-2", mobile && "items-center gap-1")} data-testid="chat-header-title-row">
        {mobile && (
          <Button variant="ghost" size="icon-sm" className={touch} aria-label="채팅 목록으로" data-testid="mobile-back" onClick={() => void useStore.getState().select(null)}>
            <ArrowLeft />
          </Button>
        )}
        <StatusIcon status={chat.status} unread={false} chatId={chat.id} />
        <div className="min-w-0 flex-1">
          <div className={cn("flex min-w-0 flex-wrap items-baseline gap-x-1.5 text-[14px] font-semibold", mobile && "flex-nowrap")}>
            <span className={cn("min-w-0 break-words", mobile && "truncate")} data-testid="chat-title">
              {chat.title}
            </span>
            {!chat.projectCoordinator && <span className="shrink-0 text-xs font-normal tabular-nums text-muted-foreground">#{chat.id}</span>}
            {nodeLabel && <span className="shrink-0 font-normal text-muted-foreground">· {nodeLabel}</span>}
          </div>
          {mobile && <div className="truncate text-[11.5px] text-muted-foreground">{project.name}</div>}
        </div>
        {!mobile && (
          <div className="max-w-[35%] truncate text-[11.5px] text-muted-foreground" title={where}>
            {where}
          </div>
        )}
        <Tooltip content="대화 내용 검색 (Ctrl+F)">
          <Button variant="ghost" size="icon-sm" className={touch} aria-label="대화 내용 검색" onClick={onSearch}><Search /></Button>
        </Tooltip>
        <Tooltip content="실행 통계 (기록 구간·도구·승인 대기)">
          <Button variant="ghost" size="icon-sm" className={touch} aria-label="실행 통계" data-testid="run-stats-open" onClick={() => setStatsOpen(true)}><BarChart3 /></Button>
        </Tooltip>
        {mobile && (
          <Button variant="ghost" size="icon-sm" className={cn(touch, controlsOpen && "bg-accent")} aria-label="모델·승인 설정" aria-expanded={controlsOpen} data-testid="mobile-controls-toggle" onClick={() => setControlsOpen((v) => !v)}>
            <SlidersHorizontal />
          </Button>
        )}
        {statsOpen && <RunStatsDialog chat={chat} open={statsOpen} onOpenChange={setStatsOpen} />}
      </div>
      {showControls && <>
      <div className={cn("flex w-full min-w-0 max-w-full items-center gap-2 overflow-x-auto whitespace-nowrap", mobile && "flex-wrap whitespace-normal pb-1 [&_button]:min-h-11")} data-testid="chat-header-master-row">
        <ProviderControls agent={orch.agent} master>
          <AgentAvatar kind="orch" expression={masterExpression} size={24} alt="마스터 캐릭터" />
          <span className="text-[12px] text-muted-foreground">{chat.projectCoordinator ? "코디네이터" : "마스터"}</span>
          <ModelPicker
            compact
            agents={["claude", "codex", "gemini", "grok", "deepseek"]}
            ariaLabel="이 채팅의 마스터 모델"
            value={chat.orchestratorModelOverride ?? project.settings.orchestratorModel}
            inherited={chat.orchestratorModelOverride === null}
            onChange={(v) => {
              const next = parseOrchestrator(v);
              void updateChat(chat.id, {
                orchestratorModelOverride: v as Project["settings"]["orchestratorModel"],
                orchestratorEffortOverride: defaultEffortForModel(models, next.agent, next.model, false),
              });
            }}
            onReset={() => void updateChat(chat.id, { orchestratorModelOverride: null })}
            resetLabel={`프로젝트 값 사용 (${AGENT_LABEL[projectOrch.agent]} · ${label(projectOrch.agent, projectOrch.model)})`}
          />
          <EffortPicker
            compact
            agent={orch.agent}
            model={orch.model}
            value={orchEffort}
            inherited={chat.orchestratorEffortOverride === null}
            onChange={(v) => void updateChat(chat.id, { orchestratorEffortOverride: v })}
            onReset={() => void updateChat(chat.id, { orchestratorEffortOverride: null })}
            resetLabel={`프로젝트 값 사용 (${effortLabel(project.settings.orchestratorEffort ?? "auto")})`}
            ariaLabel="이 채팅의 마스터 추론 수준"
          />
        </ProviderControls>
        {!chat.projectCoordinator && <ApprovalModePicker chat={chat} project={project} />}
      </div>
      {!chat.projectCoordinator && <div className={cn("flex w-full min-w-0 max-w-full items-center gap-3 overflow-x-auto whitespace-nowrap", mobile && "flex-wrap gap-x-3 gap-y-1.5 whitespace-normal pb-1 [&_button]:min-h-11")} data-testid="chat-header-agents-row">
        <ProviderControls agent="claude">
          <AgentAvatar kind="claude" size={24} alt="클로드 캐릭터" />
          <span className="text-[12px] text-muted-foreground">클로드</span>
          <ModelPicker
            compact
            agents={["claude"]}
            ariaLabel="이 채팅의 클로드 모델"
            value={claudeModel}
            inherited={chat.claudeModelOverride === null}
            onChange={(v) => void updateChat(chat.id, { claudeModelOverride: v })}
            onReset={() => void updateChat(chat.id, { claudeModelOverride: null })}
            resetLabel={`프로젝트 값 사용 (${label("claude", project.settings.claudeModel)})`}
          />
        </ProviderControls>
        <ProviderControls agent="codex">
          <AgentAvatar kind="gpt" size={24} alt="지피티 캐릭터" />
          <span className="text-[12px] text-muted-foreground">지피티</span>
          <ModelPicker
            compact
            agents={["codex"]}
            ariaLabel="이 채팅의 지피티 모델"
            value={codexModel}
            inherited={chat.codexModelOverride === null}
            onChange={(v) => void updateChat(chat.id, { codexModelOverride: v })}
            onReset={() => void updateChat(chat.id, { codexModelOverride: null })}
            resetLabel={`프로젝트 값 사용 (${label("codex", project.settings.codexModel)})`}
          />
        </ProviderControls>
        <ProviderControls agent="gemini">
          <AgentAvatar kind="gemini" size={24} alt="제미나이 캐릭터" />
          <span className="text-[12px] text-muted-foreground">제미나이</span>
          <ModelPicker
            compact
            agents={["gemini"]}
            ariaLabel="이 채팅의 제미나이 모델"
            value={geminiModel}
            inherited={chat.geminiModelOverride === null}
            onChange={(v) => void updateChat(chat.id, { geminiModelOverride: v })}
            onReset={() => void updateChat(chat.id, { geminiModelOverride: null })}
            resetLabel={`프로젝트 값 사용 (${label("gemini", project.settings.geminiModel)})`}
          />
        </ProviderControls>
        <ProviderControls agent="grok">
          <AgentAvatar kind="grok" size={24} alt="그록 캐릭터" />
          <span className="text-[12px] text-muted-foreground">그록</span>
          <ModelPicker compact agents={["grok"]} ariaLabel="이 채팅의 그록 모델" value={grokModel}
            inherited={chat.grokModelOverride === null}
            onChange={v => void updateChat(chat.id, { grokModelOverride: v })}
            onReset={() => void updateChat(chat.id, { grokModelOverride: null })} />
        </ProviderControls>
        <ProviderControls agent="deepseek" apiProvider>
          <AgentAvatar kind="deepseek" size={24} alt="딥시크 캐릭터" />
          <span className="text-[12px] text-muted-foreground">딥시크</span>
          <ModelPicker compact agents={["deepseek"]} ariaLabel="이 채팅의 딥시크 모델" value={deepseekModel}
            inherited={chat.deepseekModelOverride === null}
            onChange={v => void updateChat(chat.id, { deepseekModelOverride: v })}
            onReset={() => void updateChat(chat.id, { deepseekModelOverride: null })}
            resetLabel={`프로젝트 값 사용 (${label("deepseek", project.settings.deepseekModel)})`} />
        </ProviderControls>
      </div>}
      </>}
    </header>
  );
}

function RunningWorkers({ chatId, agents, running, events }: {
  chatId: number; agents?: ChatAgent[]; running: ReadonlyMap<Role, Consult>; events: TimelineEvent[];
}) {
  const select = useStore(s => s.select);
  const active = agents?.filter(agent => agent.status === "active" && running.has(agent.key));
  if (!active?.length) return null;
  return <div className="mx-auto flex w-full max-w-[892px] shrink-0 items-center gap-2 overflow-x-auto px-4 py-1" aria-label="작업 중인 에이전트" data-testid="running-workers">
    {active.map(agent => <button type="button" key={agent.id} data-role={agent.key} data-testid="running-worker"
      className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-primary/30 bg-primary/8 px-2 py-0.5 text-[12px] hover:bg-primary/15"
      aria-label={`${agent.nickname} 작업 기록 열기`} onClick={() => void select({ chatId, node: agent.key })}>
      <AgentAvatar kind={agent.kind} expression={latestExpression(events, agent.key)} size={24} alt="" />
      <span>{agent.nickname}</span>
      <WorkingIndicator kind={agent.kind} className="size-3" />
      <span className="text-primary">작업 중</span>
    </button>)}
  </div>;
}

const APPROVAL_MODES = ["orchestrator-all", "orchestrator", "user"] as const;
type ApprovalModeChoice = (typeof APPROVAL_MODES)[number];

function approvalModeHelp(mode: ApprovalModeChoice): string {
  if (mode === "orchestrator-all") return "고위험도 마스터에게 위임합니다. 명시적 거부, 작업 범위, 계획 모드 제한은 유지합니다.";
  if (mode === "orchestrator") return "마스터가 판단하고, 고위험하거나 불확실한 요청은 관리자에게 확인합니다.";
  return "작업자가 파일을 고치거나 명령을 실행할 때마다 관리자가 직접 승인합니다.";
}

function approvalModeLabel(mode: ApprovalModeChoice): string {
  return APPROVAL_MODE_LABEL[mode];
}

function approvalModeForProject(project: Project): ApprovalModeChoice {
  return project.settings.approvalMode === "orchestrator" && project.settings.delegateHighRisk ? "orchestrator-all" : project.settings.approvalMode;
}

function ApprovalModePicker({ chat, project }: { chat: Chat; project: Project }) {
  const updateChat = useStore((s) => s.updateChat);
  const mode: ApprovalModeChoice = chat.approvalModeOverride ?? approvalModeForProject(project);
  const inherited = chat.approvalModeOverride === null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="xs" aria-label="이 채팅의 승인 방식" title={approvalModeHelp(mode)} className="font-normal">
          <ShieldCheck className="text-muted-foreground" />
          {approvalModeLabel(mode)}
          <ChevronDown className="opacity-60" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        {!inherited && (
          <>
            <DropdownMenuItem onSelect={() => void updateChat(chat.id, { approvalModeOverride: null })}>
              <RotateCcw />
              프로젝트 값 사용 ({approvalModeLabel(approvalModeForProject(project))})
            </DropdownMenuItem>
            <DropdownMenuSeparator />
          </>
        )}
        {APPROVAL_MODES.map((m) => (
          <DropdownMenuCheckItem key={m} checked={mode === m} title={approvalModeHelp(m)} onSelect={() => void updateChat(chat.id, { approvalModeOverride: m })}>
            {approvalModeLabel(m)}
          </DropdownMenuCheckItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The app was quit or crashed mid-run: offer to continue. */
function InterruptedBanner({ chat }: { chat: Chat }) {
  const toast = useStore((s) => s.toast);
  const [busy, setBusy] = useState(false);
  return (
    <div className="mx-auto mb-2 flex w-[min(860px,calc(100%-32px))] items-center gap-3 rounded-xl border border-warning/50 bg-warning/10 px-3.5 py-2.5" data-testid="interrupted">
      <History className="size-4 shrink-0 text-warning" />
      <div className="min-w-0 flex-1 text-[13px]">
        <div className="font-medium">중단됨</div>
        <div className="text-[12px] text-muted-foreground">이전 실행이 중단됐습니다. 이어서 진행하면 마스터가 작업 폴더 상태를 확인하고 남은 작업을 진행합니다.</div>
      </div>
      <Button
        size="sm"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          try {
            await api.resume(chat.id);
          } catch (e) {
            toast(errorMessage(e));
          } finally {
            setBusy(false);
          }
        }}
        data-testid="resume"
      >
        {busy ? <Loader2 className="animate-spin" /> : <Check />} 이어서 진행
      </Button>
      <Button size="icon-sm" variant="ghost" aria-label="중단 표시 닫기" onClick={() => void api.dismissInterrupted(chat.id)}>
        <X />
      </Button>
    </div>
  );
}

/**
 * The polite status line for the chat on screen. ChatView remounts per chat, so the status it opens
 * with (and a replayed update with the same status) is never announced; only later changes are.
 */
function useStatusAnnouncement(status: ChatStatus, events: TimelineEvent[] | undefined): string {
  const previous = useRef<ChatStatus | undefined>(undefined);
  const latest = useRef(events);
  latest.current = events;
  const [text, setText] = useState("");
  useEffect(() => {
    // The main process emits the master's turn_end before it changes the status, so it is here already.
    const end = latest.current?.findLast((e) => e.node === "orch" && e.role === "orch" && e.event.type === "turn_end")?.event;
    const line = statusAnnouncement(previous.current, status, end?.type === "turn_end" ? end : undefined);
    previous.current = status;
    if (!line) return;
    // Clear first so the same sentence after another change is announced again.
    setText("");
    const timer = window.setTimeout(() => setText(line), 50);
    return () => window.clearTimeout(timer);
  }, [status]);
  return text;
}

function Timeline({ items, chatId, role, busy, awaitingUser, lastActiveAt, instructionAt, activity, empty, loading, loadError, hasOlder, loadingOlder, masterView, mainView, searchOpen, searchQuery, onSearchQuery, onCloseSearch }: { items: ReturnType<typeof buildItems>; chatId: number; role?: Role; busy: boolean; awaitingUser: boolean; lastActiveAt: number; instructionAt: number; activity?: WorkerActivity; empty: boolean; loading: boolean; loadError?: string; hasOlder: boolean; loadingOlder: boolean; masterView: boolean; mainView: boolean; searchOpen: boolean; searchQuery: string; onSearchQuery: (q: string) => void; onCloseSearch: () => void }) {
  const loadOlder = useCallback(() => void useStore.getState().loadOlder(chatId), [chatId]);
  const ref = useRef<HTMLDivElement>(null);
  const [atBottom, setAtBottom] = useState(true);
  const stick = useRef(true);
  // Replies as they were when the reader was last at the bottom; the jump button names what came since.
  // The main view counts only its surface (group chat), not workers' replies folded inside consult cards.
  const seen = useRef<SeenReplies>(new Map());
  if (atBottom) seen.current = seenReplies(items, mainView);
  const unseen = atBottom ? null : unseenLabel(unseenReplies(items, seen.current, mainView));
  const [now, setNow] = useState(() => Date.now());
  const quietFor = now - lastActiveAt;
  const { history, pending } = useMemo(() => masterView ? {
    history: items.filter(item => item.kind !== "approval" || !!item.decision),
    pending: items.filter(item => item.kind === "approval" && !item.decision),
  } : { history: items, pending: [] }, [items, masterView]);

  useEffect(() => {
    if (!busy || awaitingUser) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [busy, awaitingUser, instructionAt]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (el && stick.current && !searchOpen) el.scrollTop = el.scrollHeight;
  }, [items, activity, searchOpen]);
  useEffect(() => {
    stick.current = true;
    const el = ref.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [chatId]);

  return (
    <ChatSearchQuery.Provider value={searchOpen ? searchQuery : ""}>
    <MainTimeline.Provider value={mainView}>
    <div className="relative flex min-h-0 flex-1 flex-col">
      {searchOpen && <ChatSearch root={ref} revision={items} query={searchQuery} onQuery={onSearchQuery} onClose={onCloseSearch} />}
      {searchOpen && hasOlder && (
        <div className="flex items-center justify-center gap-2 border-b px-4 py-1 text-[12px] text-muted-foreground" data-testid="search-partial">
          불러온 기록에서만 찾습니다.
          <Button variant="ghost" size="xs" disabled={loadingOlder} onClick={loadOlder}>{loadingOlder ? <Loader2 className="animate-spin" /> : null} 이전 기록 불러오기</Button>
        </div>
      )}
      <div
        ref={ref}
        className="relative min-h-0 flex-1 overflow-y-auto overscroll-y-contain"
        data-testid="timeline"
        aria-busy={busy}
        onScroll={(e) => {
          const el = e.currentTarget;
          const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
          stick.current = bottom;
          setAtBottom(bottom);
        }}
      >
        <div className={cn("mx-auto py-6", masterView ? "max-w-[784px] px-4 sm:px-6" : "max-w-[860px] px-6")}>
          {loading && loadError ? (
            <div className="flex flex-col items-center gap-3 py-20 text-center text-[13px]" role="alert" data-testid="history-error">
              <div className="text-destructive">대화 기록을 불러오지 못했습니다.</div>
              <div className="max-w-md break-words text-muted-foreground">{loadError}</div>
              <Button size="sm" variant="outline" onClick={() => void retryHistory(chatId)}><RotateCcw /> 다시 시도</Button>
            </div>
          ) : loading ? (
            <div className="flex justify-center py-20 text-muted-foreground" data-testid="history-loading">
              <Loader2 className="size-5 animate-spin" />
            </div>
          ) : empty ? (
            <EmptyChat chatId={chatId} />
          ) : (
            <ItemList items={history} conversation={masterView} chatId={chatId} live={busy} older={hasOlder ? { loading: loadingOlder, load: loadOlder } : undefined} />
          )}
          {awaitingUser && <div className="mt-4 flex items-center gap-2 text-[12px] text-warning" data-testid="awaiting-user">
            <ShieldCheck className="size-3.5" /> 사용자 응답 대기
          </div>}
          {activity && <div className="mt-4 space-y-1 rounded-lg border border-primary/25 bg-card px-3 py-2 text-[12px]" data-testid="worker-live-activity" aria-label="최근 작업 활동">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="font-medium text-primary">실시간 작업</span>
              <span>{activity.label}</span>
            </div>
            {activity.detail && <div className="truncate font-mono text-muted-foreground" title={activity.detail}>{activity.detail}</div>}
            {activity.output && <pre className="max-h-24 overflow-auto rounded bg-code-bg px-2 py-1 whitespace-pre-wrap break-words select-text">{activity.output}</pre>}
          </div>}
          {busy && !awaitingUser && quietFor >= 180_000 && (
            <div className="mt-4 flex items-center gap-2 text-[12px] text-muted-foreground" data-testid="waiting-for-activity">
              <History className="size-3.5" /> 새 응답 대기 · 마지막 활동 {formatElapsed(quietFor)} 전
            </div>
          )}
          {busy && !awaitingUser && !activity && quietFor < 180_000 && (
            <div className="mt-4 flex items-center gap-2 text-[12px] text-muted-foreground" data-testid="working">
              <WorkingIndicator chatId={chatId} role={role} className="size-3.5" /> 작업 중… · {formatElapsed(now - instructionAt)}
            </div>
          )}
          {pending.length > 0 && (
            <div className="mt-4" data-testid="pending-approvals" aria-label="승인 대기 요청">
              <ItemList items={pending} chatId={chatId} paginate={false} />
            </div>
          )}
        </div>
      </div>
      {!atBottom && (
        <Button
          variant={unseen ? "default" : "secondary"}
          size={unseen ? "sm" : "icon-sm"}
          className={cn("absolute bottom-3 rounded-full border shadow-md", unseen ? "left-1/2 -translate-x-1/2" : "right-6")}
          aria-label={unseen ? `${unseen} · 맨 아래로 이동` : "맨 아래로"}
          data-testid={unseen ? "new-responses" : "scroll-bottom"}
          onClick={() => {
            const el = ref.current;
            if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
          }}
        >
          <ArrowDown />
          {unseen}
        </Button>
      )}
    </div>
    </MainTimeline.Provider>
    </ChatSearchQuery.Provider>
  );
}

/**
 * Unanswered approval requests in history older than the loaded pages (the snapshot carries the newest
 * few and the total; more load on request). Usually leftovers of turns that ended without an answer.
 */
function OlderApprovals({ chatId, before, first, total: firstTotal }: { chatId: number; before: number; first: PendingApproval[]; total: number }) {
  const agents = useStore((s) => s.agents[chatId]);
  const events = useStore((s) => s.events[chatId]);
  const [open, setOpen] = useState(false);
  const [list, setList] = useState({ items: first, total: firstTotal });
  const [loading, setLoading] = useState(false);
  // Answers given since (here, in another view or remotely) take requests off the list at once; the list
  // is then read again from the core, which also counts the ones not shown.
  const answered = useMemo(() => new Set(events?.flatMap((e) => (e.event.type === "approval_resolved" ? [e.event.id] : [])) ?? []), [events]);
  const { items, total } = withoutAnswered(list, answered);
  const refresh = useCallback(async () => {
    try {
      const page = await api.pendingApprovals(chatId, before, 0);
      setList({ items: page.items, total: page.total });
    } catch { /* keep what is shown */ }
  }, [chatId, before]);
  useEffect(() => { if (open) void refresh(); }, [open, refresh]);
  useEffect(() => { if (answered.size) void refresh(); }, [answered.size, refresh]);
  const more = async () => {
    setLoading(true);
    try {
      const page = await api.pendingApprovals(chatId, before, items.length);
      setList((l) => ({ items: [...l.items, ...page.items.filter((a) => !l.items.some((x) => x.eventId === a.eventId))], total: page.total }));
    } catch (e) {
      useStore.getState().toast(errorMessage(e));
    } finally {
      setLoading(false);
    }
  };
  if (!total) return null;
  return (
    <div className="mx-auto mt-3 w-[min(860px,calc(100%-32px))] rounded-xl border border-warning/40 bg-warning/5 px-3.5 py-2 text-[12.5px]" data-testid="older-approvals" data-total={total}>
      <button type="button" className="flex w-full items-center gap-2 text-left" onClick={() => setOpen(!open)} aria-expanded={open}>
        <ShieldCheck className="size-4 shrink-0 text-warning" />
        <span className="flex-1">이전 기록에 응답하지 않은 승인 요청 {total}건</span>
        <ChevronDown className={cn("size-4 text-muted-foreground transition-transform", !open && "-rotate-90")} />
      </button>
      {open && (
        <div className="mt-2 space-y-1">
          <ul className="space-y-0.5">
            {items.map((a) => (
              <li key={a.eventId} className="flex gap-2">
                <span className={cn("shrink-0", a.risk === "high" ? "text-destructive" : "text-muted-foreground")}>{a.risk === "high" ? "고위험" : "일반"}</span>
                <span className="shrink-0 font-medium">{roleName(a.role, agents)}</span>
                <span className="min-w-0 truncate">{a.title}</span>
              </li>
            ))}
          </ul>
          {/* Both desktop and remote load more of the older approval summaries on demand. */}
            {items.length < total && (
            <Button variant="ghost" size="xs" disabled={loading} onClick={() => void more()}>
              {loading ? <Loader2 className="animate-spin" /> : null} 더 보기 ({total - items.length}건 남음)
            </Button>
          )}
          <div className="text-[11.5px] text-muted-foreground">요청 내용은 이전 기록을 불러오면 대화 안에서 볼 수 있습니다.</div>
        </div>
      )}
    </div>
  );
}

function EmptyChat({ chatId }: { chatId: number }) {
  const project = useStore(s => s.chats.find(chat => chat.id === chatId)?.projectCoordinator);
  return (
    <div className="flex flex-col items-center gap-3 py-20 text-center">
      <div className="flex size-12 items-center justify-center rounded-2xl bg-gradient-to-br from-claude via-gemini to-gpt text-white shadow">
        <Workflow className="size-6" />
      </div>
      <div className="text-[21px] font-semibold tracking-tight">{project ? "프로젝트에 어떤 일을 맡길까요?" : "무엇을 할까요?"}</div>
      <div className="max-w-md text-[13px] leading-relaxed text-muted-foreground">
        {project ? <>기존 채팅의 번호나 제목을 알려 주세요. 독립적인 작업은 새 채팅에 맡길 수 있습니다.<br />
          예시 · “로그인 수정은 기존 채팅에서 이어가고, 사용 설명서는 새 채팅에서 작성해 줘.”</> : <>
        파일을 끌어 놓거나 메시지를 입력하세요. 먼저 계획을 보려면 <Kbd>Alt+P</Kbd>를 누르세요.</>}
      </div>
    </div>
  );
}

// ---------- Composer
export interface ComposerHandle {
  addFiles(files: File[]): void;
  setText(text: string): void;
  /** Focus the box without touching the draft (plan revision requests). */
  focus(): void;
}

/** Unsent text and attachments survive switching chats. */
const drafts = new Map<number, { text: string; attachments: AttachmentRef[] }>();


const Composer = forwardRef<ComposerHandle, { chat: Chat; project: Project; busy: boolean }>(function Composer({ chat, project, busy }, ref) {
  const toast = useStore((s) => s.toast);
  const geminiInstalled = useStore(s => !!s.cli.find(c => c.agent === "gemini")?.path);
  // Phones: Enter makes a new line (the on-screen keyboard has no Shift+Enter); the button sends.
  const mobile = useMobile();
  const touch = mobile ? "size-11" : undefined;
  const [text, setText] = useState(() => drafts.get(chat.id)?.text ?? "");
  const [attachments, setAttachments] = useState<AttachmentRef[]>(() => drafts.get(chat.id)?.attachments ?? []);
  const [uploading, setUploading] = useState(0);
  const [sending, setSending] = useState(0);
  const [pausePending, setPausePending] = useState<"pause" | "resume" | null>(null);
  const [emergencyStopPending, setEmergencyStopPending] = useState<number | null>(null);
  const emergencyStopFlights = useRef(new Set<number>());
  const area = useRef<HTMLTextAreaElement>(null);
  const paused = chat.status === "paused";
  const pausing = chat.status === "pausing";
  const pauseInFlight = pausing || !!pausePending;
  const emergencyStopVisible = chat.status === "working" || chat.status === "approval" || pausing || paused;
  const emergencyStopBusy = emergencyStopPending === chat.id;
  const missingGeminiMaster = !geminiInstalled && parseOrchestrator(chat.orchestratorModelOverride ?? project.settings.orchestratorModel).agent === "gemini";
  const unavailableMaster = !busy && !paused && missingGeminiMaster;

  useEffect(() => {
    setPausePending(null);
  }, [chat.id]);
  useEffect(() => {
    if (!busy && !pausing) setPausePending(null);
  }, [busy, pausing]);
  useEffect(() => {
    if (busy && pausePending === "resume") setPausePending(null);
  }, [busy, pausePending]);

  useEffect(() => {
    drafts.set(chat.id, { text, attachments });
  }, [chat.id, text, attachments]);

  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = Math.min(240, Math.max(44, el.scrollHeight)) + "px";
  }, [text]);

  useEffect(() => {
    // Not on phones: focusing would open the keyboard over the chat as soon as it opens.
    if (!mobile) area.current?.focus();
  }, [chat.id, mobile]);

  const addFiles = useCallback(
    async (files: File[]) => {
      if (!files.length) return;
      setUploading((n) => n + files.length);
      for (const f of files) {
        try {
          const path = api.pathForFile(f);
          const added = path
            ? await api.attachFromPaths(chat.id, [path])
            : [await api.attachFromBytes(chat.id, f.name || "clipboard.png", f.type, new Uint8Array(await f.arrayBuffer()))];
          setAttachments((a) => [...a, ...added]);
        } catch (e) {
          toast(`${f.name || "파일"} 첨부 실패: ${errorMessage(e)}`);
        } finally {
          setUploading((n) => n - 1);
        }
      }
    },
    [chat.id, toast],
  );

  useImperativeHandle(
    ref,
    () => ({
      addFiles: (f) => void addFiles(f),
      setText: (t) => {
        setText(t);
        setTimeout(() => {
          area.current?.focus();
          area.current?.setSelectionRange(t.length, t.length);
        }, 0);
      },
      focus: () => {
        const el = area.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
        el.scrollIntoView({ block: "nearest" });
      },
    }),
    [addFiles],
  );

  // ---- slash commands
  const [menuIndex, setMenuIndex] = useState(0);
  const [menuClosed, setMenuClosed] = useState(false);
  const [statusOpen, setStatusOpen] = useState(false);
  const slashQuery = /^\/(\S*)$/.exec(text)?.[1];
  const menu = slashQuery !== undefined && !menuClosed ? SLASH_COMMANDS.filter((c) => (!chat.projectCoordinator || ["stop", "new", "status", "model"].includes(c.name)) && c.name.startsWith(slashQuery.toLowerCase())) : [];
  useEffect(() => {
    setMenuIndex(0);
    if (!text.startsWith("/")) setMenuClosed(false);
  }, [slashQuery, text]);

  const runCommand = async (name: string, arg: string) => {
    const known = SLASH_COMMANDS.find((c) => c.name === name);
    if (!known) {
      toast(`알 수 없는 명령: /${name}`);
      return;
    }
    if (known.needsArg && !arg.trim()) {
      toast(`/${name} 뒤에 ${known.args}을(를) 적어 주세요.`);
      return;
    }
    setText("");
    setMenuClosed(false);
    if (name === "status" || name === "model") return setStatusOpen(true);
    if (name === "new") {
      await useStore.getState().createChat(chat.projectId);
      return;
    }
    try {
      await api.command(chat.id, name, arg.trim());
    } catch (e) {
      toast(errorMessage(e));
      setText(`/${name}${arg ? " " + arg : ""}`);
    }
  };

  const pickCommand = (c: SlashCommand) => {
    if (c.args) setText(`/${c.name} `);
    else void runCommand(c.name, "");
  };

  const send = async (delivery: "now" | "next" = "now") => {
    // A plan-mode change still on its way must reach the main process first (see planToggleSettled).
    if (pauseInFlight || planBusy) return;
    const t = text.trim();
    // "/name arg" → command (attachments are not used by commands).
    const cmd = /^\/([a-z-]+)(?:\s+([\s\S]*))?$/i.exec(t);
    if (cmd) return void runCommand(cmd[1].toLowerCase(), cmd[2] ?? "");
    if (unavailableMaster) return void toast("Antigravity CLI(agy)가 설치되지 않았습니다. 다른 마스터를 선택하거나 설치 후 다시 확인하세요.");
    if ((!t && !attachments.length) || uploading) return;
    const files = attachments;
    setText("");
    setAttachments([]);
    drafts.delete(chat.id);
    setSending(count => count + 1);
    try {
      await sendOutgoing(chat.id, t, files, delivery);
    } catch (e) {
      toast(errorMessage(e));
    } finally {
      setSending(count => count - 1);
    }
  };

  // Plan mode is stored on the chat by the main process; an ordinary send becomes a plan turn while the
  // chat is idle. While work runs or is paused, a send is still a follow-up to that work.
  const planMode = !!chat.planMode;
  const planActive = planMode && !busy && !paused && !pauseInFlight;
  const slashInput = text.trim().startsWith("/");
  // The value a toggle asked for, until the chat shown here carries it (or the request failed).
  const [planTarget, setPlanTarget] = useState<boolean | null>(null);
  const planBusy = !planToggleSettled(planTarget, planMode);
  useEffect(() => { setPlanTarget(null); }, [chat.id]);
  useEffect(() => { if (planTarget !== null && planToggleSettled(planTarget, planMode)) setPlanTarget(null); }, [planTarget, planMode]);
  useEffect(() => {
    if (planTarget === null) return;
    const t = setTimeout(() => setPlanTarget(null), PLAN_TOGGLE_SETTLE_MS);
    return () => clearTimeout(t);
  }, [planTarget]);
  const canSend = (!!text.trim() || attachments.length > 0) && !uploading && !pauseInFlight && !planBusy && (!unavailableMaster || text.trim().startsWith("/"));
  const togglePlanMode = useCallback(async () => {
    // Serialized with sends: no toggle while a send is in flight, no send while a toggle settles.
    if (chat.projectCoordinator || planTarget !== null || sending) return;
    const target = !planMode;
    setPlanTarget(target);
    try {
      await api.setPlanMode(chat.id, target);
    } catch (e) {
      setPlanTarget(null);
      toast(errorMessage(e));
    }
  }, [chat.id, chat.projectCoordinator, planMode, planTarget, sending, toast]);
  useEffect(() => {
    const keydown = (e: KeyboardEvent) => {
      if (!isPlanHotkey(e) || document.querySelector('[role="dialog"]')) return;
      e.preventDefault();
      void togglePlanMode();
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [togglePlanMode]);
  const planTip = paused
    ? "일시 중지 중입니다. 재시작한 작업이 끝난 뒤 보내는 지시부터 계획 모드로 처리됩니다."
    : busy || pauseInFlight
      ? "작업 중입니다. 지금 보내는 지시는 진행 중인 작업에 전달되고, 작업이 끝난 뒤 보내는 지시부터 계획 모드로 처리됩니다."
      : planMode
        ? "켜짐: 보내면 마스터가 질문·조사 후 작업 분류와 담당을 담은 계획을 제안하고, 승인하면 실행합니다."
        : "꺼짐: 보내면 바로 실행합니다. 켜면 계획을 먼저 확인합니다.";

  const requestPause = async () => {
    if (pauseInFlight || !busy) return;
    setPausePending("pause");
    try {
      await api.pause(chat.id);
    } catch (e) {
      toast(errorMessage(e));
    } finally {
      setPausePending(null);
    }
  };

  const requestResume = async () => {
    if (pauseInFlight || !paused || missingGeminiMaster) return;
    setPausePending("resume");
    try {
      await api.resume(chat.id);
    } catch (e) {
      toast(errorMessage(e));
    } finally {
      setPausePending(null);
    }
  };

  const requestEmergencyStop = async () => {
    const chatId = chat.id;
    if (!emergencyStopVisible || emergencyStopFlights.current.has(chatId)) return;
    emergencyStopFlights.current.add(chatId);
    setEmergencyStopPending(chatId);
    try {
      await api.stop(chatId);
    } catch (e) {
      toast(errorMessage(e));
    } finally {
      emergencyStopFlights.current.delete(chatId);
      setEmergencyStopPending(current => current === chatId ? null : current);
    }
  };

  return (
    <div className={cn("px-4 pt-1 pb-4", mobile && "px-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]")} data-testid="composer">
      <StatusDialog open={statusOpen} onOpenChange={setStatusOpen} chat={chat} project={project} />
      {unavailableMaster && <p role="status" data-testid="antigravity-master-unavailable" className="mx-auto mb-2 max-w-[860px] text-[12px] text-muted-foreground">Antigravity CLI(agy) 미설치로 마스터가 비활성화되었습니다. 다른 마스터를 선택하거나 설치 후 다시 확인하세요.</p>}
      <div className={cn("relative mx-auto max-w-[768px] rounded-[24px] border bg-card shadow-[0_2px_12px_#00000008] transition-colors", planActive ? "border-orch/70 ring-2 ring-orch/20 focus-within:border-orch" : "focus-within:border-ring/60")} data-plan-mode={planActive || undefined}>
        {menu.length > 0 && (
          <div role="listbox" aria-label="명령" className="absolute bottom-full left-0 z-30 mb-2 w-96 overflow-hidden rounded-xl border bg-card p-1 shadow-xl" data-testid="slash-menu">
            {menu.map((c, i) => (
              <button
                key={c.name}
                role="option"
                aria-selected={i === menuIndex}
                onMouseEnter={() => setMenuIndex(i)}
                onMouseDown={(e) => {
                  e.preventDefault();
                  pickCommand(c);
                }}
                className={cn("flex w-full items-baseline gap-2 rounded-lg px-2.5 py-1.5 text-left", i === menuIndex && "bg-accent")}
              >
                <span className="font-mono text-[13px] font-semibold">/{c.name}</span>
                {c.args && <span className="font-mono text-[11.5px] text-muted-foreground">{c.args}</span>}
                <span className="ml-auto truncate text-[12px] text-muted-foreground">{c.desc}</span>
              </button>
            ))}
          </div>
        )}
        {(attachments.length > 0 || uploading > 0) && (
          <div className="flex flex-wrap gap-2 px-3 pt-3" data-testid="pending-attachments">
            {attachments.map((a) => (
              <AttachmentChip
                key={a.id}
                a={a}
                onRemove={() => {
                  setAttachments((list) => list.filter((x) => x.id !== a.id));
                  void api.removeAttachment(a.id);
                }}
              />
            ))}
            {uploading > 0 && (
              <div className="flex size-16 items-center justify-center rounded-lg border">
                <Loader2 className="size-4 animate-spin text-muted-foreground" />
              </div>
            )}
          </div>
        )}
        <textarea
          ref={area}
          value={text}
          aria-label="메시지 입력"
          placeholder={chat.projectCoordinator ? "프로젝트에 필요한 작업을 입력하거나 #번호로 기존 채팅을 지정하세요" : paused ? "추가 지시는 재시작할 때 전달" : planActive ? "계획할 작업을 설명하세요 — 확인 후 실행" : busy ? "추가로 요청할 내용을 입력하세요" : "무엇을 도와드릴까요?  / 명령어"}
          className={cn("block max-h-60 w-full resize-none bg-transparent px-4 pt-3.5 pb-2 text-[14px] leading-relaxed outline-none select-text placeholder:text-muted-foreground", mobile && "max-h-40 text-[16px]")}
          onChange={(e) => setText(e.target.value)}
          onPaste={(e) => {
            const files = [...e.clipboardData.files];
            if (files.length) {
              e.preventDefault();
              void addFiles(files);
            }
          }}
          onKeyDown={(e) => {
            if (menu.length && !e.nativeEvent.isComposing) {
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                setMenuIndex((i) => (i + (e.key === "ArrowDown" ? 1 : menu.length - 1)) % menu.length);
                return;
              }
              if (e.key === "Enter" || e.key === "Tab") {
                e.preventDefault();
                pickCommand(menu[Math.min(menuIndex, menu.length - 1)]);
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                setMenuClosed(true);
                return;
              }
            }
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && !mobile) {
              e.preventDefault();
              if (!e.repeat) void send(busy && e.altKey && !e.ctrlKey && !e.metaKey ? "next" : "now");
            }
          }}
        />
        <div className="flex flex-wrap items-center gap-1 px-2.5 pb-2.5">
          <Tooltip content="파일 첨부">
            <Button
              variant="ghost"
              size="icon-sm"
              className={touch}
              aria-label="파일 첨부"
              onClick={async () => {
                try {
                  const added = await api.pickAttachments(chat.id);
                  setAttachments((a) => [...a, ...added]);
                } catch (e) {
                  toast(errorMessage(e));
                }
              }}
            >
              <Plus />
            </Button>
          </Tooltip>
          {!chat.projectCoordinator && <Tooltip content={<span className="block max-w-72">{planTip} <Kbd>Alt+P</Kbd></span>}>
            <button
              type="button"
              aria-pressed={planMode}
              aria-label={`계획 모드 ${planMode ? "켜짐" : "꺼짐"} (Alt+P)`}
              disabled={planBusy || sending > 0}
              aria-busy={planBusy || undefined}
              onClick={() => void togglePlanMode()}
              data-testid="plan-mode-toggle"
              data-on={planMode}
              className={cn(
                "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-[12.5px] font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/60 disabled:opacity-45 [&_svg]:size-4",
                planMode ? "border-orch/60 bg-orch/12 text-orch hover:bg-orch/18" : "border-transparent text-muted-foreground hover:bg-accent hover:text-foreground",
                mobile && "h-11",
              )}
            >
              {planBusy ? <Loader2 className="animate-spin" /> : <ListChecks />}
              계획 모드
              <span className={cn("rounded-full px-1.5 py-px text-[10.5px] leading-tight", planMode ? "bg-orch text-white" : "sr-only")}>
                {planMode ? (planActive ? "켜짐" : "다음 지시부터") : "꺼짐"}
              </span>
            </button>
          </Tooltip>}
          <span className="ml-1 hidden text-[11.5px] text-muted-foreground xl:inline">
            {busy && !chat.projectCoordinator && <><Kbd>Alt+Enter</Kbd> 다음 단계 · </>}
            <Kbd>Shift+Enter</Kbd> 줄바꿈
          </span>
          <div className="flex-1" />
          {pauseInFlight ? (
            <Button size="icon-sm" variant="ghost" disabled aria-label={pausePending === "resume" ? "재시작하는 중" : "일시 중지하는 중"} data-testid="pause">
              <Loader2 className="animate-spin" />
            </Button>
          ) : paused ? (
            <Tooltip content="재시작">
              <Button size="icon-sm" variant="ghost" className={touch} disabled={missingGeminiMaster} onClick={() => void requestResume()} aria-label="재시작" data-testid="resume">
                <Play />
              </Button>
            </Tooltip>
          ) : busy ? (
            <Tooltip content="일시 중지">
              <Button size="icon-sm" variant="ghost" className={touch} onClick={() => void requestPause()} aria-label="일시 중지" data-testid="pause">
                <Pause />
              </Button>
            </Tooltip>
          ) : null}
          {emergencyStopVisible && (
            <Tooltip content="긴급 중지">
              <Button
                type="button"
                size="icon-sm"
                variant="destructive"
                className={touch}
                disabled={emergencyStopBusy}
                aria-label="긴급 중지"
                aria-busy={emergencyStopBusy || undefined}
                title="긴급 중지"
                data-testid="emergency-stop"
                onClick={() => void requestEmergencyStop()}
              >
                {emergencyStopBusy ? <Loader2 className="animate-spin" /> : <Square className="fill-current" />}
              </Button>
            </Tooltip>
          )}
          {busy && !chat.projectCoordinator && <Button size="sm" variant="outline" onClick={() => void send("next")} disabled={!canSend} aria-label="다음 단계로 전달" title="Alt+Enter" data-testid="send-next" className={cn("rounded-full px-3.5", mobile && "h-11")}>{mobile ? "다음 단계" : "다음 단계 전달"}</Button>}
          <Button size="icon-sm" onClick={() => void send()} disabled={!canSend}
            aria-label={paused ? "지시 보관" : busy ? chat.projectCoordinator ? "다음 단계 전달" : "마스터에게 즉시 전달" : planActive && !slashInput ? "계획 세우기" : "보내기"}
            title={paused ? "지시 보관" : busy && !chat.projectCoordinator ? "즉시 전달 (Enter)" : "보내기 (Enter)"} data-testid="send"
            className={cn("size-8 rounded-full bg-foreground text-background hover:bg-foreground/85 disabled:opacity-30", planActive && !slashInput && "bg-orch text-white hover:bg-orch/90", mobile && "size-11")}>
            <ArrowUp className="size-[18px]" strokeWidth={2.4} />
          </Button>
        </div>
      </div>
    </div>
  );
});
