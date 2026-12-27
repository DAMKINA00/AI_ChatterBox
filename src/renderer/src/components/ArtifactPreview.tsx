import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { X, ZoomIn, ZoomOut } from "lucide-react";
import type { AttachmentRef } from "../../../shared/types";
import { isLocalArtifactImage } from "../../../shared/artifact-markdown";
import { safeLinkHref } from "../../../shared/links";
import { api } from "../lib/utils";
import { useStore } from "../store";
import { FileLink } from "./FileLink";

type ArtifactPreviewProps = {
  href: string;
  label?: ReactNode;
  image?: boolean;
};

/** Use the existing authenticated attachment source for both sizes. Native dialog
 * supplies focus containment and Escape without adding an app-wide key listener. */
export function PreviewImage({ src, alt, onError }: { src: string; alt: string; onError?: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const [actual, setActual] = useState(false);
  return <>
    <button type="button" className="chat-picture" aria-label={`${alt} 크게 보기`}
      onClick={() => { setOpen(true); dialog.current?.showModal(); }}>
      <img src={src} alt={alt} loading="lazy" decoding="async" draggable={false} onError={onError} />
    </button>
    {typeof document !== "undefined" && createPortal(<dialog ref={dialog} className="chat-viewer" aria-label={alt} data-chat-search-ignore
      onClose={() => { setOpen(false); setActual(false); }}
      onClick={e => { if (e.target === e.currentTarget) e.currentTarget.close(); }}>
      {open && <span className="chat-viewer-inner">
        <span className="flex items-center gap-3 px-4 py-2 text-sm text-white">
          <span className="min-w-0 flex-1 truncate">{alt}</span>
          <button type="button" className="rounded-full p-2 hover:bg-white/15" aria-label={actual ? "화면에 맞추기" : "실제 크기"}
            onClick={() => setActual(!actual)}>{actual ? <ZoomOut size={18} /> : <ZoomIn size={18} />}</button>
          <button type="button" className="rounded-full p-2 hover:bg-white/15" aria-label="미리보기 닫기" onClick={() => dialog.current?.close()}><X size={19} /></button>
        </span>
        <span className="chat-viewer-scroll" onClick={e => { if (e.target === e.currentTarget) dialog.current?.close(); }}>
          <img src={src} alt={alt} data-actual={actual} onClick={() => setActual(!actual)} />
        </span>
      </span>}
    </dialog>, document.body)}
  </>;
}

/** Keep the preview and its FileLink inline so Markdown paragraphs stay valid. */
export function ArtifactPreview({ href, label, image = false }: ArtifactPreviewProps) {
  const chatId = useStore((s) => s.selection?.chatId);
  const safe = safeLinkHref(href);
  const wantsPreview = image ? Boolean(safe) && !/^https?:\/\//i.test(safe) : isLocalArtifactImage(safe);
  const [attachment, setAttachment] = useState<AttachmentRef | null>(null);
  const request = useRef(0);

  useEffect(() => {
    const current = ++request.current;
    setAttachment(null);
    if (!chatId || !wantsPreview) return () => { request.current++; };
    void api.previewImage(chatId, safe).then(
      (next) => {
        if (request.current === current) setAttachment(next);
      },
      () => {
        if (request.current === current) setAttachment(null);
      },
    );
    return () => { request.current++; };
  }, [chatId, safe, wantsPreview]);

  const linkLabel = label ?? (safe || "파일");
  const link = <FileLink href={safe}>{linkLabel}</FileLink>;
  if (!attachment) return <span className="inline-flex max-w-full align-middle">{link}</span>;

  return (
    <span className="my-2 flex max-w-full flex-col items-start gap-1" data-testid="artifact-preview">
      <PreviewImage src={`cbx://attachment/${attachment.id}`}
        alt={typeof linkLabel === "string" ? linkLabel : attachment.name} onError={() => setAttachment(null)} />
      <span className="inline-flex max-w-full">{link}</span>
    </span>
  );
}
