import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CalendarDays, ChartNoAxesCombined, Loader2, RotateCw } from "lucide-react";
import { USAGE_HISTORY_DAY, USAGE_HISTORY_INTERVAL, type UsageHistoryAccount, type UsageHistoryMetric, type UsageHistoryQuery, type UsageHistoryResult,
  type UsageHistorySeries } from "../../../shared/usage-history";
import { WORKER_KIND_LABEL } from "../../../shared/types";
import { api, cn, errorMessage } from "../lib/utils";
import { Button, Dialog, DialogContent, Input } from "./ui";

const PRESETS = [1, 7, 30, 90] as const;
type Preset = typeof PRESETS[number] | "custom";
const LABEL: Record<UsageHistoryMetric, string> = { weekly: "주간 잔여량", monthly: "월간 잔여량", USD: "USD 잔고", CNY: "CNY 잔고" };
const COLORS = [
  ["#087f72", "#5be1c8"], ["#6e48bb", "#bca0ff"], ["#a65e03", "#ffbf68"], ["#215ec6", "#76aeff"],
  ["#ad356c", "#ff8cbf"], ["#557625", "#abd873"], ["#ae4231", "#ff947e"], ["#20758f", "#59cfed"],
  ["#895422", "#e6af80"], ["#8352a0", "#dc8bea"], ["#4556a7", "#a3adff"], ["#167346", "#73e4a2"],
] as const;
type ColorPair = readonly [light: string, dark: string];
type AccountStyle = { title: string; color: ColorPair };
const REFERENCE_USD = 10;
const TIME = new Intl.DateTimeFormat("ko-KR", { dateStyle: "medium", timeStyle: "short" });
const NUMBER = new Intl.NumberFormat("ko-KR", { maximumFractionDigits: 4 });
const padding = { left: 54, right: 18, top: 18, bottom: 34 };
const MAX_HOVER_ROWS = 12;
const byBucket = (at: number) => Math.floor(at / USAGE_HISTORY_INTERVAL);
const hasGap = (before: number, after: number) => byBucket(after) - byBucket(before) > 1;
const percent = (value: number) => `${NUMBER.format(value)}%`;
const dollars = (value: number) => `$${NUMBER.format(value)}`;
const plotValue = (metric: UsageHistoryMetric, value: number) => metric === "USD" ? value / REFERENCE_USD * 100 : value;
const displayValue = (metric: UsageHistoryMetric, value: number) => metric === "CNY" ? `${NUMBER.format(value)} CNY` : percent(plotValue(metric, value));

function accountStyles(accounts: UsageHistoryAccount[]) {
  const titles = accounts.map(a => `${WORKER_KIND_LABEL[a.kind]} · ${a.label}${a.archived ? " · 과거 연결" : ""}`);
  const counts = new Map<string, number>();
  const used = new Map<string, number>();
  for (const title of titles) counts.set(title, (counts.get(title) ?? 0) + 1);
  return new Map(accounts.map((a, i): [string, AccountStyle] => {
    const title = titles[i];
    const count = (used.get(title) ?? 0) + 1;
    used.set(title, count);
    const hue = (i * 137.507764) % 360;
    return [a.id, { title: counts.get(title)! > 1 ? `${title} (${count})` : title,
      color: COLORS[i] ?? [`hsl(${hue} 68% 37%)`, `hsl(${hue} 76% 70%)`] }];
  }));
}

function localDate(at: number) {
  const d = new Date(at);
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")].join("-");
}

