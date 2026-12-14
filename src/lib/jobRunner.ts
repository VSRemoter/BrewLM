/**
 * Mobile job runner: phones queue chat/generate/link jobs into the `jobs`
 * table (via the sharing server); this loop — running in the desktop webview —
 * drains them with the exact same pipelines as the desktop (LLM chat, Studio,
 * the Add link reader), writing results (chat messages, artifacts, sources)
 * straight into the shared SQLite database.
 *
 * Quick jobs (links, chat deletes, item edits) run in a lane of their own: reading a page
 * takes seconds, and shouldn't wait behind a podcast or deep research the
 * phone also queued. Every finished job announces what it changed, so the
 * desktop's open screens refresh as they do for Sync.
 */
import { buildSystemParts, buildSystemPrompt, replySourceTitle, selectChatHistory } from "../components/ChatPanel";
import { afterSummary, summaryPrompt } from "./chatCompact";
import {
  addArtifact,
  addMessage,
  addSource,
  createChat,
  deleteArtifact,
  deleteChat,
  deleteSource,
  getArtifact,
  sourceText,
  getDb,
  getNotebookConstitutionOn,
  getNotebookGrounded,
  listArtifacts,
  listMessages,
  getChatSummary,
  listSources,
  renameArtifact,
  renameChat,
  setArtifactPinned,
  setMessageReasoning,
  setMessageSteps,
  setNotebookConstitutionOn,
  setNotebookCover,
  setNotebookGrounded,
  setNotebookStarred,
  setSourcePinned,
  touchChat,
  deleteNotebook,
  touchNotebook,
  updateArtifact,
  updateSource,
} from "./db";
import { mediaBlob } from "./blobs";
import { ingestFiles } from "./ingest";
import { cloneNotebook } from "./share";
import { cleanUpShares } from "./shareLinks";
import { CONSTITUTION_TEMPLATES, CONSTITUTION_TITLE } from "./constitution";
import { reviseOutput, revoiced } from "./revise";
import { documentTitle, parseStudioCommand } from "./studioCommands";
import { writeInParts } from "./longWrite";
import {
  buildDocumentPrompt,
  DOC_FORMAT_INFO,
  DOCUMENT_ROLE,
  documentFromReply,
  documentSummary,
  isDocFormat,
  noSourcesSystem,
  type DocFormat,
} from "./document";
import { artifactText, buildMentionCatalog, exportName, resolveMentions, type MentionItem } from "./mentions";
import { mentionsForTurn, prepareMentions } from "./mentionLinks";
import { complete, isAbortError, type StreamOptions, type StreamUsage } from "./llm";
import { agentChat, agentInstructions, chatToolset, sourceShare, sumUsage, type AgentRun, type AgentStep } from "./agent";
import {
  cloneReply,
  constitutionTurn,
  fetchTurn,
  groundReply,
  imageTurn,
  isImageTurn,
  moveTurn,
  parseClone,
  searchTurn,
  starReply,
  SUMMARIZE_PROMPT,
  SUMMARIZE_RE,
} from "./chatTurns";
import { stripFetchMarker } from "./fetchList";
import { interactivePrior, pickAngle, pickFormat, shuffleQuizOptions, varietyNote, withVariety } from "./studioVariety";
import { buildPagePrompt, buildStoryboardPrompt, PAGE_SYSTEM, parseInteractive, STORYBOARD_ROLE, streamPass, writePage } from "./interactive";
import { expectedPageChars, pageStatus, storyboardStatus, type PassProgress } from "./interactiveProgress";
import { storeGeneratedImages, stripHistoryImages } from "./genImage";
import { ensureIndexed, indexSource, isRetrievable, rankChunks, wholeNotebookFits } from "./rag";
import { deckSystemPrompts, studioSystemPrompt } from "./studioGrounding";
import { BATCH_SIZE, deckCheckNote, deckCount, type QuizQuestion, writeDeck } from "./studyDeck";
import { chatExcerpts, excerptCap, wholeNotebookLimit } from "./chatExcerpts";
import { ensureMediaText } from "./media";
import { fetchLinkContent, fileToCoverDataUrl } from "./source";
import { deepResearch } from "./research";
import { contextBudget, ensureServerContext } from "./local";
import { activeKey, loadSettings, noKeyMessage } from "./settings";
import {
  buildFlashcardsPrompt,
  buildMindmapPrompt,
  buildQuizPrompt,
  buildReportPrompt,
  REPORT_FORMATS,
  REPORT_TYPE_LABELS,
  type Amount,
  type AudioFormat,
  type AudioLength,
  type AudioMode,
  type AudioOptions,
  type Difficulty,
} from "./studio";
import { writeAudioScript } from "./audioScript";
import { synthesizeScript, voiceUsed } from "./tts";
import {
  addOutputUsage,
  fmtUsageLine,
  meterModel,
  meterPrompt,
  meterTotal,
  meterUsage,
  meterVoice,
  newUsageMeter,
  parseOutputUsage,
  recordUsage,
  replyCostUsd,
} from "./usage";
import { announceChanges } from "./sync";
import type { ChatMessage, Source, Thinking } from "./types";

const POLL_MS = 3000;

interface JobRow {
  id: string;
  kind: string;
  notebook_id: string;
  status: string;
  payload: string;
}

/** Job kinds the quick lane runs; everything else (chat, generate) is the main lane. */
const QUICK = "kind IN ('link', 'chat.delete', 'edit')";

let timer: number | null = null;
let busy = false;
let linkBusy = false;

/** Tell the desktop's open screens what a phone job changed (as Sync does). */
function announce(tables: string[], notebookId: string, chatId?: string | null): void {
  announceChanges({
    tables: new Set(tables),
    notebookIds: new Set([notebookId]),
    chatIds: new Set(chatId ? [chatId] : []),
  });
}

/** Call once on app boot; safe to call again (idempotent). */
/**
 * What a phone edit the sharing server writes straight into the database
 * (not through a job, so nothing here ran it) touches, by its activity-log
 * action. Jobs announce their own changes.
 */
export function tablesForAction(action: string): string[] {
  if (action.startsWith("notebook.")) return ["notebooks"];
  if (action.startsWith("folder.")) return ["folders", "notebooks"];
  if (action === "source.text") return ["sources", "notebooks"];
  if (action === "chat.rename") return ["chats"];
  return [];
}

/** Activity rows already looked at, by time. */
let activitySeen = Date.now();

/** Refresh the desktop's open screens after phone edits made straight in the database. */
async function announcePhoneEdits(): Promise<void> {
  const d = await getDb();
  let rows: { action: string; created_at: number }[];
  try {
    rows = await d.select("SELECT action, created_at FROM activity WHERE created_at > $1 ORDER BY created_at", [
      activitySeen,
    ]);
  } catch {
    return; // no activity table: sharing has never run on this computer
  }
  if (rows.length === 0) return;
  activitySeen = rows[rows.length - 1].created_at;
  const tables = new Set(rows.flatMap((r) => tablesForAction(r.action)));
  if (tables.size > 0) announceChanges({ tables, notebookIds: new Set(), chatIds: new Set() });
}

