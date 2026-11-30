import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { CalendarDays, ChartNoAxesCombined, Loader2, RotateCw } from "lucide-react";
import { USAGE_HISTORY_DAY, USAGE_HISTORY_INTERVAL, type UsageHistoryMetric, type UsageHistoryQuery, type UsageHistoryResult,
  type UsageHistorySeries } from "../../../shared/usage-history";
import { WORKER_KIND_LABEL } from "../../../shared/types";
import { api, cn, errorMessage } from "../lib/utils";
import { Button, Dialog, DialogContent, Input } from "./ui";

const PRESETS = [1, 7, 30, 90] as const;
type Preset = typeof PRESETS[number] | "custom";
const LABEL: Record<UsageHistoryMetric, string> = { weekly: "주간 잔여량", monthly: "월간 잔여량", USD: "USD 잔고", CNY: "CNY 잔고" };
const COLOR: Record<UsageHistoryMetric, [light: string, dark: string]> = {
  weekly: ["#087f72", "#5be1c8"], monthly: ["#6445b9", "#baa2ff"], USD: ["#087f72", "#5be1c8"], CNY: ["#946000", "#ffd182"],
};
const TIME = new Intl.DateTimeFormat("ko-KR", { dateStyle: "medium", timeStyle: "short" });
const NUMBER = new Intl.NumberFormat("ko-KR", { maximumFractionDigits: 4 });
const padding = { left: 54, right: 18, top: 18, bottom: 34 };
const byBucket = (at: number) => Math.floor(at / USAGE_HISTORY_INTERVAL);
const isQuota = (metric: UsageHistoryMetric) => metric === "weekly" || metric === "monthly";
const formatValue = (value: number, metric: UsageHistoryMetric) => `${NUMBER.format(value)}${isQuota(metric) ? "%" : ` ${metric}`}`;

function localDate(at: number) {
  const d = new Date(at);
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")].join("-");
}

export function UsageHistoryDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const [preset, setPreset] = useState<Preset>(7);
  const [now, setNow] = useState(Date.now);
  const [fromDate, setFromDate] = useState(() => localDate(Date.now() - 6 * USAGE_HISTORY_DAY));
  const [toDate, setToDate] = useState(() => localDate(Date.now()));
  const [account, setAccount] = useState<string>();
  const [currency, setCurrency] = useState<UsageHistoryMetric>();
  const [result, setResult] = useState<UsageHistoryResult>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const query = useMemo<UsageHistoryQuery | undefined>(() => {
    if (preset !== "custom") return { from: now - preset * USAGE_HISTORY_DAY, to: now + 1, account };
    const from = new Date(`${fromDate}T00:00:00`);
    const to = new Date(`${toDate}T00:00:00`);
    to.setDate(to.getDate() + 1);
    return Number.isFinite(from.getTime()) && to > from ? { from: from.getTime(), to: to.getTime(), account } : undefined;
  }, [account, fromDate, now, preset, toDate]);

  useEffect(() => {
    if (!open) return;
    setNow(Date.now());
    const clock = setInterval(() => setNow(Date.now()), USAGE_HISTORY_INTERVAL);
    return () => clearInterval(clock);
  }, [open]);

  useEffect(() => {
    if (!open || !query) return;
    let current = true;
    setBusy(true);
    setError("");
    void api.usageHistory(query).then(data => { if (current) setResult(data); }, e => {
      if (current) setError(errorMessage(e));
    }).finally(() => { if (current) setBusy(false); });
    return () => { current = false; };
  }, [open, query]);

  const currencies = result?.series.filter(s => !isQuota(s.metric)) ?? [];
  const shownCurrency = currencies.find(s => s.metric === currency) ?? currencies[0];
  const series = shownCurrency ? [shownCurrency] : result?.series ?? [];
  const latest = series.length ? Math.max(...series.map(s => s.points.at(-1)!.at)) : undefined;
  const inputStyle = "h-9 rounded-md border bg-background px-2.5 text-[13px] text-foreground outline-none focus:border-primary";

  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent title="계정별 사용량 기록" description="15분 단위로 저장한 주간·월간 잔여량과 API 잔고" className="w-[min(880px,calc(100vw-24px))] gap-5 p-4 sm:p-6" data-testid="usage-history">
      <div className="flex flex-wrap items-end gap-x-4 gap-y-2.5">
        <label className="grid min-w-40 flex-1 gap-1 text-[12px] font-medium text-muted-foreground">
          계정
          <select className={inputStyle} value={account ?? result?.account ?? ""} aria-label="사용량 기록 계정"
            onChange={e => { setAccount(e.target.value); setCurrency(undefined); }}>
            {!result?.accounts.length && <option value="">{busy ? "계정 확인 중…" : "연결된 계정 없음"}</option>}
            {result?.accounts.map(a => <option key={a.id} value={a.id}>{WORKER_KIND_LABEL[a.kind]} · {a.label}{a.archived ? " · 과거 연결" : ""}</option>)}
          </select>
        </label>
        <div className="grid gap-1 text-[12px] font-medium text-muted-foreground">
          <span>조회 기간</span>
          <div className="flex flex-wrap gap-1" role="group" aria-label="조회 기간">
            {[...PRESETS, "custom" as const].map(value => <Button key={value} type="button" size="sm"
              variant={preset === value ? "default" : "outline"} aria-pressed={preset === value}
              onClick={() => { setNow(Date.now()); setPreset(value); }}>{value === "custom" ? <><CalendarDays /> 날짜 지정</> : `최근 ${value}일`}</Button>)}
          </div>
        </div>
        <Button variant="outline" size="icon-sm" aria-label="기록 다시 조회" title="기록 다시 조회" disabled={busy || !query} onClick={() => setNow(Date.now())}><RotateCw /></Button>
      </div>
      {preset === "custom" && <div className="flex flex-wrap items-center gap-2" data-testid="usage-history-custom">
        <Input type="date" aria-label="시작 날짜" value={fromDate} onChange={e => setFromDate(e.target.value)} className="w-40" />
        <span className="text-muted-foreground">–</span>
        <Input type="date" aria-label="종료 날짜" value={toDate} onChange={e => setToDate(e.target.value)} className="w-40" />
      </div>}
      {!query ? <div role="alert" className="text-[13px] text-destructive">시작 날짜와 종료 날짜를 확인해 주세요.</div>
        : error ? <div role="alert" className="rounded-lg border border-destructive/30 p-4 text-[13px] text-destructive">{error}</div>
        : busy ? <div className="grid min-h-56 place-items-center rounded-lg border text-muted-foreground" role="status"><Loader2 className="size-5 animate-spin" aria-label="기록 조회 중" /></div>
        : !series.length ? <div className="grid min-h-56 place-content-center justify-items-center gap-1 rounded-lg border bg-background px-5 text-center" data-testid="usage-history-empty">
          <ChartNoAxesCombined className="mb-1 size-7 text-muted-foreground" />
          <p className="text-[14px] font-medium">이 기간에 기록된 사용량이 없습니다.</p>
          <p className="text-[12px] text-muted-foreground">앱이 실행 중일 때 연결된 계정의 조회값이 쌓입니다.</p>
        </div> : <div className="min-w-0 space-y-2" aria-busy={busy}>
          {currencies.length > 1 && <div className="flex gap-1" role="group" aria-label="잔고 통화">
            {currencies.map(s => <Button key={s.metric} variant={s === shownCurrency ? "default" : "outline"} size="xs"
              aria-pressed={s === shownCurrency} onClick={() => setCurrency(s.metric)}>{s.metric}</Button>)}
          </div>}
          <HistoryChart series={series} from={query.from} to={Math.min(query.to, now + 1)} />
          {latest !== undefined && <p className="text-right text-[11px] text-muted-foreground">마지막 기록 {TIME.format(latest)}</p>}
        </div>}
    </DialogContent>
  </Dialog>;
}

