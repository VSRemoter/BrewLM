import { ArrowLeft, BookOpen, Briefcase, FileUp, FlaskConical, GraduationCap, MessageCircleQuestion, Monitor, Moon, Sun } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { applyAppearance } from "../../lib/look";
import { activeKey, patchSettings } from "../../lib/settings";
import { openSettingsAt } from "../../lib/settingsNav";
import { isDarkTheme } from "../../lib/themes";
import { pickGoal, skipTour, useTour } from "../../lib/tour";
import type { TourGoal } from "../../lib/tourSamples";
import type { Settings } from "../../lib/types";
import { BrewIcon } from "../BrewIcon";
import { useAiAccess } from "../settings/BrewLmAi";
import { useSyncStatus } from "../settings/SyncSection";
import { PrimaryButton } from "../ui";
import AiSetup from "./AiSetup";

const GOALS: { id: TourGoal; icon: typeof BookOpen; title: string; desc: string }[] = [
  { id: "exam", icon: GraduationCap, title: "Studying", desc: "Classes, exams and certifications" },
  { id: "research", icon: FlaskConical, title: "Research", desc: "Papers, interviews and findings" },
  { id: "work", icon: Briefcase, title: "Work and projects", desc: "Reports, meetings and plans" },
];

const WHAT: { icon: typeof BookOpen; title: string; desc: string }[] = [
  { icon: FileUp, title: "Add what you're reading", desc: "PDFs, slides, web links, recordings" },
  { icon: MessageCircleQuestion, title: "Ask questions", desc: "Answers show where they came from" },
  { icon: BookOpen, title: "Make it stick", desc: "Flashcards, quizzes, reports, podcasts" },
];

type Tone = "light" | "dark" | "match";
const TONES: { id: Tone; icon: typeof Sun; label: string }[] = [
  { id: "light", icon: Sun, label: "Light" },
  { id: "dark", icon: Moon, label: "Dark" },
  { id: "match", icon: Monitor, label: "Match my device" },
];
const LIGHT = "brew";
const DARK = "copper";

const toneOf = (s: Settings): Tone => (s.look.matchSystem ? "match" : isDarkTheme(s.theme) ? "dark" : "light");

function Page({ title, lead, children }: { title: string; lead: string; children: ReactNode }) {
  const heading = useRef<HTMLHeadingElement>(null);
  // Each page is announced, and Tab starts from its top.
  useEffect(() => heading.current?.focus(), []);
  return (
    <div className="anim-screen w-full max-w-xl">
      <h1 ref={heading} tabIndex={-1} className="text-balance text-[26px] font-semibold leading-tight tracking-tight text-ink outline-none md:text-[30px]">
        {title}
      </h1>
      <p className="mt-2 max-w-[58ch] text-[14.5px] leading-relaxed text-ink-2">{lead}</p>
      <div className="mt-6">{children}</div>
    </div>
  );
}

/**
 * The tour's opening screens: hello, what it's for, turning on the AI. Covers
 * the app; `onStart` opens the sample notebook, where TourGuide takes over.
 */
