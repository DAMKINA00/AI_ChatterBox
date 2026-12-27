import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Store } from "./db";
import { ChatManager } from "./chats";
import { Orchestrator } from "./orchestrator";
import { DEFAULT_SETTINGS } from "../shared/types";
const textOf = (r: any) => r.content.map((c: any) => c.text).join("\n");

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "cbx-steering-"));
  const store = new Store(join(root, "test.db"));
  const project = store.createProject("test", root, DEFAULT_SETTINGS);
  const chat = store.createChat(project.id, "test");
  const chats = new ChatManager(store, { agents() {}, chat() {}, consult() {}, usage() {}, event() {} }, root, "unused");
  const engine = new Orchestrator(chats) as any;
  const inst = { id: 1, mode: "delegated", text: "original", asks: 0, reviews: 0, requests: new Map(), queued: [] as any[], pinned: [] as string[] };
  engine.instructions.set(chat.id, inst);
  store.updateChat(chat.id, { status: "working" });
  return { store, chat, chats, engine, inst, async close() { await engine.judge.dispose(); await chats.dispose(); store.close(); rmSync(root, { recursive: true, force: true }); } };
}

test("follow-ups are delivered once per run and replayable after pause without losing the originals", async () => {
  const f = fixture();
  try {
    f.inst.queued.push({ text: "keep this constraint", attachments: [] });
    const first = await f.engine.call(f.chat.id, "orch", "agents", {});
    assert.match(textOf(first), /keep this constraint/);
    const second = await f.engine.call(f.chat.id, "orch", "agents", {});
    assert.doesNotMatch(textOf(second), /keep this constraint/);
    assert.deepEqual(f.inst.pinned, ["keep this constraint"]);
    f.inst.queued.push({ text: "new constraint", attachments: [] });
    const third = await f.engine.call(f.chat.id, "orch", "agents", {});
    assert.match(textOf(third), /new constraint/);
    assert.doesNotMatch(textOf(third), /keep this constraint/);
    const restored = f.engine.restoreInstruction({ instruction: { ...f.inst, requests: [] } });
    f.engine.instructions.set(f.chat.id, restored);
    assert.match(f.engine.takeQueued(f.chat.id), /keep this constraint[\s\S]*new constraint/);
    assert.equal(f.engine.takeQueued(f.chat.id), "");
  } finally { await f.close(); }
});

test("UI submissions are acknowledged when saved, while slow follow-ups stay in send order", async () => {
  const f = fixture();
  try {
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const seen: string[] = [];
    f.chats.busySend = async (_chat, input) => {
      seen.push(input.text);
      if (input.text === "first") await blocked;
    };
    const first = f.chats.submit(f.chat.id, "first", [], "now", "test-first");
    const second = f.chats.submit(f.chat.id, "second", [], "now", "test-second");
    const ids = await Promise.all([first, second]);
    assert.deepEqual(seen, ["first"]);
    const events = f.store.events(f.chat.id).filter(e => e.event.type === "user");
    assert.deepEqual(events.map(e => e.id), ids);
    assert.deepEqual(events.map(e => e.event.type === "user" && e.event.clientMessageId), ["test-first", "test-second"]);
    release();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(seen, ["first", "second"]);
  } finally { await f.close(); }
});

test("a finished incomplete master turn stops showing work, while a live user question stays actionable", async () => {
  const f = fixture();
  try {
    const id = f.chat.id;
    f.store.addEvent(id, "orch", "orch", { type: "turn_end", ok: false, error: "미완료: 범위 승인 필요" });
    await f.engine.sweepWorkerRecovery(Date.now() + 61_000);
    assert.equal(f.store.chat(id)?.status, "error");
    f.store.updateChat(id, { status: "working" });
    const answer = f.engine.askUser(id, "범위를 확대할까요?", ["허용", "거부"]);
    await f.engine.sweepWorkerRecovery(Date.now() + 61_000);
    assert.equal(f.store.chat(id)?.status, "approval");
    f.engine.checkCompletion(id, { type: "turn_end", ok: false });
    assert.match(await answer, /종료/);
    assert.ok(f.store.events(id).some(e => e.event.type === "ask_user_answer" && e.event.answer.includes("응답 대기 종료")));
  } finally { await f.close(); }
});

