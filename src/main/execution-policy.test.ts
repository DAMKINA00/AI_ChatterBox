import { test } from "node:test";
import assert from "node:assert/strict";
import { isReadCommand, isMutatingTool, unwrapPowerShell } from "./execution-policy";
import { Orchestrator } from "./orchestrator";
import { ChatManager } from "./chats";
import { CodexDriver, innerCommand } from "./drivers/codex";
import { ApprovalService } from "./approvals";

test("project reads with Codex PowerShell wrappers and read-only pipelines are not mutations", () => {
  for (const command of [
    '"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command "Get-Content -LiteralPath \'D:\\project\\AGENTS.md\' -Encoding UTF8"',
    "powershell.exe -NoLogo -NoProfile -NonInteractive -Command 'Get-Content README.md'",
    "pwsh -Command 'Get-Content ''folder with spaces/file.md'''",
    "Get-Content src/file.ts | Select-Object -Skip 245 -First 55",
    "Get-ChildItem -Path . -Filter AGENTS.md -Recurse -File -ErrorAction SilentlyContinue | Select-Object -ExpandProperty FullName",
    "Get-ChildItem skills -Directory | Where-Object Name -match ponytail | Select-Object -ExpandProperty FullName",
    "Get-FileHash build/app.exe",
  ]) {
    assert.equal(isReadCommand(command), true, command);
    assert.equal(isMutatingTool("명령", command), false, command);
  }
  assert.equal(innerCommand('"powershell.exe" -Command "Get-Content README.md"'), "Get-Content README.md");
  for (const command of [
    '"powershell.exe" -Command "Get-Content a; Set-Content b changed"',
    '"powershell.exe" -Command "Get-Content a"; Remove-Item b',
    "Remove-Item b; echo -Command 'Get-Content a'",
    "Get-Content a | Set-Content b", "Get-Content a || Remove-Item b",
    "Get-ChildItem | ForEach-Object -MemberName Delete", "Get-ChildItem | Where-Object -FilterScript 'Remove-Item b'",
    "Get-Content a | Select-Object -Property { Remove-Item b }", "Get-Content a > b",
    "Get-Content $env:FILE", 'Get-Content "$(Remove-Item b)"', "Get-Content a `\n; Remove-Item b",
    "powershell.exe -EncodedCommand RwBlAHQALQBDAG8AbgB0AGUAbgB0AA==", "Get-Content 'unterminated",
    "Get-Content-MutatingCommand a", "Get-Content a | Select-Object-MutatingCommand",
  ]) assert.equal(isReadCommand(command), false, command);
});

test("planning command gate rejects composition and executable read options", () => {
  for (const command of ["git status --short", "rg name src", "Get-Content README.md", "pwd"])
    assert.equal(isReadCommand(command), true, command);
  for (const command of ["git push", "git diff --output=out.txt", "rg --pre=node x", "Get-Content (Set-Content x y)", "pwd; del a", "cat x > y", "npm test"])
    assert.equal(isReadCommand(command), false, command);
  assert.equal(isMutatingTool("Bash", "npm test"), true);
  assert.equal(isMutatingTool("Read", "a.txt"), false);
  assert.equal(isMutatingTool("run_command", JSON.stringify({ command: "Get-Content a.txt" })), false);
  assert.equal(isMutatingTool("run_command", JSON.stringify({ command: "Set-Content a.txt x" })), true);
  assert.equal(isMutatingTool("run_command", "broken JSON"), true);
  for (const tool of ["write_file", "edit_file", "save_video"]) assert.equal(isMutatingTool(tool, "{}"), true);
});

test("read pipelines are allowed only when every stage is a known read and no stage runs or writes", () => {
  for (const command of [
    "Get-Content README.md | Select-Object -First 50",
    "git log --oneline -20 | Select-String fix",
    "Get-ChildItem src -Recurse | Sort-Object Length | Format-Table Name",
    "rg -n isReadCommand src | Measure-Object",
    "git ls-files '*AGENTS.md' '*Process*.cs'",
    "git log -C --stat",
    "Select-String -Path a.txt -Pattern 'x|y'",
  ]) assert.equal(isReadCommand(command), true, command);
  for (const command of [
    "Get-Content a | Set-Content b",
    "Get-Content a | ForEach-Object { Remove-Item $_ }",
    "Get-Content a | Out-File b",
    "Get-Content a || del b",
    "Get-Content a |",
    "| Get-Content a",
    "Select-Object -First 1",
    "git status | git push",
    "Get-Content 'unterminated",
  ]) assert.equal(isReadCommand(command), false, command);
});

