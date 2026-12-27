import { test } from "node:test";
import assert from "node:assert/strict";
import { CodexDriver } from "./codex";
import { ClaudeDriver, NATIVE_AGENT_TOOLS } from "./claude";
import type { VerdictResult } from "../approvals";

const opts = { cwd: process.cwd(), nativeId: null, exePath: "unused" };

test("Codex app elicitation routes allow, deny, cancel and failures without persistent grants", async () => {
  for (const result of [{ verdict: "allow_chat" }, { verdict: "deny" }, { verdict: "deny", cancelled: true }, new Error("closed")]) {
    const replies: any[] = [], inputs: any[] = [];
    const server: any = { respond: (id: unknown, value: unknown) => replies.push({ id, value }) };
    const driver = new CodexDriver(opts, server, { emit() {}, nativeId() {}, approve: async input => { inputs.push(input); if (result instanceof Error) throw result; return result as any; } });
    assert.equal(driver.onServerRequest({ id: 99, method: "mcpServer/elicitation/request", params: { threadId: "test", turnId: null, serverName: "computer-use", mode: "form", message: "Allow Codex to use Test App?", _meta: null, requestedSchema: { type: "object", properties: {} } } }), true);
    await new Promise(r => setImmediate(r));
    assert.equal(inputs[0].userOnly, true);
    assert.match(inputs[0].detail, /Test App/);
    const action = result instanceof Error || "cancelled" in result ? "cancel" : result.verdict === "deny" ? "decline" : "accept";
    assert.deepEqual(replies, [{ id: 99, value: { action, content: null, _meta: null } }]);
  }
});

test("Codex declines unsupported elicitation and readonly app access, and selects only a schema-backed once grant", async () => {
  const f = codex();
  const base = { threadId: "thread", turnId: null, serverName: "computer-use", _meta: null, message: "Allow Codex to use Test App?" };
  for (const params of [
    { mode: "url", url: "https://example.com", elicitationId: "url" },
    { mode: "openai/form", requestedSchema: {} },
    { mode: "form", requestedSchema: { type: "object", properties: { password: { type: "string" } }, required: ["password"] } },
    { mode: "form", requestedSchema: { type: "object", properties: {}, required: "invalid" } },
  ]) assert.equal(f.driver.onServerRequest({ id: 1, method: "mcpServer/elicitation/request", params: { ...base, ...params } } as any), true);
  assert.equal(f.approvals, 0);
  assert.ok(f.replies.every(r => r.value.action === "decline"));
  const schema = { type: "object", properties: { permission: { type: "string", enum: ["always", "once"] } }, required: ["permission"] };
  f.driver.onServerRequest({ id: 2, method: "mcpServer/elicitation/request", params: { ...base, mode: "form", requestedSchema: schema } } as any);
  await new Promise(r => setImmediate(r));
  assert.deepEqual(f.replies.at(-1).value, { action: "accept", content: { permission: "once" }, _meta: null });
  const readonly = codex(true);
  readonly.driver.onServerRequest({ id: 3, method: "mcpServer/elicitation/request", params: { ...base, mode: "form", requestedSchema: schema } } as any);
  assert.equal(readonly.approvals, 0);
  assert.equal(readonly.replies[0].value.action, "decline");
});
function codex(readOnly = false, result: VerdictResult | Error = { verdict: "allow_chat" }) {
  const calls: { method: string; params: any }[] = [], replies: any[] = [], events: any[] = [], inputs: any[] = [];
  let approvals = 0;
  const server: any = { loaded: new Set(), ensure: async () => {}, attach() {}, detach() {},
    request: async (method: string, params: any) => { calls.push({ method, params }); return { thread: { id: "thread" }, turn: { id: "turn" } }; },
    respond: (id: unknown, value: unknown) => replies.push({ id, value }),
  };
  const driver = new CodexDriver({ ...opts, readOnly }, server, { nativeId() {}, emit: (e) => events.push(e), approve: async (input) => { inputs.push(input); approvals++; if (result instanceof Error) throw result; return result; } });
  return { driver, calls, replies, events, inputs, get approvals() { return approvals; } };
}

