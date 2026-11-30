import { createHmac, randomUUID } from "node:crypto";
import type { StatementSync } from "node:sqlite";
import type { Store } from "./db";
import type { CliAccount, CliAccountId } from "../shared/types";
import type { DeepSeekBalance } from "../shared/deepseek";
import type { ProviderUsage } from "../shared/usage";
import { publicAccountLabel } from "../shared/usage-view";
import { QUOTA_METRICS, USAGE_HISTORY_INTERVAL, type UsageHistoryAccount, type UsageHistoryMetric,
  type UsageHistoryPoint, type UsageHistoryQuery, type UsageHistoryResult } from "../shared/usage-history";

type Account = Omit<UsageHistoryAccount, "archived"> & { slot: CliAccountId | "deepseek" };
type Sample = UsageHistoryPoint & { metric: UsageHistoryMetric };

export class UsageHistory {
  private readonly salt: string;
  private readonly upsertAccount: StatementSync;
  private readonly upsertSample: StatementSync;
  private readonly accounts: StatementSync;
  private readonly samples: StatementSync;

  constructor(private readonly store: Store) {
    const { db } = store;
    db.exec(`
      CREATE TABLE IF NOT EXISTS usage_history_accounts (
        id TEXT PRIMARY KEY, slot TEXT NOT NULL, kind TEXT NOT NULL, label TEXT NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS usage_history_samples (
        account TEXT NOT NULL REFERENCES usage_history_accounts(id), metric TEXT NOT NULL,
        bucket INTEGER NOT NULL, observed_at INTEGER NOT NULL, value REAL NOT NULL, reset_at INTEGER,
        PRIMARY KEY (account, metric, bucket)
      ) WITHOUT ROWID;
    `);
    const salt = store.getSetting("usageHistorySalt");
    this.salt = salt || randomUUID();
    if (!salt) store.setSetting("usageHistorySalt", this.salt);
    this.upsertAccount = db.prepare(`INSERT INTO usage_history_accounts (id, slot, kind, label) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET label=excluded.label WHERE label<>excluded.label`);
    this.upsertSample = db.prepare(`INSERT INTO usage_history_samples (account, metric, bucket, observed_at, value, reset_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(account, metric, bucket) DO UPDATE SET observed_at=excluded.observed_at, value=excluded.value, reset_at=excluded.reset_at
      WHERE excluded.observed_at >= observed_at`);
    this.accounts = db.prepare("SELECT id, slot, kind, label FROM usage_history_accounts ORDER BY kind, slot, id");
    this.samples = db.prepare(`SELECT metric, observed_at AS at, value, reset_at AS resetAt FROM usage_history_samples
      WHERE account=? AND metric=? AND bucket BETWEEN ? AND ? AND observed_at >= ? AND observed_at < ? ORDER BY bucket`);
  }

  recordCli(account: CliAccount, usage: ProviderUsage, at: number) {
    if (!account.enabled || usage.error) return;
    const points: Sample[] = [];
    for (const metric of QUOTA_METRICS) {
      const window = usage[metric];
      if (!window || !Number.isFinite(window.usedPercent) || window.usedPercent < 0 || window.usedPercent > 100) continue;
      const reset = window.resetsAt;
      const resetAt = reset && Number.isFinite(reset) && reset > 0 ? Math.trunc(reset < 1e12 ? reset * 1000 : reset) : undefined;
      points.push({ metric, at, value: 100 - window.usedPercent, resetAt });
    }
    this.record(this.cliAccount(account), points);
  }

  recordDeepSeek(balance: DeepSeekBalance, at: number) {
    if (balance.state !== "ready") return;
    const points = balance.balances.flatMap(({ currency, total }) => {
      const value = Number(total);
      return total.trim() && Number.isFinite(value) ? [{ metric: currency, value, at }] : [];
    });
    this.record(this.deepSeekAccount(), points);
  }

  read(query: UsageHistoryQuery, linked: readonly CliAccount[], hasDeepSeek: boolean, remote = false): UsageHistoryResult {
    const current = linked.map(account => this.cliAccount(account));
    if (hasDeepSeek) current.push(this.deepSeekAccount());
    const linkedIds = new Set(current.map(account => account.id));
    const archived = (this.accounts.all() as unknown as Account[]).filter(account => !linkedIds.has(account.id));
    const accounts = [...current, ...archived].map(({ id, kind, label, slot }) => ({ id, kind,
      label: remote && slot !== "deepseek" ? publicAccountLabel(slot, /\b(?:claude|gpt|gemini|grok)-\d+\b/i.test(label) ? "" : label) : label,
      archived: !linkedIds.has(id) }));
    const first = accounts.find(a => a.id === query.account) ?? accounts[0];
    const requested = query.accountIds === undefined ? new Set(first ? [first.id] : []) : new Set(query.accountIds);
    const selected = accounts.filter(account => requested.has(account.id));
    const series = selected.flatMap(({ id, kind }) =>
      (kind === "deepseek" ? ["USD", "CNY"] as const : QUOTA_METRICS).flatMap(metric => {
        const rows = this.samples.all(id, metric, bucket(query.from), bucket(query.to - 1), query.from, query.to) as unknown as Array<UsageHistoryPoint & { resetAt: number | null }>;
        const points = rows.map(({ at, value, resetAt }) => ({ at, value, ...(resetAt === null ? {} : { resetAt }) }));
        return points.length ? [{ accountId: id, metric, points }] : [];
      }));
    const accountIds = selected.map(a => a.id);
    return { accounts, account: accountIds[0] ?? null, accountIds, series };
  }

  private id(slot: Account["slot"], generation: number | string) {
    return createHmac("sha256", this.salt).update(`${slot}:${generation}`).digest("hex").slice(0, 32);
  }

  private cliAccount({ accountId, kind, label, createdAt }: CliAccount): Account {
    return { id: this.id(accountId, createdAt), slot: accountId, kind, label };
  }

  private deepSeekAccount(): Account {
    const connection = this.store.getSetting("deepseekApiKey") ?? "";
    return { id: this.id("deepseek", connection), slot: "deepseek", kind: "deepseek", label: "API 잔고" };
  }

  private record(account: Account, samples: Sample[]) {
    if (!samples.length) return;
    const { db } = this.store;
    db.exec("SAVEPOINT usage_history_sample");
    try {
      this.upsertAccount.run(account.id, account.slot, account.kind, account.label);
      for (const { metric, at, value, resetAt } of samples) this.upsertSample.run(account.id, metric, bucket(at), at, value, resetAt ?? null);
      db.exec("RELEASE usage_history_sample");
    } catch (error) {
      db.exec("ROLLBACK TO usage_history_sample; RELEASE usage_history_sample");
      throw error;
    }
  }
}

const bucket = (at: number) => Math.floor(at / USAGE_HISTORY_INTERVAL) * USAGE_HISTORY_INTERVAL;

/** Sample immediately, then on quarter-hour boundaries. Wake from sleep without backfilling gaps. */
export function startUsageSampling(refresh: () => Promise<void>) {
  let timer: ReturnType<typeof setTimeout>;
  const tick = () => {
    const now = Date.now();
    timer = setTimeout(tick, bucket(now) + USAGE_HISTORY_INTERVAL - now);
    timer.unref();
    void refresh().catch(error => console.warn("Usage sampling failed", error instanceof Error ? error.name : "Error"));
  };
  tick();
  return () => clearTimeout(timer);
}
