import {
  ArrowLeft,
  Library,
  MessageSquare,
  Settings as SettingsIcon,
  Share2,
  Sparkles,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as RPointerEvent } from "react";
import { currentBrewlmModel } from "../lib/brewlmAi";
import {
  addMessage,
  addSource,
  createChat,
  ensureChat,
  deleteAllChats,
  deleteArtifacts,
  deleteChat,
  deleteSources,
  listArtifacts,
  listChats,
  setChatPinned,
  listSources,
  renameChat,
  renameNotebook,
  setNotebookChatBg,
  setNotebookChatBgDim,
  setSetting,
  touchChat,
} from "../lib/db";
import { cloneNotebook } from "../lib/share";
import { ingestFiles } from "../lib/ingest";
import { onSourcesChanged } from "../lib/sourceStatus";
import { loadChatPick, saveChatPick } from "../lib/chatPick";
import type { CiteTarget } from "../lib/citations";
import SourceViewModal from "./SourceViewModal";
import { requestMessageFocus, usePendingJump } from "../lib/jump";
import { isTempId, newTempId } from "../lib/tempChat";
import SelectionAsk from "./SelectionAsk";
import { onAsk } from "../lib/selectAsk";
import { onLectureReady, studyGuideAfterRecording } from "../lib/lectureRecorder";
import { studyCommand } from "../lib/studioCommands";
import { fetchLinkContent } from "../lib/source";
import type { Artifact, ArtifactKind, Chat, Notebook, Provider, Settings, Source, SourceType } from "../lib/types";
import { MiniPlayerDock } from "./AudioPlayer";
import ChatPanel from "./ChatPanel";
import ChatsPanel from "./ChatsPanel";
import ChatLayoutMenu from "./ChatLayoutMenu";
import {
  PRESETS,
  dropZone,
  insertLeaf,
  isLayoutNode,
  layoutRects,
  leaves,
  moveLeaf,
  normalizeLayout,
  presetOf,
  presetsFor,
  resizeAt,
  swapLeaves,
  zoneRect,
  type Divider,
  type Edge,
  type LayoutNode,
} from "../lib/chatLayout";
import { confirmAction } from "./ConfirmDialog";
import ShareDialog from "./ShareDialog";
import SharedBanner from "./SharedBanner";
import SourcesPanel from "./SourcesPanel";
import PanelDivider from "./PanelDivider";
import StudioPanel, { type StudioPanelHandle } from "./StudioPanel";
import { IconButton, Modal } from "./ui";
import { onRemoteChanges } from "../lib/sync";
import { panelFor, useTour } from "../lib/tour";
import { NARROW, useMediaQuery } from "../lib/usePhone";
import { LocalOnlyBadge, toggleLocalOnly, useLocalOnly } from "./LocalOnly";
import { notebookTintStyle } from "../lib/notebookColors";
import { TITLE_MAX } from "../lib/textLimits";

const clamp = (min: number, max: number, v: number) => Math.min(max, Math.max(min, v));
const LS = {
  left: "om.panel.left",
  right: "om.panel.right",
  reading: "om.panel.reading",
  split: "om.split.left",
  hideSources: "om.panel.hideSources",
  hideStudio: "om.panel.hideStudio",
  swapped: "om.panel.swapped",
};
type PanelFlag = "hideSources" | "hideStudio" | "swapped";
const PANELS_EVENT = "brewlm:panels";
const readFlag = (k: PanelFlag) => {
  try {
    return localStorage.getItem(LS[k]) === "1";
  } catch {
    return false;
  }
};
/**
 * Side panels shown or hidden, and swapped left↔right: one setting on this
 * device for every notebook, so every open notebook follows a change at once.
 */
function usePanelFlags() {
  const read = () => ({ hideSources: readFlag("hideSources"), hideStudio: readFlag("hideStudio"), swapped: readFlag("swapped") });
  const [flags, setFlags] = useState(read);
  useEffect(() => {
    const on = () => setFlags(read());
    window.addEventListener(PANELS_EVENT, on);
    return () => window.removeEventListener(PANELS_EVENT, on);
  }, []);
  const toggle = (k: PanelFlag) => {
    try {
      localStorage.setItem(LS[k], readFlag(k) ? "0" : "1");
    } catch {
      /* storage blocked: nothing to remember it in */
    }
    window.dispatchEvent(new Event(PANELS_EVENT));
  };
  return [flags, toggle] as const;
}
const num = (key: string, fallback: number) => {
  const v = Number(localStorage.getItem(key));
  return Number.isFinite(v) && v > 0 ? v : fallback;
};

/** How many chats a notebook can show side by side. */
const MAX_PANES = 3;
/**
 * One chat shown in the notebook. `model` is the pane's own model (for
 * `provider`); without one, or after the provider changes, it follows the
 * app-wide model from Settings.
 */
type Pane = {
  id: string;
  chatId: string;
  model?: string;
  provider?: Provider;
  /** A temporary chat (chatId "temp:…", nothing saved): the chat to go back to when it's turned off. */
  tempBack?: string;
};
/** As kept between visits: a temporary chat is never remembered, its pane goes back to the chat it replaced. */
const savable = (p: Pane): Pane => {
  if (!isTempId(p.chatId)) return p;
  const { tempBack, ...rest } = p;
  return { ...rest, chatId: tempBack ?? "" };
};
const paneOf = (chatId: string): Pane => ({ id: crypto.randomUUID(), chatId });
const panesKey = (notebookId: string) => `om.chatPanes.${notebookId}`;
const layoutKey = (notebookId: string) => `om.chatLayout.${notebookId}`;
/** The chats a notebook had open last time and how they were arranged. */
const loadSaved = (notebookId: string): { panes: Pane[]; layout: LayoutNode | null } => {
  const read = (key: string) => {
    try {
      return JSON.parse(localStorage.getItem(key) ?? "null");
    } catch {
      return null;
    }
  };
  const v = read(layoutKey(notebookId)) ?? { panes: read(panesKey(notebookId)), layout: null };
  const list: unknown[] = Array.isArray(v?.panes) ? v.panes : [];
  const panes = list
    .filter((p): p is Pane => typeof (p as Pane)?.chatId === "string" && !isTempId((p as Pane).chatId))
    .slice(0, MAX_PANES)
    .map((p) => ({ ...p, id: typeof p.id === "string" ? p.id : crypto.randomUUID() }));
  return { panes, layout: isLayoutNode(v?.layout) ? v.layout : null };
};
/** Smallest a chat can be dragged to, in pixels. */
const PANE_MIN = { row: 260, col: 170 };
const pct = (f: number) => `${f * 100}%`;

