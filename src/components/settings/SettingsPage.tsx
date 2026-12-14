import {
  AudioLines,
  BarChart3,
  ChevronLeft,
  ChevronRight,
  Cpu,
  Database,
  Info,
  Palette,
  RefreshCw,
  Search,
  Share2,
  Smartphone,
  Sparkles,
  Wand2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { onSettingsSection, peekSettingsAnchor, takeSettingsAnchor, takeSettingsSection } from "../../lib/settingsNav";
import {
  entryById,
  markMatches,
  openSettingsGroup,
  searchSettings,
  SECTION_LABELS,
  takeOpenGroup,
  type SettingEntry,
  type SettingHit,
} from "../../lib/settingsIndex";
import { loadSettings, patchSettings } from "../../lib/settings";
import { replayTour } from "../../lib/tour";
import type { Settings } from "../../lib/types";
import type { UpdateInfo } from "../../lib/updates";
import { platform } from "../../platform";
import { usePhone } from "../../lib/usePhone";
import PairPhonePanel from "../PairPhonePanel";
import AboutSection from "./AboutSection";
import AiModelSection from "./AiModelSection";
import AppearanceSection from "./AppearanceSection";
import AudioSection from "./AudioSection";
import DataSection from "./DataSection";
import LocalModelsSection from "./LocalModelsSection";
import SharingSection from "./SharingSection";
import StudioSection from "./StudioSection";
import SyncSection, { useSyncStatus } from "./SyncSection";
import UsageSection from "./UsageSection";

const SECTIONS = [
  { id: "appearance", icon: Palette, group: 0 },
  { id: "ai", icon: Sparkles, group: 1 },
  { id: "local", icon: Cpu, group: 1 },
  { id: "studio", icon: Wand2, group: 1 },
  { id: "audio", icon: AudioLines, group: 1 },
  { id: "usage", icon: BarChart3, group: 1 },
  { id: "data", icon: Database, group: 2 },
  { id: "phone", icon: Smartphone, group: 2 },
  { id: "sync", icon: RefreshCw, group: 2 },
  { id: "sharing", icon: Share2, group: 2 },
  { id: "about", icon: Info, group: 3 },
].map((s) => ({ ...s, label: SECTION_LABELS[s.id as keyof typeof SECTION_LABELS] })) as {
  id: keyof typeof SECTION_LABELS;
  label: string;
  icon: typeof Palette;
  group: number;
}[];

type SectionId = (typeof SECTIONS)[number]["id"];

/** Scroll a setting's row into view and give it a brief glow. */
function flashSetting(el: HTMLElement): void {
  const still =
    document.documentElement.dataset.motion === "reduce" || window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  el.scrollIntoView({ block: "center", behavior: still ? "auto" : "smooth" });
  el.classList.remove("setting-hit");
  void el.offsetWidth; // restart the glow if it's still on
  el.classList.add("setting-hit");
  window.setTimeout(() => el.classList.remove("setting-hit"), 1600);
}

/** Text with the query's words in bold. */
function Marked({ text, terms, className }: { text: string; terms: string[]; className: string }) {
  return (
    <>
      {markMatches(text, terms).map((p, i) =>
        p.hit ? (
          <b key={i} className={className}>
            {p.text}
          </b>
        ) : (
          p.text
        )
      )}
    </>
  );
}

/** Settings search results: label, section and a line of help, matched words in bold. */
function SearchResults({
  query,
  hits,
  active,
  onHover,
  onPick,
}: {
  query: string;
  hits: SettingHit[];
  active: number;
  onHover: (i: number) => void;
  onPick: (e: SettingEntry) => void;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  // Keep the keyboard's pick on screen.
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-hit="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);
  if (!hits.length) {
    return (
      <p className="px-1 py-6 text-center text-[13px] text-ink-3">
        No settings match “{query.trim()}”.
      </p>
    );
  }
  return (
    <div
      ref={listRef}
      id="settings-search-results"
      role="listbox"
      aria-label="Matching settings"
      className="divide-y divide-edge-soft overflow-hidden rounded-2xl border border-edge bg-panel"
    >
      {hits.map((h, i) => (
        <button
          key={h.entry.id}
          id={`settings-hit-${i}`}
          data-hit={i}
          role="option"
          aria-selected={i === active}
          // Keep focus in the search field, so arrows and Enter still work after a hover.
          onMouseDown={(e) => e.preventDefault()}
          onMouseMove={() => i !== active && onHover(i)}
          onClick={() => onPick(h.entry)}
          className={`block w-full px-4 py-2.5 text-left transition-colors ${i === active ? "bg-hover" : ""}`}
        >
          <span className="flex items-baseline justify-between gap-3">
            <span className="min-w-0 truncate text-[13px] font-medium text-ink">
              <Marked text={h.entry.label} terms={h.terms} className="font-bold" />
            </span>
            <span className="shrink-0 text-[11.5px] text-ink-3">{SECTION_LABELS[h.entry.section]}</span>
          </span>
          <span className="mt-0.5 block truncate text-[12px] text-ink-3">
            <Marked text={h.snippet} terms={h.terms} className="font-semibold text-ink-2" />
          </span>
        </button>
      ))}
    </div>
  );
}

/**
 * Full-page settings: sidebar sections + instant-apply controls. Rendered as a
 * layer over the current view so Home/Notebook state survives a settings trip.
 */
export default function SettingsPage({
  updateInfo,
  onClose,
}: {
  updateInfo: UpdateInfo | null;
  onClose: () => void;
}) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [section, setSection] = useState<SectionId>(() => {
    const asked = takeSettingsSection();
    return SECTIONS.some((s) => s.id === asked) ? (asked as SectionId) : "appearance";
  });
  // Phones show the section list and one section at a time, not side by side.
  const phone = usePhone();
  // Phones show the list first, unless Settings was opened on a section.
  const [listOpen, setListOpen] = useState(section === "appearance");
  const showList = !phone || listOpen;
  const showSection = !phone || !listOpen;
  // Sync appears only in builds with a sync server configured (dev, for now).
  const syncAvailable = useSyncStatus().state !== "off";
  const sections = SECTIONS.filter(
    // Phone Pairing serves the library from this computer, and local models
    // run on it: desktop only.
    (s) =>
      ((s.id !== "sync" && s.id !== "sharing") || syncAvailable) &&
      ((s.id !== "phone" && s.id !== "local") || platform.kind === "desktop")
  );

  // Settings search: an empty field leaves the page as it was.
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const searchRef = useRef<HTMLInputElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  const searching = query.trim() !== "";
  const visibleIds = sections.map((s) => s.id).join(" ");
  const hits = useMemo(() => {
    const visible = new Set(visibleIds.split(" "));
    return searchSettings(query, (e) => visible.has(e.section) && (!e.desktop || platform.kind === "desktop"));
  }, [query, visibleIds]);
  /** The setting picked from search, to scroll to once its section is on screen. */
  // Opened from elsewhere to show one setting (openSettingsAt(section, "<setting id>")): reveal it the same way.
  const [reveal, setReveal] = useState<{ id: string } | null>(() => {
    const id = peekSettingsAnchor();
    return id && entryById(id) && takeSettingsAnchor(id) ? { id } : null;
  });

  const pick = (e: SettingEntry) => {
    setQuery("");
    setActive(0);
    setSection(e.section);
    setListOpen(false);
    if (e.within) openSettingsGroup(e.within);
    setReveal({ id: e.id });
  };

  // ⌘F / Ctrl+F in Settings goes to the search field.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== "f") return;
      e.preventDefault();
      e.stopPropagation();
      setListOpen(true); // phones: the field sits above the section list
      requestAnimationFrame(() => {
        searchRef.current?.focus();
        searchRef.current?.select();
      });
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  // Scroll to the picked setting. Rows can appear a moment late (a section still
  // loading, a group opening); a row hidden by another option shows its fallback.
  useEffect(() => {
    if (!reveal || !settings) return;
    let timer = 0;
    // A group asked to open that never showed shouldn't open by surprise later.
    const done = () => {
      for (const id of [reveal.id, entryById(reveal.id)?.fallback]) {
        const within = entryById(id ?? "")?.within;
        if (within) takeOpenGroup(within);
      }
    };
    const find = (id: string, tries: number) => {
      const el = mainRef.current?.querySelector<HTMLElement>(`[data-setting="${id}"]`);
      if (el) {
        done();
        return flashSetting(el);
      }
      if (tries > 0) {
        timer = window.setTimeout(() => find(id, tries - 1), 50);
        return;
      }
      const fallback = entryById(entryById(id)?.fallback ?? "");
      if (fallback) {
        if (fallback.within) openSettingsGroup(fallback.within);
        find(fallback.id, 6);
      } else {
        done();
        mainRef.current?.scrollTo({ top: 0 });
      }
    };
    find(reveal.id, 10);
    return () => window.clearTimeout(timer);
  }, [reveal, settings]);

  const searchField = (
    <div className={`relative ${phone ? "mb-2" : "mb-2.5"}`}>
      <Search
        size={14}
        strokeWidth={2}
        className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-3"
      />
      <input
        ref={searchRef}
        // Desktop: type straight away. Phones would pop the keyboard over the list.
        autoFocus={!phone}
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setActive(0);
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape" && query) {
            e.preventDefault();
            e.stopPropagation();
            setQuery("");
            setActive(0);
          } else if (!searching || !hits.length) {
            return;
          } else if (e.key === "ArrowDown") {
            e.preventDefault();
            setActive((a) => (a + 1) % hits.length);
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setActive((a) => (a - 1 + hits.length) % hits.length);
          } else if (e.key === "Enter") {
            e.preventDefault();
            pick(hits[Math.min(active, hits.length - 1)].entry);
          }
        }}
        placeholder="Search settings"
        aria-label="Search settings"
        role="combobox"
        aria-expanded={searching}
        aria-controls="settings-search-results"
        aria-activedescendant={searching && hits.length ? `settings-hit-${active}` : undefined}
        spellCheck={false}
        className={`w-full rounded-lg border border-edge bg-panel pr-7 pl-8 text-ink outline-none placeholder:text-ink-3 focus:border-ink-3 ${
          phone ? "py-2 text-[15px]" : "py-1.5 text-[13px]"
        }`}
      />
      {query && (
        <button
          onClick={() => {
            setQuery("");
            setActive(0);
            searchRef.current?.focus();
          }}
          aria-label="Clear search"
          title="Clear"
          className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded-full p-1 text-ink-3 transition-colors hover:bg-hover hover:text-ink"
        >
          <X size={12} strokeWidth={2.5} />
        </button>
      )}
    </div>
  );
  const results = (
    <SearchResults query={query} hits={hits} active={active} onHover={setActive} onPick={pick} />
  );

  useEffect(() => {
    loadSettings().then(setSettings);
  }, []);

  // A button elsewhere in Settings (e.g. "See plans") moving to another section.
  useEffect(
    () =>
      onSettingsSection((id) => {
        if (!SECTIONS.some((s) => s.id === id)) return;
        setSection(id as SectionId);
        setListOpen(false);
      }),
    []
  );

  /** Instant-apply: update local state immediately, persist only the changed keys. */
  const patch = (p: Partial<Settings>) => {
    setSettings((s) => (s ? { ...s, ...p } : s));
    void patchSettings(p);
  };

  return (
    <div className="anim-fade fixed inset-0 z-50 flex flex-col bg-canvas text-ink">
      {/* Header */}
      <header className="safe-top flex shrink-0 items-center gap-3 border-b border-edge-soft px-4 py-3">
        <button
          onClick={phone && !listOpen ? () => setListOpen(true) : onClose}
          className="flex items-center gap-1 rounded-lg px-2 py-1.5 text-[13px] font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink"
        >
          <ChevronLeft size={15} strokeWidth={2} /> Back
        </button>
        <h1 className="text-[15px] font-semibold tracking-tight">
          {phone && !listOpen ? SECTIONS.find((s) => s.id === section)?.label : "Settings"}
        </h1>
      </header>

      <div className="flex min-h-0 flex-1">
        {/* Section nav */}
        {showList && (
          <nav
            className={`space-y-0.5 overflow-y-auto p-3 ${
              phone ? "safe-bottom flex-1" : "w-52 shrink-0 border-r border-edge-soft"
            }`}
          >
            {searchField}
            {phone && searching ? results : sections.map((s, i, list) => {
              const Icon = s.icon;
              const active = section === s.id;
              // A thin divider wherever the group changes: look, AI, your data, about.
              const divider = i > 0 && list[i - 1].group !== s.group;
              return (
                <div key={s.id}>
                {divider && <div className={`mx-3 border-t border-edge-soft ${phone ? "my-2" : "my-2.5"}`} />}
                <button
                  onClick={() => {
                    setSection(s.id);
                    setListOpen(false);
                    setQuery("");
                  }}
                  className={`flex w-full items-center gap-2.5 rounded-lg px-3 text-left transition-colors ${
                    phone
                      ? "py-3 text-[15px] font-medium text-ink-2"
                      : active
                        ? "bg-hover py-2 text-[13px] font-semibold text-ink"
                        : "py-2 text-[13px] font-medium text-ink-3 hover:bg-hover-soft hover:text-ink-2"
                  }`}
                >
                  <Icon size={phone ? 18 : 15} strokeWidth={1.8} className="shrink-0" />
                  <span className="flex-1">{s.label}</span>
                  {phone && <ChevronRight size={16} className="text-ink-3" />}
                </button>
                </div>
              );
            })}
          </nav>
        )}

        {/* Content */}
        {showSection && (
          <main ref={mainRef} className="safe-bottom min-w-0 flex-1 overflow-y-auto">
            {searching && !phone ? (
              <div className="anim-screen mx-auto max-w-4xl px-4 py-5 md:px-6 md:py-6">{results}</div>
            ) : settings ? (
              <div key={section} className="anim-screen mx-auto max-w-4xl px-4 py-5 md:px-6 md:py-6">
                {section === "appearance" && <AppearanceSection settings={settings} patch={patch} />}
                {section === "ai" && <AiModelSection settings={settings} patch={patch} />}
                {section === "local" && <LocalModelsSection settings={settings} patch={patch} />}
                {section === "studio" && <StudioSection settings={settings} patch={patch} />}
                {section === "audio" && <AudioSection settings={settings} patch={patch} />}
                {section === "usage" && <UsageSection />}
                {section === "data" && <DataSection settings={settings} patch={patch} />}
                {section === "phone" && (
                  <div data-setting="phone-pairing">
                    <h2 className="mb-3 text-[17px] font-semibold tracking-tight text-ink">
                      Phone Pairing
                    </h2>
                    <div className="rounded-2xl border border-edge bg-panel px-4 py-3">
                      <PairPhonePanel />
                    </div>
                  </div>
                )}
                {section === "sync" && <SyncSection />}
                {section === "sharing" && <SharingSection />}
                {section === "about" && (
                  <AboutSection
                    settings={settings}
                    patch={patch}
                    updateInfo={updateInfo}
                    onTour={() => {
                      onClose();
                      replayTour();
                    }}
                  />
                )}
              </div>
            ) : (
              <div className="flex h-full items-center justify-center">
                <span className="inline-block h-5 w-5 animate-spin rounded-full border-2 border-ink-3 border-t-transparent" />
              </div>
            )}
          </main>
        )}
      </div>
    </div>
  );
}