test("routing and bridge tools work without a project analysis service", async () => {
  const f = fixture();
  try {
    assert.equal("graphify" in f.chats, false);
    f.chats.teamCapabilities = async () => ({ gpt: { installed: true } }) as any;
    await f.chats.bridge.start();
    const worker = f.store.createAgent(f.chat.id, "gpt", "implementation");
    for (const role of ["orch", worker.key]) {
      f.engine.bridgeFor(f.chat.id, role);
      const reg = (f.chats.bridge as any).regs.get(`br-${f.chat.id}-${role}`);
      assert.ok(reg.tools.some((tool: any) => tool.name === "ask"));
      assert.equal(reg.tools.some((tool: any) => tool.name === "project_graph"), false);
      assert.equal((await reg.call("project_graph", { action: "build" })).isError, true);
      const instructions = f.chats.instructionsFor!(f.chat, f.store.project(f.chat.projectId)!, role, "codex")!;
      assert.doesNotMatch(instructions, /Graphify|project_graph|codeWork/);
    }
    const result = await f.engine.call(f.chat.id, "orch", "route_request", { mode: "delegated", reason: "inspect source and assign work" });
    assert.equal(result.isError, false);
    const body = JSON.parse(result.content[0].text);
    assert.equal(body.capabilities.gpt.installed, true);
    assert.equal(body.graphContext, undefined);
    assert.equal(f.chats.approvalGuard!(f.chat.id, { role: "orch", node: "orch", title: "Write", detail: "a.ts", key: "Write", writes: true }), null);
    let calls = 0;
    f.engine.consult = async () => { calls++; return { content: [{ type: "text", text: "done" }], isError: false }; };
    assert.equal((await f.engine.call(f.chat.id, "orch", "ask", { to: worker.nickname, kind: "implement", message: "fix a.ts", scope: ["a.ts"], reason: "source work", effort: "medium" })).isError, false);
    assert.equal(calls, 1);
  } finally { await f.close(); }
});

test("routing cannot return actionable capabilities after stop or instruction replacement", async () => {
  for (const cancel of ["stop", "replace"]) {
    const f = fixture();
    try {
      let release!: (value: any) => void;
      f.chats.teamCapabilities = async () => new Promise(resolve => { release = resolve; });
      const pending = f.engine.call(f.chat.id, "orch", "route_request", { mode: "delegated", reason: "check team" });
      if (cancel === "stop") f.engine.stopped.add(f.chat.id);
      else f.engine.instructions.set(f.chat.id, { ...f.inst, id: 2 });
      release({});
      assert.equal((await pending).isError, true);
    } finally { await f.close(); }
  }
});

test("default input immediately steers the same master, preserves workers, and records delivery and time", async () => {
  const f = fixture();
  try {
    const worker = f.store.createAgent(f.chat.id, "claude", "analysis");
    let sent = "";
    f.chats.liveDriver = () => ({ agent: "claude", running: true, steer: async (input) => { sent = input.text; return true; }, send: async () => { throw new Error("must not start a second master"); }, stop: async () => {}, dispose: async () => {} });
    const before = Date.now();
    await f.chats.send(f.chat.id, "new constraint", []);
    assert.match(sent, /new constraint/);
    assert.equal(f.engine.takeQueued(f.chat.id), "", "native steering must not be replayed by another tool");
    assert.equal(f.inst.queued.length, 0);
    assert.match(f.inst.text, /new constraint/);
    assert.deepEqual(f.store.listAgents(f.chat.id).map((a) => a.key), [worker.key]);
    const event = f.store.events(f.chat.id).find((e) => e.event.type === "user")!;
    assert.ok(event.at >= before);
    assert.equal(event.event.type === "user" && event.event.delivery, "now");
  } finally { await f.close(); }
});

test("explicit next-step input queues without steering the running master", async () => {
  const f = fixture();
  try {
    f.chats.liveDriver = () => { throw new Error("next-step input must not steer"); };
    await f.chats.send(f.chat.id, "next constraint", [], "next");
    assert.equal(f.inst.queued.length, 1);
    assert.equal(f.inst.queued[0].text, "next constraint");
    assert.equal((f.inst as any).pendingImmediate, undefined);
    const event = f.store.events(f.chat.id).find((e) => e.event.type === "user")!;
    assert.equal(event.event.type === "user" && event.event.delivery, "next");
  } finally { await f.close(); }
});

test("unsupported native steering preserves next-step input; stop during receipt never starts another turn", async () => {
  const f = fixture();
  try {
    const driver: any = { agent: "claude", running: true, steer: async () => false, send: async () => { throw new Error("unexpected turn"); } };
    f.chats.liveDriver = () => driver;
    await f.chats.send(f.chat.id, "fallback", [], "now");
    assert.equal(f.inst.queued[0].text, "fallback");
    driver.steer = async () => { f.engine.stopped.add(f.chat.id); driver.running = false; return false; };
    await f.chats.send(f.chat.id, "stopped", [], "now");
    assert.equal(f.inst.queued.length, 1);
    assert.match(f.store.events(f.chat.id).at(-1)!.event.type === "notice" ? (f.store.events(f.chat.id).at(-1)!.event as any).text : "", /중지/);
  } finally { await f.close(); }
});