export function startJobRunner(): void {
  if (timer !== null) return;
  console.info("MOBILE_JOB_RUNNER_STARTED");
  activitySeen = Date.now();
  const tick = () => {
    void drainOnce().catch((e) => console.warn("job runner:", e));
    void drainLinksOnce().catch((e) => console.warn("job runner (links):", e));
    void announcePhoneEdits().catch(() => {});
  };
  timer = window.setInterval(tick, POLL_MS);
  // Fail anything the last run left mid-flight before draining, so the
  // first drain can't race it.
  busy = linkBusy = true;
  void failInterruptedJobs()
    .catch((e) => console.warn("job runner:", e))
    .finally(() => {
      busy = linkBusy = false;
      tick();
    });
}

/**
 * A job still `running` at boot was cut off by a crash or quit — nothing is
 * working on it, and the drain loop only picks up `pending` ones. Fail it so
 * the phone stops showing it as in progress.
 */
async function failInterruptedJobs(): Promise<void> {
  const d = await getDb();
  await d.execute(
    "UPDATE jobs SET status = 'error', result = $1, progress = '', updated_at = $2 WHERE status = 'running'",
    ["BrewLM closed before this finished — try again.", Date.now()]
  );
}

export function stopJobRunner(): void {
  if (timer !== null) window.clearInterval(timer);
  timer = null;
}

/** Chat and Studio jobs, one at a time. */
async function drainOnce(): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    await runNext(`NOT (${QUICK})`, (payload, signal) => runJob(payload, signal));
  } finally {
    busy = false;
  }
}

/** Phone-added links, chat deletes and item edits, one at a time, beside the chat/Studio lane. */
async function drainLinksOnce(): Promise<void> {
  if (linkBusy) return;
  linkBusy = true;
  try {
    // Quick jobs back to back, so a few taps on the phone don't each wait a tick.
    while (
      await runNext(QUICK, (payload, signal) =>
        payload.kind === "chat.delete"
          ? runChatDeleteJob(payload as never)
          : payload.kind === "edit"
            ? runEditJob(payload as never)
            : runLinkJob(payload as never, signal)
      )
    );
  } finally {
    linkBusy = false;
  }
}

/** How often a running job checks whether the phone cancelled it. */
const CANCEL_POLL_MS = 1500;

/**
 * Claim the oldest pending job matching `where`, run it, and record the
 * outcome. False when there was nothing to run.
 */
async function runNext(
  where: string,
  run: (payload: { notebook_id: string } & Record<string, unknown>, signal: AbortSignal) => Promise<string>
): Promise<boolean> {
  const d = await getDb();
  const rows = await d.select<JobRow[]>(
    `SELECT id, kind, notebook_id, status, payload FROM jobs WHERE status = 'pending' AND ${where} ORDER BY created_at ASC LIMIT 1`
  );
  const job = rows[0];
  if (!job) return false;
  // Only if still pending: the phone may have cancelled it since the select.
  const claimed = await d.execute(
    "UPDATE jobs SET status = 'running', updated_at = $1 WHERE id = $2 AND status = 'pending'",
    [Date.now(), job.id]
  );
  if (claimed.rowsAffected === 0) return true; // taken or cancelled meanwhile: look again
  console.info("MOBILE_JOB_RUNNING", job.kind, job.id);
  // The phone cancels by setting the row's status (see the sharing server).
  const ctrl = new AbortController();
  const watch = window.setInterval(() => {
    void d
      .select<{ status: string }[]>("SELECT status FROM jobs WHERE id = $1", [job.id])
      .then((r) => {
        if (r[0]?.status === "cancelled") ctrl.abort();
      })
      .catch(() => {});
  }, CANCEL_POLL_MS);
  // Outcomes only land on a job still running, so a cancel is never overwritten.
  try {
    const result = await run(JSON.parse(job.payload), ctrl.signal);
    await d.execute(
      "UPDATE jobs SET status = 'done', result = $1, progress = '', updated_at = $2 WHERE id = $3 AND status = 'running'",
      [result, Date.now(), job.id]
    );
    console.info("MOBILE_JOB_DONE", job.id);
  } catch (e) {
    if (ctrl.signal.aborted) {
      console.info("MOBILE_JOB_CANCELLED", job.id);
      return true;
    }
    const msg = e instanceof Error ? e.message : String(e);
    await d.execute(
      "UPDATE jobs SET status = 'error', result = $1, updated_at = $2 WHERE id = $3 AND status = 'running'",
      [msg, Date.now(), job.id]
    );
    console.warn("MOBILE_JOB_ERROR", job.id, msg);
  } finally {
    window.clearInterval(watch);
  }
  return true;
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new DOMException("Aborted", "AbortError");
}

async function runJob(
  payload: { notebook_id: string; content?: string; kind?: string } & Record<string, unknown>,
  signal: AbortSignal
): Promise<string> {
  if (payload.kind === undefined && typeof payload.content === "string") return runChatJob(payload as never, signal);
  if (payload.kind === "revise") return runReviseJob(payload as never, signal);
  return runGenerateJob(payload as never, signal);
}

/* ---------------------------------- link ---------------------------------- */

/** A link added from the phone: read exactly as Add link on the desktop does, then saved as a source. */
async function runLinkJob(p: { notebook_id: string; url: string }, signal: AbortSignal): Promise<string> {
  const { title, text, finalUrl } = await fetchLinkContent(p.url);
  throwIfAborted(signal);
  const src = await addSource(p.notebook_id, "link", title, text, finalUrl);
  await touchNotebook(p.notebook_id);
  announce(["sources", "notebooks"], p.notebook_id);
  void loadSettings()
    .then((settings) => indexSource(src, settings))
    .catch(() => {});
  return JSON.stringify({ id: src.id, title: src.title });
}

/* ------------------------------- chat delete ------------------------------ */

/**
 * A chat deleted from the phone: the desktop's own deleteChat, as Delete in
 * its chat list runs it — the messages, their stored reasoning and any
 * picture only this chat used go with it. Already gone counts as done.
 */
async function runChatDeleteJob(p: { notebook_id: string; chat_id: string }): Promise<string> {
  const d = await getDb();
  const rows = await d.select<{ id: string }[]>(
    "SELECT id FROM chats WHERE id = $1 AND notebook_id = $2",
    [p.chat_id, p.notebook_id]
  );
  if (rows.length > 0) await deleteChat(p.chat_id);
  announce(["chats", "messages"], p.notebook_id, p.chat_id);
  return JSON.stringify({ deleted: p.chat_id });
}

/* ------------------------------- item edits ------------------------------- */

interface EditJob {
  notebook_id: string;
  target: "source" | "artifact" | "message" | "notebook";
  id: string;
  op: string;
  title: string;
  /** A file the phone sent (cover, upload): its stored reference, name and type. */
  ref?: string;
  name?: string;
  mime?: string;
  /** A constitution template's id. */
  template?: string;
  /** A mind map's edited outline. */
  data?: string;
}

