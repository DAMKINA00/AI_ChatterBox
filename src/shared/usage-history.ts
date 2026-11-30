import type { CliAccountKind } from "./types";

export const USAGE_HISTORY_INTERVAL = 15 * 60_000;
export const USAGE_HISTORY_DAY = 24 * 60 * 60_000;
export const QUOTA_METRICS = ["weekly", "monthly"] as const;
export type UsageHistoryMetric = typeof QUOTA_METRICS[number] | "USD" | "CNY";
export type UsageHistoryKind = CliAccountKind | "deepseek";

export interface UsageHistoryQuery { from: number; to: number; account?: string; accountIds?: string[] }
export interface UsageHistoryAccount { id: string; kind: UsageHistoryKind; label: string; archived: boolean }
export interface UsageHistoryPoint { at: number; value: number; resetAt?: number }
export interface UsageHistorySeries { accountId: string; metric: UsageHistoryMetric; points: UsageHistoryPoint[] }
export interface UsageHistoryResult {
  accounts: UsageHistoryAccount[];
  account: string | null;
  accountIds: string[];
  series: UsageHistorySeries[];
}

export function parseUsageHistoryQuery(value: unknown): UsageHistoryQuery | undefined {
  if (!value || typeof value !== "object") return;
  const { from, to, account, accountIds } = value as Partial<UsageHistoryQuery>;
  if (typeof from !== "number" || typeof to !== "number" || !Number.isSafeInteger(from) || !Number.isSafeInteger(to)
    || from < 0 || to <= from || to > 253402300800000 || (account !== undefined && !validId(account))
    || (accountIds !== undefined && (!Array.isArray(accountIds) || !accountIds.every(validId)))) return;
  return { from, to, account, ...(accountIds === undefined ? {} : { accountIds: [...new Set(accountIds)] }) };
}

function validId(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{32}$/.test(value); }