test("master awaits existing worker results after detached ask, then synthesizes without reassigning", async () => {
  const f = fixture();
  try {
    const worker = f.store.createAgent(f.chat.id, "claude", "analysis");
    const consult = f.store.createConsult(f.chat.id, "orch", worker.key, "opinion", "calculate", [], f.inst.id);
    let finish!: () => void;
    f.engine.workerQueue.set(`${f.chat.id}:${worker.key}`, new Promise<void>((r) => { finish = r; }));
    const inputs: any[] = [];
    f.chats.driver = async () => ({ agent: "claude", running: false, send: async (input) => { inputs.push(input); }, stop: async () => {}, dispose: async () => {} });
    assert.equal(f.engine.checkCompletion(f.chat.id, { type: "turn_end", ok: true }), null);
    assert.equal((f.inst as any).repaired, undefined);
    f.store.finishConsult(consult.id, "done", "sum=42", []);
    finish();
    await new Promise((r) => setImmediate(r));
    assert.equal(inputs.length, 1);
    assert.match(inputs[0].text, /협의 id=/);
    assert.doesNotMatch(inputs[0].text, /sum=42/);
    assert.equal(f.store.listConsults(f.chat.id).length, 1);
    assert.match((await f.engine.call(f.chat.id, "orch", "read_consult", { consultId: consult.id })).content[0].text, /sum=42/);
  } finally { await f.close(); }
});

test("manual stop cancels a pending result-synthesis continuation", async () => {
  const f = fixture();
  try {
    const worker = f.store.createAgent(f.chat.id, "claude", "analysis");
    const consult = f.store.createConsult(f.chat.id, "orch", worker.key, "opinion", "calculate", [], f.inst.id);
    let finish!: () => void;
    f.engine.workerQueue.set(`${f.chat.id}:${worker.key}`, new Promise<void>((r) => { finish = r; }));
    f.chats.driver = async () => { throw new Error("stopped instruction must not restart"); };
    f.engine.checkCompletion(f.chat.id, { type: "turn_end", ok: true });
    await f.engine.stop(f.chat.id);
    f.store.finishConsult(consult.id, "stopped", "stopped", []);
    finish();
    await new Promise((r) => setImmediate(r));
    assert.equal(f.store.events(f.chat.id).length, 0);
    assert.equal((f.inst as any).waitingForResults, false);
  } finally { await f.close(); }
});

test("immediate direct question does not downgrade delegated work or its independent investigation", async () => {
  const f = fixture();
  try {
    (f.inst as any).dualInvestigation = true;
    const args = { mode: "direct", reason: "이미 알고 있는 설정의 적용 범위 질문" };
    assert.equal((await f.engine.call(f.chat.id, "orch", "route_request", args)).isError, true);
    f.chats.liveDriver = () => ({ running: true, steer: async () => true } as any);
    await f.chats.send(f.chat.id, "750k는 클로드에만 적용하지?", [], "now");
    assert.equal((await f.engine.call(f.chat.id, "orch", "route_request", args)).isError, false);
    assert.equal(f.inst.mode, "delegated");
    assert.equal((f.inst as any).dualInvestigation, true);
    const progress = await f.engine.call(f.chat.id, "orch", "checklist", { steps: [{ title: "기존 작업 계속", status: "inProgress" }] });
    assert.equal(progress.isError, false, "progress updates do not block a pending user question");
    f.engine.observe(f.chat.id, "orch", { type: "text", text: "네, 현재 확인한 설정은 클로드 전용입니다." });
    assert.equal((await f.engine.call(f.chat.id, "orch", "checklist", { steps: [{ title: "기존 작업 계속", status: "inProgress" }] })).isError, false);
    assert.equal((await f.engine.call(f.chat.id, "orch", "route_request", args)).isError, true);
  } finally { await f.close(); }
});

test("follow-up work can start before a text reply, and a public master reply clears the pending flag", async () => {
  const f = fixture();
  try {
    f.chats.liveDriver = () => ({ running: true, steer: async () => true } as any);
    await f.chats.send(f.chat.id, "설명서도 작성해줘", [], "now");
    let started = 0;
    f.engine.askTool = async () => { started++; return { content: [{ type: "text", text: "ok" }] }; };
    await f.engine.call(f.chat.id, "orch", "ask", { to: "one" });
    assert.equal(started, 1);
    assert.equal((f.inst as any).pendingImmediate, true);
    await f.engine.call(f.chat.id, "orch", "send_message", { to: "all", message: "설명서도 작업에 포함했습니다." });
    assert.equal((f.inst as any).pendingImmediate, false);
    await f.engine.call(f.chat.id, "orch", "ask_parallel", { tasks: [{ to: "two" }, { to: "three" }] });
    assert.equal(started, 3);
  } finally { await f.close(); }
});

