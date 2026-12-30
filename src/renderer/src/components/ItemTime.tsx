function formatItemTime(at: number) {
  const date = new Date(at);
  return {
    label: `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`,
    title: date.toLocaleString(),
    dateTime: date.toISOString(),
  };
}

export function ItemTime({ at }: { at: number }) {
  const time = formatItemTime(at);
  return (
    <time className="shrink-0 whitespace-nowrap text-[11px] font-normal tabular-nums text-muted-foreground" dateTime={time.dateTime} title={time.title} data-testid="item-time" data-chat-search-ignore>
      {time.label}
    </time>
  );
}

export function ConsultTime({ at, endedAt }: { at: number; endedAt?: number }) {
  return (
    <span className="relative inline-flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground">
      <span className="sr-only">요청 시각</span><ItemTime at={at} />
      {endedAt !== undefined && <><span aria-hidden="true">–</span><span className="sr-only">종료 시각</span><ItemTime at={endedAt} /></>}
    </span>
  );
}