test("options that run programs or create variables are rejected per argument, quoted or not", () => {
  for (const command of [
    'rg --pre="processor.exe" pattern .',
    "rg --pre='processor.exe' pattern .",
    'rg "--pre=processor.exe" pattern .',
    "rg --pre processor.exe pattern .",
    "rg --pre-glob '*.pdf' x",
    "rg -z pattern .",
    "rg -iz pattern .",
    "rg --search-zip pattern .",
    "rg --hostname-bin=evil x",
    'git diff "--output=out.txt"',
    "git show --textconv HEAD",
    "git log --ext-diff",
    "git -c core.pager=evil log",
    "git log -c",
    "Get-Content a -OutVariable x",
    "Get-Content a -OutV x",
    "Get-Content a -ov:x",
    "Get-ChildItem -PipelineVariable p",
    "Get-ChildItem . -exec x",
  ]) assert.equal(isReadCommand(command), false, command);
});

test("PowerShell wrappers are unwrapped only when the whole command is the wrapper", () => {
  const exe = '"C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"';
  assert.equal(unwrapPowerShell(`${exe} -Command "git ls-files '*AGENTS.md' '*Process*.cs'"`), "git ls-files '*AGENTS.md' '*Process*.cs'");
  assert.equal(unwrapPowerShell(`${exe} -Command 'git log --oneline'`), "git log --oneline");
  assert.equal(unwrapPowerShell(`${exe} -Command 'Select-String -Pattern ''a b'' x.txt'`), "Select-String -Pattern 'a b' x.txt");
  assert.equal(unwrapPowerShell(`pwsh.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "Get-Content a.txt"`), "Get-Content a.txt");
  assert.equal(unwrapPowerShell(`powershell -c "git status"`), "git status");
  for (const command of [
    `Set-Content a x; ${exe} -Command 'git status'`,
    `del a & powershell.exe -Command "git status"`,
    `${exe} -Command "git status"; del a`,
    `${exe} -Command "git status" extra`,
    `${exe} -Command 'git status' 'more'`,
    `${exe} -Command "Get-Content "'$_.FullName"`,
    `${exe} -Command "dir C:\\"`,
    `${exe} -EncodedCommand ZABpAHIA`,
    `${exe} -File script.ps1`,
    `${exe} -ExecutionPolicy Evil -Command "git status"`,
    `${exe} -Command git status`,
    `cmd.exe /c "git status"`,
    `"C:\\tools\\powershell.exe.bat" -Command "git status"`,
  ]) assert.equal(unwrapPowerShell(command), null, command);
  // Codex: whole wrapper → policy sees the script; anything else stays verbatim and is judged as a mutation.
  assert.equal(isReadCommand(innerCommand(`${exe} -Command "git ls-files '*AGENTS.md'"`)), true);
  assert.equal(isReadCommand(innerCommand(`${exe} -Command 'Get-Content a | Select-Object -First 5'`)), true);
  assert.equal(isReadCommand(innerCommand(`Set-Content a x; ${exe} -Command 'git status'`)), false);
  assert.equal(isReadCommand(innerCommand(`${exe} -Command "Set-Content a x"`)), false);
  assert.equal(isReadCommand(innerCommand(`${exe} -Command 'rg --pre=evil x .'`)), false);
});

function engine() {
  const chats: any = { store: { chat: () => ({ id: 1 }), listAgents: () => [], events: () => [], listConsults: () => [], getSetting: () => undefined, setSetting() {} }, emit() {}, route: (_id: number, role: string) => role };
  chats.store.project = () => ({ settings: {} });
  chats.roleAccount = () => null;
  chats.runningAccount = () => undefined;
  chats.listCliAccounts = () => [];
  chats.resolveAccountPolicy = (kind: string) => ({ kind, mode: "fixed", accountId: `${kind}-1`, source: "default" });
  chats.assignmentEffort = async () => ({ requestedEffort: "medium", effort: "medium" });
  const orchestrator: any = new Orchestrator(chats);
  return { chats, orchestrator };
}
const write: any = { role: "orch", node: "orch", title: "Write", detail: "a", key: "Write", writes: true, paths: ["a"] };

