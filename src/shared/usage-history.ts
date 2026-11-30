import type { CliAccountKind } from "./types";

export const USAGE_HISTORY_INTERVAL = 15 * 60_000;
export const USAGE_HISTORY_DAY = 24 * 60 * 60_000;
export const QUOTA_METRICS = ["weekly", "monthly"] as const;
export type UsageHistoryMetric = typeof QUOTA_METRICS[number] | "USD" | "CNY";
export type UsageHistoryKind = CliAccountKind | "deepseek";

export interface UsageHistoryQuery { from: number; to: number; account?: string }
export interface UsageHistoryAccount { id: string; kind: UsageHistoryKind; label: string; archived: boolean }
export interface UsageHistoryPoint { at: number; value: number; resetAt?: number }
export interface UsageHistorySeries { metric: UsageHistoryMetric; points: UsageHistoryPoint[] }
export interface UsageHistoryResult {
  accounts: UsageHistoryAccount[];
  account: string | null;
  series: UsageHistorySeries[];
}

export function parseUsageHistoryQuery(value: unknown): UsageHistoryQuery | undefined {
  if (!value || typeof value !== "object") return;
  const { from, to, account } = value as Partial<UsageHistoryQuery>;
  if (typeof from !== "number" || typeof to !== "number" || !Number.isSafeInteger(from) || !Number.isSafeInteger(to)
    || from < 0 || to <= from || to > 253402300800000 || (account !== undefined && (typeof account !== "string" || !/^[a-f0-9]{32}$/.test(account)))) return;
  return { from, to, account };
}
