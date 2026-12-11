import { ArrowRight, File as FileIcon, MessageSquare, Plus, Search, Sparkles } from "lucide-react";
import { Fragment, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { ChatBackdrop } from "./ChatBackdrop";
import { ARTIFACT_KIND_ICON, SOURCE_TYPE_ICON } from "./sourceIcons";
import { requestJump, type Jump } from "../lib/jump";
import {
  highlightParts,
  MIN_SEARCH_CHARS,
  searchLibrary,
  searchWords,
  type LibraryHit,
  type LibraryResults,
  type SnipPart,
} from "../lib/librarySearch";
import type { ArtifactKind, Folder, Notebook } from "../lib/types";

type Scope = "all" | "notebooks" | "sources" | "chats" | "studio";
type Section = Exclude<Scope, "all" | "notebooks">;

type Item =
  | { kind: "notebook"; nb: Notebook }
  | { kind: "new"; title: string }
  | { kind: "hit"; hit: LibraryHit }
  /** "Show all 14 sources": narrows the list to that section. */
  | { kind: "more"; scope: Exclude<Scope, "all">; count: number };

const SCOPES: { id: Scope; label: string }[] = [
  { id: "all", label: "All" },
  { id: "notebooks", label: "Notebooks" },
  { id: "sources", label: "Sources" },
  { id: "chats", label: "Chats" },
  { id: "studio", label: "Studio" },
];
const SECTION_LABEL: Record<Section, string> = { sources: "Sources", chats: "Chats", studio: "Studio" };
/** Rows a section shows under "All" (the rest behind "Show all"). */
const ALL_SHOWS = 6;
/** Notebook rows above the search results under "All". */
const ALL_NOTEBOOKS = 6;
const DEBOUNCE_MS = 120;

const KIND_LABEL: Record<ArtifactKind, string> = {
  flashcards: "Flashcards",
  quiz: "Quiz",
  mindmap: "Mind map",
  notes: "Notes",
  report: "Report",
  audio: "Audio Overview",
  research: "Research",
  drawing: "Drawing",
  interactive: "Interactive",
  document: "Document",
};

/** What opening a hit does in its notebook. */
function jumpFor(hit: LibraryHit): Jump {
  if (hit.kind === "source") return { kind: "source", sourceId: hit.sourceId, target: hit.target };
  if (hit.kind === "chat") return { kind: "chat", chatId: hit.chatId, messageId: hit.messageId };
  return { kind: "studio", artifactId: hit.artifactId };
}

function Marked({ parts }: { parts: SnipPart[] }) {
  return (
    <>
      {parts.map((p, i) =>
        p.hit ? (
          <b key={i} className="font-semibold text-ink">
            {p.text}
          </b>
        ) : (
          <Fragment key={i}>{p.text}</Fragment>
        )
      )}
    </>
  );
}

/**
 * ⌘K: type to find a notebook and open it in a tab (⌘↩ opens it in the
 * background), or make a new one named after what was typed. From three
 * characters it also searches every notebook's sources, chats and Studio
 * outputs; a result opens at its page, message or output.
 */
export default function QuickSwitcher({
  notebooks,
  folders,
  openIds,
  onOpen,
  onCreate,
  onClose,
}: {
  notebooks: Notebook[];
  folders: Folder[];
  /** Notebooks that already have a tab. */
  openIds: string[];
  onOpen: (id: string, background: boolean) => void;
  onCreate: (title: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<Scope>("all");
  const [sel, setSel] = useState(0);
  const [results, setResults] = useState<LibraryResults | null>(null);
  const [searching, setSearching] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);

  const folderName = useMemo(() => new Map(folders.map((f) => [f.id, f.name])), [folders]);
  const typed = query.trim().length > 0;
  const searchOn = query.trim().length >= MIN_SEARCH_CHARS;
  const words = useMemo(() => searchWords(query), [query]);

  // The library search, a beat after typing stops; an older answer never replaces a newer one.
  const reqRef = useRef(0);
  useEffect(() => {
    const id = ++reqRef.current;
    if (!searchOn) {
      setResults(null);
      setSearching(false);
      return;
    }
    setSearching(true);
    const t = window.setTimeout(() => {
      searchLibrary(query)
        .catch((e) => {
          console.warn("library search failed", e);
          return { sources: [], chats: [], studio: [] } as LibraryResults;
        })
        .then((r) => {
          if (id !== reqRef.current) return;
          setResults(r);
          setSearching(false);
        });
    }, DEBOUNCE_MS);
    return () => window.clearTimeout(t);
  }, [query, searchOn]);

  const nbMatches = useMemo<Notebook[]>(() => {
    return notebooks
      .filter((nb) => {
        const hay = `${nb.title} ${folderName.get(nb.folder_id) ?? ""}`.toLowerCase();
        return words.every((w) => hay.includes(w));
      })
      // Titles that start with the query first, then the most recently changed.
      .sort((a, b) => {
        const q = words.join(" ");
        const pa = q && a.title.toLowerCase().startsWith(q) ? 0 : 1;
        const pb = q && b.title.toLowerCase().startsWith(q) ? 0 : 1;
        return pa - pb || b.updated_at - a.updated_at;
      })
      .slice(0, 50);
  }, [notebooks, words, folderName]);

  /** Groups in order, each with its rows; a group's label is null for the plain notebook list. */
  const groups = useMemo(() => {
    const out: { label: string | null; items: Item[] }[] = [];
    const showNotebooks = scope === "all" || scope === "notebooks";
    if (showNotebooks) {
      let nbs = nbMatches;
      const capped = scope === "all" && searchOn && nbs.length > ALL_NOTEBOOKS;
      if (capped) nbs = nbs.slice(0, ALL_NOTEBOOKS);
      const items: Item[] = nbs.map((nb) => ({ kind: "notebook", nb }));
      if (capped) items.push({ kind: "more", scope: "notebooks", count: nbMatches.length });
      if (items.length) out.push({ label: searchOn && scope === "all" ? "Notebooks" : null, items });
    }
    if (results) {
      for (const sec of ["sources", "chats", "studio"] as Section[]) {
        if (scope !== "all" && scope !== sec) continue;
        const hits: LibraryHit[] = results[sec];
        if (!hits.length) continue;
        const shown = scope === "all" ? hits.slice(0, ALL_SHOWS) : hits;
        const items: Item[] = shown.map((hit) => ({ kind: "hit", hit }));
        if (shown.length < hits.length) items.push({ kind: "more", scope: sec, count: hits.length });
        out.push({ label: SECTION_LABEL[sec], items });
      }
    }
    if (showNotebooks) {
      const nw: Item = { kind: "new", title: query.trim() };
      if (out.length && out[out.length - 1].label === null) out[out.length - 1].items.push(nw);
      else out.push({ label: null, items: [nw] });
    }
    return out;
  }, [scope, nbMatches, searchOn, results, query]);

  const items = useMemo(() => groups.flatMap((g) => g.items), [groups]);
  const cur = Math.min(sel, items.length - 1);

  useEffect(() => setSel(0), [query, scope]);
  useEffect(() => {
    listRef.current?.querySelector(`[data-i="${cur}"]`)?.scrollIntoView({ block: "nearest" });
  }, [cur]);

  const choose = (item: Item, background: boolean) => {
    if (item.kind === "more") {
      setScope(item.scope);
      return;
    }
    if (item.kind === "new") onCreate(item.title || "Untitled notebook");
    else if (item.kind === "notebook") onOpen(item.nb.id, background);
    else {
      requestJump(item.hit.notebookId, jumpFor(item.hit));
      onOpen(item.hit.notebookId, background);
    }
    onClose();
  };

  const cycleScope = (dir: 1 | -1) => {
    const i = SCOPES.findIndex((s) => s.id === scope);
    setScope(SCOPES[(i + dir + SCOPES.length) % SCOPES.length].id);
  };

  /** A section with nothing to show yet: say why. */
  const emptyNote: string | null = (() => {
    if (scope === "all" || scope === "notebooks" || !typed) return null;
    if (!searchOn) return `Type ${MIN_SEARCH_CHARS} or more characters to search ${SECTION_LABEL[scope].toLowerCase()}.`;
    if (!results) return "Searching…";
    return results[scope].length ? null : `No ${SECTION_LABEL[scope].toLowerCase()} match “${query.trim()}”.`;
  })();
  const nothingElse =
    scope === "all" && searchOn && results && !searching && !results.sources.length && !results.chats.length && !results.studio.length;

  const row = (item: Item, i: number): ReactNode => {
    const active = i === cur;
    const base = `flex cursor-default items-center gap-3 rounded-lg px-2.5 text-[13px] ${active ? "bg-hover text-ink" : "text-ink-2"}`;
    const handlers = {
      "data-i": i,
      role: "option",
      "aria-selected": active,
      onMouseMove: () => setSel(i),
      onClick: (e: MouseEvent) => choose(item, e.metaKey || e.ctrlKey),
    } as const;
    if (item.kind === "new") {
      return (
        <div key="new" {...handlers} className={`${base} py-2`}>
          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-dashed border-edge text-ink-3">
            <Plus size={13} strokeWidth={2} />
          </span>
          <span className="min-w-0 flex-1 truncate">
            {item.title ? <>New notebook “{item.title}”</> : "New notebook"}
          </span>
        </div>
      );
    }
    if (item.kind === "more") {
      return (
        <div key={`more:${item.scope}`} {...handlers} className={`${base} py-1.5 text-[12px] ${active ? "" : "text-ink-3"}`}>
          <span className="flex h-6 w-6 shrink-0 items-center justify-center">
            <ArrowRight size={13} strokeWidth={1.8} />
          </span>
          <span className="min-w-0 flex-1 truncate">
            Show all {item.count} {item.scope === "notebooks" ? "notebooks" : SECTION_LABEL[item.scope].toLowerCase()}
          </span>
        </div>
      );
    }
    if (item.kind === "notebook") {
      const nb = item.nb;
      return (
        <div key={nb.id} {...handlers} className={`${base} py-2`}>
          {nb.cover ? (
            <ChatBackdrop value={nb.cover} animate={false} className="h-6 w-6 shrink-0 rounded-md object-cover" />
          ) : (
            <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-hover text-[11px] font-semibold uppercase text-ink-2">
              {nb.title.trim()[0] ?? "·"}
            </span>
          )}
          <span className="min-w-0 flex-1 truncate">{nb.title}</span>
          {nb.folder_id && folderName.has(nb.folder_id) && (
            <span className="max-w-[140px] shrink-0 truncate text-[11.5px] text-ink-3">{folderName.get(nb.folder_id)}</span>
          )}
          {openIds.includes(nb.id) && (
            <span className="shrink-0 rounded-full bg-hover-soft px-1.5 text-[10.5px] text-ink-3 ring-1 ring-edge">Open</span>
          )}
        </div>
      );
    }
    // A search result: what matched on top, where it is below.
    const hit = item.hit;
    let Icon: typeof FileIcon;
    let title: string;
    let meta: string[];
    if (hit.kind === "source") {
      Icon = SOURCE_TYPE_ICON[hit.sourceType] ?? FileIcon;
      title = hit.title;
      meta = hit.snippet ? [hit.title, hit.where] : ["Source"];
    } else if (hit.kind === "chat") {
      Icon = MessageSquare;
      title = hit.chatTitle;
      meta = hit.snippet ? [hit.chatTitle, hit.role === "user" ? "You" : "Reply"] : ["Chat"];
    } else {
      Icon = ARTIFACT_KIND_ICON[hit.artifactKind] ?? Sparkles;
      title = hit.title;
      meta = hit.snippet ? [hit.title, KIND_LABEL[hit.artifactKind]] : [KIND_LABEL[hit.artifactKind] ?? "Output"];
    }
    meta.push(`in ${hit.notebookTitle}`);
    return (
      <div key={hit.key} {...handlers} className={`${base} py-1.5`}>
        <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-hover text-ink-3">
          <Icon size={13} strokeWidth={1.8} />
        </span>
        <span className="min-w-0 flex-1">
          <span className={`block truncate ${hit.snippet ? "text-[12.5px]" : ""}`}>
            <Marked parts={hit.snippet ?? highlightParts(title, words)} />
          </span>
          <span className="block truncate text-[11.5px] text-ink-3">{meta.filter(Boolean).join(" · ")}</span>
        </span>
      </div>
    );
  };

  let index = 0;
  return (
    <div
      className="anim-backdrop fixed inset-0 z-50 flex items-start justify-center bg-black/30 px-4 pt-[14vh] backdrop-blur-[6px]"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div
        className="anim-pop w-full max-w-lg overflow-hidden rounded-2xl border border-edge bg-panel shadow-2xl"
        role="dialog"
        aria-label="Search your library"
      >
        <div className="border-b border-edge-soft">
          <div className="flex items-center gap-2.5 px-4">
            <Search size={15} strokeWidth={1.8} className={`shrink-0 text-ink-3 ${searching ? "animate-pulse" : ""}`} />
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setSel(Math.min(items.length - 1, cur + 1));
                } else if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setSel(Math.max(0, cur - 1));
                } else if (e.key === "Enter") {
                  e.preventDefault();
                  if (items[cur]) choose(items[cur], e.metaKey || e.ctrlKey);
                } else if (e.key === "Tab" && typed) {
                  e.preventDefault();
                  cycleScope(e.shiftKey ? -1 : 1);
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  onClose();
                }
              }}
              placeholder="Find a notebook, or search sources, chats and Studio"
              className="h-12 min-w-0 flex-1 bg-transparent text-[14px] outline-none placeholder:text-ink-3"
              aria-label="Search your library"
            />
          </div>
          {typed && (
            <div className="-mt-1 flex flex-wrap gap-1 px-4 pb-2.5" role="radiogroup" aria-label="Search in">
              {SCOPES.map((s) => (
                <button
                  key={s.id}
                  role="radio"
                  aria-checked={scope === s.id}
                  tabIndex={-1}
                  onMouseDown={(e) => e.preventDefault()} // keep typing in the box
                  onClick={() => setScope(s.id)}
                  className={`rounded-full border px-2 py-0.5 text-[11px] transition-colors ${
                    scope === s.id ? "border-accent bg-accent text-accent-ink" : "border-edge text-ink-3 hover:text-ink"
                  }`}
                >
                  {s.label}
                </button>
              ))}
            </div>
          )}
        </div>
        <div ref={listRef} className="max-h-[min(440px,55vh)] overflow-y-auto p-1.5" role="listbox">
          {groups.map((g, gi) => (
            <div key={g.label ?? `plain${gi}`} role="group" aria-label={g.label ?? undefined}>
              {g.label && (
                <p className="px-2.5 pb-1 pt-2 text-[10.5px] font-medium uppercase tracking-wide text-ink-3">{g.label}</p>
              )}
              {g.items.map((item) => row(item, index++))}
            </div>
          ))}
          {emptyNote && <p className="px-2.5 py-3 text-[12.5px] text-ink-3">{emptyNote}</p>}
          {nothingElse && (
            <p className="px-2.5 pb-1.5 pt-2.5 text-[11.5px] text-ink-3">No sources, chats or Studio outputs match.</p>
          )}
        </div>
        <div className="flex gap-4 border-t border-edge-soft px-4 py-2 text-[11px] text-ink-3">
          <span>↩ open</span>
          <span>⌘↩ open in background</span>
          {typed && <span>⇥ filter</span>}
          <span>esc close</span>
        </div>
      </div>
    </div>
  );
}
