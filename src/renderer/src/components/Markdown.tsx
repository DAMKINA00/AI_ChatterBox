import { memo, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import { Check, Copy } from "lucide-react";
import { cn } from "../lib/utils";
import { safeLinkHref } from "../../../shared/links";
import { artifactFileLabel, normalizeArtifactMarkdown } from "../../../shared/artifact-markdown";
import { ArtifactPreview } from "./ArtifactPreview";

function textOf(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (node && typeof node === "object" && "props" in node) return textOf((node as { props: { children?: ReactNode } }).props.children);
  return "";
}

/** `full`: the shown text was shortened; the original is loaded and copied instead. */
export function CopyButton({ text, className, label = "복사", full }: { text: string; className?: string; label?: string; full?: () => Promise<string> }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      data-chat-search-ignore
      aria-label={label}
      title={label}
      onClick={() => {
        void (full ? full() : Promise.resolve(text)).then((value) => navigator.clipboard.writeText(value)).then(() => {
          setDone(true);
          setTimeout(() => setDone(false), 1200);
        });
      }}
      className={cn(
        "inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground",
        className,
      )}
    >
      {done ? <Check className="size-3.5 text-success" /> : <Copy className="size-3.5" />}
      {done ? "복사됨" : null}
    </button>
  );
}

function Pre({ children }: { children?: ReactNode }) {
  const code = textOf(children);
  const lang = /language-(\w+)/.exec(
    (children as { props?: { className?: string } } | undefined)?.props?.className ?? "",
  )?.[1];
  return (
    <div className="group relative overflow-hidden rounded-lg border bg-code-bg">
      <div className="flex items-center justify-between border-b px-3 py-1 text-[11px] text-muted-foreground">
        <span className="font-mono">{lang ?? "code"}</span>
        <CopyButton text={code.replace(/\n$/, "")} label="코드 복사" />
      </div>
      <pre className="overflow-x-auto p-3 font-mono text-[12.5px] leading-relaxed">{children}</pre>
    </div>
  );
}

const HIGHLIGHT: NonNullable<Parameters<typeof ReactMarkdown>[0]["rehypePlugins"]> = [[rehypeHighlight, { detect: true, ignoreMissing: true }]];
const NO_HIGHLIGHT: typeof HIGHLIGHT = [];

// Stable component identities keep previews mounted as text streams in.
const COMPONENTS: NonNullable<Parameters<typeof ReactMarkdown>[0]["components"]> = {
  pre: Pre,
  a: ({ href, children }) => {
    const raw = textOf(children);
    const label = href && raw === href && /^(?:file:|\/?[a-z]:[\\/])/i.test(href) ? artifactFileLabel(href) : children;
    return <ArtifactPreview href={href ?? ""} label={label} />;
  },
  img: ({ src, alt }) => <ArtifactPreview href={src ?? ""} label={alt || src || "이미지"} image />,
  table: ({ children }) => (
    <div className="chat-table overflow-x-auto">
      <table>{children}</table>
    </div>
  ),
};

/**
 * While a reply streams, the whole text is parsed again on every flush; language detection on code
 * blocks costs most of that, so it waits until the reply ends (completed, failed or stopped).
 */
export const Markdown = memo(function Markdown({ text, className, streaming = false }: { text: string; className?: string; streaming?: boolean }) {
  return (
    <div className={cn("prose-chat", className)}>
      <ReactMarkdown
        urlTransform={safeLinkHref}
        remarkPlugins={[remarkGfm]}
        rehypePlugins={streaming ? NO_HIGHLIGHT : HIGHLIGHT}
        components={COMPONENTS}
      >
        {normalizeArtifactMarkdown(text)}
      </ReactMarkdown>
    </div>
  );
});
