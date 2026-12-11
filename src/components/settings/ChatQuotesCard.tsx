/** Settings → Appearance → New chat quotes: the list an empty chat picks a quote from. */
import { Pencil, Plus, RotateCcw, Trash2 } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import {
  addQuote,
  DEFAULT_QUOTES,
  editQuote,
  isDefaultQuotes,
  QUOTE_AUTHOR_MAX,
  QUOTE_LIMIT,
  QUOTE_TEXT_MAX,
  type ChatQuote,
} from "../../lib/quotes";
import { takeSettingsAnchor } from "../../lib/settingsNav";
import type { Settings } from "../../lib/types";
import { confirmAction } from "../ConfirmDialog";
import { IconButton, inputClass, PrimaryButton, textareaClass } from "../ui";
import { Card, Row, SectionTitle, Toggle } from "./controls";

/** Where "Edit quotes" on an empty chat scrolls Settings to. */
export const CHAT_QUOTES_ANCHOR = "chat-quotes";

const smallButton =
  "inline-flex items-center gap-1.5 rounded-lg border border-edge px-2.5 py-1.5 text-[12px] font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent";

export default function ChatQuotesCard({
  settings,
  patch,
}: {
  settings: Settings;
  patch: (p: Partial<Settings>) => void;
}) {
  const quotes = settings.chatQuotes;
  /** The row being edited: its index, "new" for the add form, or none. */
  const [editing, setEditing] = useState<number | "new" | null>(null);
  /** The list before the last delete, while Undo is offered. */
  const [undo, setUndo] = useState<{ before: ChatQuote[]; text: string } | null>(null);
  const undoTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const rootRef = useRef<HTMLDivElement>(null);
  const full = quotes.length >= QUOTE_LIMIT;

  // Opened from "Edit quotes" on an empty chat: bring this part into view.
  useEffect(() => {
    if (takeSettingsAnchor(CHAT_QUOTES_ANCHOR)) rootRef.current?.scrollIntoView({ block: "start" });
  }, []);
  useEffect(() => () => clearTimeout(undoTimer.current), []);

  const save = (list: ChatQuote[]) => patch({ chatQuotes: list });

  const remove = (index: number) => {
    const before = quotes;
    save(quotes.filter((_, i) => i !== index));
    if (editing !== null) setEditing(null);
    setUndo({ before, text: before[index].text });
    clearTimeout(undoTimer.current);
    undoTimer.current = setTimeout(() => setUndo(null), 8000);
  };
  const undoRemove = () => {
    if (!undo) return;
    save(undo.before);
    setUndo(null);
    clearTimeout(undoTimer.current);
  };
  const reset = async () => {
    const ok = await confirmAction({
      title: "Reset to the built-in quotes?",
      message: `Your list is replaced with BrewLM's ${DEFAULT_QUOTES.length} quotes. Quotes you added or changed are lost.`,
      confirmLabel: "Reset",
    });
    if (!ok) return;
    save(DEFAULT_QUOTES.map((q) => ({ ...q })));
    setEditing(null);
    setUndo(null);
  };

  return (
    <div ref={rootRef} className="scroll-mt-4">
      <SectionTitle
        title="New chat quotes"
        desc="An empty chat shows one of these at random. Your list syncs to your other devices. In chat, /quote add saves one too."
      />
      <Card>
        <Row setting="chat-quotes" label="Show a quote on new chats" desc="Off, an empty chat shows just the BrewLM mark.">
          <Toggle
            label="Show a quote on new chats"
            checked={settings.showChatQuotes}
            onChange={(on) => patch({ showChatQuotes: on })}
          />
        </Row>

        <div className={`transition-opacity ${settings.showChatQuotes ? "" : "opacity-60"}`}>
          {/* Count, Undo, Reset, Add */}
          <div className="flex flex-wrap items-center gap-2 py-3">
            {undo ? (
              <span className="mr-auto flex min-w-0 items-center gap-2 text-[12px] text-ink-2" role="status">
                <span className="truncate">Removed “{undo.text}”</span>
                <button onClick={undoRemove} className="shrink-0 font-medium text-link hover:underline">
                  Undo
                </button>
              </span>
            ) : (
              <span className={`mr-auto text-[12px] ${full ? "text-warn" : "text-ink-3"}`}>
                {quotes.length} of {QUOTE_LIMIT} quotes{full ? ": list full" : ""}
              </span>
            )}
            {!isDefaultQuotes(quotes) && (
              <button onClick={reset} className={smallButton} title="Go back to BrewLM's built-in quotes">
                <RotateCcw size={13} strokeWidth={2} /> Reset
              </button>
            )}
            <button
              onClick={() => setEditing("new")}
              disabled={full || editing === "new"}
              title={full ? `Your list holds up to ${QUOTE_LIMIT} quotes. Remove one to add another.` : undefined}
              className={smallButton}
            >
              <Plus size={13} strokeWidth={2} /> Add quote
            </button>
          </div>

          {editing === "new" && (
            <div className="border-t border-edge-soft py-3">
              <QuoteEditor
                saveLabel="Add quote"
                onCancel={() => setEditing(null)}
                onSave={(draft) => {
                  const r = addQuote(quotes, draft);
                  if (!r.ok) return r.error;
                  // Added at the end, so the rows above don't shift while you read them.
                  save(r.list);
                  setEditing(null);
                  return null;
                }}
              />
            </div>
          )}

          {quotes.length === 0 && editing !== "new" ? (
            <div className="border-t border-edge-soft py-8 text-center">
              <p className="text-[13px] text-ink-2">No quotes yet.</p>
              <p className="mt-1 text-[12px] text-ink-3">New chats show just the BrewLM mark until you add one.</p>
              <div className="mt-3 flex justify-center gap-2">
                <button onClick={() => setEditing("new")} className={smallButton}>
                  <Plus size={13} strokeWidth={2} /> Add your first quote
                </button>
                <button onClick={reset} className={smallButton}>
                  <RotateCcw size={13} strokeWidth={2} /> Use the built-in quotes
                </button>
              </div>
            </div>
          ) : (
            <ul>
              {quotes.map((q, i) =>
                editing === i ? (
                  <li key={`edit-${i}`} className="border-t border-edge-soft py-3">
                    <QuoteEditor
                      initial={q}
                      saveLabel="Save"
                      onCancel={() => setEditing(null)}
                      onSave={(draft) => {
                        const r = editQuote(quotes, i, draft);
                        if (!r.ok) return r.error;
                        save(r.list);
                        setEditing(null);
                        return null;
                      }}
                    />
                  </li>
                ) : (
                  <QuoteRow
                    key={`${i}-${q.text}`}
                    quote={q}
                    onEdit={() => setEditing(i)}
                    onDelete={() => remove(i)}
                  />
                )
              )}
            </ul>
          )}
        </div>
      </Card>
    </div>
  );
}

