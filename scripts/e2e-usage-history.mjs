import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { launch, scratchDir } from "./e2e-lib.mjs";

const root = scratchDir("usage-history");
const data = join(root, "data");
const { app, page } = await launch(data);
const quarter = 15 * 60_000;
const day = 24 * 60 * 60_000;
const latest = Math.floor(Date.now() / quarter) * quarter - quarter;
const cli = "a".repeat(32);
const deepseek = "b".repeat(32);
const other = "c".repeat(32);

try {
  const db = new DatabaseSync(join(data, "chatterbox.db"));
  try {
    db.exec("PRAGMA busy_timeout = 3000;");
    const account = db.prepare("INSERT INTO usage_history_accounts VALUES (?, ?, ?, ?)");
    const sample = db.prepare("INSERT INTO usage_history_samples VALUES (?, ?, ?, ?, ?, NULL)");
    account.run(cli, "claude-2", "claude", "그래프 계정");
    account.run(other, "claude-3", "claude", "그래프 계정");
    account.run(deepseek, "deepseek", "deepseek", "그래프 API");
    for (const [id, metric, at, value] of [
      [cli, "weekly", latest - 12 * day, 19], [cli, "weekly", latest - 3 * quarter, 82],
      [cli, "weekly", latest - 2 * quarter, 75], [cli, "weekly", latest, 64],
      [cli, "monthly", latest - 3 * quarter, 49], [cli, "monthly", latest - 2 * quarter, 46], [cli, "monthly", latest, 40],
      [other, "weekly", latest, 33],
      [deepseek, "USD", latest - 2 * quarter, 5.125], [deepseek, "USD", latest, 12.34], [deepseek, "CNY", latest, 27],
    ]) sample.run(id, metric, at, at, value);
  } finally { db.close(); }

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByTestId("usage-history-open").click();
  const dialog = page.getByTestId("usage-history");
  await dialog.getByTestId("usage-history-empty").waitFor();
  const accounts = dialog.getByTestId("usage-history-accounts");
  const first = accounts.getByRole("checkbox", { name: /그래프 계정.*\(1\)/ });
  const second = accounts.getByRole("checkbox", { name: /그래프 계정.*\(2\)/ });
  const balance = accounts.getByRole("checkbox", { name: /그래프 API/ });
  const chart = dialog.getByTestId("usage-history-chart");
  const values = dialog.getByTestId("usage-history-values");
  const canvas = chart.locator("canvas");
  const tooltip = chart.getByTestId("usage-history-tooltip");
  const layout = () => Promise.all([dialog.boundingBox(), canvas.boundingBox(), values.boundingBox()]);
  await page.evaluate(() => {
    const proto = CanvasRenderingContext2D.prototype;
    const { moveTo, lineTo } = proto;
    const starts = new WeakMap();
    window.usageGapSegments = [];
    proto.moveTo = function (x, y) {
      starts.set(this, [x, y]);
      moveTo.call(this, x, y);
    };
    proto.lineTo = function (x, y) {
      if (this.lineWidth === 1 && this.getLineDash().join(",") === "2,3" && this.canvas.closest('[data-testid="usage-history-chart"]')) {
        window.usageGapSegments.push({ start: starts.get(this), end: [x, y], width: this.canvas.clientWidth });
      }
      lineTo.call(this, x, y);
    };
  });
  await accounts.getByRole("checkbox", { checked: true }).uncheck();
  await dialog.getByText("비교할 계정을 선택해 주세요.", { exact: true }).waitFor();
  await first.check();
  await values.getByText("64%", { exact: true }).waitFor();
  assert.equal(await values.getByText("40%", { exact: true }).count(), 1);
  assert.equal(await dialog.getByText(/5시간/).count(), 0);
  assert.equal(await dialog.getByRole("button", { name: "최근 7일", exact: true }).getAttribute("aria-pressed"), "true");
  await page.waitForFunction(() => (document.querySelector('[data-testid="usage-history-chart"] canvas')?.width ?? 0) > 300);
  assert.ok((await dialog.boundingBox()).width > 1080);
  assert.ok((await accounts.boundingBox()).width >= 260);
  const singleLayout = await layout();
  await second.check();
  await values.getByText("33%", { exact: true }).waitFor();
  await values.getByText("64%", { exact: true }).waitFor();
  const colors = await accounts.locator("label:has(input:checked) [data-history-color]").evaluateAll(dots => dots.map(dot => dot.getAttribute("data-history-color")));
  assert.equal(new Set(colors).size, 2);
  await balance.check();
  await values.getByText("123.4%", { exact: true }).waitFor();
  await values.getByText("$12.34", { exact: true }).waitFor();
  await values.getByText("100% = $10", { exact: true }).waitFor();
  assert.equal(await values.getByText("64%", { exact: true }).count(), 1);
  assert.deepEqual(await layout(), singleLayout, "adding legend rows and CNY controls keeps the chart layout fixed");
  await dialog.screenshot({ path: join(root, "comparison.png") });

  const canvasBox = await canvas.boundingBox();
  await canvas.hover({ position: { x: canvasBox.width - 20, y: 100 } });
  await tooltip.getByText("123.4% · $12.34", { exact: true }).waitFor();
  await tooltip.getByText("33%", { exact: true }).waitFor();
  assert.notEqual(await tooltip.evaluate(el => getComputedStyle(el).backgroundColor), "rgba(0, 0, 0, 0)");
  const tooltipBox = await tooltip.boundingBox();
  assert.ok(tooltipBox.x >= canvasBox.x && tooltipBox.x + tooltipBox.width <= canvasBox.x + canvasBox.width);
  await chart.screenshot({ path: join(root, "hover-readings.png") });
  await accounts.getByText("비교할 계정", { exact: true }).hover();
  await tooltip.waitFor({ state: "detached" });
  await canvas.press("ArrowLeft");
  await values.getByText("75%", { exact: true }).waitFor();
  await values.getByText("51.25%", { exact: true }).waitFor();
  await values.getByText("$5.125", { exact: true }).waitFor();
  await tooltip.getByText("51.25% · $5.125", { exact: true }).waitFor();
  assert.equal(await tooltip.getByText("33%", { exact: true }).count(), 0, "a missing reading stays absent");
  await canvas.press("ArrowLeft");
  await canvas.press("ArrowLeft");
  await values.getByText("82%", { exact: true }).waitFor();
  await dialog.getByRole("button", { name: "최근 30일", exact: true }).click();
  await values.getByText("64%", { exact: true }).waitFor();
  await page.waitForFunction(() => window.usageGapSegments.some(({ start, end, width }) => end[0] - start[0] > 0.35 * width && end[1] < start[1]));
  await canvas.press("ArrowLeft");
  await canvas.press("ArrowLeft");
  await canvas.press("ArrowLeft");
  await values.getByText("19%", { exact: true }).waitFor();
  await tooltip.getByText("19%", { exact: true }).waitFor();
  await first.focus();
  await tooltip.waitFor({ state: "detached" });

  await dialog.getByRole("button", { name: "날짜 지정" }).click();
  await dialog.getByLabel("시작 날짜").fill("2020-01-03");
  await dialog.getByLabel("종료 날짜").fill("2020-01-01");
  await dialog.getByRole("alert").getByText("시작 날짜와 종료 날짜를 확인해 주세요.").waitFor();
  await dialog.getByLabel("종료 날짜").fill("2020-01-04");
  await dialog.getByTestId("usage-history-empty").waitFor();

  await dialog.getByRole("button", { name: "최근 7일", exact: true }).click();
  await dialog.getByRole("button", { name: "CNY 잔고", exact: true }).click();
  await values.getByText("27 CNY", { exact: true }).waitFor();
  assert.equal(await values.getByTestId("usage-history-usd-scale").count(), 0);
  await dialog.getByRole("button", { name: "잔여량 비교", exact: true }).click();
  await second.uncheck();
  await values.getByText("64%", { exact: true }).waitFor();
  await values.getByText("33%", { exact: true }).waitFor({ state: "detached" });
  assert.equal(await values.getByText("33%", { exact: true }).count(), 0);
  await page.setViewportSize({ width: 420, height: 760 });
  const mobile = await dialog.boundingBox();
  assert.ok(mobile.x >= 0 && mobile.x + mobile.width <= 420 && mobile.height < 760);
  console.log("PASS stable layout, missing-data connectors, hover readings, account colors, filters, USD and CNY balances");
} finally { await app.close(); }