test("project file queries do not acquire or collide with another worker's write lock", () => {
  const { chats, orchestrator: o } = engine();
  o.running.set(1, new Map([
    ["w1", { consultId: 10, scope: ["src/**"] }],
    ["w2", { consultId: 11, scope: [] }],
  ]));
  assert.equal(chats.approvalGuard(1, { ...write, role: "w1" }), null);
  for (const command of [
    '"powershell.exe" -Command "Get-Content src/file.ts"',
    "Get-Content src/file.ts | Select-Object -First 20",
    "Get-ChildItem src -Recurse -File | Select-Object -ExpandProperty FullName",
  ]) assert.equal(chats.approvalGuard(1, { ...write, role: "w2", writes: false, command }), null, command);
  assert.deepEqual(o.scopeLocks.get(1), [{ consultId: 10, scope: ["src/**"] }]);
  assert.match(chats.approvalGuard(1, { ...write, role: "w2", writes: false, command: "Get-Content a | Set-Content src/file.ts" }), /다른 작업이 같은 범위/);
  assert.match(chats.approvalGuard(1, { ...write, role: "w2" }), /다른 작업이 같은 범위/);
  o.stopped.add(1);
  assert.match(chats.approvalGuard(1, { ...write, role: "w2", writes: false, command: "Get-Content a" }), /중지/);
});

test("Codex project reads pass the real approval service during another worker's write; mixed writes remain denied", async () => {
  const { chats, orchestrator: o } = engine();
  o.running.set(1, new Map([["w1", { consultId: 10, scope: ["src/**"] }], ["w2", { consultId: 11, scope: [] }]]));
  assert.equal(chats.approvalGuard(1, { ...write, role: "w1" }), null);
  const events: any[] = [], replies: any[] = [], logs: any[] = [], calls: any[] = [];
  const service = new ApprovalService({
    emit: (_id, _node, _role, event) => events.push(event), pendingChanged() {},
    log: (...args) => logs.push(args), guard: chats.approvalGuard,
    mode: () => ({ mode: "orchestrator-all", delegateHighRisk: true }),
    judge: async () => ({ decision: "allow", reason: "프로젝트 지침 파일을 읽는 작업입니다." }),
  });
  const server: any = { loaded: new Set(), ensure: async () => {}, attach() {},
    request: async (method: string, params: unknown) => { calls.push({ method, params }); return { thread: { id: "same-worker-thread" }, turn: { id: "turn" } }; },
    respond: (id: unknown, result: unknown) => replies.push({ id, result }),
  };
  const driver = new CodexDriver({ cwd: process.cwd(), nativeId: null, exePath: "unused" }, server, {
    emit: event => events.push(event), nativeId() {},
    approve: input => service.request(1, process.cwd(), { ...input, role: "w2", node: "consult:11" }),
  });
  await driver.send({ text: "continue the existing worker", attachments: [] });
  const request = (id: number, command: string) => driver.onServerRequest({ id, method: "item/commandExecution/requestApproval", params: { threadId: "same-worker-thread", turnId: "turn", itemId: `item:${id}`, cwd: process.cwd(), command } } as any);
  request(1, '"powershell.exe" -Command "Get-Content AGENTS.md | Select-Object -First 20"');
  await new Promise(r => setImmediate(r));
  assert.deepEqual(replies[0], { id: 1, result: { decision: "accept" } });
  request(2, '"powershell.exe" -Command "Get-Content AGENTS.md | Set-Content src/file.ts"');
  await new Promise(r => setImmediate(r));
  assert.deepEqual(replies[1], { id: 2, result: { decision: "decline" } });
  assert.ok(logs.some(log => log.includes("scope") && log.includes("다른 작업이 같은 범위를 변경 중입니다. 해당 작업이 끝난 뒤 다시 요청하세요.")));
  assert.match(calls.find(c => c.method === "turn/steer").params.input[0].text, /다른 작업이 같은 범위/);
  assert.deepEqual(o.scopeLocks.get(1), [{ consultId: 10, scope: ["src/**"] }]);
});

test("native Antigravity model switches retain the CLI conversation; provider switches hand over context", () => {
  const { chats, orchestrator: o } = engine();
  const settings = new Map<string, string>();
  chats.store.getSetting = (key: string) => settings.get(key);
  chats.store.setSetting = (key: string, value: string) => settings.set(key, value);
  chats.store.project = () => ({ settings: { orchestratorModel: "claude:opus" } });
  chats.store.events = () => [{ role: "orch", event: { type: "text", text: "previous verified result" } }];
  const chat = { id: 1, projectId: 1, orchestratorModelOverride: null };
  assert.equal(o.handover(chat), "");
  const studio = { ...chat, orchestratorModelOverride: "gemini:gemini-4-argon-medium" };
  assert.match(o.handover(studio), /previous verified result/);
  assert.equal(o.handover(studio), "");
  assert.equal(o.handover({ ...studio, orchestratorModelOverride: "gemini:gemini-4-hydrogen-high" }), "");
  assert.match(o.handover(chat), /previous verified result/);
});

