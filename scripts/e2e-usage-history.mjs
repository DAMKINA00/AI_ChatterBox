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

try {
  const db = new DatabaseSync(join(data, "chatterbox.db"));
  try {
    db.exec("PRAGMA busy_timeout = 3000;");
    const account = db.prepare("INSERT INTO usage_history_accounts VALUES (?, ?, ?, ?)");
    const sample = db.prepare("INSERT INTO usage_history_samples VALUES (?, ?, ?, ?, ?, NULL)");
    account.run(cli, "claude-2", "claude", "그래프 계정");
    account.run(deepseek, "deepseek", "deepseek", "그래프 API");
    for (const [id, metric, at, value] of [
      [cli, "weekly", latest - 12 * day, 19], [cli, "weekly", latest - 3 * quarter, 82],
      [cli, "weekly", latest - 2 * quarter, 75], [cli, "weekly", latest, 64],
      [cli, "monthly", latest - 3 * quarter, 49], [cli, "monthly", latest - 2 * quarter, 46], [cli, "monthly", latest, 40],
      [deepseek, "USD", latest, 5.125], [deepseek, "CNY", latest, 27],
    ]) sample.run(id, metric, at, at, value);
  } finally { db.close(); }

  await page.getByTestId("usage-history-open").click();
  const dialog = page.getByTestId("usage-history");
  await dialog.getByTestId("usage-history-empty").waitFor();
  const account = dialog.getByRole("combobox", { name: "사용량 기록 계정" });
  const chart = dialog.getByTestId("usage-history-chart");
  const values = dialog.getByTestId("usage-history-values");
  await account.selectOption(cli);
  await values.getByText("64%", { exact: true }).waitFor();
  assert.equal(await values.getByText("40%", { exact: true }).count(), 1);
  assert.equal(await dialog.getByText(/5시간/).count(), 0);
  assert.equal(await dialog.getByRole("button", { name: "최근 7일", exact: true }).getAttribute("aria-pressed"), "true");
  await page.waitForFunction(() => (document.querySelector('[data-testid="usage-history-chart"] canvas')?.width ?? 0) > 300);
  await dialog.screenshot({ path: join(root, "weekly-monthly.png") });

  const canvas = chart.locator("canvas");
  await canvas.press("ArrowLeft");
  await values.getByText("75%", { exact: true }).waitFor();
  await canvas.press("ArrowLeft");
  await canvas.press("ArrowLeft");
  await values.getByText("82%", { exact: true }).waitFor();
  await dialog.getByRole("button", { name: "최근 30일", exact: true }).click();
  await canvas.press("ArrowLeft");
  await canvas.press("ArrowLeft");
  await canvas.press("ArrowLeft");
  await values.getByText("19%", { exact: true }).waitFor();

  await dialog.getByRole("button", { name: "날짜 지정" }).click();
  await dialog.getByLabel("시작 날짜").fill("2020-01-03");
  await dialog.getByLabel("종료 날짜").fill("2020-01-01");
  await dialog.getByRole("alert").getByText("시작 날짜와 종료 날짜를 확인해 주세요.").waitFor();
  await dialog.getByLabel("종료 날짜").fill("2020-01-04");
  await dialog.getByTestId("usage-history-empty").waitFor();

  await dialog.getByRole("button", { name: "최근 7일", exact: true }).click();
  await account.selectOption(deepseek);
  await values.getByText("5.125 USD", { exact: true }).waitFor();
  await dialog.getByRole("button", { name: "CNY", exact: true }).click();
  await values.getByText("27 CNY", { exact: true }).waitFor();
  assert.equal(await values.getByText(/USD/).count(), 0);
  console.log("PASS persisted usage chart, account switch, 7/30-day filters, custom range, keyboard cursor and currency switch");
} finally { await app.close(); }