export function UsageHistoryDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const [preset, setPreset] = useState<Preset>(7);
  const [now, setNow] = useState(Date.now);
  const [fromDate, setFromDate] = useState(() => localDate(Date.now() - 6 * USAGE_HISTORY_DAY));
  const [toDate, setToDate] = useState(() => localDate(Date.now()));
  const [selection, setSelection] = useState<string[]>();
  const [viewCny, setViewCny] = useState(false);
  const [result, setResult] = useState<UsageHistoryResult>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const query = useMemo<UsageHistoryQuery | undefined>(() => {
    if (preset !== "custom") return { from: now - preset * USAGE_HISTORY_DAY, to: now + 1, accountIds: selection };
    const from = new Date(`${fromDate}T00:00:00`);
    const to = new Date(`${toDate}T00:00:00`);
    to.setDate(to.getDate() + 1);
    return Number.isFinite(from.getTime()) && to > from ? { from: from.getTime(), to: to.getTime(), accountIds: selection } : undefined;
  }, [selection, fromDate, now, preset, toDate]);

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

  const selected = selection ?? result?.accountIds ?? [];
  const styles = useMemo(() => accountStyles(result?.accounts ?? []), [result?.accounts]);
  const { comparison, cny } = useMemo(() => ({
    comparison: result?.series.filter(s => s.metric !== "CNY") ?? [], cny: result?.series.filter(s => s.metric === "CNY") ?? [],
  }), [result?.series]);
  const showCny = !!cny.length && (viewCny || !comparison.length);
  const series = showCny ? cny : comparison;
  const latest = series.length ? Math.max(...series.map(s => s.points.at(-1)!.at)) : undefined;

  function toggle(id: string) {
    setViewCny(false);
    setSelection(current => {
      const ids = current ?? result?.accountIds ?? [];
      return ids.includes(id) ? ids.filter(account => account !== id) : [...ids, id];
    });
  }

  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent title="계정별 사용량 기록" description="15분 단위로 저장한 주간·월간 잔여량과 API 잔고" className="max-h-[92dvh] w-[min(1220px,calc(100vw-24px))] gap-4 p-4 sm:p-6" data-testid="usage-history">
      <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2.5">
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
      <div className="grid min-w-0 items-start gap-4 lg:grid-cols-[280px_minmax(0,1fr)]">
        <fieldset className="min-w-0 rounded-xl border bg-background p-3" aria-label="비교할 계정" data-testid="usage-history-accounts">
          <div className="mb-2 flex items-center justify-between gap-2 px-1 text-[12px]">
            <span className="font-semibold">비교할 계정</span>
            <span className="tabular-nums text-muted-foreground">{selected.length}개 선택</span>
          </div>
          <div className="grid max-h-[min(35dvh,260px)] gap-1 overflow-y-auto overscroll-contain sm:grid-cols-2 lg:max-h-[54dvh] lg:grid-cols-1">
            {!result?.accounts.length && <p className="px-1 py-2 text-[12px] text-muted-foreground">{busy ? "계정 확인 중…" : "연결된 계정 없음"}</p>}
            {result?.accounts.map(a => {
              const style = styles.get(a.id)!;
              const checked = selected.includes(a.id);
              return <label key={a.id} className={cn("flex min-h-9 min-w-0 cursor-pointer items-center gap-2 rounded-md border px-2 text-[12px] hover:bg-accent/50",
                checked ? "border-primary/35 bg-primary/8" : "border-transparent")} title={style.title}>
                <input type="checkbox" checked={checked} onChange={() => toggle(a.id)} className="size-4 shrink-0 accent-primary" aria-label={style.title} />
                <AccountDot color={style.color} />
                <span className="min-w-0 break-words leading-snug">{style.title}</span>
              </label>;
            })}
          </div>
        </fieldset>
        <div className="min-w-0 space-y-2" aria-busy={busy}>
          <div className="h-[500px] min-w-0 sm:h-[562px]">
            {!query ? <div role="alert" className="text-[13px] text-destructive">시작 날짜와 종료 날짜를 확인해 주세요.</div>
              : error ? <div role="alert" className="rounded-lg border border-destructive/30 p-4 text-[13px] text-destructive">{error}</div>
              : busy ? <div className="grid h-full place-items-center rounded-xl border bg-background text-muted-foreground" role="status"><Loader2 className="size-5 animate-spin" aria-label="기록 조회 중" /></div>
              : !series.length ? <div className="grid h-full place-content-center justify-items-center gap-1 rounded-xl border bg-background px-5 text-center" data-testid="usage-history-empty">
                <ChartNoAxesCombined className="mb-1 size-7 text-muted-foreground" />
                <p className="text-[14px] font-medium">{selected.length ? "이 기간에 기록된 사용량이 없습니다." : "비교할 계정을 선택해 주세요."}</p>
                {selected.length > 0 && <p className="text-[12px] text-muted-foreground">앱이 실행 중일 때 연결된 계정의 조회값이 쌓입니다.</p>}
              </div> : <HistoryChart series={series} styles={styles} currency={showCny} from={query.from} to={Math.min(query.to, now + 1)}
                controls={cny.length > 0 && comparison.length > 0 ? <div className="flex shrink-0 gap-1" role="group" aria-label="그래프 단위">
                  <Button type="button" variant={showCny ? "outline" : "default"} size="xs" aria-pressed={!showCny} onClick={() => setViewCny(false)}>잔여량 비교</Button>
                  <Button type="button" variant={showCny ? "default" : "outline"} size="xs" aria-pressed={showCny} onClick={() => setViewCny(true)}>CNY 잔고</Button>
                </div> : undefined} />}
          </div>
          <p className="h-4 text-right text-[11px] text-muted-foreground">{query && !busy && !error && latest !== undefined && `마지막 기록 ${TIME.format(latest)}`}</p>
        </div>
      </div>
    </DialogContent>
  </Dialog>;
}