test("a successful CLI exit without a worker answer or artifact is not a completed consult", async () => {
  for (const [answer, files, expected] of [["  ", [], "error"], ["", ["diagram.png"], "done"], ["Analysis result", [], "done"]] as const) {
    const { chats, orchestrator: o } = engine();
    let finished: any;
    chats.store.project = () => ({ settings: {} });
    chats.store.createConsult = () => ({ id: 1 });
    chats.store.finishConsult = (id: number, status: string, summary: string, filesChanged: string[]) => (finished = { id, kind: "opinion", status, summary, responseSummary: summary, filesChanged });
    chats.sink = { consult() {} };
    chats.agentsChanged = () => undefined;
    chats.setRoute = () => undefined;
    let archived = false;
    chats.archiveWorker = async () => { archived = true; };
    o.attachmentsFor = () => [];
    chats.driver = async () => ({ send: async () => {
      chats.onDriverEvent(1, "w1", { type: "text", text: answer });
      for (const path of files) chats.onDriverEvent(1, "w1", { type: "image_generation", status: "done", attachment: { path } });
      chats.onDriverEvent(1, "w1", { type: "turn_end", ok: true });
    } });
    const result = await o.consult(1, "orch", { key: "w1", nickname: "worker" }, "opinion", "analyze", [], [], "source specialist");
    assert.equal(finished.status, expected);
    assert.equal(!!result.isError, expected === "error");
    assert.ok(finished.summary.trim());
    assert.equal(archived, true);
  }
});

test("master and worker implementation cannot overlap while native change is in flight", async () => {
  for (const name of ["파일 변경", "write_file", "edit_file", "run_command", "save_video"]) {
  const { chats, orchestrator: o } = engine();
  chats.onDriverEvent(1, "orch", { type: "tool_call", id: "patch", name, input: JSON.stringify({ command: "Set-Content a.txt x" }) });
  let acquired = false;
  const waiting = o.acquireScope(1, 10, ["src/**"]).then(() => { acquired = true; });
  await new Promise((r) => setImmediate(r));
  assert.equal(acquired, false);
  chats.onDriverEvent(1, "orch", { type: "tool_result", id: "patch", ok: true, output: "done" });
  await waiting;
  assert.ok(chats.approvalGuard(1, write));
  o.releaseScope(1, 10);
  assert.equal(chats.approvalGuard(1, write), null);
  }
});

test("worker remains reserved until native archive finishes before its next queued consultation", async () => {
  const { chats, orchestrator: o } = engine();
  let nextId = 0, sends = 0, archives = 0;
  let unblock!: () => void;
  const firstArchive = new Promise<void>((resolve) => { unblock = resolve; });
  chats.store.project = () => ({ settings: {} });
  chats.store.createConsult = () => ({ id: ++nextId });
  chats.store.finishConsult = (id: number, status: string, summary: string, filesChanged: string[]) => ({ id, kind: "opinion", status, responseSummary: summary, filesChanged });
  chats.sink = { consult() {} };
  chats.agentsChanged = chats.setRoute = () => undefined;
  chats.archiveWorker = async () => { if (++archives === 1) await firstArchive; };
  o.attachmentsFor = () => [];
  chats.driver = async () => ({ send: async () => {
    sends++;
    chats.onDriverEvent(1, "w1", { type: "text", text: "report" });
    chats.onDriverEvent(1, "w1", { type: "turn_end", ok: true });
  } });
  const run = () => o.consult(1, "orch", { key: "w1", nickname: "worker" }, "opinion", "analyze", [], [], "source specialist");
  const first = run(), second = run();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sends, 1);
  assert.equal(o.running.get(1).has("w1"), true);
  unblock();
  await Promise.all([first, second]);
  assert.equal(sends, 2);
  assert.equal(archives, 2);
  assert.equal(o.running.get(1).has("w1"), false);
});

