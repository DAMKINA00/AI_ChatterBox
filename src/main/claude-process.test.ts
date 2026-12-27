import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { PassThrough } from "node:stream";
import { mock, test } from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ClaudeDriver } from "./drivers/claude";

function bridge() {
  let next = 0;
  return {
    bridge: {
      register: () => ({ key: `test-${++next}`, url: "http://127.0.0.1/test" }),
      unregister() {},
    } as any,
    hostEvents: [] as any[],
  };
}

function driver(exePath: string, env: ReturnType<typeof bridge>, tmpDir = process.cwd()) {
  return new ClaudeDriver({ cwd: tmpDir, nativeId: null, exePath }, { bridge: env.bridge, bridgeScript: "bridge-mcp.js", tmpDir }, {
    emit: event => env.hostEvents.push(event),
    nativeId() {},
    approve: async () => ({ verdict: "allow_chat" }),
  });
}

async function waitFor(check: () => boolean) {
  for (let i = 0; i < 100 && !check(); i++) await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(check(), true, "timed out waiting for Claude process event");
}

test("spawn error ends the turn exactly once", async () => {
  const root = mkdtempSync(join(tmpdir(), "cbx-claude-process-error-"));
  try {
    const env = bridge();
    const instance = driver(join(root, "does-not-exist.exe"), env, root);
    await instance.send({ text: "hello", attachments: [] });
    await waitFor(() => env.hostEvents.some(event => event.type === "turn_end"));
    const ends = env.hostEvents.filter(event => event.type === "turn_end");
    assert.equal(ends.length, 1);
    assert.equal(ends[0].ok, false);
    assert.equal(instance.running, false);
    await instance.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

class FakeChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null;
  signalCode: NodeJS.Signals | null = null;

  constructor(exitCode: number | null) {
    super();
    this.exitCode = exitCode;
  }
}

test("one-shot helpers disable user hooks without changing normal sessions", async () => {
  const root = mkdtempSync(join(tmpdir(), "cbx-claude-helper-"));
  const env = bridge();
  const child = new FakeChild(null);
  const calls: string[][] = [];
  const spawnMock = mock.method(childProcess, "spawn", (_exe: any, args: any) => { calls.push(args); return child as any; });
  try {
    for (const helper of [true, false]) {
      child.exitCode = null;
      const instance = new ClaudeDriver({ cwd: root, nativeId: null, exePath: "fixture.exe", readOnly: helper }, {
        bridge: env.bridge, bridgeScript: "fixture.js", tmpDir: root,
        ...(helper ? { tools: [], strictMcp: true, disableHooks: true, extraArgs: ["--no-session-persistence"] } : {}),
      }, { emit() {}, nativeId() {}, approve: async () => ({ verdict: "deny" }) });
      await instance.send({ text: "question", attachments: [] });
      const args = calls.at(-1)!;
      assert.equal(JSON.parse(args[args.indexOf("--settings") + 1]).disableAllHooks, helper ? true : undefined);
      assert.equal(args.includes("--strict-mcp-config"), helper);
      assert.equal(args[args.indexOf("--permission-mode") + 1], helper ? "plan" : "default");
      if (helper) assert.equal(args[args.indexOf("--tools") + 1], "");
      child.exitCode = 0;
      await instance.dispose();
    }
  } finally { spawnMock.mock.restore(); rmSync(root, { recursive: true, force: true }); }
});

test("project Claude can dispatch a confirmed plan through the restricted bridge without entering CLI plan mode", async () => {
  const root = mkdtempSync(join(tmpdir(), "cbx-coordinator-"));
  const child = new FakeChild(null);
  let args: string[] = [];
  let prompt!: (name: string, payload: unknown) => Promise<any>;
  const spawnMock = mock.method(childProcess, "spawn", (_exe: any, argv: any) => { args = argv; return child as any; });
  const env = bridge();
  env.bridge.register = (session: any) => {
    prompt = session.call;
    return { key: "project", url: "http://127.0.0.1/test" };
  };
  const names = ["project_threads", "dispatch_threads", "ask_user"].map(t => "mcp__chatterbox_bridge__" + t);
  const instance = new ClaudeDriver({ cwd: root, nativeId: "existing", exePath: "fixture.exe", readOnly: true, bridgeOnly: true }, {
    bridge: env.bridge, bridgeScript: "fixture.js", tmpDir: root, expectedTools: () => names,
    allowedTools: ["mcp__chatterbox_bridge"], tools: [], strictMcp: true,
  }, { emit() {}, nativeId() {}, approve: async () => ({ verdict: "deny", reason: "프로젝트 대화는 작업을 직접 실행할 수 없습니다." }) });
  const input = { tasks: [{ title: "새 작업", message: "확정한 내용 구현" }] };
  const check = async (tool_name: string) => JSON.parse((await prompt("approve", { tool_name, input })).content[0].text);
  try {
    await instance.send({ text: "진행해", attachments: [], noWrites: true });
    assert.deepEqual(await check(names[1]), { behavior: "allow", updatedInput: input });
    for (const tool of names) assert.equal((await check(tool)).behavior, "allow");
    for (const tool of ["Bash", "PowerShell", "Edit", "Read", "mcp__chatterbox_bridge__spawn", names[1] + "_other", "mcp__other__dispatch_threads"])
      assert.equal((await check(tool)).behavior, "deny");
    assert.equal(args[args.indexOf("--permission-mode") + 1], "default");
    assert.equal(args[args.indexOf("--allowedTools") + 1], names.join(","));
    assert.equal(args[args.indexOf("--tools") + 1], "");
    assert.ok(args.includes("--strict-mcp-config"));
    assert.ok(args.includes("--resume"));
  } finally {
    child.exitCode = 0;
    await instance.dispose();
    spawnMock.mock.restore();
    rmSync(root, { recursive: true, force: true });
  }
});

test("an old child exit cannot end a newer child turn", async () => {
  const root = mkdtempSync(join(tmpdir(), "cbx-claude-process-stale-"));
  const env = bridge();
  const first = new FakeChild(0);
  const second = new FakeChild(null);
  let spawned = 0;
  const spawnMock = mock.method(childProcess, "spawn", () => (++spawned === 1 ? first : second) as any);
  try {
    const instance = driver(join(root, "fake-claude.exe"), env, root);
    await instance.send({ text: "first", attachments: [] });
    (instance as any).onLine(JSON.stringify({ type: "result", user_message_uuid: "first" }));
    await instance.send({ text: "second", attachments: [], noWrites: true });
    assert.equal(spawned, 2);
    assert.equal(instance.running, true);
    const eventCount = env.hostEvents.length;

    first.emit("exit", 1);
    first.emit("error", new Error("stale child"));
    assert.equal(instance.running, true);
    assert.equal(env.hostEvents.length, eventCount);

    second.exitCode = 0;
    await instance.dispose();
  } finally {
    spawnMock.mock.restore();
    rmSync(root, { recursive: true, force: true });
  }
});