test("Codex coordinator keeps only the app-provided bridge when disabling inherited servers", async () => {
  for (const configured of [true, false]) {
    const { driver, calls } = codex(true);
    const internal = driver as any;
    internal.opts.bridgeOnly = true;
    if (configured) internal.opts.codexConfig = { "mcp_servers.chatterbox_bridge.command": "app-bridge" };
    const request = internal.server.request;
    internal.server.request = async (method: string, params: any) => method === "config/read"
      ? { config: { mcp_servers: { chatterbox_bridge: {}, unrelated: {} } } } : request(method, params);
    await driver.send({ text: "진행해", attachments: [], noWrites: true });
    const start = calls.find(c => c.method === "thread/start")!.params;
    assert.equal(start.sandbox, "read-only");
    assert.equal(start.config["features.shell_tool"], false);
    assert.equal(start.config["mcp_servers.unrelated.enabled"], false);
    assert.equal(start.config["mcp_servers.chatterbox_bridge.enabled"], configured);
  }
});

test("Codex command and patch denials retain the app reason and deliver it to the same worker turn", async () => {
  for (const method of ["item/commandExecution/requestApproval", "item/fileChange/requestApproval"] as const) {
    const reason = "다른 작업이 같은 범위를 변경 중입니다.";
    const f = codex(false, { verdict: "deny", reason });
    await f.driver.send({ text: "continue existing worker", attachments: [] });
    f.driver.onServerRequest({ id: 7, method, params: { threadId: "thread", turnId: "turn", itemId: "item", command: '"powershell.exe" -Command "Get-Content AGENTS.md"', cwd: opts.cwd } } as any);
    await new Promise(r => setImmediate(r));
    assert.deepEqual(f.replies, [{ id: 7, value: { decision: "decline" } }]);
    assert.ok(f.events.some(e => e.type === "notice" && e.text.includes(reason)));
    const steer = f.calls.find(c => c.method === "turn/steer")!;
    assert.equal(steer.params.threadId, "thread");
    assert.equal(steer.params.expectedTurnId, "turn");
    assert.match(steer.params.input[0].text, /AI ChatterBox 승인 거절 사유/);
    assert.ok(steer.params.input[0].text.includes(reason));
    if (method === "item/commandExecution/requestApproval") assert.equal(f.inputs[0].command, "Get-Content AGENTS.md");
  }
});

test("late Codex denials never steer another turn, and approval errors are not reported as user denials", async () => {
  const f = codex(false, { verdict: "deny", reason: "기존 배정의 범위 밖입니다." });
  await f.driver.send({ text: "first", attachments: [] });
  f.driver.onServerRequest({ id: 1, method: "item/commandExecution/requestApproval", params: { threadId: "thread", turnId: "previous-turn", itemId: "item", command: "npm test" } } as any);
  await new Promise(r => setImmediate(r));
  assert.equal(f.calls.some(c => c.method === "turn/steer"), false);
  const broken = codex(false, new Error("approval transport closed"));
  await broken.driver.send({ text: "task", attachments: [] });
  broken.driver.onServerRequest({ id: 2, method: "item/fileChange/requestApproval", params: { threadId: "thread", turnId: "turn", itemId: "item" } } as any);
  await new Promise(r => setImmediate(r));
  assert.deepEqual(broken.replies, [{ id: 2, value: { decision: "decline" } }]);
  assert.match(broken.calls.find(c => c.method === "turn/steer")!.params.input[0].text, /승인 요청을 처리하지 못했습니다/);
});

test("Codex worker recovery waits for its terminal event and leaves the shared server attached", async () => {
  const f = codex();
  await f.driver.send({ text: "long task", attachments: [] });
  const server = (f.driver as any).server;
  const request = server.request;
  let detaches = 0;
  server.detach = () => { detaches++; };
  server.dispose = () => { throw new Error("must not stop the shared server"); };
  server.request = async (method: string, params: any) => {
    const result = await request(method, params);
    if (method === "turn/interrupt") f.driver.onNotification({ method: "turn/completed", params: { threadId: "thread", turn: { id: "turn", status: "interrupted" } } } as any);
    return result;
  };
  await f.driver.recover();
  assert.equal(f.driver.running, false);
  assert.equal(detaches, 0);
  assert.equal(f.calls.filter(c => c.method === "turn/interrupt").length, 1);
  assert.equal(f.calls.some(c => c.method === "thread/unsubscribe"), false);
});