test("planning is read-only for the master; review can mutate; idle, stopped and overlapping work remains blocked", () => {
  const { chats, orchestrator: o } = engine();
  o.planning.add(1);
  assert.match(chats.approvalGuard(1, write), /계획 모드/);
  assert.equal(chats.approvalGuard(1, { ...write, writes: false, command: "git status" }), null);
  o.planning.clear(); o.reviewing.add(1);
  assert.equal(chats.approvalGuard(1, { ...write, writes: false, command: "npm run build" }), null);
  o.reviewing.clear();
  assert.ok(chats.approvalGuard(1, { ...write, role: "w1" }));
  for (const kind of ["review", "opinion", "writing", "implement"]) {
    o.running.set(1, new Map([["w1", { consultId: 10, kind, scope: ["src/**"] }]]));
    assert.equal(chats.approvalGuard(1, { ...write, role: "w1" }), null);
    assert.deepEqual(chats.writeScope(1, "w1").globs, ["src/**"]);
    assert.ok(chats.approvalGuard(1, write));
    o.running.get(1).set("w2", { consultId: 11, kind: "review", scope: ["src/a.ts"] });
    assert.ok(chats.approvalGuard(1, { ...write, role: "w2" }));
    o.running.get(1).get("w2").scope = ["docs/**"];
    assert.equal(chats.approvalGuard(1, { ...write, role: "w2" }), null);
    o.releaseScope(1, 10); o.releaseScope(1, 11);
  }
  o.stopped.add(1);
  assert.ok(chats.approvalGuard(1, write));
});

test("expression tool is bound to its calling role and rejects unknown expressions", async () => {
  const { chats, orchestrator: o } = engine();
  const events: any[] = [];
  chats.emit = (...args: unknown[]) => events.push(args);
  await o.call(1, "w2", "set_expression", { expression: "happy", role: "orch" });
  assert.equal(events[0][2], "w2");
  assert.equal(events[0][3].expression, "happy");
  const bad = await o.call(1, "orch", "set_expression", { expression: "success" });
  assert.equal(bad.isError, true);
  assert.equal(events.length, 1);
});

test("critical routing persists on resume, cannot be downgraded, and gates writes and implementation", async () => {
  const { chats, orchestrator: o } = engine();
  const events: any[] = [{ id: 17, event: { type: "user", text: "critical fault" } }];
  chats.emit = (_id: number, _node: string, _role: string, event: any) => events.push({ id: events.length + 18, event });
  chats.store.events = () => events;
  chats.store.event = (_chat: number, id: number) => events.find(e => e.id === id);
  chats.store.listAgents = () => [
    { key: "w1", kind: "claude", nickname: "클로드 1호", status: "active" },
    { key: "w2", kind: "gpt", nickname: "지피티 1호", status: "active" },
  ];
  chats.teamCapabilities = async () => ({});
  const reports: any[] = [];
  chats.store.listConsults = () => reports;
  o.instructions.set(1, { id: 17, queued: [], pinned: [] });
  const route = (args: any) => o.call(1, "orch", "route_request", { mode: "delegated", reason: "safety fault", ...args });
  assert.equal((await route({ dualInvestigation: "true" })).isError, true);
  assert.equal((await route({ dualInvestigation: true, mode: "direct" })).isError, true);
  assert.ok(!(await route({ dualInvestigation: true })).isError);
  assert.match(events.at(-1).event.brief, /critical fault/);
  assert.ok(!(await route({ dualInvestigation: false })).isError);
  assert.equal(events.at(-1).event.dualInvestigation, true);
  assert.equal((await route({ mode: "direct" })).isError, true);
  const restored = o.newInstruction(1, "critical fault", true);
  assert.equal(restored.dualInvestigation, true);
  o.instructions.set(1, restored);
  assert.match(chats.approvalGuard(1, write), /양쪽 조사/);
  assert.equal(chats.approvalGuard(1, { ...write, writes: false, command: "git status" }), null);
  const ask = await o.call(1, "orch", "ask", { to: "클로드 1호", kind: "implement", message: "fix", reason: "implement the fix" });
  assert.equal(ask.isError, true);
  for (const toRole of ["w1", "w2"]) reports.push({ instructionId: 17, fromRole: "orch", toRole, kind: "opinion", status: "done", responseSummary: "evidence" });
  assert.equal(chats.approvalGuard(1, write), null);
  events.push({ id: 99, event: { type: "user", text: "ordinary request" } });
  assert.equal(o.newInstruction(1, "ordinary request", true).dualInvestigation, undefined);
});