/** Usual panel widths, and the narrowest each can be dragged to. */
const PANEL_W = { left: 264, right: 288, reading: 460 };
const PANEL_MIN = { left: 190, right: 230 };
/** The widest a side panel can be dragged to, while the chat keeps CHAT_ROOM. */
const PANEL_MAX = 1200;
const CHAT_ROOM = 320;
const SPLIT = 0.62;

export default function NotebookView({
  notebook,
  settings,
  tabbed,
  shown = true,
  onBack,
  onOpenSettings,
  onRenamed,
  onNotebookMoved,
  onSettingsChanged,
  onOpenNotebook,
}: {
  notebook: Notebook;
  settings: Settings;
  /** Desktop: App's tab strip is the top bar, so this view draws no header. */
  tabbed?: boolean;
  /** This notebook is the one on screen (App keeps other open notebooks mounted, hidden). */
  shown?: boolean;
  onBack: () => void;
  onOpenSettings: () => void;
  onRenamed: () => void;
  /** Folder changes via /move in chat — App refreshes notebooks+folders. */
  onNotebookMoved: () => void;
  /** Settings mutated via /model in chat — App reloads the settings object. */
  onSettingsChanged: () => void;
  /** /clone yes — App switches to the cloned notebook. */
  onOpenNotebook: (id: string) => void;
}) {
  const [sources, setSources] = useState<Source[]>([]);
  const [shareOpen, setShareOpen] = useState(false);
  /** Opened from someone's link: their sources and outputs can't be changed here. */
  const readOnly = !!notebook.share_id;
  const localOnly = useLocalOnly();
  const [artifacts, setArtifacts] = useState<Artifact[]>([]);
  const [chats, setChats] = useState<Chat[]>([]);
  const saved = useMemo(() => loadSaved(notebook.id), [notebook.id]);
  /** The chats on screen (one on phones). Their order here never changes, so moving one never remounts it. */
  const [panes, setPanes] = useState<Pane[]>([]);
  /** How they're arranged; kept in step with `panes` (see layoutNow). */
  const [layout, setLayout] = useState<LayoutNode | null>(saved.layout);
  const layoutNow = useMemo(() => normalizeLayout(layout, panes.map((p) => p.id)), [layout, panes]);
  /** Panes in reading order: left to right, top to bottom. */
  const orderedPanes = useMemo(
    () => leaves(layoutNow).map((id) => panes.find((p) => p.id === id)!).filter(Boolean),
    [layoutNow, panes]
  );
  /** The pane the chat list, "New chat" and /clear act on. */
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const focused = panes.find((p) => p.id === focusedId) ?? orderedPanes[0] ?? null;
  const activeChatId = focused?.chatId ?? null;
  /** Show `chatId` in the focused pane; a chat already open in another pane is focused there instead. */
  const setActiveChatId = useCallback(
    (chatId: string | null) => {
      if (!chatId) return;
      const open = panes.find((p) => p.chatId === chatId);
      if (open) return setFocusedId(open.id);
      const target = focused?.id;
      setPanes((cur) =>
        cur.length === 0 ? [paneOf(chatId)] : cur.map((p) => (p.id === (target ?? cur[0].id) ? { ...p, chatId } : p))
      );
    },
    [panes, focused?.id]
  );
  /** Keep panes whose chats still exist; never leave none while there's a chat. */
  const prunePanes = useCallback((list: Chat[]) => {
    setPanes((cur) => {
      const kept = cur.filter((p) => isTempId(p.chatId) || list.some((c) => c.id === p.chatId));
      if (kept.length === cur.length && kept.length > 0) return cur;
      return kept.length ? kept : list[0] ? [paneOf(list[0].id)] : [];
    });
  }, []);
  // Remember which chats were open and how they were arranged, per notebook.
  useEffect(() => {
    if (panes.length) localStorage.setItem(layoutKey(notebook.id), JSON.stringify({ panes: panes.map(savable), layout: layoutNow }));
  }, [panes, layoutNow, notebook.id]);
  const [titleDraft, setTitleDraft] = useState(notebook.title);
  const [leftW, setLeftW] = useState(() => clamp(PANEL_MIN.left, PANEL_MAX, num(LS.left, PANEL_W.left)));
  const [rightW, setRightW] = useState(() => clamp(PANEL_MIN.right, PANEL_MAX, num(LS.right, PANEL_W.right)));
  const [split, setSplit] = useState(() => clamp(0.25, 0.8, num(LS.split, SPLIT)));
  const [panelFlags, togglePanel] = usePanelFlags();
  const { swapped } = panelFlags;
  const leftColRef = useRef<HTMLDivElement>(null);
  /** Phones and upright tablets show one panel at a time (see the end of this component). */
  const phone = useMediaQuery(NARROW);
  const [tab, setTab] = useState<"sources" | "chat" | "studio">("chat");
  const [chatsOpen, setChatsOpen] = useState(false);
  /** Touch screens: the on-screen keyboard is up (a text field has focus); the tab bar steps aside. */
  const [typing, setTyping] = useState(false);
  useEffect(() => {
    if (!phone || !window.matchMedia("(pointer: coarse)").matches) return;
    const isField = (el: EventTarget | Element | null) =>
      el instanceof HTMLElement && el.matches("input:not([type=checkbox]):not([type=radio]), textarea, [contenteditable=true]");
    const onFocus = (e: FocusEvent) => setTyping(isField(e.target));
    // Focus may be moving to another field: check where it landed.
    const onBlur = () => setTimeout(() => setTyping(isField(document.activeElement)), 0);
    document.addEventListener("focusin", onFocus);
    document.addEventListener("focusout", onBlur);
    return () => {
      document.removeEventListener("focusin", onFocus);
      document.removeEventListener("focusout", onBlur);
      setTyping(false);
    };
  }, [phone]);
  const studioRef = useRef<StudioPanelHandle>(null);
  // Phones: asking about a highlight from Sources or Studio shows the chat that answers.
  useEffect(() => (phone ? onAsk(() => setTab("chat")) : undefined), [phone]);

  // persist layout preferences
  useEffect(() => { localStorage.setItem(LS.left, String(leftW)); }, [leftW]);
  useEffect(() => { localStorage.setItem(LS.right, String(rightW)); }, [rightW]);
  /** While a Studio output is open the panel has a width of its own, wider for reading until it's dragged. */
  const [studioReading, setStudioReading] = useState(false);
  const [readW, setReadW] = useState(() => num(LS.reading, 0));
  useEffect(() => {
    if (readW) localStorage.setItem(LS.reading, String(readW));
    else localStorage.removeItem(LS.reading);
  }, [readW]);
  /** The row the three panels share; its width caps the side ones, so the chat never disappears. */
  const [row, setRow] = useState<HTMLDivElement | null>(null);
  const [rowW, setRowW] = useState(0);
  useEffect(() => {
    if (!row) return;
    const measure = () => row.clientWidth && setRowW(row.clientWidth);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(row);
    return () => ro.disconnect();
  }, [row]);
  const roomBeside = (other: number) => Math.min(PANEL_MAX, (rowW || 1280) - other - CHAT_ROOM);
  const wantStudioW = studioReading ? readW || Math.max(rightW, PANEL_W.reading) : rightW;
  const studioW = Math.max(PANEL_MIN.right, Math.min(wantStudioW, roomBeside(panelFlags.hideSources ? 0 : PANEL_MIN.left)));
  const sourcesW = Math.max(PANEL_MIN.left, Math.min(leftW, roomBeside(panelFlags.hideStudio ? 0 : studioW)));
  const setStudioW = (w: number) =>
    (studioReading ? setReadW : setRightW)(clamp(PANEL_MIN.right, Math.max(PANEL_MIN.right, roomBeside(panelFlags.hideSources ? 0 : sourcesW)), w));
  useEffect(() => { localStorage.setItem(LS.split, String(split)); }, [split]);

  const refreshSources = useCallback(async () => {
    setSources(await listSources(notebook.id));
  }, [notebook.id]);

  const [citeOpen, setCiteOpen] = useState<{ source: Source; target?: CiteTarget } | null>(null);
  /** A reply's citation clicked: that source, at the page, slide or time it names. */
  const openCitation = useCallback(
    (sourceId: string, target: CiteTarget) => {
      const source = sources.find((s) => s.id === sourceId);
      if (source) setCiteOpen({ source, target });
    },
    [sources]
  );

  /**
   * The sources ticked for chat (Sources list checkboxes); null = all of them.
   * Kept per notebook on this device.
   */
  const [chatPick, setChatPickState] = useState<ReadonlySet<string> | null>(() => loadChatPick(notebook.id));
  useEffect(() => setChatPickState(loadChatPick(notebook.id)), [notebook.id]);
  const setChatPick = useCallback(
    (ids: ReadonlySet<string> | null) => {
      setChatPickState(ids);
      saveChatPick(notebook.id, ids);
    },
    [notebook.id]
  );
  // Ticks of sources that no longer exist don't count; none left ticked = all.
  const livePick = useMemo(() => {
    if (!chatPick) return null;
    const ids = new Set(sources.filter((s) => chatPick.has(s.id)).map((s) => s.id));
    return ids.size > 0 ? ids : null;
  }, [chatPick, sources]);

  const refreshArtifacts = useCallback(async () => {
    setArtifacts(await listArtifacts(notebook.id));
  }, [notebook.id]);

  const refreshChats = useCallback(async () => {
    const list = await listChats(notebook.id);
    setChats(list);
    return list;
  }, [notebook.id]);

  // Changes pulled from other devices (BrewLM Sync).
  useEffect(
    () =>
      onRemoteChanges((c) => {
        if (c.tables.has("sources")) void refreshSources();
        if (c.tables.has("artifacts")) void refreshArtifacts();
        if (c.tables.has("chats")) void refreshChats().then(prunePanes);
      }),
    [refreshSources, refreshArtifacts, refreshChats, prunePanes]
  );

  // Recordings stored or transcribed in the background (ingest.ts).
  useEffect(() => onSourcesChanged((id) => id === notebook.id && void refreshSources()), [notebook.id, refreshSources]);

  /**
   * A lecture recorded here (Sources → Record) was transcribed: make its study
   * guide in Studio, unless that's turned off. Waits for the sources list to
   * hold the transcript, so Studio reads it.
   */
  const [guideFor, setGuideFor] = useState<{ sourceId: string; name: string } | null>(null);
  useEffect(
    () =>
      onLectureReady((e) => {
        if (e.notebookId !== notebook.id || !e.transcribed || readOnly || !studyGuideAfterRecording()) return;
        setGuideFor({ sourceId: e.sourceId, name: e.name });
        void refreshSources();
      }),
    [notebook.id, readOnly, refreshSources]
  );
  useEffect(() => {
    if (!guideFor || !studioRef.current) return;
    if (!sources.some((s) => s.id === guideFor.sourceId && s.text)) return;
    setGuideFor(null);
    const made = studyCommand({ kind: "report", report: "study-guide", sourceIds: [guideFor.sourceId] });
    if (typeof made === "string") return;
    const title = `Study guide: ${guideFor.name}`;
    if (made.cmd.tool === "report") void studioRef.current.run({ ...made.cmd, label: title, title });
  }, [guideFor, sources]);

  /** Files dropped/picked in chat become notebook sources (+ auto-@mention). */
  const handleChatFiles = useCallback(
    async (files: FileList | File[]) => {
      const result = await ingestFiles(notebook.id, files);
      refreshSources();
      // A recording dropped into chat is about to be asked about: wait for its
      // transcript (the Sources list shows the progress meanwhile).
      const later = await result.pending;
      if (later.length) refreshSources();
      return { ...result, errors: [...result.errors, ...later] };
    },
    [notebook.id, refreshSources]
  );

  /** `/note <text>` in chat — save pasted text as a source. */
  const handleAddNote = useCallback(
    async (text: string, title?: string) => {
      const flat = text.replace(/\s+/g, " ").trim();
      title ||= flat.length > 42 ? flat.slice(0, 42).trimEnd() + "…" : flat || "Pasted note";
      const src = await addSource(notebook.id, "text", title, text);
      refreshSources();
      return src;
    },
    [notebook.id, refreshSources]
  );

  /** `/url <link>` in chat — fetch a web page and save it as a link source. */
  const handleAddLink = useCallback(
    async (url: string) => {
      const { title, text, finalUrl } = await fetchLinkContent(url);
      const src = await addSource(notebook.id, "link", title, text, finalUrl);
      refreshSources();
      return src;
    },
    [notebook.id, refreshSources]
  );

  // Load per-notebook data; guarantee at least one chat exists (atomic in the
  // DB — StrictMode's double-mount can't duplicate it) and select the most
  // recently active one.
  useEffect(() => {
    setTitleDraft(notebook.title);
    refreshSources();
    refreshArtifacts();
    let cancelled = false;
    (async () => {
      await ensureChat(notebook.id);
      const list = await refreshChats();
      if (!cancelled) {
        setChats(list);
        setPanes((cur) => {
          const exists = (p: Pane) => isTempId(p.chatId) || list.some((c) => c.id === p.chatId);
          if (cur.length && cur.every(exists)) return cur;
          // First open: bring back the panes from last time.
          const keep = (cur.length ? cur : saved.panes).filter(exists);
          return keep.length ? keep : list[0] ? [paneOf(list[0].id)] : [];
        });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [notebook.id, notebook.title, refreshSources, refreshArtifacts, refreshChats, saved]);

  const commitTitle = async () => {
    const t = titleDraft.trim();
    if (t && t !== notebook.title) {
      await renameNotebook(notebook.id, t);
      onRenamed();
    } else {
      setTitleDraft(notebook.title);
    }
  };

  const newChat = async () => {
    const chat = await createChat(notebook.id);
    await refreshChats();
    setActiveChatId(chat.id);
  };

  /** Open a fresh chat on one side of `beside` (up to MAX_PANES), on the app's current model. */
  const addPane = async (beside: string, edge: Edge) => {
    if (panes.length >= MAX_PANES || !layoutNow) return;
    const chat = await createChat(notebook.id);
    await refreshChats();
    const pane: Pane = { ...paneOf(chat.id), model: settings.model, provider: settings.provider };
    setPanes((cur) => (cur.length >= MAX_PANES ? cur : [...cur, pane]));
    setLayout(insertLeaf(layoutNow, pane.id, beside, edge));
    setFocusedId(pane.id);
  };

  /** The model a pane runs: its own, unless the provider changed since it was picked. */
  const paneModel = (p: Pane) => {
    if (!p.model || p.provider !== settings.provider) return settings.model;
    return p.provider === "brewlm" ? currentBrewlmModel(p.model) : p.model;
  };

  const closePane = async (id: string) => {
    const rest = panes.filter((p) => p.id !== id);
    if (rest.length === 0) return;
    // Down to one chat: it keeps the model it was on, which becomes the app's model.
    if (rest.length === 1) {
      const m = paneModel(rest[0]);
      rest[0] = { id: rest[0].id, chatId: rest[0].chatId };
      if (m !== settings.model) {
        await setSetting("model", m);
        onSettingsChanged();
      }
    }
    setPanes(rest);
    if (focusedId === id) setFocusedId(null);
  };

  const setPaneModel = (id: string, model: string) =>
    setPanes((cur) => cur.map((p) => (p.id === id ? { ...p, model, provider: settings.provider } : p)));

  /** /clone command — exact copy of this notebook (sources, chats, studio). */
  const handleClone = async (title: string, jump: boolean): Promise<string> => {
    const clone = await cloneNotebook(notebook.id, title, { includeChats: true });
    onNotebookMoved(); // App refreshes the homepage lists
    if (jump) onOpenNotebook(clone.id);
    return clone.title;
  };

  /**
   * /remove command — bulk delete sources (optionally one type), all chats,
   * or studio outputs (optionally one kind). Chats get replaced by a fresh one.
   */
  const handleRemove = async (
    what: string,
    filter?: string
  ): Promise<{ reply: string; chatReplaced?: boolean }> => {
    const CANCELLED = { reply: "Cancelled — nothing was removed." };
    const confirmRemove = (what: string) =>
      confirmAction({
        title: "Remove from this notebook?",
        message: `This deletes ${what}. This can't be undone.`,
        confirmLabel: "Remove",
      });
    const SOURCE_TYPES: Record<string, SourceType> = {
      text: "text", texts: "text",
      link: "link", links: "link",
      pdf: "pdf", pdfs: "pdf",
      image: "image", images: "image",
      audio: "audio", audios: "audio",
      file: "file", files: "file",
      context: "context",
    };
    const ARTIFACT_KINDS: Record<string, ArtifactKind> = {
      flashcard: "flashcards", flashcards: "flashcards",
      quiz: "quiz", quizzes: "quiz",
      mindmap: "mindmap", mindmaps: "mindmap",
      audio: "audio", audios: "audio",
      report: "report", reports: "report",
      research: "research",
      note: "notes", notes: "notes",
      drawing: "drawing", drawings: "drawing",
      interactive: "interactive", interactives: "interactive",
      document: "document", documents: "document", doc: "document", docs: "document",
    };

    if (what === "sources") {
      const t = filter ? SOURCE_TYPES[filter] : undefined;
      if (filter && !t) {
        return { reply: `I don't know a source type "${filter}" — try text, links, pdf, images, audio, files, or context.` };
      }
      const count = sources.filter((s) => !t || s.type === t).length;
      if (count > 0 && !(await confirmRemove(`${count} ${t ? t + " " : ""}source${count === 1 ? "" : "s"}`))) return CANCELLED;
      const n = await deleteSources(notebook.id, t);
      refreshSources();
      return {
        reply: n === 0
          ? `No sources${t ? ` of type ${t}` : ""} to remove.`
          : `Removed ${n} ${t ? t + " " : ""}source${n === 1 ? "" : "s"}.`,
      };
    }

    if (what === "chats") {
      if (!(await confirmRemove(`all ${chats.length} chat${chats.length === 1 ? "" : "s"}, including this one`))) return CANCELLED;
      await deleteAllChats(notebook.id);
      const fresh = await createChat(notebook.id);
      await refreshChats();
      setPanes([{ ...(focused ?? paneOf(fresh.id)), chatId: fresh.id }]);
      setFocusedId(null);
      const reply = "Removed all chats — this is a fresh one.";
      // The old chat (and the message this command ran in) is gone: post the
      // confirmation into the fresh chat ourselves.
      await addMessage(fresh.id, notebook.id, "assistant", reply);
      return { reply, chatReplaced: true };
    }

    if (what === "studios") {
      const k = filter ? ARTIFACT_KINDS[filter] : undefined;
      if (filter && !k) {
        return { reply: `I don't know a studio output type "${filter}" — try flashcards, quizzes, mindmaps, audios, reports, research, drawings, documents, or notes.` };
      }
      const count = artifacts.filter((a) => !k || a.kind === k).length;
      if (count > 0 && !(await confirmRemove(`${count} ${k ? k + " " : ""}studio output${count === 1 ? "" : "s"}`))) return CANCELLED;
      const n = await deleteArtifacts(notebook.id, k);
      refreshArtifacts();
      return {
        reply: n === 0
          ? `No studio outputs${k ? ` of type ${k}` : ""} to remove.`
          : `Removed ${n} ${k ? k + " " : ""}studio output${n === 1 ? "" : "s"}.`,
      };
    }

    return { reply: "I didn't get that — try /remove sources, /remove chats, or /remove studios." };
  };

  /** Called by ChatPanel whenever a message lands; auto-titles fresh chats. */
  const handleChatActivity = useCallback(
    async (chatId: string, firstUserText?: string) => {
      if (isTempId(chatId)) return; // nothing to keep or title
      await touchChat(chatId);
      const list = await refreshChats();
      const chat = list.find((c) => c.id === chatId);
      if (chat && chat.title === "New chat" && firstUserText) {
        const title = firstUserText.replace(/\s+/g, " ").trim().slice(0, 48);
        await renameChat(chatId, title + (firstUserText.trim().length > 48 ? "…" : ""));
        await refreshChats();
      }
    },
    [refreshChats]
  );

  /**
   * A pane into a temporary chat (nothing saved) and back: back returns to the
   * chat it replaced, and the temporary messages are gone.
   */
  const toggleTempChat = (paneId: string) => {
    setFocusedId(paneId);
    setPanes((cur) =>
      cur.map((p) => {
        if (p.id !== paneId) return p;
        if (!isTempId(p.chatId)) return { ...p, chatId: newTempId(), tempBack: p.chatId };
        const { tempBack, ...rest } = p;
        const back = tempBack && chats.some((c) => c.id === tempBack) ? tempBack : chats[0]?.id;
        return back ? { ...rest, chatId: back } : p;
      })
    );
  };

  const handleDeleteChat = async (chatId: string) => {
    // /clear in a temporary chat: start a fresh one (there's nothing saved to delete).
    if (isTempId(chatId)) {
      setPanes((cur) => cur.map((p) => (p.chatId === chatId ? { ...p, chatId: newTempId() } : p)));
      return;
    }
    await deleteChat(chatId);
    const list = await refreshChats();
    const at = panes.find((p) => p.chatId === chatId);
    if (!at) return;
    if (panes.length > 1) {
      // Side by side: the pane closes with its chat.
      setPanes((cur) => cur.filter((p) => p.id !== at.id));
      if (focusedId === at.id) setFocusedId(null);
      return;
    }
    const next = list[0] ?? (await createChat(notebook.id));
    if (!list[0]) await refreshChats();
    setPanes((cur) => cur.map((p) => (p.id === at.id ? { ...p, chatId: next.id } : p)));
  };

  // Each panel is built once and placed in whichever layout this screen uses.
  const header = (
    <header
      className={`flex shrink-0 items-center gap-2 border-b border-edge-soft bg-panel px-3 ${
        phone ? "safe-top box-content h-12" : "h-12"
      }`}
    >
      <IconButton onClick={onBack} label="Back to notebooks">
        <ArrowLeft size={16} strokeWidth={1.8} />
      </IconButton>
      <input
        value={titleDraft}
        maxLength={TITLE_MAX}
        onChange={(e) => setTitleDraft(e.target.value)}
        onBlur={commitTitle}
        onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
        readOnly={readOnly}
        className="min-w-0 flex-1 rounded-md bg-transparent px-1.5 py-1 text-[14px] font-semibold tracking-tight outline-none hover:bg-hover-soft focus:bg-hover-soft"
        aria-label="Notebook title"
      />
      {localOnly.enabled && localOnly.isLocal("notebooks", notebook.id) && (
        <button
          onClick={() => void toggleLocalOnly("notebooks", notebook.id, notebook.title, false)}
          className="shrink-0 rounded-md px-1.5 py-1 hover:bg-hover-soft"
          title="Kept on this device only. Click to sync this notebook to your other devices again"
        >
          <LocalOnlyBadge />
        </button>
      )}
      {!readOnly && (
        <IconButton onClick={() => setShareOpen(true)} label="Share notebook">
          <Share2 size={15} strokeWidth={1.8} />
        </IconButton>
      )}
      <IconButton onClick={onOpenSettings} label="Settings">
        <SettingsIcon size={15} strokeWidth={1.8} />
      </IconButton>
    </header>
  );

  // A colored notebook wears its color as the accent (notebookColors.ts).
  const tintStyle = notebookTintStyle(notebook.color);
  const tintClass = tintStyle ? " nb-tint nb-accent" : "";

  const constitutionOn = (notebook.constitution_on ?? 1) !== 0;
  const sourcesPanel = (
    <SourcesPanel
      notebookId={notebook.id}
      sources={sources}
      constitutionOn={constitutionOn}
      onChanged={refreshSources}
      showDetails={settings.showDetails}
      readOnly={readOnly}
      onOpenSettings={onOpenSettings}
      chatPick={livePick}
      onChatPick={setChatPick}
    />
  );
  // Studio never sees the constitution — it governs chat only; Studio tools
  // carry their own settings (customize modals).
  const studioSources = useMemo(() => sources.filter((s) => s.type !== "context"), [sources]);

  const chatsPanel = (
    <ChatsPanel
      chats={chats}
      activeChatId={activeChatId}
      openChatIds={orderedPanes.length > 1 ? orderedPanes.map((p) => p.chatId) : undefined}
      onSelect={(chatId) => {
        setActiveChatId(chatId);
        setChatsOpen(false);
      }}
      onNew={() => {
        void newChat();
        setChatsOpen(false);
      }}
      onRename={async (chatId, title) => {
        await renameChat(chatId, title);
        await refreshChats();
      }}
      onDelete={handleDeleteChat}
      onPin={async (chatId, pinned) => {
        await setChatPinned(chatId, pinned);
        await refreshChats();
      }}
    />
  );

  /* ---------------- side-by-side chat layout (desktop) ---------------- */

  const chatAreaRef = useRef<HTMLDivElement>(null);
  const placed = useMemo(() => (layoutNow ? layoutRects(layoutNow) : { panes: [], dividers: [] }), [layoutNow]);
  const rectOf = (id: string) => placed.panes.find((p) => p.id === id)?.rect ?? { x: 0, y: 0, w: 1, h: 1 };
  /** A chat being dragged by its title, and where it would land. */
  const [drag, setDrag] = useState<{ id: string; target: string | null; zone: Edge | "center" } | null>(null);

  /** Pointer down on a chat's title: past a few pixels it becomes a drag onto another chat. */
  const startPaneDrag = (e: RPointerEvent, id: string) => {
    if (e.button !== 0 || panes.length < 2) return;
    const sx = e.clientX;
    const sy = e.clientY;
    let moving = false;
    let landing: { target: string | null; zone: Edge | "center" } = { target: null, zone: "center" };
    const move = (ev: PointerEvent) => {
      if (!moving) {
        if (Math.hypot(ev.clientX - sx, ev.clientY - sy) < 6) return;
        moving = true;
        document.body.classList.add("select-none");
      }
      const box = chatAreaRef.current?.getBoundingClientRect();
      if (!box) return;
      const fx = (ev.clientX - box.left) / box.width;
      const fy = (ev.clientY - box.top) / box.height;
      const over = placed.panes.find(
        ({ rect: r }) => fx >= r.x && fx < r.x + r.w && fy >= r.y && fy < r.y + r.h
      );
      landing =
        over && over.id !== id
          ? { target: over.id, zone: dropZone((fx - over.rect.x) / over.rect.w, (fy - over.rect.y) / over.rect.h) }
          : { target: null, zone: "center" };
      setDrag({ id, ...landing });
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      document.body.classList.remove("select-none");
      setDrag(null);
      const { target, zone } = landing;
      if (!moving || !target || !layoutNow) return;
      setLayout(zone === "center" ? swapLeaves(layoutNow, id, target) : moveLeaf(layoutNow, id, target, zone));
      setFocusedId(id);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  /** Drag a divider between chats. */
  const startResize = (d: Divider) => {
    const box = chatAreaRef.current;
    if (!box || !layoutNow) return null;
    const start = layoutNow;
    const extent = d.dir === "row" ? d.span.w * box.offsetWidth : d.span.h * box.offsetHeight;
    const min = Math.min(0.45, PANE_MIN[d.dir] / extent);
    return (delta: number) => setLayout(resizeAt(start, d.path, d.index, delta / extent, min));
  };

  const preset = presetOf(layoutNow);
  const layoutMenuFor = (pane: Pane) => (
    <ChatLayoutMenu
      count={panes.length}
      presets={presetsFor(panes.length)}
      current={preset}
      onAdd={panes.length < MAX_PANES ? (edge) => void addPane(pane.id, edge) : undefined}
      onPreset={(p) => setLayout(PRESETS[p].build(orderedPanes.map((x) => x.id)))}
      panels={{
        sources: !panelFlags.hideSources,
        studio: !panelFlags.hideStudio,
        swapped,
        onToggle: (k) => togglePanel(k === "sources" ? "hideSources" : k === "studio" ? "hideStudio" : "swapped"),
      }}
    />
  );

  const panesFor = phone ? (focused ? [focused] : []) : panes;
  /** Settings as a pane sees them: its own model swapped in (one stable object per model). */
  const settingsFor = useMemo(() => {
    const cache = new Map<string, Settings>();
    return (model: string) => {
      if (model === settings.model) return settings;
      if (!cache.has(model)) cache.set(model, { ...settings, model });
      return cache.get(model)!;
    };
  }, [settings]);
  const chatPanelFor = (pane: Pane) => {
    const chat = chats.find((c) => c.id === pane.chatId);
    const model = paneModel(pane);
    const own = panes.length > 1 && !phone;
    return (
    <ChatPanel
      key={pane.id}
      notebookId={notebook.id}
      chatId={pane.chatId}
      notebookTitle={notebook.title}
      notebookFolderId={notebook.folder_id}
      chatTitle={chat?.title ?? ""}
      temporary={isTempId(pane.chatId)}
      onToggleTemporary={() => toggleTempChat(pane.id)}
      sources={sources}
      artifacts={artifacts}
      settings={settingsFor(model)}
      onOpenSettings={onOpenSettings}
      onChatActivity={handleChatActivity}
      onAddFiles={handleChatFiles}
      onNotebookMoved={onNotebookMoved}
      onNewChat={async () => {
        setFocusedId(pane.id);
        const c = await createChat(notebook.id);
        await refreshChats();
        setPanes((cur) => cur.map((p) => (p.id === pane.id ? { ...p, chatId: c.id } : p)));
      }}
      onAddNote={handleAddNote}
      onOpenNotebook={onOpenNotebook}
      onOpenCitation={openCitation}
      chatSourceIds={livePick}
      onAddLink={handleAddLink}
      onClearChat={() => handleDeleteChat(pane.chatId)}
      onReturnHome={onBack}
      onSettingsChanged={onSettingsChanged}
      onStudioCommand={(cmd) => {
        if (phone) setTab("studio"); // show what the command makes
        return studioRef.current!.run(cmd);
      }}
      studyActions={!readOnly}
      onCloneNotebook={handleClone}
      onRemove={handleRemove}
      notebookStarred={notebook.starred === 1}
      notebookGrounded={notebook.grounded ?? 1}
      notebookConstitutionOn={notebook.constitution_on ?? 1}
      chatBg={notebook.chat_bg}
      chatBgDim={notebook.chat_bg_dim}
      onChatBgChange={async (bg, dim) => {
        await setNotebookChatBg(notebook.id, bg);
        await setNotebookChatBgDim(notebook.id, dim);
        onNotebookMoved();
      }}
      onShowChats={phone ? () => setChatsOpen(true) : undefined}
      onSetModel={own ? (id) => setPaneModel(pane.id, id) : undefined}
      headerTools={phone ? undefined : layoutMenuFor(pane)}
      onTitlePointerDown={own ? (e) => startPaneDrag(e, pane.id) : undefined}
      onClosePane={own ? () => void closePane(pane.id) : undefined}
      // A notebook in a background tab never takes a "select to ask" meant for the one on screen.
      focused={shown && (!own || pane.id === focused?.id)}
      onFocusPane={own && pane.id !== focused?.id ? () => setFocusedId(pane.id) : undefined}
    />
    );
  };

  const studioPanel = (
    <StudioPanel
      ref={studioRef}
      notebookId={notebook.id}
      width={phone ? "100%" : studioW}
      onReadingChange={setStudioReading}
      sources={studioSources}
      artifacts={artifacts}
      settings={settings}
      onArtifactsChanged={refreshArtifacts}
      onSourcesChanged={refreshSources}
      onOpenSettings={onOpenSettings}
      readOnly={readOnly}
      onLeft={!phone && swapped}
      hidden={!phone && panelFlags.hideStudio}
    />
  );

  const sharedBanner = readOnly && (
    <SharedBanner
      notebook={notebook}
      onUpdated={() => {
        refreshSources();
        refreshArtifacts();
        void refreshChats();
        onNotebookMoved(); // App reloads the notebook row (its version)
      }}
      onCopied={(id) => {
        onNotebookMoved();
        onOpenNotebook(id);
      }}
    />
  );

  // ⌘K result in this notebook: once its tab shows and the item has loaded,
  // open the source at the passage, the chat at the message, or the output.
  const [jump, jumpDone] = usePendingJump(notebook.id);
  useEffect(() => {
    if (!jump || !shown) return;
    if (jump.kind === "source") {
      const source = sources.find((x) => x.id === jump.sourceId);
      if (!source) return;
      setCiteOpen({ source, target: jump.target });
    } else if (jump.kind === "chat") {
      if (!panes.length || !chats.some((c) => c.id === jump.chatId)) return;
      setActiveChatId(jump.chatId);
      if (jump.messageId) requestMessageFocus(jump.chatId, jump.messageId);
      if (phone) setTab("chat");
    } else {
      const a = artifacts.find((x) => x.id === jump.artifactId);
      if (!a || !studioRef.current) return;
      if (phone) setTab("studio");
      else if (panelFlags.hideStudio) togglePanel("hideStudio");
      studioRef.current.open(a);
    }
    jumpDone();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jump, shown, sources, chats, panes.length, artifacts]);

  // The setup tour (TourGuide.tsx): show the panel its current stop talks about.
  const tourView = useTour().view;
  const tourPanel = shown ? panelFor(tourView, notebook.id) : null;
  const tourStop = tourView.at === "stop" ? tourView.stop : null;
  useEffect(() => {
    if (!tourPanel) return;
    if (phone) setTab(tourPanel);
    else if (tourPanel === "sources" && readFlag("hideSources")) togglePanel("hideSources");
    else if (tourPanel === "studio" && readFlag("hideStudio")) togglePanel("hideStudio");
    if (tourStop !== "passage") setCiteOpen(null);
    if (tourStop !== "output") studioRef.current?.close();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tourPanel, tourStop, phone]);

  /** A source opened from a reply's citation, at the place it cites. */
  const citeModal = citeOpen && (
    <SourceViewModal
      key={`${citeOpen.source.id}:${JSON.stringify(citeOpen.target)}`}
      source={citeOpen.source}
      target={citeOpen.target}
      onClose={() => setCiteOpen(null)}
      onChanged={refreshSources}
      showDetails={settings.showDetails}
    />
  );

  /** Highlight text in a reply, a Studio output or a source: ask about it, or keep it as a note. */
  const selectAsk = <SelectionAsk onSaveNote={readOnly ? undefined : handleAddNote} />;

  const shareModal = shareOpen && (
    <ShareDialog
      notebookId={notebook.id}
      onClose={() => setShareOpen(false)}
      onOpenSettings={() => {
        setShareOpen(false);
        onOpenSettings();
      }}
    />
  );

  if (phone) {
    // One panel at a time, picked from the tab bar. All three stay mounted
    // (hidden ones too), so a streaming reply or a Studio job carries on.
    const tabs = [
      { id: "sources", label: "Sources", icon: Library, badge: sources.length || undefined },
      { id: "chat", label: "Chat", icon: MessageSquare },
      { id: "studio", label: "Studio", icon: Sparkles, badge: artifacts.length || undefined },
    ] as const;
    return (
      <div data-notebook={notebook.id} className={`flex h-full flex-col${tintClass}`} style={tintStyle}>
        {header}
        {sharedBanner}
        <div className="relative min-h-0 flex-1">
          <div className={`absolute inset-0 flex flex-col bg-panel ${tab === "sources" ? "" : "hidden"}`}>{sourcesPanel}</div>
          <div className={`absolute inset-0 flex flex-col ${tab === "chat" ? "" : "hidden"}`}>{panesFor.map((p) => chatPanelFor(p))}</div>
          <div className={`absolute inset-0 flex flex-col ${tab === "studio" ? "" : "hidden"}`}>{studioPanel}</div>
        </div>
        {/* The audio player docks here, above the tabs, instead of floating over them. */}
        {shown && <div className={typing ? "hidden" : ""}><MiniPlayerDock level={1} /></div>}
        <nav
          className={`safe-bottom shrink-0 border-t border-edge-soft bg-panel ${typing ? "hidden" : "flex"}`}
          aria-label="Notebook sections"
        >
          {tabs.map((t) => (
            <button
              key={t.id}
              onClick={() => setTab(t.id)}
              aria-current={tab === t.id ? "page" : undefined}
              className={`flex h-14 flex-1 flex-col items-center justify-center gap-0.5 text-[11px] font-medium transition-colors ${
                tab === t.id ? "text-accent" : "text-ink-3"
              }`}
            >
              <span className="relative">
                <t.icon size={20} strokeWidth={tab === t.id ? 2.1 : 1.7} />
                {"badge" in t && t.badge !== undefined && (
                  <span className="absolute -right-2.5 -top-1 min-w-4 rounded-full bg-hover px-1 text-center text-[9.5px] leading-4 text-ink-2">
                    {t.badge}
                  </span>
                )}
              </span>
              {t.label}
            </button>
          ))}
        </nav>
        {chatsOpen && (
          <Modal title="Chats" onClose={() => setChatsOpen(false)}>
            <div className="-mx-5 -my-4 flex max-h-[60dvh] min-h-48 flex-col">{chatsPanel}</div>
          </Modal>
        )}
        {shareModal}
        {citeModal}
        {selectAsk}
      </div>
    );
  }

  return (
    <div data-notebook={notebook.id} className={`flex h-full flex-col${tintClass}`} style={tintStyle}>
      {!tabbed && header}
      {sharedBanner}
      {shareModal}
      {citeModal}
      {selectAsk}

      {/* three panels; swapped, Sources and chats sit on the right and Studio on the left */}
      <div ref={setRow} className={`flex min-h-0 flex-1 ${swapped ? "flex-row-reverse" : ""}`}>
        <div
          ref={leftColRef}
          className={`${swapped ? "anim-panel-right border-l" : "anim-panel-left border-r"} h-full shrink-0 flex-col border-edge-soft bg-panel ${
            panelFlags.hideSources ? "hidden" : "flex"
          }`}
          style={{ width: sourcesW }}
        >
          <div className="flex min-h-0 flex-col" style={{ flex: `${split} 1 0%`, minHeight: 110 }}>
            {sourcesPanel}
          </div>
          <PanelDivider
            dir="row"
            label="Resize sources and chats"
            onStart={() => {
              const h = leftColRef.current?.clientHeight || 800;
              return (d) => setSplit(clamp(0.15, 0.85, split + d / h));
            }}
            onReset={() => setSplit(SPLIT)}
            className="h-[5px] border-t border-edge-soft"
          />
          <div className="flex min-h-0 flex-col" style={{ flex: `${1 - split} 1 0%`, minHeight: 90 }}>
            {chatsPanel}
          </div>
        </div>
        <PanelDivider
          dir="col"
          label="Resize sources panel"
          onStart={() => {
            const max = Math.max(PANEL_MIN.left, roomBeside(panelFlags.hideStudio ? 0 : studioW));
            return (d) => setLeftW(clamp(PANEL_MIN.left, max, sourcesW + (swapped ? -d : d)));
          }}
          onReset={() => setLeftW(PANEL_W.left)}
          className={`w-[5px] ${panelFlags.hideSources ? "hidden" : ""}`}
        />
        {/* chats, placed by the layout; their DOM order never changes, so a move never remounts one */}
        <div ref={chatAreaRef} className="relative h-full min-w-0 flex-1">
          {panesFor.map((p) => {
            const r = rectOf(p.id);
            return (
              <div
                key={p.id}
                className={`absolute flex min-h-0 min-w-0 border-edge-soft transition-opacity ${r.x > 0.001 ? "border-l" : ""} ${
                  r.y > 0.001 ? "border-t" : ""
                } ${drag?.id === p.id ? "opacity-40" : ""} ${p.id === focused?.id ? "z-[1]" : "z-0"}`}
                style={{ left: pct(r.x), top: pct(r.y), width: pct(r.w), height: pct(r.h) }}
              >
                {chatPanelFor(p)}
              </div>
            );
          })}
          {placed.dividers.map((d) => {
            const row = d.dir === "row";
            return (
              <PanelDivider
                key={`${d.path.join(".")}:${d.index}`}
                dir={row ? "col" : "row"}
                label="Resize chats"
                onStart={() => startResize(d)}
                className={`absolute ${drag ? "pointer-events-none" : ""}`}
                style={
                  row
                    ? { left: `calc(${pct(d.at)} - 3px)`, width: 6, top: pct(d.span.y), height: pct(d.span.h) }
                    : { top: `calc(${pct(d.at)} - 3px)`, height: 6, left: pct(d.span.x), width: pct(d.span.w) }
                }
              />
            );
          })}
          {drag && (
            // Catches the pointer over the chats (iframes in replies would swallow it).
            <div className="absolute inset-0 z-[3] cursor-grabbing">
              {drag.target &&
                (() => {
                  const z = zoneRect(rectOf(drag.target), drag.zone);
                  return (
                    <div
                      className="pointer-events-none absolute flex items-center justify-center rounded-xl border-2 border-accent bg-accent/10 transition-all duration-100"
                      style={{ left: pct(z.x), top: pct(z.y), width: pct(z.w), height: pct(z.h) }}
                    >
                      <span className="rounded-full bg-accent px-2.5 py-1 text-[11.5px] font-medium text-accent-ink shadow">
                        {drag.zone === "center" ? "Swap" : "Move here"}
                      </span>
                    </div>
                  );
                })()}
            </div>
          )}
        </div>
        <PanelDivider
          dir="col"
          label="Resize studio panel"
          onStart={() => (d) => setStudioW(studioW + (swapped ? d : -d))}
          onReset={() => (studioReading ? setReadW(0) : setRightW(PANEL_W.right))}
          className={`w-[5px] ${panelFlags.hideStudio ? "hidden" : ""}`}
        />
        {studioPanel}
      </div>
    </div>
  );
}