test("Codex every execution role can request approval; explicit read-only restriction resets on next ordinary turn", async () => {
  const f = codex();
  await f.driver.send({ text: "plan", attachments: [], noWrites: true });
  assert.equal(f.calls[0].params.approvalPolicy, "on-request");
  assert.equal(f.calls[0].params.approvalsReviewer, "user");
  assert.equal(f.calls[0].params.config["features.multi_agent"], false);
  assert.equal(f.calls[0].params.config["features.multi_agent_v2"], false);
  assert.equal(f.calls.at(-1)!.params.approvalPolicy, "never");
  f.driver.onNotification({ method: "turn/completed", params: { threadId: "thread", turn: { id: "turn", status: "completed" } } } as any);
  await f.driver.send({ text: "implement", attachments: [] });
  assert.equal(f.calls.find((c) => c.method === "thread/resume")!.params.config["features.image_generation"], undefined);
  assert.equal(f.calls.at(-1)!.params.approvalPolicy, "on-request");
  assert.equal(f.calls.at(-1)!.params.approvalsReviewer, "user");
  assert.equal(f.calls.at(-1)!.params.sandboxPolicy.type, "readOnly");
});

test("Codex token snapshots use turn deltas, preserve cache and do not count duplicates", async () => {
  const f = codex();
  await f.driver.send({ text: "hello", attachments: [] });
  const total = { totalTokens: 120, inputTokens: 100, outputTokens: 20, cachedInputTokens: 50, cacheWriteInputTokens: 0, reasoningOutputTokens: 0 };
  const notify = () => f.driver.onNotification({ method: "thread/tokenUsage/updated", params: { threadId: "thread", turnId: "turn", tokenUsage: { total, last: total } } } as any);
  notify(); notify();
  assert.equal(f.events.at(-1).metrics.outputTokens, 20);
  assert.equal(f.events.at(-1).metrics.cachedInputTokens, 50);
  f.driver.onNotification({ method: "turn/completed", params: { threadId: "thread", turn: { id: "turn", status: "completed" } } } as any);
  await f.driver.send({ text: "again", attachments: [] });
  total.inputTokens += 40; total.outputTokens += 10;
  notify();
  assert.equal(f.events.at(-1).metrics.outputTokens, 10);
  assert.equal(f.events.at(-1).metrics.inputTokens, 40);
});

test("explicit read-only Codex driver disables executable tools and cannot escalate", async () => {
  const f = codex(true);
  await f.driver.send({ text: "judge", attachments: [] });
  const start = f.calls.find((c) => c.method === "thread/start")!.params;
  assert.equal(start.approvalPolicy, "never");
  for (const name of ["shell_tool", "multi_agent", "apps", "plugins", "browser_use", "computer_use"])
    assert.equal(start.config[`features.${name}`], false);
  assert.equal(start.config.web_search, "disabled");
});

test("native Claude delegation is excluded from normal driver tool sets", () => {
  for (const tool of ["Agent", "Task", "TeamCreate", "SendMessage"]) assert.ok(NATIVE_AGENT_TOOLS.includes(tool));
});

test("Codex applies each effort and resets a resumed turn to current CLI defaults", async () => {
  const f = codex();
  const server = (f.driver as any).server;
  const request = server.request;
  server.models = async () => [{ id: "test", isDefault: true, reasoningEfforts: ["medium", "high", "xhigh"], defaultReasoningEffort: "medium" }];
  server.request = (method: string, params: any) => method === "config/read" ? Promise.resolve({ config: { model: "test", model_reasoning_effort: "high" } }) : request(method, params);
  for (const [setting, expected] of [["xhigh", "xhigh"], ["medium", "medium"], ["", "high"]]) {
    f.driver.setEffort(setting);
    await f.driver.send({ text: "verify effort", attachments: [] });
    assert.equal(f.calls.at(-1)!.params.effort, expected);
    f.driver.onNotification({ method: "turn/completed", params: { threadId: "thread", turn: { id: "turn", status: "completed" } } } as any);
  }
});