export default function Welcome({
  settings,
  onSettingsChanged,
  onOpenSettings,
  onStart,
}: {
  settings: Settings;
  onSettingsChanged: () => Promise<void>;
  onOpenSettings: () => void;
  onStart: (goal: TourGoal) => Promise<void>;
}) {
  const { record } = useTour();
  const sync = useSyncStatus();
  const [page, setPage] = useState(0);
  const [goal, setGoal] = useState<TourGoal | undefined>(record.goal);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { access } = useAiAccess();
  // As AiSetup decides it: BrewLM AI counts once the account's plan includes it.
  const on = !!activeKey(settings) && (settings.provider !== "brewlm" || access === "ok");

  const setTone = async (tone: Tone) => {
    const look = { ...settings.look, matchSystem: tone === "match" };
    // Keep a theme they already chose when it fits the tone.
    const theme =
      tone === "dark" ? (isDarkTheme(settings.theme) ? settings.theme : DARK) : isDarkTheme(settings.theme) ? LIGHT : settings.theme;
    applyAppearance({ ...settings, theme, look });
    await patchSettings({ theme, look });
    await onSettingsChanged();
  };

  const start = async () => {
    setOpening(true);
    setError(null);
    try {
      await onStart(goal ?? "exam");
    } catch (e) {
      setError(`The sample notebook couldn't be made (${e instanceof Error ? e.message : String(e)}).`);
      setOpening(false);
    }
  };

  return (
    <div className="anim-fade fixed inset-0 z-40 flex flex-col overflow-y-auto bg-canvas text-ink" role="dialog" aria-modal="true" aria-label="Welcome to BrewLM">
      <header className="safe-top flex shrink-0 items-center justify-between px-4 py-3 md:px-6">
        <div className="w-24">
          {page > 0 && (
            <button
              onClick={() => setPage(page - 1)}
              className="flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-[13px] font-medium text-ink-2 hover:bg-hover hover:text-ink"
            >
              <ArrowLeft size={14} /> Back
            </button>
          )}
        </div>
        <div className="flex gap-1.5" role="img" aria-label={`Step ${page + 1} of 3`}>
          {[0, 1, 2].map((i) => (
            <span key={i} className={`h-1.5 rounded-full transition-all ${i === page ? "w-6 bg-accent" : "w-1.5 bg-edge"}`} />
          ))}
        </div>
        <div className="flex w-24 justify-end">
          <button
            onClick={() => void skipTour()}
            className="rounded-lg px-2 py-1.5 text-[13px] font-medium text-ink-2 hover:bg-hover hover:text-ink"
          >
            Skip tour
          </button>
        </div>
      </header>

      <main className="safe-bottom flex flex-1 flex-col items-center justify-center px-5 pb-10 pt-4 md:px-8">
        {page === 0 && (
          <div className="anim-screen flex w-full max-w-2xl flex-col items-center text-center">
            <span className="flex h-20 w-20 items-center justify-center rounded-3xl bg-accent text-accent-ink">
              <BrewIcon size={42} animateSteam />
            </span>
            <h1 className="mt-6 text-balance text-[32px] font-semibold leading-tight tracking-tight md:text-[40px]">Welcome to BrewLM</h1>
            <p className="mt-2.5 max-w-[46ch] text-balance text-[15.5px] leading-relaxed text-ink-2">
              Add the things you need to understand, ask about them, and turn them into study tools.
            </p>
            <ul className="mt-9 grid w-full gap-x-6 gap-y-5 text-left md:grid-cols-3">
              {WHAT.map((w) => (
                <li key={w.title} className="flex items-start gap-3 md:flex-col md:items-center md:gap-2.5 md:text-center">
                  <w.icon size={20} strokeWidth={1.8} className="mt-0.5 shrink-0 text-accent" />
                  <span>
                    <span className="block text-[14px] font-semibold">{w.title}</span>
                    <span className="mt-0.5 block text-[12.5px] leading-relaxed text-ink-2">{w.desc}</span>
                  </span>
                </li>
              ))}
            </ul>
            <div className="mt-10 flex flex-col items-center gap-3">
              <PrimaryButton onClick={() => setPage(1)}>
                <span className="px-2 py-0.5 text-[14.5px]">Show me around</span>
              </PrimaryButton>
              <p className="text-[12.5px] text-ink-3">Takes about three minutes</p>
            </div>
            {sync.state === "signed-out" && (
              <button
                onClick={() => {
                  void skipTour();
                  openSettingsAt("sync");
                  onOpenSettings();
                }}
                className="mt-6 text-[13px] font-medium text-link hover:underline"
              >
                I already use BrewLM on another device
              </button>
            )}
          </div>
        )}

        {page === 1 && (
          <Page title="What will you use BrewLM for?" lead="We'll open a sample notebook to match. You can use BrewLM for anything later.">
            <div className="flex flex-col gap-2.5" role="radiogroup" aria-label="What you'll use BrewLM for">
              {GOALS.map((g) => (
                <button
                  key={g.id}
                  role="radio"
                  aria-checked={goal === g.id}
                  onClick={() => {
                    setGoal(g.id);
                    void pickGoal(g.id);
                  }}
                  className={`flex items-center gap-3.5 rounded-xl border px-4 py-3.5 text-left transition-colors ${
                    goal === g.id ? "border-accent bg-accent/8 ring-1 ring-accent" : "border-edge bg-panel hover:border-ink-3"
                  }`}
                >
                  <g.icon size={20} strokeWidth={1.8} className={goal === g.id ? "text-accent" : "text-ink-2"} />
                  <span>
                    <span className="block text-[14px] font-semibold">{g.title}</span>
                    <span className="block text-[12.5px] text-ink-2">{g.desc}</span>
                  </span>
                </button>
              ))}
            </div>
            <div className="mt-6 flex flex-wrap items-center gap-x-4 gap-y-2">
              <span className="text-[13px] font-medium text-ink-2">How should it look?</span>
              <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Light or dark">
                {TONES.map((t) => {
                  const picked = toneOf(settings) === t.id;
                  return (
                    <button
                      key={t.id}
                      role="radio"
                      aria-checked={picked}
                      onClick={() => void setTone(t.id)}
                      className={`flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-[12.5px] font-medium ${
                        picked ? "border-accent bg-accent text-accent-ink" : "border-edge bg-panel text-ink-2 hover:border-ink-3 hover:text-ink"
                      }`}
                    >
                      <t.icon size={13} strokeWidth={2} /> {t.label}
                    </button>
                  );
                })}
              </div>
            </div>
            <div className="mt-8">
              <PrimaryButton disabled={!goal} onClick={() => setPage(2)}>
                Continue
              </PrimaryButton>
            </div>
          </Page>
        )}

        {page === 2 && (
          <Page
            title={on ? "The AI is ready" : "Turn on the AI"}
            lead={
              on
                ? "You're all set. Next, we'll open a sample notebook and look around."
                : "BrewLM keeps your notebooks, and an AI service writes the answers. Choose one now, or look around first and do it later."
            }
          >
            <AiSetup settings={settings} onSettingsChanged={onSettingsChanged} onOpenSettings={onOpenSettings} />
            {error && (
              <p className="mt-4 text-[12.5px] text-danger" role="alert">
                {error}
              </p>
            )}
            <div className="mt-8">
              {on ? (
                <PrimaryButton disabled={opening} onClick={() => void start()}>
                  {opening ? "Opening…" : "Open the sample notebook"}
                </PrimaryButton>
              ) : (
                <button
                  disabled={opening}
                  onClick={() => void start()}
                  className="rounded-full border border-edge bg-panel px-4 py-2 text-[13px] font-medium text-ink hover:bg-hover disabled:opacity-50"
                >
                  {opening ? "Opening…" : "I'll do this later"}
                </button>
              )}
            </div>
          </Page>
        )}
      </main>
    </div>
  );
}