test("immediate input releases parallel master waits without completing or cancelling worker tasks", async () => {
  const f = fixture();
  const completions: (() => void)[] = [];
  let finished = 0;
  try {
    f.engine.askTool = () => new Promise((resolve) => completions.push(() => {
      finished++;
      resolve({ content: [{ type: "text", text: "worker result" }], isError: false });
    }));
    f.chats.liveDriver = () => ({ running: true, steer: async () => true } as any);
    const result = f.engine.call(f.chat.id, "orch", "ask_parallel", { tasks: [{ to: "one" }, { to: "two" }] });
    await f.chats.send(f.chat.id, "기존 작업을 유지하고 이 질문에 답해줘", [], "now");
    const reply = await result;
    assert.match(reply.content[0].text, /대기만 해제/);
    assert.match(textOf(reply), /이 질문에 답해줘/);
    assert.equal(finished, 0);
    assert.equal(f.engine.masterConsultWaiters.size, 0);
    completions.forEach((complete) => complete());
    await new Promise((r) => setImmediate(r));
    assert.equal(finished, 2);
  } finally { completions.forEach((complete) => complete()); await f.close(); }
});

test("a waiting master receives text once even when the CLI steering channel is stalled", async () => {
  const f = fixture();
  let finish!: () => void;
  let native = 0;
  try {
    f.engine.askTool = () => new Promise(resolve => { finish = () => resolve({ content: [] }); });
    f.chats.liveDriver = () => ({ running: true, steer: async () => { native++; return false; } } as any);
    const result = f.engine.call(f.chat.id, "orch", "ask", {});
    await f.chats.send(f.chat.id, "priority text", [], "now");
    assert.equal(native, 0);
    assert.equal(textOf(await result).split("priority text").length, 2);
    assert.equal(f.engine.takeQueued(f.chat.id), "");
  } finally { finish?.(); await f.close(); }
});

test("older CLI can receive immediate input through its pending app consult result", async () => {
  const f = fixture();
  let complete!: () => void;
  try {
    f.engine.askTool = () => new Promise((resolve) => { complete = () => resolve({ content: [] }); });
    f.chats.liveDriver = () => ({ running: true, steer: async () => false } as any);
    const result = f.engine.call(f.chat.id, "orch", "ask", {});
    await f.chats.send(f.chat.id, "제목을 바꿔줘", [], "now");
    assert.match(textOf(await result), /제목을 바꿔줘/);
    assert.equal(f.inst.queued.length, 0);
    assert.equal((f.inst as any).pendingImmediate, true);
  } finally { complete(); await f.close(); }
});

test("stop during accepted steering never releases a new reply task", async () => {
  const f = fixture();
  try {
    f.chats.liveDriver = () => ({ running: true, steer: async () => { f.engine.stopped.add(f.chat.id); return true; } } as any);
    await f.chats.send(f.chat.id, "race", [], "now");
    assert.equal((f.inst as any).pendingImmediate, undefined);
    assert.equal(f.inst.pinned.length, 0);
  } finally { await f.close(); }
});

test("worker activity and queued user messages refresh persisted chat time; deltas are throttled", async () => {
  let now = 100_000;
  const clock = mock.method(Date, "now", () => now);
  const f = fixture();
  try {
    now = 120_000;
    f.chats.emit(f.chat.id, "w1", "w1", { type: "text_delta", text: "working" });
    assert.equal(f.store.chat(f.chat.id)!.lastActiveAt, now);
    now = 120_001;
    f.chats.emit(f.chat.id, "w1", "w1", { type: "text_delta", text: "more" });
    assert.equal(f.store.chat(f.chat.id)!.lastActiveAt, 120_000);
    now = 121_000;
    f.chats.emit(f.chat.id, "w1", "w1", { type: "text", text: "worker progress" });
    assert.equal(f.store.chat(f.chat.id)!.lastActiveAt, now);
    now = 130_000;
    f.chats.emit(f.chat.id, "w1", "w1", { type: "expression", expression: "thinking" });
    assert.equal(f.store.chat(f.chat.id)!.lastActiveAt, 121_000);
    now = 140_000;
    await f.chats.send(f.chat.id, "next step", [], "next");
    assert.equal(f.store.chat(f.chat.id)!.lastActiveAt, now);
  } finally { await f.close(); clock.mock.restore(); }
});
