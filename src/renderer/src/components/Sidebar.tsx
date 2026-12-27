import { useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { listedChats, matchesDeleteTarget } from "../../../shared/chat-list";
import { version } from "../../../../package.json";
import { WorkingIndicator } from "./WorkingIndicator";
import {
  Archive,
  ArchiveRestore,
  ArrowUp,
  ArrowDown,
  Bot,
  Check,
  ChevronRight,
  CircleAlert,
  FolderOpen,
  FolderClosed,
  History,
  Hand,
  Loader2,
  LogOut,
  MessageSquare,
  Moon,
  MoreHorizontal,
  Pause,
  Pencil,
  Plus,
  Search,
  Settings2,
  Split,
  Sun,
  Trash2,
  Workflow,
  X,
} from "lucide-react";
import { CONSULT_KIND_LABEL, MASTER_LABEL, roleName, roleTone, type Chat, type ChatDeleteTarget, type ChatStatus, type Consult, type NodeId, type Project } from "../../../shared/types";
import { api, cn, errorMessage, timeAgo } from "../lib/utils";
import { useStore } from "../store";
import { ProjectDialog } from "./ProjectDialog";
import { ForkDialog } from "./Fork";
import { forkPreview } from "../lib/fork";
import { UsageBar } from "./Usage";
import { isRemote, RemoteDeleteTargetChanged, remoteActions, useMobile } from "../lib/remote-mode";
import {
  Button,
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
  Dialog,
  DialogContent,
  DialogFooter,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Input,
  Tooltip,
} from "./ui";

export function StatusIcon({ status, unread, chatId }: { status: ChatStatus; unread?: boolean; chatId?: number }) {
  switch (status) {
    case "working":
      return <WorkingIndicator chatId={chatId} />;
    case "approval":
      return <Hand className="size-3.5 shrink-0 animate-pulse-dot text-warning" aria-label="승인 필요" />;
    case "pausing":
      return <Loader2 className="size-3.5 shrink-0 animate-spin text-warning" aria-label="일시 중지 중" />;
    case "paused":
      return <Pause className="size-3.5 shrink-0 text-warning" aria-label="일시 정지" />;
    case "error":
      return <CircleAlert className="size-3.5 shrink-0 text-destructive" aria-label="오류" />;
    case "interrupted":
      return <History className="size-3.5 shrink-0 text-warning" aria-label="중단됨" />;
    case "done":
      return unread ? (
        <span className="size-2 shrink-0 rounded-full bg-primary" aria-label="새 결과" />
      ) : (
        <Check className="size-3.5 shrink-0 text-muted-foreground/70" aria-label="완료" />
      );
    default:
      return <MessageSquare className="size-3.5 shrink-0 text-muted-foreground/70" />;
  }
}

type MenuAction = { label: string; icon: React.ElementType; onSelect: () => void; destructive?: boolean; separatorBefore?: boolean };
type ConfirmAction = { title: string; body: string; run: () => Promise<void>; target?: ChatDeleteTarget };
const changedDeleteTarget = "삭제할 채팅이 바뀌었습니다. 목록에서 다시 확인하세요.";

function ItemMenus({ actions, children }: { actions: MenuAction[]; children: React.ReactNode }) {
  // Radix opens the same context menu on a non-mouse long press and cancels on pointer movement.
  const mobile = useMobile();
  const touch = mobile ? "min-h-11" : undefined;
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent>
        {actions.map((a) => (
          <div key={a.label}>
            {a.separatorBefore && <ContextMenuSeparator />}
            <ContextMenuItem onSelect={a.onSelect} destructive={a.destructive} className={touch}>
              <a.icon />
              {a.label}
            </ContextMenuItem>
          </div>
        ))}
      </ContextMenuContent>
    </ContextMenu>
  );
}