/** A file the phone sent, from the media store, as the desktop's own pickers hand files over. */
async function sentFile(p: EditJob): Promise<File> {
  if (!p.ref) throw new Error("The file didn't arrive — try again.");
  const blob = await mediaBlob(p.ref);
  return new File([blob], p.name || "upload", { type: p.mime || blob.type });
}

/**
 * Notebook-wide actions from the phone, with the desktop's own functions:
 * the homepage's Delete forever, Use as template, cover picker and the
 * clone, the Sources panel's file picker and Add constitution.
 */
async function runNotebookEdit(p: EditJob): Promise<string> {
  const d = await getDb();
  const [nb] = await d.select<{ title: string; trashed_at: number }[]>(
    "SELECT title, trashed_at FROM notebooks WHERE id = $1",
    [p.notebook_id]
  );
  if (!nb) throw new Error("That notebook is gone.");
  switch (p.op) {
    case "delete-forever": {
      if (!nb.trashed_at) throw new Error("Only notebooks in the Trash can be deleted forever.");
      await deleteNotebook(p.notebook_id);
      void cleanUpShares();
      announce(["notebooks"], p.notebook_id);
      return JSON.stringify({ ok: true });
    }
    case "template":
    case "clone": {
      if (nb.trashed_at) throw new Error("Restore it from the Trash first.");
      const copy = await cloneNotebook(
        p.notebook_id,
        p.title.trim() || `${nb.title} (copy)`,
        // Use as template: sources only. Clone: everything, as /clone.
        p.op === "template" ? { includeChats: false, includeArtifacts: false } : { includeChats: true }
      );
      announce(["notebooks"], copy.id);
      return JSON.stringify({ id: copy.id, title: copy.title });
    }
    case "cover": {
      await setNotebookCover(p.notebook_id, await fileToCoverDataUrl(await sentFile(p)));
      announce(["notebooks"], p.notebook_id);
      return JSON.stringify({ ok: true });
    }
    case "cover-clear": {
      await setNotebookCover(p.notebook_id, "");
      announce(["notebooks"], p.notebook_id);
      return JSON.stringify({ ok: true });
    }
    case "constitution": {
      const t = CONSTITUTION_TEMPLATES.find((x) => x.id === p.template) ?? CONSTITUTION_TEMPLATES[0];
      const sources = await listSources(p.notebook_id);
      if (sources.some((s) => s.type === "context")) throw new Error("This notebook already has a constitution.");
      await addSource(p.notebook_id, "context", CONSTITUTION_TITLE, t.body);
      announce(["sources"], p.notebook_id);
      return JSON.stringify({ ok: true, title: CONSTITUTION_TITLE });
    }
    case "ingest": {
      const result = await ingestFiles(p.notebook_id, [await sentFile(p)]);
      // The phone hears back once a recording is transcribed, as before.
      const added = result.added;
      const errors = [...result.errors, ...(await result.pending)];
      await touchNotebook(p.notebook_id);
      announce(["sources", "notebooks"], p.notebook_id);
      if (added.length === 0) throw new Error(errors[0] || "Couldn't read that file.");
      return JSON.stringify({ added: added.map((s) => s.title), errors });
    }
  }
  throw new Error(`Unknown action: notebook ${p.op}`);
}

/**
 * One edit from the phone, run with the same functions as the desktop's own
 * buttons: the Sources list (rename, pin, remove), the Studio list (rename,
 * pin, delete), an output's "Add to sources" and a reply's "Save to Sources".
 */
async function runEditJob(p: EditJob): Promise<string> {
  if (p.target === "notebook") return runNotebookEdit(p);
  const d = await getDb();
  if (p.target === "source") {
    const rows = await d.select<Source[]>("SELECT * FROM sources WHERE id = $1 AND notebook_id = $2", [
      p.id,
      p.notebook_id,
    ]);
    const s = rows[0];
    if (!s) throw new Error("That source is gone.");
    if (p.op === "rename") await updateSource(s.id, p.title, s.content);
    else if (p.op === "pin" || p.op === "unpin") await setSourcePinned(s.id, p.op === "pin");
    else if (p.op === "delete") await deleteSource(s.id);
    else throw new Error(`Unknown action: ${p.op}`);
    announce(["sources"], p.notebook_id);
    return JSON.stringify({ ok: true });
  }

  if (p.target === "artifact") {
    const a = await getArtifact(p.id);
    if (!a || a.notebook_id !== p.notebook_id) throw new Error("That output is gone.");
    if (p.op === "export") {
      // Download, as the desktop's: a page as HTML, anything else as markdown (audio streams separately).
      const page = a.kind === "interactive" ? parseInteractive(a.data) : null;
      if (page) return JSON.stringify({ name: exportName(a.title, "html"), type: "text/html", text: page.html });
      const text = artifactText(a);
      if (!text) throw new Error("Nothing to download — this output has no readable content.");
      return JSON.stringify({ name: exportName(a.title, "md"), type: "text/markdown", text });
    }
    if (p.op === "set-data") {
      // A mind map edited on the phone: the outline, as the desktop's editor saves it.
      if (a.kind !== "mindmap" || !p.data?.trim()) throw new Error("Only mind maps can be edited this way.");
      await updateArtifact(a.id, p.data);
      announce(["artifacts"], p.notebook_id);
      return JSON.stringify({ ok: true });
    }
    if (p.op === "to-source") {
      const text = artifactText(a);
      if (!text) throw new Error("This output has no readable text to add as a source.");
      await addSource(a.notebook_id, "text", a.title, text);
      announce(["sources"], p.notebook_id);
      return JSON.stringify({ ok: true });
    }
    if (p.op === "rename") await renameArtifact(a.id, p.title);
    else if (p.op === "pin" || p.op === "unpin") await setArtifactPinned(a.id, p.op === "pin");
    else if (p.op === "delete") await deleteArtifact(a.id);
    else throw new Error(`Unknown action: ${p.op}`);
    announce(["artifacts"], p.notebook_id);
    return JSON.stringify({ ok: true });
  }

  if (p.target === "message" && p.op === "to-source") {
    const rows = await d.select<{ content: string }[]>(
      "SELECT content FROM messages WHERE id = $1 AND notebook_id = $2 AND role = 'assistant'",
      [p.id, p.notebook_id]
    );
    const content = rows[0]?.content ?? "";
    if (!content.trim()) throw new Error("That reply is gone.");
    await addSource(p.notebook_id, "text", replySourceTitle(content), content);
    announce(["sources"], p.notebook_id);
    return JSON.stringify({ ok: true });
  }
  throw new Error(`Unknown action: ${p.target} ${p.op}`);
}

/* ---------------------------------- chat ---------------------------------- */

/** Desktop chat commands that only make sense on the computer (settings, windows). */
const DESKTOP_ONLY_COMMANDS = /^\/(model|imagemodel|researchmodel|voice|voicehost|voicecohost|provider|thinking|font|fonts|remove|return)(?=\s|$)/i;

