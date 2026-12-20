/** Studio → Research: the topic, and how long, how deep and what kind of paper. */
import { BookMarked, CalendarRange, FileText, Globe, GraduationCap, Library, Ruler, Shapes } from "lucide-react";
import { useState } from "react";
import {
  cleanResearch,
  DEFAULT_RESEARCH,
  MAX_RESEARCH_PAGES,
  MAX_RESEARCH_SOURCES,
  ONE_PASS_PAGES,
  RECENCY_LABELS,
  RESEARCH_LENGTHS,
  RESEARCH_STYLES,
  searchesFor,
  WORDS_PER_PAGE,
  type ResearchOptions,
  type ResearchRecency,
  type ResearchStyle,
} from "../lib/researchPlan";
import { INSTRUCTIONS_MAX, TITLE_MAX } from "../lib/textLimits";
import { Toggle } from "./settings/controls";
import { FormField, GhostButton, inputClass, Modal, PrimaryButton, PropertyRow, Segmented, SelectMenu, textareaClass } from "./ui";

export interface ResearchRequest {
  title: string;
  description: string;
  options: ResearchOptions;
  /** Draw on the notebook's own sources too. */
  useNotebook: boolean;
  /** Add the pages it reads to the notebook's sources. */
  keepPages: boolean;
}

const ICON = { size: 14, strokeWidth: 1.8 } as const;
/** The last choices, kept on this device. */
const KEY = "om.research";

function saved(): { options: ResearchOptions; useNotebook: boolean; keepPages: boolean } {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    return {
      options: v?.options ? cleanResearch(v.options) : DEFAULT_RESEARCH,
      useNotebook: v?.useNotebook === true,
      keepPages: v?.keepPages !== false,
    };
  } catch {
    return { options: DEFAULT_RESEARCH, useNotebook: false, keepPages: true };
  }
}

export default function ResearchModal({
  hasSources,
  onClose,
  onStart,
}: {
  /** The notebook has sources of its own to use. */
  hasSources: boolean;
  onClose: () => void;
  onStart: (r: ResearchRequest) => void;
}) {
  const [start] = useState(saved);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  // As typed, so a number can be cleared and retyped.
  const [pages, setPages] = useState(String(start.options.pages));
  const [count, setCount] = useState(String(start.options.sources));
  const [style, setStyle] = useState<ResearchStyle>(start.options.style);
  const [recency, setRecency] = useState<ResearchRecency>(start.options.recency);
  const [scholarly, setScholarly] = useState(start.options.scholarly);
  const [useNotebook, setUseNotebook] = useState(start.useNotebook);
  const [keepPages, setKeepPages] = useState(start.keepPages);

  const o = cleanResearch({ pages: pages ? Number(pages) : undefined, sources: count ? Number(count) : undefined, style, recency, scholarly });
  const preset = RESEARCH_LENGTHS.find((l) => l.pages === o.pages && l.sources === o.sources);

  const go = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify({ options: o, useNotebook, keepPages }));
    } catch {
      /* storage blocked: the choices just aren't remembered */
    }
    onStart({ title: title.trim(), description: description.trim(), options: o, useNotebook: useNotebook && hasSources, keepPages });
  };
  const number = (v: string, set: (v: string) => void, max: number, label: string, settled: number) => (
    <span className="w-14 shrink-0"><input
      value={v}
      onChange={(e) => set(e.target.value.replace(/\D/g, "").slice(0, 2))}
      onBlur={() => set(String(settled))}
      inputMode="numeric"
      aria-label={label}
      title={`Up to ${max}`}
      className={`${inputClass} h-8 px-1 py-0 text-center tabular-nums`}
    /></span>
  );
  const check = (label: string, hint: string, value: boolean, set: (v: boolean) => void, icon: React.ReactNode) => (
    <div className="flex items-center gap-3">
      <span className="flex w-4 shrink-0 justify-center text-ink-3">{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="block text-[13px] text-ink">{label}</span>
        <span className="block text-[12px] leading-snug text-ink-3">{hint}</span>
      </span>
      <Toggle checked={value} onChange={set} label={label} />
    </div>
  );

  return (
    <Modal
      title="Deep research"
      onClose={onClose}
      size="lg"
      footer={
        <>
          <span className="mr-auto text-[12px] text-ink-3">
            About {(o.pages * WORDS_PER_PAGE).toLocaleString()} words, {searchesFor(o.sources)} searches
          </span>
          <GhostButton onClick={onClose}>Cancel</GhostButton>
          <PrimaryButton onClick={go} disabled={!title.trim()}>
            Start research
          </PrimaryButton>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <FormField label="Topic or question">
          <input
            value={title}
            maxLength={TITLE_MAX}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="e.g. Can grid-scale batteries replace gas peaker plants?"
            autoFocus
            className={inputClass}
          />
        </FormField>
        <FormField label="What to cover" note="Optional">
          <textarea
            value={description}
            maxLength={INSTRUCTIONS_MAX}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Angle, questions to answer, the audience, or an assignment's instructions…"
            rows={3}
            className={textareaClass}
          />
        </FormField>
        <div className="flex flex-col gap-2.5">
          <PropertyRow label="Length" icon={<Ruler {...ICON} />} hint={o.pages > ONE_PASS_PAGES ? "Outlined first, then written section by section. You can keep working meanwhile." : undefined}>
            <Segmented
              options={RESEARCH_LENGTHS.map((l) => ({ id: l.id as string, label: l.label }))}
              value={preset?.id ?? ""}
              onChange={(id) => {
                const l = RESEARCH_LENGTHS.find((x) => x.id === id)!;
                setPages(String(l.pages));
                setCount(String(l.sources));
              }}
            />
            <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-2 text-[12.5px] text-ink-2">
              <label className="flex items-center gap-2">
                <FileText size={13} strokeWidth={1.8} className="text-ink-3" />
                {number(pages, setPages, MAX_RESEARCH_PAGES, "Pages", o.pages)} pages
              </label>
              <label className="flex items-center gap-2">
                <Globe size={13} strokeWidth={1.8} className="text-ink-3" />
                {number(count, setCount, MAX_RESEARCH_SOURCES, "Sources to read", o.sources)} sources to read
              </label>
            </div>
          </PropertyRow>
          <PropertyRow label="Kind" icon={<Shapes {...ICON} />} hint={RESEARCH_STYLES[style].desc}>
            <SelectMenu
              value={style}
              options={(Object.keys(RESEARCH_STYLES) as ResearchStyle[]).map((id) => ({ id, label: RESEARCH_STYLES[id].label }))}
              onChange={setStyle}
              label="Kind of paper"
            />
          </PropertyRow>
          <PropertyRow label="Published" icon={<CalendarRange {...ICON} />}>
            <SelectMenu
              value={recency}
              options={(Object.keys(RECENCY_LABELS) as ResearchRecency[]).map((id) => ({ id, label: RECENCY_LABELS[id] }))}
              onChange={setRecency}
              label="How recent the sources should be"
            />
          </PropertyRow>
        </div>
        <div className="flex flex-col gap-3 border-t border-edge-soft pt-4">
          {check("Prefer academic sources", "Papers, official statistics and primary documents first.", scholarly, setScholarly, <GraduationCap {...ICON} />)}
          {hasSources && check("Use this notebook's sources too", "Cited alongside the web pages.", useNotebook, setUseNotebook, <Library {...ICON} />)}
          {check("Add the pages it reads to Sources", "So you can ask about them in chat.", keepPages, setKeepPages, <BookMarked {...ICON} />)}
        </div>
      </div>
    </Modal>
  );
}