function nearest(values: number[], target: number) {
  let lo = 0, hi = values.length - 1;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (values[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo > 0 && target - values[lo - 1] < values[lo] - target ? lo - 1 : lo;
}

function HistoryChart({ series, from, to }: { series: UsageHistorySeries[]; from: number; to: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [width, setWidth] = useState(0);
  const [dark, setDark] = useState(() => document.documentElement.classList.contains("dark"));
  const [cursor, setCursor] = useState<number>();
  const height = 260;
  const quota = isQuota(series[0].metric);
  const groups = useMemo(() => new Map(series.map(s => [s.metric, new Map(s.points.map(p => [byBucket(p.at), p]))])), [series]);
  const times = useMemo(() => [...new Set(series.flatMap(s => s.points.map(p => p.at)))].sort((a, b) => a - b), [series]);
  const at = cursor === undefined ? times.at(-1)! : times[Math.min(cursor, times.length - 1)];
  const range = Math.max(1, to - from);
  const plotWidth = Math.max(1, width - padding.left - padding.right);
  const x = (timestamp: number) => padding.left + (timestamp - from) * plotWidth / range;

  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    const watch = new ResizeObserver(([entry]) => setWidth(Math.floor(entry.contentRect.width)));
    watch.observe(el);
    const theme = new MutationObserver(() => setDark(document.documentElement.classList.contains("dark")));
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => { watch.disconnect(); theme.disconnect(); };
  }, []);

  useLayoutEffect(() => {
    const el = canvas.current;
    if (!el || !width) return;
    const scale = window.devicePixelRatio || 1;
    el.width = Math.round(width * scale);
    el.height = Math.round(height * scale);
    const ctx = el.getContext("2d");
    if (!ctx) return;
    ctx.scale(scale, scale);
    const bottom = height - padding.bottom;
    const plotHeight = bottom - padding.top;
    let max = 100, min = 0;
    if (!quota) {
      max = 0;
      for (const seriesItem of series) for (const point of seriesItem.points) {
        max = Math.max(max, point.value);
        min = Math.min(min, point.value);
      }
      const units = Math.max(0.01, (max - min) / 4);
      const step = Math.pow(10, Math.floor(Math.log10(units)));
      const tick = Math.ceil(units / step) * step;
      min = Math.floor(min / tick) * tick;
      max = Math.max(min + 4 * tick, Math.ceil(max / tick) * tick);
    }
    const y = (value: number) => bottom - ((value - min) / (max - min)) * plotHeight;
    ctx.font = "11px system-ui";
    ctx.fillStyle = dark ? "#aab4c7" : "#58647a";
    ctx.strokeStyle = dark ? "#344057" : "#d9e0ea";
    ctx.textAlign = "right";
    for (let i = 0; i <= 4; i++) {
      const value = min + i * (max - min) / 4;
      const line = y(value);
      ctx.beginPath(); ctx.moveTo(padding.left, line); ctx.lineTo(width - padding.right, line); ctx.stroke();
      ctx.fillText(`${NUMBER.format(value)}${quota ? "%" : ""}`, padding.left - 7, line + 4);
    }
    const tickCount = width < 480 ? 3 : 5;
    const labelTime = new Intl.DateTimeFormat("ko-KR", range <= 2 * USAGE_HISTORY_DAY
      ? { month: "numeric", day: "numeric", hour: "numeric" } : { month: "numeric", day: "numeric" });
    for (let i = 0; i < tickCount; i++) {
      const stamp = from + (i / (tickCount - 1)) * range;
      ctx.textAlign = i === 0 ? "left" : i === tickCount - 1 ? "right" : "center";
      ctx.fillText(labelTime.format(stamp), x(stamp), bottom + 20);
    }
    ctx.save();
    ctx.beginPath(); ctx.rect(padding.left - 4, padding.top - 4, plotWidth + 8, plotHeight + 8); ctx.clip();
    for (const { metric, points } of series) {
      const color = COLOR[metric][dark ? 1 : 0];
      ctx.strokeStyle = ctx.fillStyle = color;
      ctx.lineWidth = 2;
      ctx.beginPath();
      points.forEach((point, i) => {
        const px = x(point.at), py = y(point.value);
        if (i && byBucket(point.at) - byBucket(points[i - 1].at) <= 1) ctx.lineTo(px, py);
        else ctx.moveTo(px, py);
      });
      ctx.stroke();
      points.forEach((point, i) => {
        const isolated = (i === 0 || byBucket(point.at) - byBucket(points[i - 1].at) > 1)
          && (i === points.length - 1 || byBucket(points[i + 1].at) - byBucket(point.at) > 1);
        if (!isolated) return;
        ctx.beginPath(); ctx.arc(x(point.at), y(point.value), 2.7, 0, 2 * Math.PI); ctx.fill();
      });
    }
    if (cursor !== undefined) {
      ctx.strokeStyle = dark ? "#b0bbd0" : "#697892";
      ctx.lineWidth = 1; ctx.setLineDash([4, 3]);
      ctx.beginPath(); ctx.moveTo(x(at), padding.top); ctx.lineTo(x(at), bottom); ctx.stroke();
    }
    ctx.restore();
  });

  return <div className="min-w-0 rounded-xl border bg-background px-3 pt-2.5" data-testid="usage-history-chart">
    <div className="flex flex-wrap gap-x-4 gap-y-1 px-1 text-[12px]" aria-label="그래프 범례">
      {series.map(s => <span key={s.metric} className="inline-flex items-center gap-1.5"><span className="size-2.5 rounded-full" style={{ backgroundColor: COLOR[s.metric][dark ? 1 : 0] }} />{LABEL[s.metric]}</span>)}
    </div>
    <canvas ref={canvas} className={cn("block h-[260px] w-full rounded outline-none focus-visible:ring-1 focus-visible:ring-primary", times.length > 1 && "cursor-crosshair")}
      tabIndex={0} aria-label="잔여 사용량 그래프. 방향키로 기록 시점을 이동할 수 있습니다."
      onPointerMove={e => {
        const local = e.clientX - e.currentTarget.getBoundingClientRect().left;
        setCursor(nearest(times, from + (local - padding.left) * range / plotWidth));
      }} onPointerLeave={() => setCursor(undefined)}
      onKeyDown={e => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        setCursor(index => Math.max(0, Math.min(times.length - 1, (index ?? times.length - 1) + (e.key === "ArrowLeft" ? -1 : 1))));
      }} />
    <div className="flex min-h-10 flex-wrap items-center gap-x-4 gap-y-1 border-t px-1 py-2 text-[12px]" data-testid="usage-history-values">
      <time className="text-muted-foreground" dateTime={new Date(at).toISOString()}>{TIME.format(at)}</time>
      {series.map(({ metric }) => {
        const point = groups.get(metric)?.get(byBucket(at));
        return point && <div key={metric} className="tabular-nums" title={point.resetAt ? `초기화 ${TIME.format(point.resetAt)}` : undefined}>
          <span className="mr-1.5 text-muted-foreground">{LABEL[metric]}</span><strong>{formatValue(point.value, metric)}</strong>
        </div>;
      })}
    </div>
  </div>;
}
