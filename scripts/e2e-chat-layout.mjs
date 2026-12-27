// Stored timeline layout verification. Seeded events use fixed historical timestamps;
// no model or worker is started. Run after the production build.
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULTS, launch, makeChecks, root, scratchDir } from "./e2e-lib.mjs";

const { check, finish } = makeChecks();
const base = scratchDir("e2e-chat-layout");
const data = join(base, "data");
const workspace = join(base, "workspace");
const dbFile = join(data, "chatterbox.db");
const artifactPath = join(workspace, "결과 폴더", "사진 목록.txt");
const userAt = Date.UTC(2024, 1, 3, 4, 5, 6);
const agentAt = Date.UTC(2024, 1, 3, 4, 6, 7);

mkdirSync(join(data), { recursive: true });
mkdirSync(join(workspace, "결과 폴더"), { recursive: true });
writeFileSync(artifactPath, "chat layout artifact\n");

function seedDatabase() {
  const source = readFileSync(join(root, "src", "main", "db.ts"), "utf8");
  const schema = source.match(/const SCHEMA = `([\s\S]*?)`;/)?.[1];
  if (!schema) throw new Error("could not read the current SQLite schema");

  const db = new DatabaseSync(dbFile);
  try {
    db.exec(schema);
    const settings = {
      ...DEFAULTS,
      claudeStrengths: "layout test",
      claudeCautions: "layout test",
      gptStrengths: "layout test",
      gptCautions: "layout test",
      geminiStrengths: "layout test",
      geminiCautions: "layout test",
      geminiModel: "",
      orchestratorEffort: "xhigh",
      claudeEffort: "auto",
      codexEffort: "auto",
      geminiEffort: "auto",
      approvalMode: "orchestrator",
      delegateHighRisk: false,
      maxClaudeWorkers: 2,
      maxGptWorkers: 2,
      maxGeminiWorkers: 1,
    };
    db.prepare("INSERT INTO projects (id, name, folder, settings_json, created_at, archived) VALUES (?, ?, ?, ?, ?, 0)").run(
      1,
      "포트폴리오",
      workspace,
      JSON.stringify(settings),
      userAt,
    );
    db.prepare("INSERT INTO chats (id, project_id, title, status, unread, archived, created_at, last_active_at) VALUES (?, 1, ?, 'idle', 0, 0, ?, ?)").run(
      1,
      "포트폴리오 정리",
      userAt,
      agentAt,
    );
    const event = db.prepare("INSERT INTO chat_events (id, chat_id, node, role, ts, type, payload_json) VALUES (?, 1, 'orch', ?, ?, ?, ?)");
    event.run(1, null, userAt, "user", JSON.stringify({ type: "user", text: "사진을 원본과 웹용으로 나눠서 정리해줘.", attachments: [] }));
    const emit = (id, at, ev) => event.run(id, "orch", at, ev.type, JSON.stringify(ev));
    emit(2, userAt + 500, { type: "dispatch", mode: "direct", reason: "사진 파일 정리", instructionId: 1 });
    emit(3, userAt + 1000, { type: "tool_call", id: "read", name: "Read", input: "index.csv" });
    emit(4, userAt + 2000, { type: "tool_result", id: "read", ok: true, output: "ok" });
    emit(5, agentAt, { type: "text", text: [
      "사진 **18장 모두 정리했습니다.** 원본 파일은 그대로 두고 웹용 사본만 긴 변 기준 1600px로 줄였습니다.",
      "[사진 비교 페이지](<결과 폴더/index.html>)",
      "| 결과 | 수량 | 저장 위치 |\n| --- | ---: | --- |\n| 원본 사진 | 18장 | [원본](<결과 폴더/원본/>) |\n| 웹용 사본 | 18장 | [웹용](<결과 폴더/웹용/>) |",
      "- 촬영 날짜와 카메라 정보는 유지했습니다.\n- 웹용 사진은 `WebP` 형식으로 저장했습니다.",
    ].join("\n\n") });
    emit(6, agentAt + 1, { type: "artifacts", paths: [artifactPath, ...["검사 결과.csv", "사진 정보.csv", "분류 기준.txt", "작업 요약.txt"].map(name => join(workspace, name))] });
    emit(7, agentAt + 2, { type: "turn_end", ok: true });
  } finally {
    db.close();
  }
}

