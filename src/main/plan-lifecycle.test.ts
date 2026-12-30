import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { DEFAULT_SETTINGS, type AgentEvent, type AgentKind, type Chat, type ChatGoal, type Consult, type PlanStep, type Role } from "../shared/types";
import type { AgentDriver, AgentInput } from "./drivers/types";
import { Store } from "./db";
import { ChatManager } from "./chats";
import { Orchestrator } from "./orchestrator";
import { currentPlanView, planStepsFor } from "../shared/plan-lifecycle";

class FakeDriver implements AgentDriver {
  running = false;
  readonly sendCalls: AgentInput[] = [];
  constructor(readonly agent: AgentKind, readonly emitEvent: (event: AgentEvent) => void) {}
  async send(input: AgentInput) { this.sendCalls.push(input); this.running = true; }
  async stop() { if (this.running) this.finish(false, true); }
  async dispose() { this.running = false; }
  finish(ok = true, interrupted = false, text = "결과") {
    if (ok) this.emitEvent({ type: "text", text });
    this.running = false;
    this.emitEvent({ type: "turn_end", ok, interrupted, ...(ok || interrupted ? {} : { error: "드라이버 오류" }) });
  }
}

test("a new task in the same chat starts a clean plan and keeps the previous record", async () => {
  const f = fixture();
  try {
    await f.chats.send(f.chat.id, "first task", []);
    const firstId = f.engine.instructions.get(f.chat.id).id;
    await f.engine.call(f.chat.id, "orch", "route_request", { mode: "direct", reason: "fixture" });
    await f.engine.call(f.chat.id, "orch", "checklist", { steps: [{ id: "old", title: "old completed task", status: "completed" }, { id: "cancelled", title: "old cancellation", status: "cancelled", cancelReason: "not required" }] });
    f.master().finish();
    await f.chats.send(f.chat.id, "new unrelated task", []);
    const secondId = f.engine.instructions.get(f.chat.id).id;
    assert.deepEqual(f.store.events(f.chat.id, "plan"), f.store.events(f.chat.id).filter(e =>
      ["user", "plan_update", "plan_state"].includes(e.event.type)));
    assert.notEqual(secondId, firstId);
    assert.equal(currentPlanView(f.store.events(f.chat.id)), null);
    assert.match(f.master().sendCalls.at(-1)!.text, /새 작업 계획/);
    assert.deepEqual(planStepsFor(f.store.events(f.chat.id), firstId)?.map(s => s.id), ["old", "cancelled"]);
    await f.engine.call(f.chat.id, "orch", "checklist", { steps: [
      { id: "old", title: "old completed task", status: "completed" },
      { id: "new", title: "new work only", status: "inProgress" },
    ] });
    assert.deepEqual(currentPlanView(f.store.events(f.chat.id))?.steps.map(s => s.id), ["new"]);
    assert.equal(currentPlanView(f.store.events(f.chat.id))?.planId, secondId);
    const native = f.chats.attributePlan!(f.chat.id, { type: "plan_update", steps: [
      { title: "old completed task", status: "completed" }, { title: "new work only", status: "inProgress" },
    ] });
    assert.deepEqual(native.steps.map(s => s.title), ["new work only"]);
    const repeated = f.chats.attributePlan!(f.chat.id, { type: "plan_update", steps: [
      { title: "old completed task", status: "pending" }, { title: "new work only", status: "inProgress" },
    ] });
    assert.equal(repeated.steps.length, 2, "explicitly reopened work remains visible");
    await f.chats.send(f.chat.id, "additional constraint", [], "now");
    assert.equal(f.engine.instructions.get(f.chat.id).id, secondId);
    assert.deepEqual(currentPlanView(f.store.events(f.chat.id))?.steps.map(s => s.id), ["new"]);
  } finally { f.close(); }
});

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function waitFor(check: () => boolean) {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > 2_000) assert.fail("timed out");
    await delay(5);
  }
}