function MoreMenu({ actions, label, touch = false }: { actions: MenuAction[]; label: string; touch?: boolean }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          aria-label={label}
          className={cn("rounded p-0.5 text-muted-foreground opacity-0 group-hover:opacity-100 hover:bg-accent hover:text-foreground focus:opacity-100 data-[state=open]:opacity-100", touch && "flex size-11 items-center justify-center opacity-100")}
          onClick={(e) => e.stopPropagation()}
        >
          <MoreHorizontal className="size-4" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        {actions.map((a) => (
          <div key={a.label}>
            {a.separatorBefore && <DropdownMenuSeparator />}
            <DropdownMenuItem onSelect={a.onSelect} destructive={a.destructive} className={touch ? "min-h-11" : undefined}>
              <a.icon />
              {a.label}
            </DropdownMenuItem>
          </div>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function Sidebar({ onNewProject }: { onNewProject: () => void }) {
  const projects = useStore((s) => s.projects);
  const chats = useStore((s) => s.chats);
  const orderedChats = useMemo(() => listedChats(chats), [chats]);
  const selection = useStore((s) => s.selection);
  const select = useStore((s) => s.select);
  const search = useStore((s) => s.search);
  const setSearch = useStore((s) => s.setSearch);
  const theme = useStore((s) => s.theme);
  const setTheme = useStore((s) => s.setTheme);
  const [showArchived, setShowArchived] = useState(false);
  const [editProject, setEditProject] = useState<Project | undefined>();
  const [rename, setRename] = useState<{ kind: "chat" | "project"; id: number; title: string } | null>(null);
  const [confirm, setConfirm] = useState<ConfirmAction | null>(null);
  const submitting = useRef<ConfirmAction | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const remote = isRemote();
  // Phones: 44px touch targets, and the usage bars fold so the chat list keeps the screen.
  const mobile = useMobile();
  const touch = mobile ? "size-11" : undefined;
  const [usageOpen, setUsageOpen] = useState(false);

  useEffect(() => {
    const target = confirm?.target;
    if (!target) return;
    let invalidated = false;
    const check = (state: ReturnType<typeof useStore.getState>) => {
      if (invalidated || submitting.current === confirm || matchesDeleteTarget(state.chats.find(chat => chat.id === target.id), target)) return;
      invalidated = true;
      setConfirm(current => current === confirm ? null : current);
      state.toast(changedDeleteTarget);
    };
    const unsubscribe = useStore.subscribe(check);
    check(useStore.getState());
    return unsubscribe;
  }, [confirm]);

  useEffect(() => {
    document.title = `AI ChatterBox v${version}`;
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const q = search.trim().toLowerCase();
  // Message-content matches come from the main process (debounced).
  const [contentHits, setContentHits] = useState<Set<number>>(new Set());
  useEffect(() => {
    setContentHits(new Set());
    if (!q) return;
    let canceled = false;
    const t = setTimeout(() => void api.searchChats(q).then((ids) => {
      if (!canceled) setContentHits(new Set(ids));
    }).catch(() => { if (!canceled) setContentHits(new Set()); }), 200);
    return () => { canceled = true; clearTimeout(t); };
  }, [q]);
  const visibleProjects = projects.filter((p) => showArchived || !p.archived);
  const working = chats.filter((c) => c.status === "working" || c.status === "approval");

  return (
    <aside className="flex h-full min-h-0 flex-col border-r bg-sidebar" data-testid="sidebar">
      <div className="flex items-center gap-2 px-3 pt-3 pb-2">
        <div className="flex size-7 items-center justify-center rounded-lg bg-gradient-to-br from-claude via-gemini to-gpt text-white shadow-sm">
          <Workflow className="size-4" />
        </div>
        <div className="flex-1 whitespace-nowrap text-[14px] font-semibold tracking-tight">AI ChatterBox <span className="text-[12px] font-normal text-muted-foreground">v{version}</span></div>
        <Tooltip content={theme === "dark" ? "라이트 테마" : "다크 테마"}>
          <Button variant="ghost" size="icon-sm" aria-label="테마 전환" className={touch} onClick={() => setTheme(theme === "dark" ? "light" : "dark")}>
            {theme === "dark" ? <Sun /> : <Moon />}
          </Button>
        </Tooltip>
        {remote ? (
          <Tooltip content="로그아웃">
            <Button variant="ghost" size="icon-sm" aria-label="로그아웃" data-testid="remote-logout" className={touch} onClick={() => void remoteActions.signOut?.().catch((e) => useStore.getState().toast(`로그아웃하지 못했습니다: ${e instanceof Error ? e.message : String(e)} 다시 시도하세요.`))}>
              <LogOut />
            </Button>
          </Tooltip>
        ) : (
          <Tooltip content="새 프로젝트">
            <Button variant="ghost" size="icon-sm" aria-label="새 프로젝트" onClick={onNewProject}>
              <Plus />
            </Button>
          </Tooltip>
        )}
      </div>
      <div className="px-3 pb-2">
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="채팅·메시지 검색"
            aria-label="채팅 검색"
            className={cn("h-8 bg-background pl-8 text-[13px]", touch && "h-11 text-[16px]")}
          />
          {search && (
            <button className="absolute top-1/2 right-2 -translate-y-1/2 text-muted-foreground" onClick={() => setSearch("")} aria-label="검색 지우기">
              <X className="size-3.5" />
            </button>
          )}
        </div>
      </div>

      <nav className="min-h-0 flex-1 overflow-y-auto px-2 pb-2" aria-label="프로젝트와 채팅">
        {visibleProjects.length === 0 && (
          <div className="px-3 py-8 text-center text-[12.5px] text-muted-foreground">
            프로젝트가 없습니다.
            {!remote && (
              <Button variant="link" size="sm" onClick={onNewProject} className="mx-auto mt-1 block">
                새 프로젝트 만들기
              </Button>
            )}
          </div>
        )}
        {visibleProjects.map((p) => (
          <ProjectNode
            key={p.id}
            project={p}
            chats={orderedChats.filter((c) => c.projectId === p.id && (showArchived || !c.archived))}
            query={q}
            hits={contentHits}
            now={now}
            onEdit={() => setEditProject(p)}
            onRename={(kind, id, title) => setRename({ kind, id, title })}
            onConfirm={setConfirm}
          />
        ))}
      </nav>

      <div className={cn("space-y-2 border-t px-3 py-2.5", mobile && "max-h-[55dvh] shrink-0 overflow-y-auto")}>
        {working.length > 0 ? (
          <div className="space-y-1">
            {working.slice(0, 3).map((c) => (
              <button
                key={c.id}
                type="button"
                data-testid="working-chat"
                data-chat-id={c.id}
                aria-current={selection?.chatId === c.id ? "page" : undefined}
                className={cn(
                  "flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-left text-[12px] transition-colors hover:bg-accent/70 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  touch && "min-h-11",
                  selection?.chatId === c.id && "bg-accent/50 text-foreground",
                )}
                onClick={() => void select({ chatId: c.id })}
              >
                <StatusIcon status={c.status} chatId={c.id} />
                <span className="min-w-0 flex-1 truncate">{c.title}</span>
                <span className="ml-auto shrink-0 text-muted-foreground">{c.status === "approval" ? "승인 대기" : "작업 중"}</span>
              </button>
            ))}
          </div>
        ) : (
          <div className="text-[12px] text-muted-foreground">진행 중인 작업 없음</div>
        )}
        {mobile ? (
          <div>
            <button type="button" className="flex min-h-11 w-full items-center gap-1 text-[12px] font-medium text-muted-foreground" aria-expanded={usageOpen} data-testid="mobile-usage-toggle" onClick={() => setUsageOpen(v => !v)}>
              <ChevronRight className={cn("size-3.5 transition-transform", usageOpen && "rotate-90")} /> 남은 사용량 · 잔고
            </button>
            {usageOpen && <UsageBar />}
          </div>
        ) : (
          <UsageBar />
        )}
        <div className="flex items-center justify-between gap-2">
          <button className={cn("text-[11.5px] text-muted-foreground hover:text-foreground", touch && "min-h-11")} onClick={() => setShowArchived(!showArchived)}>
            {showArchived ? "보관된 항목 숨기기" : "보관된 항목 보기"}
          </button>
          {remote && (
            <a href="/?classic" className={cn("text-[11.5px] text-muted-foreground hover:text-foreground", touch && "flex min-h-11 items-center")} title="프로젝트 만들기·설정 등 이전 원격 화면의 기능">
              간단 화면
            </a>
          )}
        </div>
      </div>

      <ProjectDialog open={!!editProject} onOpenChange={(o) => !o && setEditProject(undefined)} project={editProject} />
      <RenameDialog value={rename} onClose={() => setRename(null)} />
      <Dialog open={!!confirm} onOpenChange={(o) => !o && setConfirm(null)}>
        {confirm && (
          <DialogContent title={confirm.title} description={confirm.body} className={mobile ? "w-[min(420px,calc(100vw-32px))]" : "w-[420px]"}>
            <DialogFooter>
              <Button variant="outline" onClick={() => setConfirm(null)}>
                취소
              </Button>
              <Button
                variant="destructive"
                onClick={async () => {
                  if (!remote) {
                    await confirm.run();
                    setConfirm(null);
                    return;
                  }
                  if (submitting.current === confirm) return;
                  const state = useStore.getState();
                  if (confirm.target && !matchesDeleteTarget(state.chats.find(chat => chat.id === confirm.target?.id), confirm.target)) {
                    setConfirm(null);
                    state.toast(changedDeleteTarget);
                    return;
                  }
                  submitting.current = confirm;
                  try {
                    await confirm.run();
                    setConfirm(current => current === confirm ? null : current);
                  } catch (error) {
                    const current = useStore.getState();
                    if (error instanceof RemoteDeleteTargetChanged || (confirm.target && !matchesDeleteTarget(current.chats.find(chat => chat.id === confirm.target?.id), confirm.target))) {
                      setConfirm(value => value === confirm ? null : value);
                      current.toast(changedDeleteTarget);
                    } else current.toast(errorMessage(error));
                  } finally {
                    if (submitting.current === confirm) submitting.current = null;
                  }
                }}
              >
                삭제
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </aside>
  );
}

function ProjectNode({
  project,
  chats,
  query,
  hits,
  now,
  onEdit,
  onRename,
  onConfirm,
}: {
  project: Project;
  chats: Chat[];
  query: string;
  hits: Set<number>;
  now: number;
  onEdit: () => void;
  onRename: (kind: "chat" | "project", id: number, title: string) => void;
  onConfirm: (c: ConfirmAction) => void;
}) {
  const expanded = useStore((s) => s.expanded[`p${project.id}`] ?? true);
  const toggle = useStore((s) => s.toggle);
  const createChat = useStore((s) => s.createChat);
  const updateProject = useStore((s) => s.updateProject);
  const deleteProject = useStore((s) => s.deleteProject);
  const reorderChat = useStore(s => s.reorderChat);
  const [dragged, setDragged] = useState<number | null>(null);
  const [drop, setDrop] = useState<{ id: number; placement: "before" | "after" } | null>(null);
  const mobile = useMobile();
  const coordinator = chats.find(c => c.projectCoordinator);
  const threads = chats.filter(c => !c.projectCoordinator);
  const shown = query
    ? threads.filter((c) => c.title.toLowerCase().includes(query) || hits.has(c.id) || project.name.toLowerCase().includes(query))
    : threads;
  const showCoordinator = !query || (coordinator && (coordinator.title.includes(query) || hits.has(coordinator.id)));
  if (query && shown.length === 0 && !showCoordinator) return null;
  const open = expanded || !!query;
  const finishDrag = () => { setDragged(null); setDrop(null); };
  const dropPosition = (e: DragEvent<HTMLDivElement>) =>
    e.clientY < e.currentTarget.getBoundingClientRect().top + e.currentTarget.offsetHeight / 2 ? "before" as const : "after" as const;

  // The remote project settings dialog saves only allowed settings. The PC path and deletion stay local.
  const remote = isRemote();
  const actions: MenuAction[] = [
    { label: "새 채팅", icon: Plus, onSelect: () => void createChat(project.id) },
    { label: "프로젝트 설정", icon: Settings2, onSelect: onEdit },
    { label: "이름 변경", icon: Pencil, onSelect: () => onRename("project", project.id, project.name) },
    ...(remote ? [] : [{ label: "폴더 열기", icon: FolderOpen, onSelect: () => void api.openPath(project.folder) }]),
    {
      label: project.archived ? "보관 해제" : "보관",
      icon: project.archived ? ArchiveRestore : Archive,
      onSelect: () => void updateProject(project.id, { archived: !project.archived }),
      separatorBefore: true,
    },
    ...(remote ? [] : [{
      label: "삭제",
      icon: Trash2,
      destructive: true,
      onSelect: () =>
        onConfirm({
          title: `"${project.name}" 프로젝트를 삭제할까요?`,
          body: "앱에 저장된 채팅 기록이 모두 지워집니다. 원격 웹으로 올린 첨부 파일도 함께 지워집니다. 작업 폴더의 파일과 CLI의 원본 기록은 그대로 남습니다.",
          run: () => deleteProject(project.id),
        }),
    }]),
  ];

  return (
    <div className="mb-1" data-testid="project-node">
      <ItemMenus actions={actions}>
        <div
          className={cn("group flex h-8 cursor-default items-center gap-1 rounded-md pr-1 pl-1 hover:bg-accent/70", mobile && "h-11 select-none [-webkit-touch-callout:none]", project.archived && "opacity-60")}
          title={project.folder || undefined}
        >
          <button type="button" className="flex min-w-0 flex-1 items-center gap-1 text-left" aria-label={`${project.name} 폴더`} aria-expanded={open}
            onClick={(e) => { if (mobile || e.detail === 0) toggle(`p${project.id}`, !open); }}
            onDoubleClick={mobile ? undefined : () => toggle(`p${project.id}`, !open)}>
            <ChevronRight className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")} />
            {open ? <FolderOpen className="size-4 shrink-0 text-muted-foreground" /> : <FolderClosed className="size-4 shrink-0 text-muted-foreground" />}
            <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{project.name}</span>
          </button>
          <MoreMenu actions={actions} label={`${project.name} 메뉴`} touch={mobile} />
          <Tooltip content="새 채팅">
            <button
              aria-label={`${project.name}에 새 채팅`}
              className={cn("rounded p-0.5 text-muted-foreground opacity-0 group-hover:opacity-100 hover:bg-accent hover:text-foreground focus:opacity-100", mobile && "flex size-11 items-center justify-center opacity-100")}
              onClick={(e) => {
                e.stopPropagation();
                void createChat(project.id);
              }}
            >
              <Plus className="size-4" />
            </button>
          </Tooltip>
        </div>
      </ItemMenus>
      {open && (
        <div className="ml-3 border-l pl-1.5">
          {showCoordinator && (coordinator ? (
            <ChatNode chat={coordinator} now={now} onRename={onRename} onConfirm={onConfirm} reorder={false} />
          ) : !project.archived && (
            <button type="button" className={cn("mb-1 flex h-8 w-full items-center gap-2 rounded-md px-2 text-[12.5px] font-medium text-orch hover:bg-orch/10", mobile && "h-11")}
              data-testid="open-project-conversation" onClick={() => void createChat(project.id, true)}>
              <Workflow className="size-3.5" /> 프로젝트 대화
            </button>
          ))}
          {shown.map((c, index) => (
            <ChatNode key={c.id} chat={c} now={now} onRename={onRename} onConfirm={onConfirm}
              dragging={dragged === c.id} drop={drop?.id === c.id ? drop.placement : undefined}
              onDragStart={e => {
                if ((e.target as HTMLElement).closest("button")) { e.preventDefault(); return; }
                e.dataTransfer.effectAllowed = "move";
                e.dataTransfer.setData("application/x-chatterbox-chat", String(c.id));
                setDragged(c.id);
              }}
              onDragEnd={finishDrag}
              onDragOver={e => {
                // Drag state belongs to this project: another project's drag is never accepted.
                if (dragged === null || dragged === c.id) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = "move";
                const placement = dropPosition(e);
                setDrop(previous => previous?.id === c.id && previous.placement === placement ? previous : { id: c.id, placement });
              }}
              onDragLeave={() => setDrop(previous => previous?.id === c.id ? null : previous)}
              onDrop={e => {
                e.preventDefault();
                if (dragged !== null && dragged !== c.id && e.dataTransfer.getData("application/x-chatterbox-chat") === String(dragged))
                  void reorderChat(dragged, c.id, dropPosition(e));
                finishDrag();
              }}
              moveUp={index > 0 ? () => void reorderChat(c.id, shown[index - 1].id, "before") : undefined}
              moveDown={index < shown.length - 1 ? () => void reorderChat(c.id, shown[index + 1].id, "after") : undefined}
            />
          ))}
          {!query && (
            <button
              className={cn("flex h-7 w-full items-center gap-1.5 rounded-md px-2 text-[12.5px] text-muted-foreground hover:bg-accent/70 hover:text-foreground", mobile && "h-11")}
              onClick={() => void createChat(project.id)}
            >
              <Plus className="size-3.5" /> 새 채팅
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function ChatNode({
  chat,
  now,
  onRename,
  onConfirm,
  reorder = true,
  dragging, drop, onDragStart, onDragEnd, onDragOver, onDragLeave, onDrop, moveUp, moveDown,
}: {
  chat: Chat;
  now: number;
  /** Whether the row offers order changes within its project. */
  reorder?: boolean;
  onRename: (kind: "chat" | "project", id: number, title: string) => void;
  onConfirm: (c: ConfirmAction) => void;
  dragging?: boolean;
  drop?: "before" | "after";
  onDragStart?: (e: DragEvent<HTMLDivElement>) => void;
  onDragEnd?: () => void;
  onDragOver?: (e: DragEvent<HTMLDivElement>) => void;
  onDragLeave?: () => void;
  onDrop?: (e: DragEvent<HTMLDivElement>) => void;
  moveUp?: () => void;
  moveDown?: () => void;
}) {
  const selection = useStore((s) => s.selection);
  const select = useStore((s) => s.select);
  const expanded = useStore((s) => !!s.expanded[`c${chat.id}`]);
  const toggle = useStore((s) => s.toggle);
  const updateChat = useStore((s) => s.updateChat);
  const deleteChat = useStore((s) => s.deleteChat);
  const consults = useStore((s) => s.consults[chat.id]);
  const agents = useStore((s) => s.agents[chat.id]);
  const active = selection?.chatId === chat.id && !selection.node;
  const remote = isRemote();
  const mobile = useMobile();
  const [forkAnchor, setForkAnchor] = useState<{ id: number; preview: string }>();

  const forkRecent = async () => {
    try {
      if (!remoteActions.forkAnchor) throw new Error("원격 연결이 준비되지 않았습니다.");
      const anchor = await remoteActions.forkAnchor(chat.id);
      if (!anchor) {
        useStore.getState().toast("이 채팅에는 분기할 사용자 또는 마스터 메시지가 없습니다.", "info");
        return;
      }
      setForkAnchor({ id: anchor.id, preview: forkPreview(anchor.preview) });
    } catch (error) {
      useStore.getState().toast(errorMessage(error));
    }
  };

  // Load the team and consults lazily for the tree.
  useEffect(() => {
    if (expanded && !consults) void api.listConsults(chat.id).then((list) => useStore.setState((s) => ({ consults: { ...s.consults, [chat.id]: list } })));
    if (expanded && !agents) void api.listAgents(chat.id).then((list) => useStore.setState((s) => ({ agents: { ...s.agents, [chat.id]: list } })));
  }, [expanded, consults, agents, chat.id]);
  const busyWorkers = useMemo(() => new Set(consults?.filter((c) => c.status === "running").map((c) => c.toRole)), [consults]);
  const latestConsult = consults?.reduce<Consult | undefined>(
    (latest, consult) => !latest || consult.seq > latest.seq || (consult.seq === latest.seq && consult.id > latest.id) ? consult : latest,
    undefined,
  );
  const runningConsults = consults?.filter((consult) => consult.status === "running") ?? [];
  const sidebarConsults = runningConsults.length > 0 ? runningConsults : latestConsult ? [latestConsult] : [];

  const actions: MenuAction[] = [
    { label: "이름 변경", icon: Pencil, onSelect: () => onRename("chat", chat.id, chat.title) },
    ...(reorder && moveUp ? [{ label: "위로 이동", icon: ArrowUp, onSelect: moveUp }] : []),
    ...(reorder && moveDown ? [{ label: "아래로 이동", icon: ArrowDown, onSelect: moveDown }] : []),
    ...(remote ? [{ label: "최근 메시지에서 분기", icon: Split, onSelect: () => void forkRecent() }] : []),
    {
      label: chat.archived ? "보관 해제" : "보관",
      icon: chat.archived ? ArchiveRestore : Archive,
      onSelect: () => void updateChat(chat.id, { archived: !chat.archived }),
    },
    {
      label: "삭제",
      icon: Trash2,
      destructive: true,
      separatorBefore: true,
      onSelect: () => {
        const { id, title, createdAt, projectId } = chat;
        const target = remote ? { id, title, createdAt, projectId } : undefined;
        onConfirm({
          title: `"${title}" 채팅을 삭제할까요?`,
          body: "앱에 저장된 기록과 첨부 파일 목록이 지워집니다. 원격 웹으로 올린 첨부 파일은 파일도 함께 지워집니다. 작업 폴더의 파일과 데스크톱에서 붙인 첨부 파일은 그대로 남습니다.",
          target,
          run: () => deleteChat(id, target),
        });
      },
    },
  ];

  if (chat.projectCoordinator) {
    const menu = actions.filter(a => a.icon === Trash2 || a.icon === ArchiveRestore);
    return (
      <div className={cn("group mb-1 flex items-center rounded-md text-orch hover:bg-orch/10", active && "bg-orch/15")} data-testid="project-conversation">
        <button type="button" onClick={() => void select({ chatId: chat.id })} aria-current={active ? "page" : undefined}
          className={cn("flex h-8 min-w-0 flex-1 items-center gap-2 px-2 text-[12.5px] font-medium", mobile && "h-11")}>
          <Workflow className="size-3.5 shrink-0" /> 프로젝트 대화
          <StatusIcon status={chat.status} unread={chat.unread} chatId={chat.id} />
        </button>
        <MoreMenu actions={menu} label="프로젝트 대화 메뉴" touch={mobile} />
      </div>
    );
  }

  return (
    <div data-testid="chat-node" data-chat-id={chat.id}>
      <ItemMenus actions={actions}>
        <div
          role="treeitem"
          aria-selected={active}
          draggable={reorder && !mobile}
          onDragStart={onDragStart} onDragEnd={onDragEnd} onDragOver={onDragOver} onDragLeave={onDragLeave} onDrop={onDrop}
          data-drop-position={drop}
          className={cn(
            "group flex h-8 cursor-default items-center gap-1.5 rounded-md pr-1 pl-1 text-[13px]",
            mobile && "h-11 select-none text-[14px] [-webkit-touch-callout:none]",
            active ? "bg-accent text-foreground" : "text-foreground/90 hover:bg-accent/60",
            chat.archived && "opacity-60",
            dragging && "opacity-40",
            drop === "before" && "shadow-[inset_0_2px_0_var(--color-primary)]",
            drop === "after" && "shadow-[inset_0_-2px_0_var(--color-primary)]",
          )}
          onClick={() => void select({ chatId: chat.id })}
        >
          <button
            aria-label={expanded ? "접기" : "펼치기"}
            className={cn("rounded p-0.5 text-muted-foreground hover:bg-accent", mobile && "flex size-11 shrink-0 items-center justify-center")}
            onClick={(e) => {
              e.stopPropagation();
              toggle(`c${chat.id}`);
            }}
          >
            <ChevronRight className={cn("size-3 transition-transform", expanded && "rotate-90")} />
          </button>
          <StatusIcon status={chat.status} unread={chat.unread} chatId={chat.id} />
          <span className={cn("min-w-0 flex-1 truncate", chat.unread && "font-semibold")}>{chat.title}</span>
          <span className="shrink-0 rounded border px-1 text-[9.5px] text-muted-foreground">전체 대화</span>
          <span className="relative shrink-0">
            {mobile ? (
              <span className="flex items-center gap-0.5">
                <span className="text-[11px] text-muted-foreground" title={new Date(chat.lastActiveAt).toLocaleString()}>{timeAgo(chat.lastActiveAt, now)}</span>
                <MoreMenu actions={actions} label={`${chat.title} 메뉴`} touch />
              </span>
            ) : (
              <>
                <span className="text-[11px] text-muted-foreground group-hover:opacity-0 group-focus-within:opacity-0 group-has-[[data-state=open]]:opacity-0" title={new Date(chat.lastActiveAt).toLocaleString()}>
                  {timeAgo(chat.lastActiveAt, now)}
                </span>
                <span className="absolute top-1/2 right-0 -translate-y-1/2">
                  <MoreMenu actions={actions} label={`${chat.title} 메뉴`} />
                </span>
              </>
            )}
          </span>
        </div>
      </ItemMenus>
      {forkAnchor && <ForkDialog chatId={chat.id} eventId={forkAnchor.id} preview={forkAnchor.preview} onClose={() => setForkAnchor(undefined)} />}
      {expanded && (
        <div className="ml-4 border-l py-0.5 pl-1.5">
          <NodeRow chatId={chat.id} node="orch" label={`${MASTER_LABEL} 대화`} icon={chat.status === "working" ? <WorkingIndicator chatId={chat.id} className="size-3" /> : null} />
          {agents?.map((a) => (
            <NodeRow
              key={a.id}
              chatId={chat.id}
              node={a.key}
              label={a.nickname}
              dim={a.status === "released"}
              icon={
                a.status === "active" && busyWorkers.has(a.key) ? (
                  <WorkingIndicator kind={a.kind} className="size-3" />
                ) : null
              }
            />
          ))}
          {sidebarConsults.map((consult) => (
            <NodeRow
              key={consult.id}
              chatId={chat.id}
              node={`consult:${consult.id}`}
              label={`협의 ${consult.seq} · ${roleName(consult.fromRole, agents)} → ${roleName(consult.toRole, agents)} · ${CONSULT_KIND_LABEL[consult.kind]}`}
              icon={
                consult.status === "running" ? (
                  <WorkingIndicator chatId={chat.id} role={consult.toRole} className="size-3" />
                ) : consult.status === "done" ? (
                  <Check className="size-3 text-success" />
                ) : (
                  <CircleAlert className="size-3 text-muted-foreground" />
                )
              }
            />
          ))}
          {!agents?.length && !consults?.length && (
            <div className="flex h-6 items-center gap-1.5 px-2 text-[11.5px] text-muted-foreground">
              <Bot className="size-3" /> 아직 협의 없음
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function NodeRow({ chatId, node, label, icon, dim }: { chatId: number; node: NodeId; label: string; icon: React.ReactNode; dim?: boolean }) {
  const selection = useStore((s) => s.selection);
  const select = useStore((s) => s.select);
  const active = selection?.chatId === chatId && selection.node === node;
  return (
    <button
      data-testid="tree-node"
      data-node={node}
      aria-current={active ? "page" : undefined}
      className={cn(
        "flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-[12.5px]",
        active ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
        dim && "opacity-50",
      )}
      onClick={() => void select({ chatId, node })}
    >
      <span className="flex w-3 justify-center">{icon}</span>
      <span className="truncate">{label}</span>
    </button>
  );
}

function RenameDialog({ value, onClose }: { value: { kind: "chat" | "project"; id: number; title: string } | null; onClose: () => void }) {
  const [text, setText] = useState("");
  const updateChat = useStore((s) => s.updateChat);
  const updateProject = useStore((s) => s.updateProject);
  useEffect(() => setText(value?.title ?? ""), [value]);
  return (
    <Dialog open={!!value} onOpenChange={(o) => !o && onClose()}>
      {value && (
        <DialogContent title={value.kind === "chat" ? "채팅 이름 변경" : "프로젝트 이름 변경"} className="w-[420px]">
          <form
            className="grid gap-4"
            onSubmit={async (e) => {
              e.preventDefault();
              if (!text.trim()) return;
              if (value.kind === "chat") {
                await updateChat(value.id, { title: text.trim() });
                onClose();
              } else {
                const saved = await updateProject(value.id, { name: text.trim() });
                if (saved) onClose();
              }
            }}
          >
            <Input autoFocus value={text} onChange={(e) => setText(e.target.value)} aria-label="새 이름" />
            <DialogFooter>
              <Button type="button" variant="outline" onClick={onClose}>
                취소
              </Button>
              <Button type="submit" disabled={!text.trim()}>
                저장
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      )}
    </Dialog>
  );
}
