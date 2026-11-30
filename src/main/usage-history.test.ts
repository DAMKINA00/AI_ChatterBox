import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Store } from "./db";
import { startUsageSampling, UsageHistory } from "./usage-history";
import { USAGE_HISTORY_INTERVAL } from "../shared/usage-history";
import type { CliAccount } from "../shared/types";

const at = Date.UTC(2026, 10, 30, 0);
const account: CliAccount = { accountId: "gpt-2", kind: "gpt", label: "fixture@example.invalid", configDir: "never-exposed", enabled: true, createdAt: at - 1 };

test("usage history survives restart and saves one fresh weekly or monthly reading per quarter", t => {
  const dir = mkdtempSync(join(tmpdir(), "cbx-usage-history-"));
  const file = join(dir, "history.db");
  let store = new Store(file);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  let history = new UsageHistory(store);
  history.recordCli(account, { weekly: { usedPercent: 21, resetsAt: at / 1000 }, fiveHour: { usedPercent: 99 }, monthly: { usedPercent: 40 } }, at + 10);
  history.recordCli(account, { weekly: { usedPercent: 24 } }, at + 60);
  history.recordCli(account, { weekly: { usedPercent: 15 } }, at + 30);
  history.recordCli(account, { weekly: { usedPercent: 100 }, error: "failed response" }, at + USAGE_HISTORY_INTERVAL);
  history.recordCli({ ...account, enabled: false }, { weekly: { usedPercent: 100 } }, at + USAGE_HISTORY_INTERVAL);
  history.recordCli(account, { fiveHour: { usedPercent: 5 } }, at + USAGE_HISTORY_INTERVAL);
  history.recordCli(account, { weekly: { usedPercent: 8 } }, at + 2 * USAGE_HISTORY_INTERVAL);
  const query = { from: at, to: at + 3 * USAGE_HISTORY_INTERVAL };
  const initial = history.read(query, [account], false);
  const accountId = initial.account!;
  assert.deepEqual(initial.series, [
    { accountId, metric: "weekly", points: [{ at: at + 60, value: 76 }, { at: at + 2 * USAGE_HISTORY_INTERVAL, value: 92 }] },
    { accountId, metric: "monthly", points: [{ at: at + 10, value: 60 }] },
  ]);
  store.close();
  store = new Store(file);
  history = new UsageHistory(store);
  assert.deepEqual(history.read(query, [account], false), initial);
  assert.deepEqual(history.read({ ...query, from: at + 61 }, [account], false).series, [
    { accountId, metric: "weekly", points: [{ at: at + 2 * USAGE_HISTORY_INTERVAL, value: 92 }] },
  ]);
  const remote = history.read({ ...query, account: accountId }, [{ ...account, createdAt: at }], false, true);
  assert.equal(remote.account, accountId);
  assert.equal(remote.accounts[1].archived, true);
  assert.notEqual(remote.accounts[0].id, accountId);
  assert.ok(remote.accounts.every(a => a.label === "계정 2"));
  assert.doesNotMatch(JSON.stringify(remote), /gpt-2|fixture@|never-exposed/);
});

test("DeepSeek currencies and replaced API connections stay separate", () => {
  const store = new Store(":memory:");
  try {
    const history = new UsageHistory(store);
    store.setSetting("deepseekApiKey", "fixture encrypted data A");
    history.recordDeepSeek({ state: "ready", balances: [
      { currency: "USD", total: "1.2345", granted: "0", toppedUp: "1.2345" },
      { currency: "CNY", total: "5.67", granted: "0", toppedUp: "5.67" },
    ] }, at);
    const query = { from: at, to: at + 1 };
    const initial = history.read(query, [], true);
    const accountId = initial.account!;
    assert.deepEqual(initial.series, [
      { accountId, metric: "USD", points: [{ at, value: 1.2345 }] }, { accountId, metric: "CNY", points: [{ at, value: 5.67 }] },
    ]);
    store.setSetting("deepseekApiKey", "fixture encrypted data B");
    assert.deepEqual(history.read(query, [], true).series, []);
    assert.equal(history.read({ ...query, account: initial.account! }, [], true).accounts[1].archived, true);
    assert.deepEqual(history.read({ ...query, account: initial.account! }, [], true).series, initial.series);
  } finally { store.close(); }
});

test("comparison returns separate series for every checked account; clearing the selection returns no series", () => {
  const store = new Store(":memory:");
  try {
    const history = new UsageHistory(store);
    const other: CliAccount = { ...account, accountId: "gpt-3", createdAt: at - 2 };
    history.recordCli(account, { weekly: { usedPercent: 32 } }, at);
    history.recordCli(other, { weekly: { usedPercent: 49 } }, at);
    const query = { from: at, to: at + 1 };
    const linked = [account, other];
    const catalogue = history.read(query, linked, false);
    const ids = catalogue.accounts.map(a => a.id);
    const both = history.read({ ...query, accountIds: [...ids, ids[0], "0".repeat(32)] }, linked, false);
    assert.deepEqual(both.accountIds, ids);
    assert.deepEqual(both.series.map(s => [s.accountId, s.metric, s.points[0].value]), [[ids[0], "weekly", 68], [ids[1], "weekly", 51]]);
    const cleared = history.read({ ...query, accountIds: [] }, linked, false);
    assert.deepEqual(cleared, { accounts: catalogue.accounts, account: null, accountIds: [], series: [] });
  } finally { store.close(); }
});

test("background sampling starts immediately, then follows the wall-clock quarter and stops cleanly", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: at + 60_000 });
  const observed: number[] = [];
  const stop = startUsageSampling(async () => { observed.push(Date.now()); });
  t.mock.timers.tick(USAGE_HISTORY_INTERVAL - 60_001);
  assert.deepEqual(observed, [at + 60_000]);
  t.mock.timers.tick(1);
  assert.deepEqual(observed, [at + 60_000, at + USAGE_HISTORY_INTERVAL]);
  stop();
  t.mock.timers.tick(USAGE_HISTORY_INTERVAL);
  assert.equal(observed.length, 2);
});