test("Codex stop during default effort lookup prevents turn dispatch", async () => {
  const f = codex();
  let resolve!: (value: unknown) => void;
  const server = (f.driver as any).server;
  const request = server.request;
  server.models = async () => [{ id: "test", isDefault: true, defaultReasoningEffort: "medium" }];
  server.request = (method: string, params: any) => method === "config/read" ? new Promise((r) => { resolve = r; }) : request(method, params);
  f.driver.setEffort("");
  const sending = f.driver.send({ text: "stop before send", attachments: [] });
  await new Promise((r) => setImmediate(r));
  await f.driver.stop();
  resolve({ config: {} });
  await sending;
  assert.equal(f.calls.some((c) => c.method === "turn/start"), false);
  assert.equal(f.driver.running, false);
  assert.equal(f.events.at(-1).interrupted, true);
});

test("image failure prevents a successful worker turn; readonly turns disable native image generation", async () => {
  const f = codex();
  await f.driver.send({ text: "readonly", attachments: [], noWrites: true });
  assert.equal(f.calls.find((c) => c.method === "thread/start")!.params.config["features.image_generation"], false);
  f.driver.onNotification({ method: "item/completed", params: { threadId: "thread", turnId: "turn", item: { type: "imageGeneration", id: "img", status: "failed", result: "", failure: { type: "usageLimitExceeded" } } } } as any);
  f.driver.onNotification({ method: "turn/completed", params: { threadId: "thread", turn: { id: "turn", status: "completed" } } } as any);
  assert.equal(f.events.find((e) => e.type === "image_generation")?.status, "error");
  assert.equal(f.events.at(-1).ok, false);
});

test("Boardroom live search is separate from ordinary readonly turns, and only completed page events reach the source collector", async () => {
  for (const publicWebResearch of [false, true]) {
    const f = codex(true);
    const server = (f.driver as any).server;
    const pages: string[] = [];
    const driver = new CodexDriver({ ...opts, readOnly: true, ephemeral: true, publicWebResearch }, server, {
      emit() {}, nativeId() {}, approve: async () => ({ verdict: "deny" }), webSource: (url, source) => pages.push(`${source.kind} ${url}`),
    });
    await driver.send({ text: "공개 자료", attachments: [], noWrites: true });
    const thread = f.calls.find(call => call.method === "thread/start")!.params;
    assert.equal(thread.config.web_search, publicWebResearch ? "live" : "disabled");
    assert.equal(thread.config["features.shell_tool"], false);
    const turn = f.calls.find(call => call.method === "turn/start")!.params;
    assert.equal(turn.sandboxPolicy.networkAccess, false);
    const params = { threadId: "thread", turnId: "turn", item: { type: "webSearch", id: "page", query: "",
      action: { type: "openPage", url: "https://www.iana.org/help/example-domains" } } };
    driver.onNotification({ method: "item/started", params } as any);
    assert.equal(pages.length, 0);
    driver.onNotification({ method: "item/completed", params } as any);
    assert.equal(pages.length, publicWebResearch ? 1 : 0);
    const url = "https://www.iana.org/domains/reserved";
    const result = { type: "text_result", ref_id: "turn1view0", url, title: "Reserved Domains", snippet: "Total lines: 25" };
    driver.onNotification({ method: "item/completed", params: { ...params,
      item: { type: "webSearch", id: "results", query: "", action: { type: "other" }, results: [result] } } } as any);
    assert.equal(pages.length, publicWebResearch ? 2 : 0);
    if (publicWebResearch) assert.equal(pages.at(-1), `page ${url}`);
  }
});

test("Codex never grants session-wide native approval that bypasses changed app settings", async () => {
  const f = codex();
  f.driver.onServerRequest({ id: 1, method: "item/commandExecution/requestApproval", params: { command: "npm test", threadId: "thread", turnId: "turn" } } as any);
  await new Promise((r) => setImmediate(r));
  assert.equal(f.approvals, 1);
  assert.deepEqual(f.replies[0].value, { decision: "accept" });
  f.driver.onServerRequest({ id: 2, method: "item/permissions/requestApproval", params: {} } as any);
  assert.deepEqual(f.replies[1].value, { permissions: {}, scope: "turn" });
});