function QuoteRow({ quote, onEdit, onDelete }: { quote: ChatQuote; onEdit: () => void; onDelete: () => void }) {
  return (
    <li className="group flex items-start gap-3 border-t border-edge-soft py-3">
      <button
        onClick={onEdit}
        className="min-w-0 flex-1 cursor-text rounded-md text-left"
        title="Edit this quote"
      >
        <p className="text-[13px] italic leading-relaxed text-ink-2">“{quote.text}”</p>
        {quote.author && <p className="mt-0.5 text-[11.5px] tracking-wide text-ink-3">— {quote.author}</p>}
      </button>
      {/* Phones have no hover: the buttons stay visible there. */}
      <div className="flex shrink-0 gap-0.5 transition-opacity md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100">
        <IconButton label="Edit quote" onClick={onEdit}>
          <Pencil size={14} />
        </IconButton>
        <IconButton label="Delete quote" onClick={onDelete} danger>
          <Trash2 size={14} />
        </IconButton>
      </div>
    </li>
  );
}

/** Quote + author fields. onSave returns an error to show, or null when saved. */
function QuoteEditor({
  initial,
  saveLabel,
  onSave,
  onCancel,
}: {
  initial?: ChatQuote;
  saveLabel: string;
  onSave: (draft: { text: string; author: string }) => string | null;
  onCancel: () => void;
}) {
  const [text, setText] = useState(initial?.text ?? "");
  const [author, setAuthor] = useState(initial?.author ?? "");
  const [error, setError] = useState("");
  const textRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const el = textRef.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);

  const submit = () => setError(onSave({ text, author }) ?? "");
  // Quotes are one line: Enter saves, Escape backs out.
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Enter" && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onCancel();
    }
  };

  return (
    <div className="space-y-2">
      <div className="relative">
        <textarea
          ref={textRef}
          value={text}
          maxLength={QUOTE_TEXT_MAX}
          rows={2}
          onChange={(e) => {
            setText(e.target.value.replace(/\n/g, " "));
            setError("");
          }}
          onKeyDown={onKey}
          placeholder="The quote, without quote marks"
          aria-label="Quote"
          className={`${textareaClass} pb-5 italic`}
        />
        <Counter used={text.length} max={QUOTE_TEXT_MAX} />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-[12rem] flex-1">
          <input
            value={author}
            maxLength={QUOTE_AUTHOR_MAX}
            onChange={(e) => {
              setAuthor(e.target.value);
              setError("");
            }}
            onKeyDown={onKey}
            placeholder="Who said it (optional)"
            aria-label="Author"
            className={`${inputClass} pr-14`}
          />
          <Counter used={author.length} max={QUOTE_AUTHOR_MAX} inline />
        </div>
        <button onClick={onCancel} className={smallButton}>
          Cancel
        </button>
        <PrimaryButton onClick={submit} disabled={!text.trim()}>
          {saveLabel}
        </PrimaryButton>
      </div>
      {error && <p className="text-[12px] text-danger">{error}</p>}
    </div>
  );
}

/** Characters used of the limit; shows once it's close. */
function Counter({ used, max, inline }: { used: number; max: number; inline?: boolean }) {
  if (used < max * 0.7) return null;
  return (
    <span
      className={`pointer-events-none absolute right-2.5 font-mono text-[10.5px] ${
        inline ? "top-1/2 -translate-y-1/2" : "bottom-1.5"
      } ${used >= max ? "text-warn" : "text-ink-3"}`}
    >
      {used}/{max}
    </span>
  );
}