test("during dual investigation workers may read (pipelines included) but writes stay blocked with a worker-facing reason", async () => {
  const { chats, orchestrator: o } = engine();
  chats.store.listAgents = () => [
    { key: "w1", kind: "claude", nickname: "클로드 1호", status: "active" },
    { key: "w2", kind: "gpt", nickname: "지피티 1호", status: "active" },
  ];
  o.instructions.set(1, { id: 17, mode: "delegated", dualInvestigation: true, asks: 0, queued: [], pinned: [] });
  o.running.set(1, new Map([["w2", { consultId: 30, kind: "opinion", scope: [] }]]));
  const worker = { ...write, role: "w2", writes: false };
  for (const command of ["git ls-files '*AGENTS.md'", "Get-Content a.txt | Select-Object -First 20", "git log --oneline | Select-String fix"])
    assert.equal(chats.approvalGuard(1, { ...worker, command }), null, command);
  for (const input of [{ ...worker, command: "Set-Content a.txt x" }, { ...worker, command: "rg --pre=\"evil.exe\" x ." }, { ...write, role: "w2" }]) {
    const reason = chats.approvalGuard(1, input);
    assert.match(reason, /양쪽 독립 조사 중에는 읽기 전용 명령만/);
    assert.doesNotMatch(reason, /조사시킨 뒤/);
  }
  assert.match(chats.approvalGuard(1, write), /양쪽 조사가 필요합니다/);
});

test("missing completion is repaired only once on the same instruction and stopped work is not restarted", async () => {
  const { chats, orchestrator: o } = engine();
  chats.store.project = () => ({ settings: { reviewGate: false } });
  chats.store.listConsults = () => [];
  const sent: string[] = [];
  chats.driver = async () => ({ send: async (input: { text: string }) => sent.push(input.text) });
  const inst = { id: 17, mode: "delegated", text: "analyze", asks: 2, queued: [], pinned: [] };
  o.instructions.set(1, inst);
  assert.equal(chats.beforeMasterEnd(1, { type: "turn_end", ok: true }), null);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(sent.length, 1);
  assert.equal(o.instructions.get(1), inst);
  assert.equal(inst.asks, 2);
  assert.equal(chats.beforeMasterEnd(1, { type: "turn_end", ok: true }).ok, false);
  o.instructions.set(1, { ...inst, repaired: false });
  assert.equal(chats.beforeMasterEnd(1, { type: "turn_end", ok: true }), null);
  o.stopped.add(1);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(sent.length, 1);
});

test("failed master startup ends the review restriction and permits a later ordinary turn", async () => {
  const { chats, orchestrator: o } = engine();
  const events: any[] = [];
  chats.store.attachmentsFor = () => [];
  chats.store.hasUserEvent = () => true;
  chats.store.coordinatorForTurn = () => undefined;
  chats.store.addEvent = () => ({});
  chats.store.linkAttachments = () => undefined;
  chats.store.addUserEvent = () => ({});
  chats.sink = { event() {} };
  chats.updateChat = () => undefined;
  chats.orchTurnEnded = () => undefined;
  chats.startingTurns = new Set<number>();
  let disposed = false;
  chats.disposeRole = async () => { disposed = true; };
  chats.emit = (...args: any[]) => events.push(args[3]);
  o.reviewing.add(1);
  await ChatManager.prototype.startTurn.call(chats, 1, "/review", [], async () => { throw new Error("CLI missing"); });
  assert.equal(disposed, true);
  assert.ok(events.some((event) => event.type === "turn_end" && event.ok === false));
  assert.equal(chats.approvalGuard(1, write), null);
});

test("resuming an interrupted plan stays read-only; a resumed review allows normal mutation approvals", async () => {
  {
    const { chats, orchestrator: o } = engine();
    chats.store.chat = () => ({ id: 1, status: "interrupted" });
    chats.store.events = () => [{ event: { type: "user", text: "/plan change a file" } }];
    chats.updateChat = () => undefined;
    o.handover = () => "";
    let input: any;
    chats.driver = async () => ({ send: async (value: any) => { input = value; } });
    await o.resume(1);
    assert.equal(input.noWrites, true);
    assert.match(input.text, /\[계획 모드\] 읽기 전용/);
    assert.match(chats.approvalGuard(1, write), /계획 모드/);
  }
  for (const command of ["/review"]) {
    const { chats, orchestrator: o } = engine();
    chats.store.chat = () => ({ id: 1, status: "interrupted" });
    chats.store.events = () => [{ event: { type: "user", text: command } }];
    chats.updateChat = () => undefined;
    o.handover = () => "";
    let input: any;
    chats.driver = async () => ({ send: async (value: any) => { input = value; } });
    await o.resume(1);
    assert.equal(input.noWrites, false, command);
    assert.equal(chats.approvalGuard(1, write), null, command);
  }
});