test("Codex sends the unwrapped command to approval and tells the worker why a request was declined", async () => {
  const f = codex();
  await f.driver.send({ text: "investigate", attachments: [] });
  const exe = '"C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"';
  (f.driver as any).host.approve = async (input: any) => { f.inputs.push(input); return { verdict: "deny", reason: "양쪽 독립 조사 중에는 읽기 전용 명령만 실행할 수 있어 앱이 자동 거절했습니다." }; };
  f.driver.onServerRequest({ id: 7, method: "item/commandExecution/requestApproval", params: { command: `${exe} -Command "Set-Content a.txt x"`, threadId: "thread", turnId: "turn" } } as any);
  await new Promise((r) => setImmediate(r));
  assert.equal(f.inputs.at(-1).command, "Set-Content a.txt x");
  assert.deepEqual(f.replies.at(-1), { id: 7, value: { decision: "decline" } });
  const steer = f.calls.find((c) => c.method === "turn/steer");
  assert.ok(steer, "the decline reason is steered into the running turn");
  assert.match(steer!.params.input.at(-1).text, /승인 거절.*명령 실행.*Set-Content a\.txt x.*읽기 전용 명령만/);
  assert.ok(f.events.some((e) => e.type === "notice" && /승인 거절/.test(e.text)));
  // An approval failure is declined and reported as a failure, not as a user rejection.
  (f.driver as any).host.approve = async () => { throw new Error("closed"); };
  f.driver.onServerRequest({ id: 8, method: "item/commandExecution/requestApproval", params: { command: "git status", threadId: "thread", turnId: "turn" } } as any);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(f.replies.at(-1), { id: 8, value: { decision: "decline" } });
  assert.match(f.calls.filter((c) => c.method === "turn/steer").at(-1)!.params.input.at(-1).text, /승인 처리 오류.*closed/);
  // Stop/abort cancellations are not echoed into a turn that is ending.
  const steers = f.calls.filter((c) => c.method === "turn/steer").length;
  (f.driver as any).host.approve = async () => ({ verdict: "deny", cancelled: true, reason: "작업이 중지되었습니다." });
  f.driver.onServerRequest({ id: 9, method: "item/commandExecution/requestApproval", params: { command: "git status", threadId: "thread", turnId: "turn" } } as any);
  await new Promise((r) => setImmediate(r));
  assert.equal(f.calls.filter((c) => c.method === "turn/steer").length, steers);
});

test("Claude readonly turns deny edits and shell mutations even when host would approve", async () => {
  let approvals = 0;
  const driver: any = new ClaudeDriver({ ...opts, readOnly: true }, {} as any, { emit() {}, nativeId() {}, approve: async () => { approvals++; return { verdict: "allow" }; } });
  for (const req of [{ tool_name: "Write", input: { file_path: "a", content: "x" } }, { tool_name: "Bash", input: { command: "touch a" } }])
    assert.equal((await driver.onPermission(req)).behavior, "deny");
  assert.equal(approvals, 0);
});

test("Codex patch approval checks actual changed files rather than the grant root", async () => {
  const f = codex();
  f.driver.onNotification({ method: "item/started", params: { threadId: "thread", turnId: "turn", item: { type: "fileChange", id: "patch", status: "inProgress", changes: [{ path: "src/a.ts", kind: { type: "add" }, diff: "+a" }] } } } as any);
  f.driver.onServerRequest({ method: "item/fileChange/requestApproval", id: 3, params: { threadId: "thread", itemId: "patch", grantRoot: opts.cwd } } as any);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(f.inputs[0].paths, ["src/a.ts"]);
  assert.equal(f.inputs[0].writes, true);
  assert.equal(f.events[0].type, "tool_call");
});

test("Codex rename approval includes the destination path", async () => {
  const f = codex();
  const item = { type: "fileChange", id: "rename", status: "inProgress", changes: [{ path: "src/a.ts", kind: { type: "update", move_path: "../outside.ts" }, diff: "+a" }] };
  f.driver.onNotification({ method: "item/started", params: { threadId: "thread", turnId: "turn", item } } as any);
  f.driver.onServerRequest({ method: "item/fileChange/requestApproval", id: 4, params: { threadId: "thread", itemId: "rename", grantRoot: opts.cwd } } as any);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(f.inputs[0].paths, ["src/a.ts", "../outside.ts"]);
  assert.equal(f.inputs[0].diffs[0].movePath, "../outside.ts");
});