/** Like the real driver host: the master's turn_end passes the completion guard (beforeMasterEnd) first. */
function open(root: string, dbPath: string) {
  const store = new Store(dbPath);
  const sink = { chats: [] as Chat[], consults: [] as Consult[], agents() {}, chat(c: Chat) { sink.chats.push(c); }, consult(c: Consult) { sink.consults.push(c); }, usage() {}, event() {} };
  const chats = new ChatManager(store, sink as any, root, "unused");
  const engine = new Orchestrator(chats) as any;
  const drivers = new Map<string, FakeDriver>();
  chats.models = async () => [{ id: "opus", label: "opus", isDefault: true, reasoningEfforts: ["medium", "high"] }];
  chats.cliInfo = () => [{ agent: "claude", path: "fake" }, { agent: "codex", path: "fake" }];
  chats.teamCapabilities = async () => ({ claude: { installed: true }, gpt: { installed: true }, grok: { installed: true }, gemini: {} }) as any;
  const driverFor = (chatId: number, role: Role) => {
    const key = `${chatId}:${role}`;
    if (drivers.has(key)) return drivers.get(key)!;
    const driver = new FakeDriver("claude", (event) => {
      if (role === "orch" && event.type === "turn_end" && chats.beforeMasterEnd) {
        const checked = chats.beforeMasterEnd(chatId, event);
        if (!checked) return;
        event = checked;
      }
      chats.emit(chatId, chats.route(chatId, role), role, event);
      chats.onDriverEvent?.(chatId, role, event);
      if (role === "orch" && event.type === "turn_end") chats.orchTurnEnded(chatId, event);
    });
    drivers.set(key, driver);
    const live = (chats as any).live as Map<number, Record<string, unknown>>;
    live.set(chatId, { ...(live.get(chatId) ?? {}), [role]: { driver, agent: "claude", model: "fake", effort: "high" } });
    return driver;
  };
  chats.driver = async (chatId, role) => driverFor(chatId, role);
  return { store, chats, engine, drivers, driverFor };
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "cbx-plan-"));
  const dbPath = join(root, "test.db");
  const first = open(root, dbPath);
  const project = first.store.createProject("p", root, DEFAULT_SETTINGS);
  const chat = first.store.createChat(project.id, "계획 fixture");
  return {
    ...first, root, project, chat,
    master: () => first.driverFor(chat.id, "orch"),
    async reopen() {
      await first.engine.judge.dispose();
      first.store.close();
      return open(root, dbPath);
    },
    close() {
      try { first.store.close(); } catch { /* reopened */ }
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}
type F = ReturnType<typeof fixture>;

const step = (id: string, status: PlanStep["status"], extra: Partial<PlanStep> = {}) => ({ id, title: `단계 ${id}`, status, ...extra });
const checklist = (f: { engine: any; chat: Chat }, steps: unknown[]) => f.engine.call(f.chat.id, "orch", "checklist", { steps });
const route = (f: { engine: any; chat: Chat }) => f.engine.call(f.chat.id, "orch", "route_request", { mode: "direct", reason: "r" });
const states = (store: Store, chatId: number) => store.events(chatId).flatMap((e) => e.event.type === "plan_state" ? [e.event] : []);
const notices = (store: Store, chatId: number) => store.events(chatId).flatMap((e) => e.event.type === "notice" ? [e.event.text] : []);

/** The steps as propose_plan tasks: a step's group follows its dependency depth. */
function tasksOf(steps: ReturnType<typeof step>[]) {
  const depth = (s: ReturnType<typeof step>): number => 1 + Math.max(0, ...(s.dependsOn ?? []).map((d) => depth(steps.find((x) => x.id === d)!)));
  return steps.map((s) => ({ id: s.id, title: s.title, kind: "opinion", agentKind: "claude", scope: [], group: depth(s), done: "완료", ...(s.dependsOn ? { dependsOn: s.dependsOn } : {}) }));
}

/** /plan with a submitted plan (propose_plan), then the proposal turn ends: a plan waiting for approval. */
async function propose(f: F, steps: ReturnType<typeof step>[]) {
  await f.engine.command(f.chat.id, "plan", "계획 대상");
  const r = await f.engine.call(f.chat.id, "orch", "propose_plan", { summary: "계획", tasks: tasksOf(steps) });
  assert.ok(!r.isError, r.content[0].text);
  f.master().finish();
  assert.equal(states(f.store, f.chat.id).at(-1)?.state, "proposed");
}

test("a run ending with open steps gets one repair, then ends incomplete and not done; no further turn", async () => {
  const f = fixture();
  try {
    await propose(f, [step("a", "pending"), step("b", "pending")]);
    const master = f.master();
    await f.engine.command(f.chat.id, "plan-run", "");
    const planId = states(f.store, f.chat.id).at(-1)!.planId;
    assert.ok(planId, "running carries the plan id");
    assert.match(master.sendCalls.at(-1)!.text, /승인된 계획:[^]*- b 단계 b/, "the run is tied to the approved steps");
    await route(f);
    await checklist(f, [step("a", "completed"), step("b", "pending")]);
    const sends = master.sendCalls.length;
    master.finish();
    await waitFor(() => master.sendCalls.length === sends + 1);
    assert.match(master.sendCalls.at(-1)!.text, /보완 1회[^]*끝나지 않은 단계 1개: b 단계 b/);
    assert.notEqual(f.store.chat(f.chat.id)!.status, "done");

    master.finish(); // still open
    const last = states(f.store, f.chat.id).at(-1)!;
    assert.deepEqual([last.state, last.planId], ["incomplete", planId]);
    assert.match(last.reason!, /단계 b/);
    assert.equal(states(f.store, f.chat.id).filter((s) => s.state === "done").length, 0, "a successful turn alone is not a finished plan");
    assert.equal(f.store.chat(f.chat.id)!.status, "error");
    await delay(50);
    assert.equal(master.sendCalls.length, sends + 1, "no loop after the repair");
  } finally { f.close(); }
});

test("cancelling a step with a reason during the repair finishes the plan; cancelled is not counted as completed", async () => {
  const f = fixture();
  try {
    await propose(f, [step("a", "pending"), step("b", "pending", { dependsOn: ["a"] })]);
    const master = f.master();
    await f.engine.command(f.chat.id, "plan-run", "");
    await route(f);
    const result = await checklist(f, [step("a", "cancelled"), step("b", "pending", { dependsOn: ["a"] })]);
    assert.match(result.content[0].text, /0\/2 완료 · 취소 1/);
    assert.match(result.content[0].text, /선행 대기: b\(단계 b\) ← a/, "a cancelled prerequisite still blocks");
    const saved = f.store.events(f.chat.id).findLast((e) => e.event.type === "plan_update")!.event as Extract<AgentEvent, { type: "plan_update" }>;
    assert.equal(saved.steps[0].cancelReason, "사유가 기록되지 않았습니다.", "the engine records a default reason");
    await checklist(f, [step("a", "cancelled", { cancelReason: "요구 변경" }), step("b", "completed", { dependsOn: ["a"] })]);
    master.finish();
    assert.equal(states(f.store, f.chat.id).at(-1)!.state, "done");
    assert.equal(f.store.chat(f.chat.id)!.status, "done");
  } finally { f.close(); }
});

test("an ordinary instruction's checklist is guarded the same way", async () => {
  const f = fixture();
  try {
    await f.chats.send(f.chat.id, "일반 지시", []);
    const master = f.master();
    await route(f);
    await checklist(f, [step("x", "inProgress")]);
    const inst = f.engine.instructions.get(f.chat.id);
    master.finish();
    await waitFor(() => master.sendCalls.length === 2);
    master.finish();
    const last = states(f.store, f.chat.id).at(-1)!;
    assert.deepEqual([last.state, last.planId], ["incomplete", inst.id]);
    assert.equal(f.store.chat(f.chat.id)!.status, "error");
    assert.ok(notices(f.store, f.chat.id).some((n) => /완료 확인: 체크리스트에 끝나지 않은 단계 1개: x 단계 x\(진행 중\)/.test(n)));

    // The next instruction is not held to the old checklist, and its own one is checked again.
    await f.chats.send(f.chat.id, "다음 지시", []);
    await route(f);
    const sends = master.sendCalls.length;
    master.finish();
    assert.equal(f.store.chat(f.chat.id)!.status, "done");
    assert.equal(master.sendCalls.length, sends, "no repair for a plan of an earlier instruction");
  } finally { f.close(); }
});

test("real progress allows the master to continue from implementation to review; unchanged work still stops", async () => {
  const f = fixture();
  try {
    await f.chats.send(f.chat.id, "implement and review", []);
    await route(f);
    await checklist(f, [step("analysis", "inProgress"), step("implementation", "pending"), step("review", "pending")]);
    const master = f.master();
    master.finish();
    await waitFor(() => master.sendCalls.length === 2);
    await checklist(f, [step("analysis", "completed"), step("implementation", "inProgress"), step("review", "pending")]);
    master.finish();
    await waitFor(() => master.sendCalls.length === 3);
    await checklist(f, [step("analysis", "completed"), step("implementation", "completed"), step("review", "inProgress")]);
    master.finish();
    await waitFor(() => master.sendCalls.length === 4);
    await checklist(f, [step("analysis", "completed"), step("implementation", "inProgress"), step("review", "inProgress")]);
    await checklist(f, [step("analysis", "completed"), step("implementation", "completed"), step("review", "inProgress")]);
    master.finish();
    assert.equal(f.store.chat(f.chat.id)!.status, "error");
    await delay(30);
    assert.equal(master.sendCalls.length, 4, "no loop without further progress");
  } finally { f.close(); }
});

test("a new successful worker result permits continuation even before the checklist is updated", async () => {
  const f = fixture();
  try {
    await f.chats.send(f.chat.id, "implementation then review", []);
    await route(f);
    await checklist(f, [step("work", "inProgress")]);
    const master = f.master();
    master.finish();
    await waitFor(() => master.sendCalls.length === 2);
    const worker = f.store.createAgent(f.chat.id, "claude", "implement");
    const c = f.store.createConsult(f.chat.id, "orch", worker.key, "implement", "fix", [], f.engine.instructions.get(f.chat.id).id);
    f.store.finishConsult(c.id, "done", "implementation tested", ["src/test.ts"]);
    master.finish();
    await waitFor(() => master.sendCalls.length === 3);
    const failed = f.store.createConsult(f.chat.id, "orch", worker.key, "review", "review", [], c.instructionId);
    f.store.finishConsult(failed.id, "error", "provider failed", []);
    master.finish();
    assert.equal(f.store.chat(f.chat.id)!.status, "error", "a failed consult does not renew the repair");
    await delay(30);
    assert.equal(master.sendCalls.length, 3);
  } finally { f.close(); }
});

test("a direct answer does not probe worker accounts or models", async () => {
  const f = fixture();
  try {
    f.chats.teamCapabilities = async () => { throw new Error("unexpected worker lookup"); };
    await f.chats.send(f.chat.id, "explain this", []);
    const result = await f.engine.call(f.chat.id, "orch", "route_request", { mode: "direct", reason: "known" });
    assert.equal(result.isError, false);
    f.master().finish();
    assert.equal(f.store.chat(f.chat.id)!.status, "done");
  } finally { f.close(); }
});

test("a single bounded change finishes without a checklist or a second agent", async () => {
  const f = fixture();
  try {
    await f.chats.send(f.chat.id, "fix one label", []);
    const route = await f.engine.call(f.chat.id, "orch", "route_request", { mode: "delegated", split: "single", reason: "label" });
    assert.equal(route.isError, false);
    const worker = f.store.createAgent(f.chat.id, "claude", "label");
    const c = f.store.createConsult(f.chat.id, "orch", worker.key, "implement", "label", [], f.engine.instructions.get(f.chat.id).id);
    f.store.finishConsult(c.id, "done", "verified label", ["src/label.ts"]);
    f.master().finish();
    assert.equal(f.store.chat(f.chat.id)!.status, "done");
    assert.equal(f.master().sendCalls.length, 1);
  } finally { f.close(); }
});

test("explicit review rationale requires a non-author once, without a loop on follow-up fixes", async () => {
  const f = fixture();
  try {
    await f.chats.send(f.chat.id, "fix and review permissions", []);
    const route = (reviewReason: string) => f.engine.call(f.chat.id, "orch", "route_request", { mode: "delegated", split: "single", reason: "permission change", reviewReason });
    assert.equal((await route("  ")).isError, true);
    assert.equal((await route("permission boundary")).isError, false);
    const worker = f.store.createAgent(f.chat.id, "claude", "permission");
    const reviewer = f.store.createAgent(f.chat.id, "gpt", "review");
    const id = f.engine.instructions.get(f.chat.id).id;
    const change = () => {
      const c = f.store.createConsult(f.chat.id, "orch", worker.key, "implement", "permission", [], id);
      f.store.finishConsult(c.id, "done", "verified", ["src/access.ts"]);
    };
    change();
    f.master().finish();
    await waitFor(() => f.master().sendCalls.length === 2);
    assert.match(f.master().sendCalls.at(-1)!.text, /교차 리뷰/);
    const r = f.store.createConsult(f.chat.id, "orch", reviewer.key, "review", "permission", [], id);
    f.store.finishConsult(r.id, "done", "fix condition", []);
    change();
    f.master().finish();
    assert.equal(f.store.chat(f.chat.id)!.status, "done");
  } finally { f.close(); }
});

test("multi-step implementation records a checklist even when it changed no files", async () => {
  const f = fixture();
  try {
    await f.chats.send(f.chat.id, "finish implementation and validation", []);
    await f.engine.call(f.chat.id, "orch", "route_request", { mode: "delegated", split: "sequential", reason: "implementation" });
    const worker = f.store.createAgent(f.chat.id, "claude", "finish implementation");
    const c = f.store.createConsult(f.chat.id, "orch", worker.key, "implement", "finish", [], f.engine.instructions.get(f.chat.id).id);
    f.store.finishConsult(c.id, "done", "existing implementation verified; review next", []);
    const master = f.master();
    master.finish();
    await waitFor(() => master.sendCalls.length === 2);
    assert.match(master.sendCalls.at(-1)!.text, /checklist/);
    assert.notEqual(f.store.chat(f.chat.id)!.status, "done");
    await checklist(f, [step("validation", "completed")]);
    master.finish();
    assert.equal(f.store.chat(f.chat.id)!.status, "done");
  } finally { f.close(); }
});

test("a follow-up receives the unfinished prior work as context without importing an unrelated plan", async () => {
  const f = fixture();
  try {
    await f.chats.send(f.chat.id, "first task", []);
    await route(f);
    await checklist(f, [step("finished", "completed"), step("review", "pending")]);
    const master = f.master();
    master.finish();
    await waitFor(() => master.sendCalls.length === 2);
    master.finish();
    await f.chats.send(f.chat.id, "why did you stop?", []);
    assert.match(master.sendCalls.at(-1)!.text, /이전 작업 미완료[^]*단계 review/);
    assert.doesNotMatch(master.sendCalls.at(-1)!.text, /단계 finished/);
    assert.equal(currentPlanView(f.store.events(f.chat.id)), null, "the model must distinguish continuation from unrelated new work");
  } finally { f.close(); }
});

test("open steps cannot silently disappear from the same plan", async () => {
  const f = fixture();
  try {
    await f.chats.send(f.chat.id, "일반 지시", []);
    await checklist(f, [step("a", "pending"), step("b", "inProgress"), step("c", "completed")]);
    const dropped = await checklist(f, [step("a", "pending")]);
    assert.equal(dropped.isError, true);
    assert.match(dropped.content[0].text, /뺄 수 없습니다: b/);
    assert.equal(f.store.events(f.chat.id).filter((e) => e.event.type === "plan_update" && e.event.steps.length).length, 1, "the rejected update is not stored");
    const ok = await checklist(f, [step("a", "pending"), step("b", "cancelled", { cancelReason: "중복" })]);
    assert.notEqual(ok.isError, true, "a completed step may be left out; an open one must be completed or cancelled");
  } finally { f.close(); }
});

test("/plan-cancel: refused while planning or running; an idle proposal is cancelled; it then cannot run; no automatic turn", async () => {
  const f = fixture();
  try {
    f.store.updateChat(f.chat.id, { goal: { objective: "목표", status: "active", progress: "", turns: 0, updatedAt: Date.now() } satisfies ChatGoal });
    await f.engine.command(f.chat.id, "plan", "계획 대상");
    await f.engine.call(f.chat.id, "orch", "propose_plan", { summary: "s", tasks: tasksOf([step("a", "pending")]) });
    await assert.rejects(f.engine.command(f.chat.id, "plan-cancel", ""), /취소할 수 없습니다[^]*\/stop/);
    assert.equal(f.engine.planning.has(f.chat.id), true, "the planning restriction stays while the proposal turn runs");
    assert.equal(states(f.store, f.chat.id).length, 0);

    const master = f.master();
    master.finish();
    await delay(400); // past the goal auto-continuation delay
    assert.equal(master.sendCalls.length, 1, "a proposal waiting for approval does not continue the goal");

    await f.engine.command(f.chat.id, "plan-cancel", "");
    const cancelled = states(f.store, f.chat.id).at(-1)!;
    assert.equal(cancelled.state, "cancelled");
    assert.equal(cancelled.planId, states(f.store, f.chat.id).find((s) => s.state === "proposed")!.planId);
    assert.ok(cancelled.reason);
    await assert.rejects(f.engine.command(f.chat.id, "plan-run", ""), /제안 계획이 없습니다/);
    await assert.rejects(f.engine.command(f.chat.id, "plan-cancel", ""), /취소할 제안 계획이 없습니다/);
    await delay(400);
    assert.equal(master.sendCalls.length, 1, "nothing runs after the cancel");

    // A new instruction starts its own work; the cancelled plan is not brought back.
    await f.chats.send(f.chat.id, "새 지시", []);
    assert.equal(f.engine.planRunning.has(f.chat.id), false);
    assert.doesNotMatch(master.sendCalls.at(-1)!.text, /승인된 계획 단계/);
  } finally { f.close(); }
});

test("/plan-cancel during a run is refused without touching the run or the queued message", async () => {
  const f = fixture();
  try {
    await propose(f, [step("a", "pending")]);
    await f.engine.command(f.chat.id, "plan-run", "");
    await f.chats.send(f.chat.id, "대기 지시", [], "next");
    const inst = f.engine.instructions.get(f.chat.id);
    assert.equal(inst.queued.length, 1);
    await assert.rejects(f.engine.command(f.chat.id, "plan-cancel", ""), /\/stop/);
    assert.equal(inst.queued.length, 1, "the queued instruction stays");
    assert.equal(f.engine.planRunning.has(f.chat.id), true);
    assert.equal(states(f.store, f.chat.id).at(-1)!.state, "running");
  } finally { f.close(); }
});

test("a stopped run is 'stopped' and a failed run 'failed', never 'cancelled'", async () => {
  for (const [how, expected] of [["stop", "stopped"], ["error", "failed"]] as const) {
    const f = fixture();
    try {
      await propose(f, [step("a", "pending")]);
      await f.engine.command(f.chat.id, "plan-run", "");
      if (how === "stop") await f.engine.stop(f.chat.id);
      else f.master().finish(false);
      const last = states(f.store, f.chat.id).at(-1)!;
      assert.equal(last.state, expected, how);
      assert.ok(last.planId);
    } finally { f.close(); }
  }
});

test("a crash during a run keeps the plan: the restored run is still guarded and closes with its plan id", async () => {
  const f = fixture();
  try {
    await propose(f, [step("a", "pending")]);
    await f.engine.command(f.chat.id, "plan-run", "");
    await route(f);
    const planId = states(f.store, f.chat.id).at(-1)!.planId;
    const next = await f.reopen();
    try {
      await next.engine.resume(f.chat.id);
      assert.equal(next.engine.planRunning.get(f.chat.id), planId);
      await next.engine.call(f.chat.id, "orch", "route_request", { mode: "direct", reason: "복구" });
      await next.engine.call(f.chat.id, "orch", "checklist", { steps: [step("a", "completed")] });
      next.driverFor(f.chat.id, "orch").finish();
      const last = states(next.store, f.chat.id).at(-1)!;
      assert.deepEqual([last.state, last.planId], ["done", planId]);
    } finally { next.store.close(); }
  } finally { f.close(); }
});

test("pausing a run does not end its plan; resuming carries it on", async () => {
  const f = fixture();
  try {
    await propose(f, [step("a", "pending")]);
    await f.engine.command(f.chat.id, "plan-run", "");
    const planId = f.engine.planRunning.get(f.chat.id);
    await f.engine.pause(f.chat.id);
    assert.equal(f.store.chat(f.chat.id)!.status, "paused");
    assert.equal(states(f.store, f.chat.id).at(-1)!.state, "running", "the pause is not a stop of the plan");
    f.engine.planRunning.delete(f.chat.id); // as after a restart: only the saved pause state remains
    await f.engine.resume(f.chat.id);
    assert.equal(f.engine.planRunning.get(f.chat.id), planId);
  } finally { f.close(); }
});

// ---------- review 719
test("native plan updates follow the same rules: attributed, guarded, and steps that must stay are kept", async () => {
  const f = fixture();
  try {
    // An older unattributed record from before this instruction is never attached to it.
    f.store.addEvent(f.chat.id, "orch", "orch", { type: "plan_update", steps: [step("old", "pending")] });
    await f.chats.send(f.chat.id, "일반 지시", []);
    await route(f);
    const inst = f.engine.instructions.get(f.chat.id);
    const master = f.master();
    master.emitEvent({ type: "plan_update", steps: [step("n1", "pending"), step("n2", "cancelled", { cancelReason: "불필요" })] });
    const stored = () => f.store.events(f.chat.id).findLast((e) => e.event.type === "plan_update")!.event as Extract<AgentEvent, { type: "plan_update" }>;
    assert.deepEqual([stored().planId, stored().instructionId], [inst.id, inst.id], "stamped with the current plan as it arrives");
    // A native list that drops the open and the cancelled step keeps them (it cannot be refused).
    master.emitEvent({ type: "plan_update", steps: [step("n3", "completed")] });
    assert.deepEqual(stored().steps.map((s) => [s.id, s.status, s.cancelReason]), [["n1", "pending", undefined], ["n2", "cancelled", "불필요"], ["n3", "completed", undefined]]);
    master.finish();
    await waitFor(() => master.sendCalls.length === 2);
    assert.match(master.sendCalls.at(-1)!.text, /끝나지 않은 단계 1개: n1 단계 n1/);
    master.finish();
    assert.equal(f.store.chat(f.chat.id)!.status, "error", "a native pending step cannot end the instruction as done");
    assert.equal(states(f.store, f.chat.id).at(-1)!.state, "incomplete");
    const old = f.store.events(f.chat.id).find((e) => e.event.type === "plan_update")!.event as Extract<AgentEvent, { type: "plan_update" }>;
    assert.equal(old.planId, undefined, "the older record stays unattributed");
  } finally { f.close(); }
});

test("a proposal followed by another instruction can no longer be run or cancelled", async () => {
  const f = fixture();
  try {
    await propose(f, [step("old", "pending")]);
    await f.chats.send(f.chat.id, "새 독립 지시", []);
    await route(f);
    f.master().finish();
    const sends = f.master().sendCalls.length;
    await assert.rejects(f.engine.command(f.chat.id, "plan-run", ""), /다른 지시가 있었던 계획/);
    await assert.rejects(f.engine.command(f.chat.id, "plan-cancel", ""), /취소할 제안 계획이 없습니다/);
    assert.equal(f.master().sendCalls.length, sends);
    assert.equal(f.engine.planRunning.has(f.chat.id), false);
  } finally { f.close(); }
});

test("a cancelled step cannot be dropped or renamed away by a later update of the same plan", async () => {
  const f = fixture();
  try {
    await f.chats.send(f.chat.id, "일반 지시", []);
    await checklist(f, [step("a", "cancelled", { cancelReason: "사용자 취소" }), step("b", "pending")]);
    const dropped = await checklist(f, [step("b", "completed")]);
    assert.equal(dropped.isError, true);
    assert.match(dropped.content[0].text, /취소된 단계를 목록에서 뺄 수 없습니다: a/);
    const renamed = await checklist(f, [step("a2", "cancelled", { cancelReason: "다른 이름" }), step("b", "completed")]);
    assert.equal(renamed.isError, true);
    const kept = await checklist(f, [step("a", "cancelled", { cancelReason: "사용자 취소" }), step("b", "completed")]);
    assert.notEqual(kept.isError, true);
    const saved = f.store.events(f.chat.id).findLast((e) => e.event.type === "plan_update")!.event as Extract<AgentEvent, { type: "plan_update" }>;
    assert.equal(saved.steps[0].cancelReason, "사용자 취소");
  } finally { f.close(); }
});

test("an earlier goal continuation does not start after a new /plan or its cancellation; queued input is untouched", async () => {
  const f = fixture();
  try {
    f.store.updateChat(f.chat.id, { goal: { objective: "목표", status: "active", progress: "", turns: 0, updatedAt: Date.now() } satisfies ChatGoal });
    await f.chats.send(f.chat.id, "첫 지시", []);
    await route(f);
    f.master().finish(); // schedules the goal continuation (300 ms)
    await propose(f, [step("a", "pending")]);
    await f.engine.command(f.chat.id, "plan-cancel", "");
    const sends = f.master().sendCalls.length;
    await delay(400);
    assert.equal(f.master().sendCalls.length, sends, "the stale continuation does not run");
    assert.equal(f.store.chat(f.chat.id)!.goal!.turns, 0);

    // Without anything in between, the goal still continues as before.
    await f.chats.send(f.chat.id, "둘째 지시", []);
    await route(f);
    const before = f.master().sendCalls.length;
    f.master().finish();
    await waitFor(() => f.master().sendCalls.length === before + 1);
    assert.match(f.master().sendCalls.at(-1)!.text, /\[목표 계속\]/);
  } finally { f.close(); }
});

// ---------- review 727
const lastPlan = (store: Store, chatId: number) => store.events(chatId).findLast((e) => e.event.type === "plan_update")!.event as Extract<AgentEvent, { type: "plan_update" }>;

test("a recorded cancellation reason survives later updates that give none, and a cancelled step is not reopened", async () => {
  const f = fixture();
  try {
    await f.chats.send(f.chat.id, "지시", []);
    await checklist(f, [step("a", "cancelled", { cancelReason: "사용자가 범위에서 제외" }), step("b", "pending")]);
    await checklist(f, [step("a", "cancelled"), step("b", "completed")]);
    assert.equal(lastPlan(f.store, f.chat.id).steps[0].cancelReason, "사용자가 범위에서 제외");
    const reopened = await checklist(f, [step("a", "pending"), step("b", "completed")]);
    assert.equal(lastPlan(f.store, f.chat.id).steps[0].status, "cancelled");
    assert.equal(lastPlan(f.store, f.chat.id).steps[0].cancelReason, "사용자가 범위에서 제외");
    assert.match(reopened.content[0].text, /a: 취소된 단계는 다시 열지 않습니다/, "the model is told why");
    await checklist(f, [step("a", "cancelled", { cancelReason: "새 사유" }), step("b", "completed")]);
    assert.equal(lastPlan(f.store, f.chat.id).steps[0].cancelReason, "새 사유", "an explicit new reason replaces it");
    // A native list keeps it too, without a reason and with the step reported as done.
    f.master().emitEvent({ type: "plan_update", steps: [{ title: "단계 a", status: "completed" }, { title: "단계 b", status: "completed" }] });
    assert.deepEqual(lastPlan(f.store, f.chat.id).steps.map((s) => [s.id, s.status, s.cancelReason]), [["a", "cancelled", "새 사유"], ["b", "completed", undefined]]);
  } finally { f.close(); }
});

test("a title-only native update completes the same checklist step; ambiguous titles are not guessed", async () => {
  const f = fixture();
  try {
    await f.chats.send(f.chat.id, "지시", []);
    await route(f);
    await checklist(f, [step("a", "pending", { owner: "클로드 1호" }), step("b", "pending", { dependsOn: ["a"] })]);
    f.master().emitEvent({ type: "plan_update", steps: [{ title: "단계 a", status: "completed" }, { title: "단계 b", status: "completed" }] });
    assert.deepEqual(lastPlan(f.store, f.chat.id).steps.map((s) => [s.id, s.status, s.owner, s.dependsOn]), [["a", "completed", "클로드 1호", undefined], ["b", "completed", undefined, ["a"]]], "matched to the recorded ids and links, no duplicate");
    const sends = f.master().sendCalls.length;
    f.master().finish();
    assert.equal(f.store.chat(f.chat.id)!.status, "done");
    assert.equal(f.master().sendCalls.length, sends, "no repair turn");
  } finally { f.close(); }

  const g = fixture();
  try {
    await g.chats.send(g.chat.id, "지시", []);
    await route(g);
    await checklist(g, [{ id: "x1", title: "테스트", status: "pending" }, { id: "x2", title: "테스트", status: "pending" }]);
    g.master().emitEvent({ type: "plan_update", steps: [{ title: "테스트", status: "completed" }] });
    const steps = lastPlan(g.store, g.chat.id).steps;
    assert.deepEqual(steps.map((s) => [s.id, s.status]), [["x1", "pending"], ["x2", "pending"], [undefined, "completed"]], "two recorded steps share the title: both stay open");
    g.master().finish();
    await waitFor(() => g.master().sendCalls.length === 2);
    assert.match(g.master().sendCalls.at(-1)!.text, /끝나지 않은 단계 2개: x1 테스트, x2 테스트/, "the model sees which steps are still open, by id");
  } finally { g.close(); }
});

// ---------- review 731
test("a native update cannot reopen a cancelled step through a prerequisite it dropped; an unusable list keeps the recorded one", async () => {
  const f = fixture();
  try {
    await f.chats.send(f.chat.id, "지시", []);
    await checklist(f, [step("p", "completed"), step("a", "cancelled", { cancelReason: "사용자 제외", dependsOn: ["p"] })]);
    // The native list names only the cancelled step (by title) and leaves out its completed prerequisite.
    f.master().emitEvent({ type: "plan_update", steps: [{ title: "단계 a", status: "completed" }] });
    assert.deepEqual(lastPlan(f.store, f.chat.id).steps.map((s) => [s.id, s.status, s.cancelReason, s.dependsOn]), [["p", "completed", undefined, undefined], ["a", "cancelled", "사용자 제외", ["p"]]]);
    assert.equal(notices(f.store, f.chat.id).filter((n) => /이전 체크리스트를 유지합니다/.test(n)).length, 0, "accepted by carrying the prerequisite back, not by the fallback");

    // A list that still breaks the rules (a duplicate id) is not stored over the recorded one.
    f.master().emitEvent({ type: "plan_update", steps: [{ id: "x", title: "X", status: "completed" }, { id: "x", title: "Y", status: "completed" }] });
    assert.deepEqual(lastPlan(f.store, f.chat.id).steps.map((s) => [s.id, s.status, s.cancelReason]), [["p", "completed", undefined], ["a", "cancelled", "사용자 제외"]]);
    assert.ok(notices(f.store, f.chat.id).some((n) => /이전 체크리스트를 유지합니다: 단계 id가 중복됩니다: x/.test(n)));
  } finally { f.close(); }
});

test("the project conversation is unique, isolated from drafts and directly answers without dispatching", async () => {
  const f = fixture();
  try {
    const root = f.store.projectConversation(f.project.id);
    const draft = f.store.createDraftChat(f.project.id);
    assert.ok(root.projectCoordinator && !root.draft);
    assert.notEqual(draft.id, root.id);
    assert.equal(f.store.projectConversation(f.project.id).id, root.id);
    assert.deepEqual(f.store.projectThreads(f.project.id).map(c => c.id), [f.chat.id]);
    await f.chats.send(root.id, "진행 상황 알려줘", []);
    const driver = f.driverFor(root.id, "orch");
    assert.equal(driver.sendCalls[0].noWrites, true);
    assert.ok(driver.sendCalls[0].text.includes(f.chat.title));
    assert.ok(!driver.sendCalls[0].text.includes("route_request"));
    assert.equal(f.store.chat(root.id)?.title, "프로젝트 대화");
    assert.deepEqual(f.engine.bridgeTools(root.id, "orch").map((t: any) => t.name), ["project_threads", "dispatch_threads", "ask_user"]);
    assert.equal((await f.engine.call(root.id, "orch", "spawn", { kind: "claude", job: "x" })).isError, true);
    driver.finish();
    assert.equal(f.store.chat(root.id)?.status, "done");
    assert.equal((await f.engine.call(root.id, "orch", "dispatch_threads", { tasks: [{ title: "late", message: "late" }] })).isError, true);
    assert.equal(f.store.projectThreads(f.project.id).length, 1);
    const next = await f.reopen();
    try { assert.equal(next.store.projectConversation(f.project.id).id, root.id); }
    finally { next.store.close(); }
  } finally { f.close(); }
});

test("project confirmation dispatches once after a discussion and leaves direct commands blocked", async () => {
  const f = fixture();
  try {
    const root = f.store.projectConversation(f.project.id);
    await f.chats.send(root.id, "구현 방법을 정리해줘", []);
    const driver = f.driverFor(root.id, "orch");
    driver.finish(true, false, "확정 계획은 채팅 패널 구현입니다.");
    await f.chats.send(root.id, "진행해", []);
    assert.equal(driver.sendCalls.at(-1)?.noWrites, true);
    assert.match(driver.sendCalls.at(-1)!.text, /dispatch_threads/);
    const blocked = await f.chats.approvals.request(root.id, f.root, {
      role: "orch", node: "orch", key: "PowerShell", title: "PowerShell", command: "echo test", detail: "test",
    });
    assert.equal(blocked.verdict, "deny");
    const tasks = [{ title: "채팅 패널", message: "확정된 채팅 패널 구현" }];
    for (let n = 0; n < 2; n++) {
      const result = await f.engine.call(root.id, "orch", "dispatch_threads", { tasks });
      assert.equal(result.isError, false, result.content[0].text);
    }
    const child = f.store.projectThreads(f.project.id).find(t => t.title === tasks[0].title)!;
    assert.ok(child && !child.projectCoordinator && !child.planMode);
    assert.equal(f.driverFor(child.id, "orch").sendCalls.length, 1);
    assert.match(f.driverFor(child.id, "orch").sendCalls[0].text, /확정된 채팅 패널 구현/);
    assert.equal(f.store.projectThreads(f.project.id).length, 2);
  } finally { f.close(); }
});

test("project routing continues one thread and starts a separate one once, with targeted attachments", async () => {
  const f = fixture();
  try {
    const root = f.store.projectConversation(f.project.id);
    const file = f.store.addAttachment(root.id, "test.png", join(f.root,"test.png"), "image/png", 30);
    await f.chats.send(f.chat.id, "previous task", []);
    await route(f);
    f.master().finish();
    await f.chats.send(root.id, "continue and draw", [file.id]);
    const tasks = [{ chatId: f.chat.id, message: "continue" }, { title: "image", message: "draw", attachmentIds: [file.id] }];
    const call = (name: string, args: object) => f.engine.call(root.id, "orch", name, args);
    const batch = await call("dispatch_threads", { tasks });
    assert.equal(batch.isError, false, batch.content[0].text);
    const threads = f.store.projectThreads(f.project.id);
    const image = threads.find(c => c.title === "image")!;
    assert.ok(image && !image.projectCoordinator);
    assert.equal(threads.length, 2);
    assert.equal(f.master().sendCalls.length, 2);
    assert.match(f.master().sendCalls[1].text, /continue/);
    assert.equal(f.master().sendCalls[1].attachments.length, 0);
    const assigned = f.driverFor(image.id, "orch").sendCalls[0].attachments[0];
    assert.notEqual(assigned.id, file.id);
    assert.equal(assigned.path, file.path);
    assert.ok(f.store.chatAttachment(root.id, file.id));
    assert.ok(f.store.chatAttachment(image.id, assigned.id));
    await call("dispatch_threads", { tasks });
    assert.equal(f.store.projectThreads(f.project.id).length, 2);
    assert.equal(f.master().sendCalls.length, 2);
    await f.engine.call(image.id, "orch", "route_request", { mode: "direct", reason: "fixture" });
    f.driverFor(image.id, "orch").finish(true, false, "image result");
    const updates = () => f.store.events(root.id).filter(e => e.event.type === "notice" && e.event.threadId === image.id && e.event.threadUpdate?.state === "result");
    assert.equal(updates().length, 1);
    assert.equal((updates()[0].event as { text: string }).text, "image result");
    const details = await call("project_threads", { chatId: image.id });
    assert.match(details.content[0].text, /image result/);
    await f.chats.send(image.id, "direct follow-up", []);
    await f.engine.call(image.id, "orch", "route_request", { mode: "direct", reason: "fixture" });
    f.driverFor(image.id, "orch").finish();
    assert.equal(updates().length, 1);
    f.driverFor(root.id, "orch").finish();
    assert.equal(f.store.chat(root.id)?.status, "done");
    assert.ok(f.master().running);
  } finally { f.close(); }
});

test("the project timeline links the actual worker assignment and final answer once across restart", async () => {
  const f = fixture();
  try {
    const root = f.store.projectConversation(f.project.id);
    await f.chats.send(root.id, "수정해 주세요", []);
    const batch = await f.engine.call(root.id, "orch", "dispatch_threads", { tasks: [{ title: "수정", message: "표를 고쳐 주세요" }] });
    assert.equal(batch.isError, false);
    f.driverFor(root.id, "orch").finish();
    const child = f.store.projectThreads(f.project.id).find(c => c.title === "수정")!;
    const worker = f.store.createAgent(child.id, "claude", "표");
    const call = (name: string, args: object) => f.engine.call(child.id, "orch", name, args);
    await call("route_request", { mode: "delegated", reason: "구현", brief: "표의 잘림을 수정하겠습니다." });
    const job = call("ask", { to: worker.nickname, kind: "implement", message: "표의 너비를 조정하세요", scope: ["src/**"], reason: "표 담당" });
    await waitFor(() => f.driverFor(child.id, worker.key).running);
    const updates = (store: Store) => store.events(root.id).flatMap(({ event }) => event.type === "notice" && event.threadId === child.id && event.threadUpdate ? [[event.threadUpdate.state, event.threadUpdate.worker, event.text]] : []);
    assert.deepEqual(updates(f.store), [["assigned", undefined, "표를 고쳐 주세요"], ["delegated", worker.nickname, "표의 너비를 조정하세요"]]);
    f.driverFor(child.id, worker.key).finish(true, false, "내부 로그");
    await job;
    f.driverFor(child.id, "orch").finish(true, false, "표를 수정했습니다. **검사 통과**");
    assert.deepEqual(updates(f.store).at(-1), ["result", undefined, "표를 수정했습니다. **검사 통과**"]);
    assert.equal(f.store.coordinatorForTurn(child), undefined);
    assert.equal(f.store.chat(root.id)?.unread, true);
    const next = await f.reopen();
    try {
      assert.equal(updates(next.store).length, 3);
      await next.chats.send(root.id, "무슨 결과야?", []);
      assert.match(next.driverFor(root.id, "orch").sendCalls[0].text, /검사 통과/);
    } finally { next.store.close(); }
  } finally { f.close(); }
});

test("a child startup error is routed to the parent without copying a previous answer", async () => {
  const f = fixture();
  try {
    const root = f.store.projectConversation(f.project.id);
    await f.chats.send(root.id, "해줘", []);
    f.chats.driver = async () => { throw new Error("시작 실패"); };
    await f.engine.call(root.id, "orch", "dispatch_threads", { tasks: [{ chatId: f.chat.id, message: "실행" }] });
    await waitFor(() => f.store.chat(f.chat.id)?.status === "error");
    const update = f.store.events(root.id).find(e => e.event.type === "notice" && e.event.threadUpdate?.state === "error");
    assert.equal(update?.event.type === "notice" && update.event.text, "시작 실패");
  } finally { f.close(); }
});

test("invalid project batches cannot cross chat boundaries or partially start jobs", async () => {
  const f = fixture();
  try {
    const root = f.store.projectConversation(f.project.id);
    const other = f.store.createProject("other", f.root, DEFAULT_SETTINGS);
    const foreign = f.store.createChat(other.id, "private title");
    const draft = f.store.createDraftChat(f.project.id);
    const hidden = f.store.createChat(f.project.id, "hidden");
    f.store.updateChat(hidden.id, { archived: true });
    f.store.updateChat(f.chat.id, { status: "paused" });
    await f.chats.send(root.id, "test", []);
    const tasks = [{ title: "new", message: "valid" }];
    const call = (id: number, role: string, args: object) => f.engine.call(id, role, "dispatch_threads", args);
    for (const chatId of [root.id, draft.id, foreign.id, f.chat.id, hidden.id]) {
      assert.ok((await call(root.id, "orch", { tasks: [...tasks, { chatId, message: "go" }] })).isError);
    }
    assert.ok((await call(root.id, "w1", { tasks })).isError);
    assert.ok((await call(f.chat.id, "orch", { tasks })).isError);
    assert.ok((await call(root.id, "orch", { tasks: [{ title: "file", message: "file", attachmentIds: [888] }] })).isError);
    assert.ok((await f.engine.call(root.id,"orch","project_threads",{chatId: foreign.id})).isError);
    assert.equal(f.store.projectThreads(f.project.id).length, 1);
    assert.equal(f.store.events(foreign.id).length, 0);
  } finally { f.close(); }
});

test("an active child receives a queued follow-up without a second running turn", async () => {
  const f = fixture();
  try {
    const root = f.store.projectConversation(f.project.id);
    await f.chats.send(f.chat.id, "existing task", []);
    await route(f);
    await f.chats.send(root.id, "add constraint", []);
    const r = await f.engine.call(root.id, "orch", "dispatch_threads", { tasks: [{ chatId: f.chat.id, message: "another constraint" }] });
    assert.equal(r.isError, false);
    assert.equal(f.master().sendCalls.length, 1);
    assert.match(f.engine.instructions.get(f.chat.id).queued[0].text, /another constraint/);
    await f.engine.emergencyStop(root.id);
    assert.ok(f.master().running);
    assert.equal(f.store.chat(f.chat.id)?.status, "working");
  } finally { f.close(); }
});

test("follow-up work runs on an idle worker immediately and queues on the busy worker without duplicate starts", async () => {
  const f = fixture();
  const id = f.chat.id;
  try {
    const a = f.store.createAgent(id, "claude", "source");
    const b = f.store.createAgent(id, "claude", "docs");
    const one = f.driverFor(id, a.key), two = f.driverFor(id, b.key);
    await f.chats.send(id, "original task", []);
    await f.engine.call(id, "orch", "route_request", { mode: "delegated", split: "single", reason: "fixture" });
    const ask = (to: string, message: string, path: string) =>
      f.engine.call(id, "orch", "ask", { to, kind: "implement", message, scope: [path], reason: "fixture" });
    const initial = ask(a.nickname, "original task", "src/**");
    await waitFor(() => one.running);
    await f.chats.send(id, "new work please", [], "now");
    assert.match(JSON.stringify(await initial), /new work please/);
    const follow = ask(a.nickname, "source follow-up", "src/**");
    const independent = ask(b.nickname, "write docs", "docs/**");
    await waitFor(() => two.running);
    assert.equal(one.sendCalls.length, 1);
    assert.ok(f.store.events(id).some(e => e.event.type === "notice" && e.event.text.includes("대기열에 추가")));
    two.finish();
    assert.ok(!(await independent).isError);
    one.finish();
    await waitFor(() => one.sendCalls.length === 2);
    assert.match(one.sendCalls[1].text, /source follow-up/);
    one.finish();
    assert.ok(!(await follow).isError);
    assert.deepEqual(f.store.listConsults(id).map(c => c.status), ["done", "done", "done"]);
  } finally { f.close(); }
});