function localClock(at) {
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

let app;
try {
  seedDatabase();
  const launched = await launch(data);
  app = launched.app;
  const page = launched.page;
  await app.evaluate(({ ipcMain }) => {
    for (const channel of ["cli:info", "models:list", "usage:get"]) ipcMain.removeHandler(channel);
    ipcMain.handle("cli:info", () => ["claude", "codex", "gemini", "grok", "deepseek"].map(agent => ({ agent, path: "fixture-" + agent, authStatus: "authenticated" })));
    ipcMain.handle("models:list", () => []);
    ipcMain.handle("usage:get", () => ({}));
  });
  await page.reload();
  await page.getByTestId("sidebar").waitFor();
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.locator('[data-testid="chat-node"][data-chat-id="1"] [role="treeitem"]').click();
  await page.waitForSelector('[data-testid="timeline"]');
  await page.waitForSelector('[data-testid="agent-message"]');

  const userTime = page.locator('[data-testid="user-message"] [data-testid="item-time"]');
  const agentTime = page.locator('[data-testid="agent-message"] [data-testid="item-time"]');
  check("user row keeps the stored local HH:mm", (await userTime.textContent()) === localClock(userAt));
  check("agent row keeps the stored local HH:mm", (await agentTime.textContent()) === localClock(agentAt));
  check("times expose full local dates in title", (await userTime.getAttribute("title"))?.includes("2024") && (await agentTime.getAttribute("title"))?.includes("2024"));
  check("master answers have no avatar column", !(await page.locator('[data-testid="agent-message"] img[data-testid="agent-avatar"]').count()));
  const prompt = await page.locator(".chat-bubble").boundingBox();
  const column = await page.locator(".chat-answer").boundingBox();
  check("user bubble is aligned to the right edge of the reading column", prompt && column && prompt.x > column.x && Math.abs(prompt.x + prompt.width - column.x - column.width) < 2);
  check("markdown table includes folder links", await page.locator(".chat-table tbody .chat-file-link").count() === 2);
  const work = page.getByTestId("task-list-toggle");
  check("completed work starts folded with recorded elapsed time", await work.getAttribute("aria-expanded") === "false" && (await work.innerText()).includes("1분 1초 작업함"));
  await work.click();
  check("dispatch detail remains available in the main timeline", await page.getByText(/사진 파일 정리/).isVisible());
  await work.click();
  check("role dots are absent from rendered timeline rows", (await page.locator('[data-testid="timeline"] .bg-orch, [data-testid="timeline"] .bg-claude, [data-testid="timeline"] .bg-gpt, [data-testid="timeline"] .bg-gemini').count()) === 0);
  check("artifact paths remain visible as file links", (await page.locator('[data-testid="artifacts"]').count()) === 1 && (await page.getByRole("button", { name: "사진 목록.txt" }).count()) === 1);
  const results = page.getByTestId("artifacts");
  check("long result list starts compact", await results.locator(".chat-file-link").count() === 4);
  await results.getByText("1개 더 보기").click();
  check("remaining files can be reached", await results.locator(".chat-file-link").count() === 5);
  await results.getByText("접기").click();
  const file = page.locator(".chat-answer .chat-file-link").first();
  check("local path label is decoded", (await file.getAttribute("title")).includes("결과 폴더/index.html"));
  await file.click();
  check("copy path is accessible alongside file actions", await page.getByText("경로 복사", { exact: true }).isVisible());
  await page.keyboard.press("Escape");
  check("role dots are absent from header and sidebar", await page.locator('.size-2.rounded-full.bg-orch, .size-2.rounded-full.bg-claude, .size-2.rounded-full.bg-gpt, .size-2.rounded-full.bg-gemini').count() === 0);
  const row = await page.locator('[data-testid="agent-message"]').boundingBox(), time = await agentTime.boundingBox();
  check("saved time stays inside the response", row && time && time.x >= row.x && time.x + time.width <= row.x + row.width);
  await page.mouse.move(2, 2);
  console.log("Layout evidence", base);
  await page.screenshot({ path: join(base, "conversation-dark.png") });
  await page.getByRole("button", { name: "테마 전환" }).click();
  await page.screenshot({ path: join(base, "conversation-light.png") });
  await page.locator(".chat-conversation").first().screenshot({ path: join(base, "reading-column.png") });
  await page.locator('[data-testid="chat-node"][data-chat-id="1"] button[aria-label="펼치기"]').click();
  await page.getByText("마스터 대화", { exact: true }).first().click();
  await page.getByTestId("task-list-toggle").click();
  check("master timeline includes successful tool details", await page.getByTestId("tool-card").count() === 1);
  const chat = await page.evaluate(async () => (await window.chatterbox.listChats(1))[0]);
  await app.evaluate(({ ipcMain, BrowserWindow }, chat) => {
    globalThis.layoutSends = [];
    ipcMain.removeHandler("chats:send");
    ipcMain.handle("chats:send", (_e, id, text, attachments, delivery) => { globalThis.layoutSends.push({ id, text, attachments, delivery }); });
    BrowserWindow.getAllWindows()[0].webContents.send("chat:updated", { ...chat, status: "working" });
  }, chat);
  await page.getByRole("textbox", { name: "메시지 입력" }).fill("immediate click");
  await page.locator('[data-testid="send"]').click();
  await page.getByRole("textbox", { name: "메시지 입력" }).fill("next step");
  await page.locator('[data-testid="send-next"]').click();
  await page.getByRole("textbox", { name: "메시지 입력" }).fill("immediate keyboard");
  await page.getByRole("textbox", { name: "메시지 입력" }).press("Control+Enter");
  const sends = await app.evaluate(() => globalThis.layoutSends);
  check("composer sends immediate, next-step and Ctrl+Enter modes", JSON.stringify(sends.map((s) => s.delivery)) === JSON.stringify(["now", "next", "now"]));
  await page.setViewportSize({ width: 900, height: 900 });
  check("compact window keeps both send controls visible", await page.locator('[data-testid="send-next"]').isVisible() && await page.locator('[data-testid="send"]').isVisible());
  check("compact window has no horizontal document overflow", await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await page.screenshot({ path: join(base, "conversation-compact.png") });
  await app.close();
  app = undefined;
  const reopened = await launch(data);
  app = reopened.app;
  await reopened.page.locator('[data-testid="chat-node"][data-chat-id="1"] [role="treeitem"]').click();
  check("restart retains historical message time", await reopened.page.locator('[data-testid="agent-message"] [data-testid="item-time"]').getAttribute("datetime") === new Date(agentAt).toISOString());
} catch (error) {
  check("chat layout e2e completed", false, error instanceof Error ? error.stack ?? error.message : String(error));
} finally {
  await app?.close().catch(() => undefined);
}

finish();
