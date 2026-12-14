import { ExternalLink, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import type { Settings } from "../../lib/types";
import { checkForUpdate, type UpdateInfo } from "../../lib/updates";
import { platform } from "../../platform";
import UpdateAction from "../UpdateAction";
import { Card, Row, SectionTitle, Toggle } from "./controls";

export default function AboutSection({
  settings,
  patch,
  updateInfo,
  onTour,
}: {
  settings: Settings;
  patch: (p: Partial<Settings>) => void;
  updateInfo: UpdateInfo | null;
  /** Leave Settings and start the setup tour. */
  onTour: () => void;
}) {
  const [version, setVersion] = useState("");
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<UpdateInfo | null>(updateInfo);
  const [checked, setChecked] = useState(false);

  useEffect(() => {
    platform.appVersion().then(setVersion).catch(() => setVersion("unknown"));
  }, []);

  const check = async () => {
    setChecking(true);
    setChecked(false);
    const info = await checkForUpdate();
    setResult(info);
    setChecking(false);
    setChecked(true);
  };

  return (
    <div>
      <SectionTitle title="About & Updates" />

      <Card>
        <Row setting="version" label="BrewLM">
          <span className="font-mono text-[12.5px] text-ink-2">v{version || "…"}</span>
        </Row>
        {/* The web app is always the latest version: update checks are for the desktop app. */}
        {platform.kind === "desktop" && (
          <>
            <Row setting="check-updates" label="Check for updates on launch">
              <Toggle
                label="Check for updates on launch"
                checked={settings.updateCheckOnLaunch}
                onChange={(v) => patch({ updateCheckOnLaunch: v })}
              />
            </Row>
            <Row setting="update-status" label="Update status">
              <div className="flex items-center gap-3">
                <span className="text-[12.5px] text-ink-3">
                  {checking
                    ? "Checking…"
                    : !checked && !result
                      ? "Not checked yet"
                      : !result
                        ? "Couldn't check — offline?"
                        : result.isNewer
                          ? `v${result.latest} available (you have v${result.current})`
                          : `Up to date (v${result.current})`}
                </span>
                {result?.isNewer && (
                  <span className="text-[12.5px]">
                    <UpdateAction info={result} />
                  </span>
                )}
                <button
                  onClick={() => void check()}
                  disabled={checking}
                  className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[12.5px] font-medium text-ink-2 transition-colors hover:bg-hover-soft disabled:opacity-40"
                >
                  <RefreshCw size={12} /> Check now
                </button>
              </div>
            </Row>
          </>
        )}
      </Card>

      <SectionTitle title="Tour" />
      <Card>
        <Row setting="tour" label="Take the tour" desc="A three-minute look around, with a sample notebook.">
          <button
            onClick={onTour}
            className="rounded-lg border border-edge bg-panel px-2.5 py-1 text-[12px] font-medium text-ink-2 transition-colors hover:bg-hover"
          >
            Start
          </button>
        </Row>
      </Card>

      <SectionTitle title="Links" setting="links" />
      <Card>
        {[
          { label: "GitHub repository", href: "https://github.com/VSRemoter/BrewLM" },
          { label: "Releases & installers", href: "https://github.com/VSRemoter/BrewLM/releases" },
          { label: "License (AGPL-3.0)", href: "https://github.com/VSRemoter/BrewLM/blob/main/LICENSE" },
          { label: "Third-party notices", href: "https://github.com/VSRemoter/BrewLM/blob/main/public/third-party-notices.txt" },
        ].map((l) => (
          <Row key={l.href} setting="links" label={l.label}>
            <a
              href={l.href}
              target="_blank"
              rel="noreferrer"
              className="flex items-center gap-1 text-[12.5px] text-link hover:underline"
            >
              Open <ExternalLink size={11} />
            </a>
          </Row>
        ))}
      </Card>
    </div>
  );
}
