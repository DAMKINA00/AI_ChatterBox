import { File, FileCode2, FileImage, FileSpreadsheet, FileText, Folder } from "lucide-react";
import type { ReactNode } from "react";
import { api, errorMessage } from "../lib/utils";
import { useStore } from "../store";
import { safeLinkHref } from "../../../shared/links";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./ui";
import { isRemote } from "../lib/remote-mode";

export function FileLink({ href, children }: { href: string; children: ReactNode }) {
  const chatId = useStore((s) => s.selection?.chatId);
  const safe = safeLinkHref(href);
  const act = async (action: "open" | "reveal" | "save") => {
    try {
      if (!chatId) throw new Error("대화를 선택해 주세요.");
      await api.linkAction(chatId, safe, action);
    } catch (e) { useStore.getState().toast(errorMessage(e)); }
  };
  if (!safe) return <span>{children}</span>;
  if (safe.startsWith("#")) return <a href={safe}>{children}</a>;
  if (/^https?:\/\//i.test(safe)) return <a href={safe} title={safe} rel="noreferrer" onClick={(e) => { e.preventDefault(); void act("open"); }}>{children}</a>;
  // Remote web: files on the PC cannot be opened from the browser; show the name only.
  if (isRemote()) return <span title={`${safe} (PC의 파일)`} data-testid="remote-file-name">{children}</span>;
  let path = safe;
  try { path = decodeURIComponent(safe); } catch { /* keep literal % in filenames */ }
  const suffix = path.split(/[?#]/)[0].split(/[\\/]/).pop() ?? "";
  const Icon = !suffix || !suffix.includes(".") ? Folder
    : /\.(?:png|jpe?g|gif|webp|avif|bmp)$/i.test(suffix) ? FileImage
    : /\.(?:xlsx?|csv|tsv|ods)$/i.test(suffix) ? FileSpreadsheet
    : /\.(?:html?|tsx?|jsx?|py|json|cs|cpp|css|rs|go)$/i.test(suffix) ? FileCode2
    : /\.(?:pdf|docx?|md|txt|rtf|hwp[x]?)$/i.test(suffix) ? FileText : File;
  return <DropdownMenu>
    <DropdownMenuTrigger asChild><button type="button" className="chat-file-link" title={path}>
      <Icon size={14} strokeWidth={1.8} aria-hidden="true" /><span>{children}</span>
    </button></DropdownMenuTrigger>
    <DropdownMenuContent>
      <DropdownMenuItem onSelect={() => void act("open")}>파일 열기</DropdownMenuItem>
      <DropdownMenuItem onSelect={() => void act("reveal")}>탐색기에서 보기</DropdownMenuItem>
      <DropdownMenuItem onSelect={() => void navigator.clipboard.writeText(path).catch(e => useStore.getState().toast(errorMessage(e)))}>경로 복사</DropdownMenuItem>
      <DropdownMenuItem onSelect={() => void act("save")}>다른 이름으로 저장 (다운로드)</DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>;
}