/** A Studio run with no options of its own (a chat command fills in what it names). */
const BASE_GEN: GenOpts = {
  amount: "default",
  difficulty: "medium",
  focus: "",
  format: "deep-dive",
  length: "standard",
  mode: "",
  report_type: "",
  custom_prompt: "",
  topic: "",
};

/**
 * A chat command from the phone, answered as the desktop chat answers it (the
 * same code, in chatTurns.ts): pictures, /search, /fetch, /ground,
 * /constitution, /note, /url. Null = not a command; send it to the model.
 */
async function runChatCommand(
  text: string,
  c: {
    notebookId: string;
    chatId: string;
    history: ChatMessage[];
    sources: Source[];
    catalog: MentionItem[];
    grounded: boolean;
    constitutionOn: boolean;
    imageId?: string | null;
    signal: AbortSignal;
    /** Set when the reply should take the phone to another notebook (/clone … yes). */
    open?: string;
  }
): Promise<string | null> {
  const settings = await loadSettings();
  await ensureServerContext(settings, { load: true });
  const d = await getDb();
  const [nb] = await d.select<{ title: string; folder_id: string; starred: number }[]>(
    "SELECT title, folder_id, starred FROM notebooks WHERE id = $1",
    [c.notebookId]
  );
  // Studio commands (/quiz hard 10 …): parsed as the desktop parses them, with
  // its Studio Defaults; a notice first, then the result, as its chat shows them.
  if (/^\/(flashcards|quiz|mindmap|audio|report|research|document|doc)(\s|$)/i.test(text)) {
    const parsed = parseStudioCommand(text, settings);
    if (typeof parsed === "string") return parsed;
    await addMessage(c.chatId, c.notebookId, "assistant", parsed.notice);
    announce(["messages"], c.notebookId, c.chatId);
    const cmd = parsed.cmd;
    const job =
      cmd.tool === "audio"
        ? {
            kind: "audio",
            options: cmd.opts
              ? { ...BASE_GEN, format: cmd.opts.format, length: cmd.opts.length, mode: cmd.opts.mode, focus: cmd.opts.description }
              : { ...BASE_GEN, format: settings.defAudioFormat, length: settings.defAudioLength, mode: settings.defAudioMode },
          }
        : cmd.tool === "research"
          ? { kind: "research", options: { ...BASE_GEN, topic: cmd.title } }
          : cmd.tool === "report"
            ? { kind: "report", options: { ...BASE_GEN, prompt: cmd.prompt, label: cmd.label } }
            : cmd.tool === "document"
              ? { kind: "document", options: { ...BASE_GEN, doc_format: cmd.format, instructions: cmd.instructions, title: cmd.title } }
              : { kind: cmd.tool, options: { ...BASE_GEN, prompt: cmd.prompt } };
    try {
      return await runGenerateJob({ notebook_id: c.notebookId, ...job }, c.signal);
    } catch (e) {
      if (isAbortError(e) || c.signal.aborted) throw e;
      return `${parsed.title} failed: ${e instanceof Error ? e.message : String(e)}`;
    }
  }
  if (nb && /^\/star(\s|$)/i.test(text)) {
    await setNotebookStarred(c.notebookId, !nb.starred);
    announce(["notebooks"], c.notebookId);
    return starReply(nb.title, !!nb.starred);
  }
  if (nb) {
    const moved = await moveTurn(text, { id: c.notebookId, title: nb.title, folderId: nb.folder_id });
    if (moved) {
      if (moved.moved) announce(["notebooks"], c.notebookId);
      return moved.reply;
    }
  }
  if (nb && /^\/clone(\s|$)/i.test(text)) {
    const parsed = parseClone(text);
    if (typeof parsed === "string") return parsed;
    try {
      // An exact copy, as the desktop's /clone makes it.
      const clone = await cloneNotebook(c.notebookId, parsed.title, { includeChats: true });
      announce(["notebooks"], clone.id);
      if (parsed.jump) c.open = clone.id;
      return cloneReply(nb.title, clone.title, parsed.jump);
    } catch {
      return "Couldn't clone this notebook — please try again.";
    }
  }
  if (await isImageTurn(text, settings)) {
    return imageTurn({
      text,
      history: c.history,
      settings,
      notebookId: c.notebookId,
      chatId: c.chatId,
      imageId: c.imageId ?? undefined,
      signal: c.signal,
    });
  }
  if (/^\/search(\s|$)/i.test(text)) {
    const query = text.replace(/^\/search\s*/i, "").trim();
    return searchTurn({
      query,
      settings,
      sources: c.sources,
      mentioned: resolveMentions(query, c.catalog),
      grounded: c.grounded,
      constitution: c.constitutionOn,
      signal: c.signal,
    });
  }
  if (/^\/fetch(\s|$)/i.test(text)) {
    return fetchTurn({ request: text.replace(/^\/fetch\s*/i, ""), settings, signal: c.signal });
  }
  if (/^\/ground(\s|$)/i.test(text)) {
    await setNotebookGrounded(c.notebookId, !c.grounded);
    announce(["notebooks"], c.notebookId);
    return groundReply(!c.grounded);
  }
  if (/^\/constitution(\s|$)/i.test(text)) {
    const { reply, next } = constitutionTurn(
      text.replace(/^\/constitution\s*/i, ""),
      c.constitutionOn,
      c.sources.some((s) => s.type === "context")
    );
    if (next !== null) {
      await setNotebookConstitutionOn(c.notebookId, next);
      announce(["notebooks"], c.notebookId);
    }
    return reply;
  }
  if (/^\/note(\s|$)/i.test(text)) {
    const body = text.replace(/^\/note\s*/i, "").trim();
    if (!body) return "Paste your note right after the command, e.g. `/note today's lecture covered…`";
    // Titled as the desktop titles /note (NotebookView's handleAddNote).
    const flat = body.replace(/\s+/g, " ").trim();
    const title = flat.length > 42 ? flat.slice(0, 42).trimEnd() + "…" : flat || "Pasted note";
    const src = await addSource(c.notebookId, "text", title, body);
    announce(["sources"], c.notebookId);
    return `Saved “${src.title}” as a source — it's in Sources, and the AI can now ground answers in it.`;
  }
  if (/^\/url(\s|$)/i.test(text)) {
    const raw = text.replace(/^\/url\s*/i, "").trim();
    if (!raw) return "Give me a link to add, e.g. `/url https://en.wikipedia.org/wiki/Photosynthesis`";
    if (!/^https?:\/\//i.test(raw)) return "Links need to start with http:// or https:// — try again with the full URL.";
    const { title, text: body, finalUrl } = await fetchLinkContent(raw);
    const src = await addSource(c.notebookId, "link", title, body, finalUrl);
    void indexSource(src, settings).catch(() => {});
    announce(["sources"], c.notebookId);
    return `Saved “${src.title}” as a source — it's in Sources, and the AI can now ground answers in it.`;
  }
  const desktopOnly = DESKTOP_ONLY_COMMANDS.exec(text)?.[0];
  if (desktopOnly)
    return `\`${desktopOnly}\` changes BrewLM on your computer — use it in the chat there. Type \`/help\` here to see what works from your phone.`;
  return null;
}

/** How often a streaming phone reply is written out for the phone to show. */
const STREAM_PROGRESS_MS = 500;

async function runChatJob(p: {
  notebook_id: string;
  content: string;
  chat_id?: string | null;
  new_chat?: boolean;
  /** The phone's Thinking effort pick; absent (older phone page) = the desktop's. */
  thinking?: Thinking | null;
  /** The picture an image action works on (/edit, /remix, /more); else the chat's latest. */
  image_id?: string | null;
}, signal: AbortSignal): Promise<string> {
  const settings = await loadSettings();
  await ensureServerContext(settings, { load: true });

  let chatId: string | null = p.chat_id ?? null;
  if (!chatId && !p.new_chat) {
    const d = await getDb();
    const rows = await d.select<{ id: string }[]>(
      "SELECT id FROM chats WHERE notebook_id = $1 ORDER BY updated_at DESC LIMIT 1",
      [p.notebook_id]
    );
    chatId = rows[0]?.id ?? null;
  }
  if (!chatId) {
    const c = await createChat(p.notebook_id, "Mobile chat");
    chatId = c.id;
  }

  await addMessage(chatId, p.notebook_id, "user", p.content);
  const [history, allSources, artifacts] = await Promise.all([
    listMessages(chatId),
    listSources(p.notebook_id),
    listArtifacts(p.notebook_id),
  ]);
  const text = p.content.trim();
  const grounded = (await getNotebookGrounded(p.notebook_id)) !== 0;
  const constitutionOn = (await getNotebookConstitutionOn(p.notebook_id)) !== 0;
  const catalog = buildMentionCatalog(allSources, artifacts);

  let answer: string;
  /** The usage line under the reply ("9.8k in · 637 out · $0.0042"), as /details shows it. */
  let details = "";
  const ctx = {
    notebookId: p.notebook_id,
    chatId,
    history,
    sources: allSources,
    catalog,
    grounded,
    constitutionOn,
    imageId: p.image_id,
    signal,
    open: undefined as string | undefined,
  };
  const command = await runChatCommand(text, ctx);
  if (command !== null) {
    throwIfAborted(signal);
    answer = command;
    await addMessage(chatId, p.notebook_id, "assistant", answer);
  } else {
    const key = activeKey(settings);
    if (!key) throw new Error(noKeyMessage(settings));
    const isSummarize = SUMMARIZE_RE.test(text);
    // Mentions from recent user turns keep their priority across follow-ups —
    // including items picked on the computer from other notebooks.
    const mentionedRaw = await mentionsForTurn(history, catalog, p.notebook_id).catch(() =>
      resolveMentions(history.filter((m) => m.role === "user").slice(-8).map((m) => m.content).join("\n"), catalog)
    );
    const sources = await withoutConstitutionIfOff(p.notebook_id, allSources);
    // Same prompt layout as desktop chat: a notebook that fits is sent whole and
    // unchanged on every message (served from the prompt cache); a bigger one
    // gets per-question excerpts in a second system message after the cached part.
    let budget = contextBudget(settings);
    let retrieved: Awaited<ReturnType<typeof rankChunks>> | undefined;
    /** The conversation's kept excerpts, as on the desktop (chatExcerpts.ts). */
    let groups: Awaited<ReturnType<typeof rankChunks>>[] | undefined;
    let whole = false;
    if (grounded) {
      try {
        await ensureMediaText(sources, settings);
        whole = wholeNotebookFits(sources, await wholeNotebookLimit(settings, key));
        if (whole) {
          void ensureIndexed(sources, settings).catch(() => {});
        } else {
          await ensureIndexed(sources, settings);
          const share = await sourceShare({ settings, apiKey: key, whole, grounded, fixedPrompt: isSummarize }, budget);
          budget = { ...budget, sources: share };
          const ranked = await rankChunks(sources, p.content, settings, share);
          const mentionedIds = new Set(mentionedRaw.filter((m) => m.group === "source").map((m) => m.id));
          const filtered = ranked.filter((r) => !mentionedIds.has(r.sourceId));
          if (filtered.length) {
            retrieved = filtered;
            const sig = sources.map((s) => `${s.id}:${sourceText(s).length}`).join("|");
            groups = chatExcerpts(chatId, sig, filtered, settings.provider === "local" ? share : await excerptCap(settings, key)).groups;
          }
        }
      } catch (e) {
        console.warn("rag: retrieval skipped", e);
      }
    }
    const mentioned = await prepareMentions(mentionedRaw, {
      query: p.content,
      settings,
      budget,
      localSources: sources,
      inline: (m) => whole && m.group === "source" && !m.notebookId && sources.some((s) => s.id === m.id && isRetrievable(s)),
    }).catch(() => mentionedRaw);
    const system = buildSystemParts(sources, mentioned, retrieved, { grounded, budget, whole, groups });
    // A long chat's earlier part, compacted on the desktop (chatCompact.ts).
    const summary = await getChatSummary(chatId);
    const turns = selectChatHistory(afterSummary(history, summary.upto), budget.history);
    let acc = "";
    const discardDraft = () => {
      acc = "";
      void setJobProgress("");
    };
    let thought = "";
    let usage: StreamUsage | null = null;
    let shown = 0;
    let steps: AgentStep[] = [];
    // Look deeper, as on the desktop: read-only look-ups in a notebook too big to send whole.
    // No study items from the phone: it has no approval card, and nothing changes without a yes.
    const agentTools = await chatToolset({
      settings,
      apiKey: key,
      sources,
      whole,
      grounded,
      fixedPrompt: isSummarize,
      seen: new Set((groups?.flat() ?? retrieved)?.map((r) => r.id)),
    });
    const agentRun: AgentRun | null =
      agentTools.length > 0
        ? {
            tools: agentTools,
            onSteps: (s) => {
              steps = s;
            },
            onDiscard: discardDraft,
          }
        : null;
    const keepSteps = async (messageId: string) => {
      if (steps.length) await setMessageSteps(messageId, steps.map((s) => ({ label: s.label, ok: s.ok })));
    };
    try {
      for await (const delta of agentChat({
        provider: settings.provider,
        apiKey: key,
        model: settings.model,
        temperature: settings.temperature ?? undefined,
        thinking: p.thinking ?? settings.thinking,
        maxOutput: settings.maxOutput,
        signal,
        onDiscard: discardDraft,
        onUsage: (u) => {
          usage = sumUsage(usage, u);
          void recordUsage("chat", settings.provider, settings.model, u);
        },
        onReasoning: (r) => {
          thought = r;
        },
        cacheKey: p.notebook_id,
        // Same layout and history caching as desktop chat (see ChatPanel).
        cacheHistory: !retrieved || !!groups,
        messages: [
          { role: "system", content: system.stable },
          ...(agentRun ? [{ role: "system" as const, content: agentInstructions(agentRun.tools) }] : []),
          ...system.excerptParts.map((content, i, all) => ({ role: "system" as const, content, cacheBreak: i === all.length - 1 })),
          ...(summary.text ? [{ role: "system" as const, content: summaryPrompt(summary.text) }] : []),
          ...(system.volatile ? [{ role: "system" as const, content: system.volatile }] : []),
          ...turns.map((m, i) => ({
            role: m.role,
            // The bubble keeps "/summarize"; the model gets the real prompt.
            content: stripFetchMarker(
              stripHistoryImages(
                isSummarize && i === turns.length - 1 && m.role === "user" ? SUMMARIZE_PROMPT : m.content
              )
            ),
          })),
        ],
      }, agentRun)) {
        acc += delta;
        // The phone shows the reply as it's written.
        if (Date.now() - shown > STREAM_PROGRESS_MS) {
          shown = Date.now();
          void setJobProgress(acc);
        }
      }
      throwIfAborted(signal);
    } catch (e) {
      // A failure partway keeps what was written, as the desktop does; a stop keeps nothing.
      if (!signal.aborted && !isAbortError(e) && acc.trim()) {
        const partial = await addMessage(chatId, p.notebook_id, "assistant", acc);
        if (thought.trim()) await setMessageReasoning(partial.id, thought.trim());
        await keepSteps(partial.id);
        announce(["chats", "messages"], p.notebook_id, chatId);
      }
      throw e;
    }
    answer = await storeGeneratedImages(acc.trim() || "(no response)", {
      notebookId: p.notebook_id,
      chatId,
      prompt: p.content,
      model: settings.model,
    });
    const reply = await addMessage(chatId, p.notebook_id, "assistant", answer);
    // Reasoning stays beside the reply (never in it, so it isn't sent back to the model).
    if (thought.trim()) await setMessageReasoning(reply.id, thought.trim());
    await keepSteps(reply.id);
    if (usage) {
      const u: StreamUsage = usage;
      const cost = replyCostUsd(settings.provider, settings.model, u);
      details = fmtUsageLine({ ...u, costUsd: cost?.usd, estimated: cost?.estimated });
    }
  }
  await touchChat(chatId);
  await touchNotebook(p.notebook_id);

  // Give brand-new mobile chats a real title from the first message.
  const d = await getDb();
  const cur = await d.select<{ title: string }[]>("SELECT title FROM chats WHERE id = $1", [chatId]);
  if (cur[0] && (cur[0].title === "Mobile chat" || cur[0].title === "New chat")) {
    const first = SUMMARIZE_RE.test(text) ? "Notebook summary" : p.content.slice(0, 50);
    await renameChat(chatId, first || "Mobile chat");
  }
  announce(["chats", "messages", "notebooks"], p.notebook_id, chatId);
  return JSON.stringify({ chat_id: chatId, reply: answer, details, open: ctx.open ?? null });
}

/* --------------------------------- revise --------------------------------- */

/**
 * Revise from the phone: the desktop's Revise (src/lib/revise.ts), grounded
 * in the notebook's sources as its Studio panel grounds it. Replace updates
 * the output in place; a copy is saved as "<title> (revised)".
 */
async function runReviseJob(
  p: { notebook_id: string; artifact_id: string; note: string; replace: boolean; re_audio: boolean },
  signal: AbortSignal
): Promise<string> {
  const settings = await loadSettings();
  await ensureServerContext(settings, { load: true });
  const key = activeKey(settings);
  if (!key) throw new Error(noKeyMessage(settings));
  const a = await getArtifact(p.artifact_id);
  if (!a || a.notebook_id !== p.notebook_id) throw new Error("That output is gone.");
  if (a.kind === "drawing") throw new Error("Drawings aren't revised by the AI.");
  void setJobProgress("Revising…");
  const sources = await listSources(p.notebook_id);
  await ensureIndexed(sources, settings);
  const budget = contextBudget(settings);
  const retrieved = await rankChunks(sources, p.note, settings, budget.sources);
  const meter = newUsageMeter();
  meterModel(meter, settings.provider, settings.model);
  meterPrompt(meter, "Revision", p.note);
  const data = await reviseOutput({
    a,
    note: p.note,
    reAudio: p.re_audio,
    settings,
    system: buildSystemPrompt(sources, [], retrieved.length ? retrieved : undefined, { budget }),
    request: {
      provider: settings.provider,
      apiKey: key,
      model: settings.model,
      thinking: settings.thinking,
      maxOutput: settings.maxOutput,
      temperature: settings.temperature ?? undefined,
      signal,
      onUsage: (u) => {
        void recordUsage("studio", settings.provider, settings.model, u);
        meterUsage(meter, settings.provider, settings.model, u);
      },
    },
  });
  throwIfAborted(signal);
  if (p.re_audio && revoiced(a, data)) {
    const v = voiceUsed(settings, JSON.parse(data).script);
    meterVoice(meter, v.provider, v.model);
  }
  if (p.replace) {
    await updateArtifact(a.id, data, addOutputUsage(parseOutputUsage(a.usage), meterTotal(meter)));
  } else {
    await addArtifact(p.notebook_id, a.kind, `${a.title} (revised)`, data, meterTotal(meter));
  }
  announce(["artifacts"], p.notebook_id);
  return p.replace ? `Revised “${a.title}”.` : `Saved “${a.title} (revised)” to Studio.`;
}

/* -------------------------------- generate -------------------------------- */

const isTextSource = isRetrievable;

interface GenOpts {
  amount: Amount;
  difficulty: Difficulty;
  focus: string;
  format: AudioFormat;
  length: AudioLength;
  /** "" (or absent, from an older phone page) = the desktop's Studio Defaults pick. */
  mode?: AudioMode | "";
  report_type: string;
  custom_prompt: string;
  topic: string;
  /** Ground on just these sources (as the desktop's customize dialogs); none = all. */
  source_ids?: string[];
  /** The output's name; empty = the tool's own. */
  title?: string;
  /** A Studio command from chat: its prompt, built by parseStudioCommand (and a report's name). */
  prompt?: string;
  label?: string;
  /** Documents: the file type (docx, pptx, xlsx, md). */
  doc_format?: string;
  /** Documents: what the file should cover and do. */
  instructions?: string;
}

async function runGenerateJob(p: {
  notebook_id: string;
  kind: string;
  options: GenOpts;
}, signal: AbortSignal): Promise<string> {
  const settings = await loadSettings();
  await ensureServerContext(settings, { load: true });
  const key = activeKey(settings);
  if (!key) throw new Error(noKeyMessage(settings));

  const o = p.options;
  // Studio ignores the constitution — its tools carry their own settings.
  // A pick of sources scopes it, as the desktop's customize dialogs do.
  const textSources = (await listSources(p.notebook_id)).filter(isTextSource);
  const picked = o.source_ids?.length ? textSources.filter((s) => o.source_ids!.includes(s.id)) : [];
  if (o.source_ids?.length && picked.length === 0) throw new Error("Those sources are gone — pick again.");
  const grounding = picked.length ? picked : textSources;
  const named = (o.title ?? "").trim();
  /** What this output cost to make, saved with it. */
  const meter = newUsageMeter();

  if (p.kind === "research") {
    // Research asks many times (planning, searching, writing); the details keep the request.
    meterPrompt(meter, "Your request", o.topic);
    const outcome = await deepResearch({
      settings,
      title: o.topic,
      description: "",
      signal,
      onPhase: (phase) => void setJobProgress(phase),
      onUsage: (provider, model, u) => meterUsage(meter, provider, model, u),
    });
    throwIfAborted(signal);
    for (const page of outcome.pages) {
      const src = await addSource(p.notebook_id, "link", page.title, page.text, page.url);
      void indexSource(src, settings);
    }
    await addArtifact(
      p.notebook_id,
      "research",
      named || o.topic,
      JSON.stringify({
        md: outcome.markdown,
        sources: (outcome.pages.length > 0 ? outcome.pages : outcome.hits.slice(0, 12)).map(
          (s) => ({ title: s.title, url: s.url })
        ),
      }),
      meterTotal(meter)
    );
    await touchNotebook(p.notebook_id);
    announce(["artifacts", "sources", "notebooks"], p.notebook_id);
    return `Saved research “${named || o.topic}” to Studio — ${outcome.pages.length} pages read & imported as sources.`;
  }

  if (p.kind === "document") return runDocumentJob(p.notebook_id, o, grounding, settings, key, signal, meter);

  if (grounding.length === 0 || !grounding.some(isTextSource)) {
    throw new Error("This notebook needs at least one text-based source (note, PDF, or link) first.");
  }
  meterModel(meter, settings.provider, settings.model);
  const tally = (u: StreamUsage) => {
    void recordUsage("studio", settings.provider, settings.model, u);
    meterUsage(meter, settings.provider, settings.model, u);
  };
  /** `query` = what to retrieve from the sources (defaults to the prompt itself). */
  const ask = async (
    prompt: string,
    opts: {
      query?: string;
      role?: { persona: string; rules: string };
      /** What the output's details call this prompt. */
      label?: string;
      /** Streams the reply's progress (the Interactive storyboard's word count). */
      onProgress?: (p: PassProgress) => void;
    } = {}
  ) => {
    meterPrompt(meter, opts.label ?? "Prompt", prompt);
    const run = (request: StreamOptions) =>
      opts.onProgress ? streamPass({ ...request, onProgress: opts.onProgress }) : complete(request);
    // As the Studio panel grounds it (studioGrounding.ts): the whole notebook
    // when it fits, else notes on every source plus the most relevant passages.
    const system = await studioSystemPrompt(grounding, settings, {
      query: opts.query ?? prompt,
      role: opts.role,
      onPhase: (ph) => void setJobProgress(ph),
      signal,
    });
    return run({
      provider: settings.provider,
      apiKey: key,
      model: settings.model,
      thinking: settings.thinking,
      maxOutput: settings.maxOutput,
      temperature: settings.temperature ?? undefined,
      signal,
      // Same server for the notebook's requests: a job's calls share its prompt cache.
      cacheKey: p.notebook_id,
      onUsage: tally,
      messages: [
        { role: "system", content: system },
        { role: "user", content: prompt },
      ],
    });
  };

  // Variety, as in the Studio panel: what the notebook already has of this
  // kind, plus a random angle when no focus was given.
  const artifacts = await listArtifacts(p.notebook_id);
  const focused = (o.focus ?? "").trim() !== "";
  const vary = (kind: "flashcards" | "quiz" | "mindmap", prompt: string) =>
    withVariety(prompt, varietyNote(kind, artifacts, { focused }));

  let title: string;
  let data: string;
  let done: string;
  switch (p.kind) {
    case "flashcards":
    case "quiz": {
      // Any size, in batches over the material, each checked against the sources (studyDeck.ts).
      const kind = p.kind;
      const base =
        o.prompt ||
        (kind === "flashcards"
          ? buildFlashcardsPrompt({ amount: o.amount, difficulty: o.difficulty, sourceIds: [], description: o.focus })
          : buildQuizPrompt({ amount: o.amount, difficulty: o.difficulty, sourceIds: [], description: o.focus }));
      const prompt = vary(kind, base);
      const want = deckCount(prompt) ?? 0;
      const segments =
        want > BATCH_SIZE[kind] ? await deckSystemPrompts(grounding, settings, Math.ceil(want / BATCH_SIZE[kind]), { onPhase: (ph) => void setJobProgress(ph) }) : null;
      const deck = await writeDeck({
        kind,
        prompt,
        sources: grounding.map((s) => ({ title: s.title, text: sourceText(s) })),
        system: (i) =>
          segments ? segments(i) : studioSystemPrompt(grounding, settings, { query: base, onPhase: (ph) => void setJobProgress(ph), signal }),
        ask: (system, user) => {
          meterPrompt(meter, "Prompt", user);
          return complete({
            provider: settings.provider,
            apiKey: key,
            model: settings.model,
            thinking: settings.thinking,
            maxOutput: settings.maxOutput,
            temperature: settings.temperature ?? undefined,
            signal,
            cacheKey: p.notebook_id,
            onUsage: tally,
            messages: [
              { role: "system", content: system },
              { role: "user", content: user },
            ],
          });
        },
        onPhase: (ph) => void setJobProgress(ph),
        signal,
      });
      const note = deckCheckNote(deck.fixed, deck.dropped);
      if (kind === "flashcards") {
        title = "Flashcards";
        data = JSON.stringify(deck.items);
        done = `Saved ${deck.items.length} flashcards to Studio.${note}`;
      } else {
        title = "Quiz";
        data = JSON.stringify(shuffleQuizOptions(deck.items as QuizQuestion[]));
        done = `Saved a ${deck.items.length}-question quiz to Studio.${note}`;
      }
      break;
    }
    case "mindmap": {
      const base = o.prompt || buildMindmapPrompt(o.focus);
      const raw = await ask(vary("mindmap", base), { query: base });
      data = raw
        .replace(/```(?:markdown|md)?\s*\n?/g, "")
        .replace(/```$/gm, "")
        .trim();
      title = "Mind map";
      done = "Saved a mind map to Studio.";
      break;
    }
    case "report": {
      // The desktop's two report menus: the customize dialog's types
      // (REPORT_TYPE_LABELS, custom included) and the quick formats
      // (REPORT_FORMATS: summary, FAQ, timeline…). A chat command brings its own.
      let prompt: string;
      if (o.prompt) {
        prompt = o.prompt;
        title = o.label || "Report";
      } else if (o.report_type === "custom" || o.report_type in REPORT_TYPE_LABELS) {
        const type = o.report_type as "study-guide" | "briefing-doc" | "analysis" | "custom";
        title = type === "custom" ? "Custom report" : REPORT_TYPE_LABELS[type];
        prompt = buildReportPrompt(type, o.custom_prompt);
      } else {
        const f = REPORT_FORMATS.find((x) => x.id === o.report_type) ?? REPORT_FORMATS[0];
        title = f.label;
        prompt = f.prompt;
      }
      const doc = (await ask(prompt)).trim();
      if (doc.length < 30) throw new Error("The report came back empty — try again.");
      data = doc;
      done = `Saved report “${title}” to Studio.`;
      break;
    }
    case "audio": {
      const opts: AudioOptions = {
        format: o.format,
        length: o.length,
        mode: o.mode || settings.defAudioMode,
        sourceIds: [],
        description: o.focus,
        variety: varietyNote("audio", artifacts, { focused }),
      };
      const turns = await writeAudioScript(
        opts,
        (prompt, focus) => ask(prompt, { query: focus, label: "Script prompt" }),
        (phase) => void setJobProgress(phase)
      );
      if (turns.length < 4) throw new Error("The model didn't write a usable script (it needs lines starting “Host:” and “Co-Host:”). Try again — small local models sometimes lose the format; a larger model is more reliable.");
      let audio: string | null = null;
      let note: string | undefined;
      try {
        const result = await synthesizeScript(turns, settings, {
          signal,
          onProgress: (i, total) => void setJobProgress(`Synthesizing audio ${i + 1}/${total}…`),
        });
        audio = result.audio;
        note = result.note;
        if (audio) {
          const v = voiceUsed(settings, turns);
          meterVoice(meter, v.provider, result.model ?? v.model);
        }
      } catch (e) {
        if (isAbortError(e) || signal.aborted) throw e;
        note = `TTS failed (${e instanceof Error ? e.message : "unknown error"}) — script only`;
      }
      title = "Audio overview";
      data = JSON.stringify({ audio, script: turns, note });
      done = `Saved an audio overview to Studio — ${turns.length} turns${audio ? " · audio ready" : ""}${note ? ` · ${note}` : ""}.`;
      break;
    }
    case "interactive": {
      // As the Studio panel builds it: a storyboard grounded in the sources,
      // then the page written from the storyboard alone.
      const topic = (o.topic ?? "").trim();
      // No topic: draw an angle and a format so blank runs don't all pick the same idea.
      const lens = topic ? {} : { angle: pickAngle(), format: pickFormat() };
      void setJobProgress("Planning the storyboard…");
      const storyboard = (
        await ask(buildStoryboardPrompt({ topic }, { ...lens, prior: interactivePrior(artifacts) }), {
          query: topic || buildStoryboardPrompt({ topic }, lens),
          role: STORYBOARD_ROLE,
          label: "Storyboard prompt",
          onProgress: (pp) => void setJobProgress(storyboardStatus(pp)),
        })
      ).trim();
      if (storyboard.length < 100) throw new Error("The storyboard came back empty — try again.");
      void setJobProgress("Building the page…");
      const pagePrompt = buildPagePrompt(storyboard);
      meterPrompt(meter, "Page prompt", pagePrompt);
      const expected = expectedPageChars(artifacts);
      const html = await writePage({
        provider: settings.provider,
        apiKey: key,
        model: settings.model,
        thinking: settings.thinking,
        maxOutput: settings.maxOutput,
        temperature: settings.temperature ?? undefined,
        signal,
        onUsage: tally,
        messages: [
          { role: "system", content: PAGE_SYSTEM },
          { role: "user", content: pagePrompt },
        ],
        onProgress: (pp) => void setJobProgress(pageStatus(pp, expected)),
      });
      title = "Interactive";
      data = JSON.stringify({ html, storyboard });
      done = "Saved an interactive page to Studio.";
      break;
    }
    default:
      throw new Error(`Unknown generation kind: ${p.kind}`);
  }
  throwIfAborted(signal);
  if (named) {
    done = done.replace(`“${title}”`, `“${named}”`);
    title = named;
  }
  await addArtifact(p.notebook_id, p.kind as never, title, data, meterTotal(meter));
  await touchNotebook(p.notebook_id);
  announce(["artifacts", "notebooks"], p.notebook_id);
  return done;
}

/**
 * A document from the phone (its Generate sheet or /document in chat), made
 * as the desktop's Studio makes it: grounded in the sources when there are
 * any, from general knowledge when there are none.
 */
async function runDocumentJob(
  notebookId: string,
  o: GenOpts,
  grounding: Source[],
  settings: Awaited<ReturnType<typeof loadSettings>>,
  key: string,
  signal: AbortSignal,
  meter: ReturnType<typeof newUsageMeter>
): Promise<string> {
  const format: DocFormat = isDocFormat(o.doc_format) ? o.doc_format : "docx";
  const instructions = (o.instructions ?? "").trim();
  if (!instructions) throw new Error("Say what the document should cover and do.");
  const title = (o.title ?? "").trim() || documentTitle(instructions);
  const prompt = buildDocumentPrompt(format, title, instructions);
  meterModel(meter, settings.provider, settings.model);
  meterPrompt(meter, "Prompt", prompt);
  void setJobProgress(`Writing ${DOC_FORMAT_INFO[format].noun}…`);
  let system: string;
  if (grounding.some(isTextSource)) {
    system = await studioSystemPrompt(grounding, settings, {
      query: instructions,
      role: DOCUMENT_ROLE,
      onPhase: (ph) => void setJobProgress(ph),
      signal,
    });
    void setJobProgress(`Writing ${DOC_FORMAT_INFO[format].noun}…`);
  } else system = noSourcesSystem();
  // As long as the request wants: a reply cut off at the output limit is continued.
  const raw = await writeInParts(
    {
      provider: settings.provider,
      apiKey: key,
      model: settings.model,
      thinking: settings.thinking,
      maxOutput: settings.maxOutput,
      temperature: settings.temperature ?? undefined,
      signal,
      onUsage: (u) => {
        void recordUsage("studio", settings.provider, settings.model, u);
        meterUsage(meter, settings.provider, settings.model, u);
      },
      messages: [
        { role: "system", content: system },
        { role: "user", content: prompt },
      ],
    },
    (part) => void setJobProgress(`Writing ${DOC_FORMAT_INFO[format].noun} — part ${part}…`)
  );
  const doc = documentFromReply(format, instructions, raw);
  throwIfAborted(signal);
  await addArtifact(notebookId, "document", title, JSON.stringify(doc), meterTotal(meter));
  await touchNotebook(notebookId);
  announce(["artifacts", "notebooks"], notebookId);
  return `Saved ${DOC_FORMAT_INFO[format].noun} to Studio as “${title}” (${documentSummary(doc)}).`;
}

/* -------------------------------- helpers --------------------------------- */

/** /constitution off: the constitution source stays, but no prompt sees it. */
async function withoutConstitutionIfOff(notebookId: string, sources: Source[]): Promise<Source[]> {
  if ((await getNotebookConstitutionOn(notebookId)) !== 0) return sources;
  return sources.filter((s) => s.type !== "context");
}

async function setJobProgress(progress: string): Promise<void> {
  // Current running job = the one this runner is mid-flight on.
  const d = await getDb();
  await d.execute(
    `UPDATE jobs SET progress = $1 WHERE status = 'running' AND NOT (${QUICK})`,
    [progress]
  );
}