function AccountDot({ color }: { color: ColorPair }) {
  return <span className="size-2.5 shrink-0 rounded-full" data-history-color={color[0]} aria-hidden>
    <span className="block size-full rounded-full dark:hidden" style={{ backgroundColor: color[0] }} />
    <span className="hidden size-full rounded-full dark:block" style={{ backgroundColor: color[1] }} />
  </span>;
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

const seriesKey = ({ accountId, metric }: UsageHistorySeries) => `${accountId}:${metric}`;

function HistoryChart({ series, styles, currency, from, to, controls }: {
  series: UsageHistorySeries[]; styles: ReadonlyMap<string, AccountStyle>; currency: boolean; from: number; to: number; controls?: ReactNode;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [width, setWidth] = useState(0);
  const [dark, setDark] = useState(() => document.documentElement.classList.contains("dark"));
  const [cursor, setCursor] = useState<number>();
  const height = 342;
  const groups = useMemo(() => new Map(series.map(s => [seriesKey(s), new Map(s.points.map(p => [byBucket(p.at), p]))])), [series]);
  const times = useMemo(() => {
    const buckets = new Map<number, number>();
    for (const s of series) for (const p of s.points) {
      const key = byBucket(p.at);
      buckets.set(key, Math.max(buckets.get(key) ?? 0, p.at));
    }
    return [...buckets.values()].sort((a, b) => a - b);
  }, [series]);
  const at = cursor === undefined ? times.at(-1)! : times[Math.min(cursor, times.length - 1)];
  const range = Math.max(1, to - from);
  const plotWidth = Math.max(1, width - padding.left - padding.right);
  const x = (timestamp: number) => padding.left + (timestamp - from) * plotWidth / range;
  const cursorX = x(at);
  const cursorTime = TIME.format(at);
  const readings = series.map(s => ({ series: s, point: groups.get(seriesKey(s))?.get(byBucket(at)) }));
  const hoverReadings = cursor === undefined ? [] : readings.flatMap(({ series: s, point }) => point ? [{ series: s, point }] : []);
  const tooltipWidth = Math.min(274, Math.max(0, width - 16));
  const tooltipLeft = cursorX + tooltipWidth + 18 <= width
    ? cursorX + 10 : Math.max(8, cursorX - tooltipWidth - 10);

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
    let max = currency ? 0 : 100, min = 0;
    for (const { metric, points } of series) for (const point of points) {
      const value = plotValue(metric, point.value);
      max = Math.max(max, value);
      min = Math.min(min, value);
    }
    if (currency || max > 100 || min < 0) {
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
      ctx.fillText(currency ? NUMBER.format(value) : percent(value), padding.left - 7, line + 4);
    }
    if (!currency && (100 - min) % ((max - min) / 4) > 0.001) {
      const reference = y(100);
      ctx.save();
      ctx.setLineDash([3, 3]);
      ctx.beginPath(); ctx.moveTo(padding.left, reference); ctx.lineTo(width - padding.right, reference); ctx.stroke();
      ctx.fillText("100%", width - padding.right - 4, reference - 4);
      ctx.restore();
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
    for (const { accountId, metric, points } of series) {
      const color = (styles.get(accountId)?.color ?? COLORS[0])[dark ? 1 : 0];
      ctx.strokeStyle = ctx.fillStyle = color;
      ctx.lineWidth = 2;
      ctx.setLineDash(metric === "monthly" ? [5, 4] : []);
      ctx.beginPath();
      points.forEach((point, i) => {
        const px = x(point.at), py = y(plotValue(metric, point.value));
        if (i && !hasGap(points[i - 1].at, point.at)) ctx.lineTo(px, py);
        else ctx.moveTo(px, py);
      });
      ctx.stroke();
      ctx.save();
      ctx.globalAlpha = 0.65;
      ctx.lineWidth = 1;
      ctx.setLineDash([2, 3]);
      ctx.beginPath();
      for (let i = 1; i < points.length; i++) {
        const before = points[i - 1], after = points[i];
        if (!hasGap(before.at, after.at)) continue;
        ctx.moveTo(x(before.at), y(plotValue(metric, before.value)));
        ctx.lineTo(x(after.at), y(plotValue(metric, after.value)));
      }
      ctx.stroke();
      ctx.restore();
      points.forEach((point, i) => {
        const isolated = (i === 0 || hasGap(points[i - 1].at, point.at))
          && (i === points.length - 1 || hasGap(point.at, points[i + 1].at));
        if (!isolated) return;
        ctx.beginPath(); ctx.arc(x(point.at), y(plotValue(metric, point.value)), 2.7, 0, 2 * Math.PI); ctx.fill();
      });
    }
    ctx.restore();
  }, [width, dark, series, styles, currency, from, range, plotWidth]);

  return <div className="flex h-full min-w-0 flex-col rounded-xl border bg-background px-3 pt-2.5" data-testid="usage-history-chart">
    <div className="flex h-7 shrink-0 items-center justify-between gap-2 px-1 text-[12px]">
      {controls ?? <span className="shrink-0 font-semibold">{currency ? "CNY 잔고" : "잔여량 비교"}</span>}
      <time className="min-w-0 truncate text-muted-foreground" dateTime={new Date(at).toISOString()} title={cursorTime}>{cursorTime}</time>
    </div>
    <div className="relative shrink-0">
    {cursor !== undefined && width > 0 && <div className="pointer-events-none absolute border-l border-dashed border-muted-foreground/70"
      style={{ left: cursorX, top: padding.top, bottom: padding.bottom }} aria-hidden />}
    {hoverReadings.length > 0 && tooltipWidth > 0 && <div role="tooltip" data-testid="usage-history-tooltip"
      className="pointer-events-none absolute z-10 rounded-md border bg-popover px-2.5 py-2 text-[11px] leading-[18px] text-popover-foreground shadow-lg"
      style={{ left: tooltipLeft, top: padding.top + 8, width: tooltipWidth }}>
      <div className="mb-1 truncate text-muted-foreground">{cursorTime}</div>
      {hoverReadings.slice(0, MAX_HOVER_ROWS).map(({ series: s, point }) => <div key={seriesKey(s)} className="flex items-center gap-1.5">
        <span className={cn("w-2.5 shrink-0 border-t-2", s.metric === "monthly" && "border-dashed")}
          style={{ borderColor: (styles.get(s.accountId)?.color ?? COLORS[0])[dark ? 1 : 0] }} aria-hidden />
        <span className="min-w-0 flex-1 truncate">{styles.get(s.accountId)?.title ?? LABEL[s.metric]}</span>
        {(s.metric === "weekly" || s.metric === "monthly") && <span className="shrink-0 text-muted-foreground">{s.metric === "weekly" ? "주간" : "월간"}</span>}
        <strong className="shrink-0 tabular-nums">{displayValue(s.metric, point.value)}{s.metric === "USD" && ` · ${dollars(point.value)}`}</strong>
      </div>)}
      {hoverReadings.length > MAX_HOVER_ROWS && <p className="mt-1 text-muted-foreground">외 {hoverReadings.length - MAX_HOVER_ROWS}개 · 아래 범례에서 확인</p>}
    </div>}
    <canvas ref={canvas} className={cn("block h-[342px] w-full rounded outline-none focus-visible:ring-1 focus-visible:ring-primary", times.length > 1 && "cursor-crosshair")}
      tabIndex={0} aria-label="잔여 사용량 그래프. 가는 점선은 기록이 없는 구간입니다. 방향키로 기록 시점을 이동할 수 있습니다."
      onPointerMove={e => {
        const local = e.clientX - e.currentTarget.getBoundingClientRect().left;
        setCursor(nearest(times, from + (local - padding.left) * range / plotWidth));
      }} onPointerLeave={() => setCursor(undefined)} onBlur={() => setCursor(undefined)}
      onKeyDown={e => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        setCursor(index => Math.max(0, Math.min(times.length - 1, (index ?? times.length - 1) + (e.key === "ArrowLeft" ? -1 : 1))));
      }} />
    </div>
    <div className="grid min-h-0 flex-1 content-start gap-1.5 overflow-y-auto overscroll-contain border-t py-2.5 text-[12px] sm:grid-cols-2 lg:grid-cols-3" aria-label="그래프 범례" data-testid="usage-history-values">
      {readings.map(({ series: s, point }) => {
        const { accountId, metric } = s;
        const style = styles.get(accountId);
        const key = seriesKey(s);
        const value = point ? displayValue(metric, point.value) : "—";
        return <div key={key} className="min-w-0 rounded-md bg-muted/45 px-2 py-1.5 tabular-nums" data-testid="usage-history-legend" data-metric={metric}
          title={point?.resetAt ? `초기화 ${TIME.format(point.resetAt)}` : undefined}>
          <div className="flex min-w-0 items-center gap-1.5">
            <span className={cn("w-4 shrink-0 border-t-2", metric === "monthly" && "border-dashed")} style={{ borderColor: (style?.color ?? COLORS[0])[dark ? 1 : 0] }} aria-hidden />
            <span className="min-w-0 flex-1 truncate" title={style?.title}>{style?.title ?? LABEL[metric]}</span>
            <strong>{value}</strong>
          </div>
          {metric === "USD" ? <div className="mt-0.5 flex flex-wrap justify-between gap-x-1 pl-[22px] text-[11px] text-muted-foreground" data-testid="usage-history-usd-scale">
            <span>{point ? dollars(point.value) : "—"}</span><span>100% = ${REFERENCE_USD}</span>
          </div> : <div className="mt-0.5 pl-[22px] text-[11px] text-muted-foreground">{LABEL[metric]}</div>}
        </div>;
      })}
    </div>
  </div>;
}
