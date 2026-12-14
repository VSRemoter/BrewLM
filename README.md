<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="artwork/brewlm-wordmark-dark.png" />
    <img src="artwork/brewlm-wordmark-light.png" alt="BrewLM" width="460" />
  </picture>
</p>

<p align="center">
  <b>Your personal research copilot</b> — a local-first, NotebookLM-style desktop app for macOS, Windows, and Linux.
</p>

<p align="center">
  <a href="https://brewlm.com/">Website</a> · <a href="https://discord.gg/RYRPU7pTkd">Discord</a>
</p>

BrewLM turns your own materials — PDFs, web pages, YouTube videos, notes, images, audio — into a grounded workspace: ask questions with inline source citations, then spin what you learn into flashcards, quizzes, mind maps, study guides, research reports, and two-host podcast episodes, all powered by the model of your choice (cloud or local). Sketch and work problems in the built-in Drawings pad while an episode plays. Everything (notebooks, chats, Studio outputs, settings) lives in a local SQLite database on your machine, and your API keys never leave it.

---

## Who it's for

- **Students** — ingest course readings and lectures, drill yourself with flashcards, quizzes, mind maps and study guides generated from your sources, listen to a podcast of your notes, and work problems by hand in Drawings.
- **Researchers & analysts** — upload papers and links, ask cited questions, produce briefing docs, and run web-powered Deep Research reports with citations.
- **Writers & knowledge workers** — keep a folder of topic notebooks, chat with their contents, and move findings into markdown reports.
- **Privacy-minded users** — it's local-first: no account, no telemetry, and nothing leaves your computer unless you turn on the optional, end-to-end encrypted BrewLM Sync (and even then, any notebook or item can stay on this device only). Bring your own API key, or run fully offline with a local model.

---

## Key features

### Notebook workspaces
- Notebooks group **sources** (left), **chat** (center), and **Studio outputs** (right).
- Sources: pasted text, fetched web pages (CORS-free via Tauri HTTP), **YouTube links (transcript, title and description)**, linked PDFs/Office files, PDFs, Office docs (`.docx`, `.xlsx`, `.pptx` — text extracted per document/sheet/slide), eBooks (`.epub`), RTF, images, audio, video, and plain-text files (UTF-8 or Windows-1252). Unreadable binaries are rejected with a clear message instead of being stored as junk — plus optional per-notebook **Constitution** documents that steer every answer.
- **Everything is model-readable**: images are described and OCR'd by a vision model, and audio/video is transcribed (OpenAI or OpenRouter key; up to 25 MB), once at upload. That text is what chat, retrieval and Studio use. The source viewer shows exactly "What the AI sees", and media added before a suitable key existed is processed automatically before the next question.
- Homepage with folders, grid/list views, sorting, search, cover images, starring (pinning), multi-select bulk actions (move / trash / restore / delete), and a Trash with restore & permanent delete.

### Grounded chat
- Answers cite **your sources by title inline** (e.g. "…the effect was significant (Source: Week 4 lecture.pdf)").
- **Retrieval over sources**: source text is chunked and indexed locally (embedded via OpenAI/OpenRouter or a local embedding model, with an offline BM25 fallback), so each reply draws on the most relevant passages of *all* sources — a 400-page PDF stays answerable without large-context token costs.
- **Save to Sources**: hover any AI reply and save it as a source with one click, so a great answer becomes part of the notebook.
- **@mention** sources, Studio outputs or whole notebooks mid-prompt to focus the context, **from any notebook**: the @ menu searches them all (type `Notebook/` or `Folder/` to browse inside one). Mentions are saved by id, so renamed items still resolve, and a long mention sends its most relevant parts.
- **Side-by-side chats** — open up to three chats at once, each with **its own model** (`/model` or the model menu under the composer). Drag a chat by its title to rearrange, drag the dividers to resize, or pick a preset layout (side by side, stacked, one wide on top…); the layout is saved per notebook.
- **Look deeper**: in a notebook too big to send whole, the AI can search and read more of its sources before answering (read-only, at most 3 extra rounds per message, each look-up shown above the reply and counted in its cost).
- **Study items from chat**: ask in plain words ("make me a hard quiz on chapter 3") and the AI sets up flashcards, a quiz, a mind map, a report or a document. A card shows exactly what will be made, and nothing happens until you click **Make it** (one per message; audio overviews and deep research stay in Studio). Both features are on by default and can be turned off in Settings → AI Model. Local models get them too when they can call tools and have the window for it (16K tokens to look deeper, 8K for study items).
- **/ground** toggles source grounding per notebook — off means free-form answers from the model's own knowledge (no sources sent, no retrieval cost).
- **/fetch <what you want to learn>** — finds web sources to learn from and lists them as cards: open any in your browser, add the ones you want to Sources (or Add all), ignore the rest.
- **/search <query>** — one-shot web answer inline with numbered source links (provider web search, billed per query).
- **Cost visibility**: prompt caching (Anthropic cache breakpoints, OpenRouter/OpenAI usage accounting) keeps repeated notebook context cheap, and `/details` shows tokens and cost under every reply.
- Rich replies: Markdown, LaTeX math, Mermaid diagrams, inline SVG, and wide tables that spread past the chat column and scroll instead of overflowing.
- Multiple chat threads per notebook with auto-titles, renaming, a `/queue` for lining up prompts and commands, a **stop** button, and a per-notebook **chat background** — a picture, or an **animated GIF or short video**, converted on your device into a small looping MP4 (pauses for reduced motion; "Animate backgrounds" turns motion off).

### Images in chat
- **/image [ratio] <prompt>** generates a picture with your **Image model** (OpenRouter Image API) — only the prompt is sent, never your sources or chat, so each image costs just the image.
- **/edit**, **/remix** and **/more** change, riff on, or rerun the latest picture; hover any generated picture for the same actions.

### The Studio
Every output is saved to the Studio panel and can be viewed, revised, downloaded, pinned or deleted. **Several tools can run at once** — start an audio episode, a report and a deep research together; each shows at the top of *Saved* with live progress and a cancel button, and keeps running if you leave the notebook. On notebooks too large for a context window, the tools share one **cached whole-notebook condensation**.
- **Flashcards** — active-recall decks (count / difficulty / focus).
- **Quiz** — multiple-choice with explanations and grading.
- **Mind map** — hierarchical outlines (Mermaid-rendered).
- **Audio overview** — a podcast between a **Host** and **Co-Host** (or a solo narrator): deep-dive, brief, debate or critique, **~5, ~10 or ~20 minutes**. Longer episodes are outlined first and written part by part, so even small models produce coherent long episodes. Voiced by system voices, OpenAI, ElevenLabs, or **any OpenRouter text-to-speech model** (e.g. Voxtral).
- **Report** — summary, study guide, briefing, FAQ, timeline, thorough analysis, or a fully custom prompt.
- **Deep research** — plans searches, reads the web, and writes a cited report on any topic; pages it reads are imported as sources.
- **Document** — a Word, PowerPoint, Excel or Markdown file written from your sources. Your prompt sets the length, what it covers and how it looks (deck themes, styled text, spreadsheet formats and formulas); long files keep going past the model's output limit. Opens cleanly in Microsoft Office, previews in the Studio panel, and works on the web app and phone too.
- **Interactive pages** — describe what you want and BrewLM builds an animation, simulation or small game from your sources. Pages run in a sandbox with no network access, aim for one focused visual, and fit a narrow panel.
- **Drawings** — a full-window [Excalidraw](https://excalidraw.com) sketchpad (pen, shapes, arrows, text, eraser, images) for quick notes, diagrams and working problems by hand. Autosaves, exports to PNG, follows light/dark themes, works offline — and drawings are **never sent to the AI**.
- **Revise** any AI output with an instruction, replacing it or saving a revised copy.
- One-click generation follows your **Studio Defaults**; the sliders icon on each card opens a customize dialog (sources, length, difficulty, focus…).

### Listening
- Audio overviews play in an **app-wide player**: minimize it and a **mini player** keeps going while you chat, change notebooks, open Settings or draw — with play/pause, ±15 s, seeking and stop.

### Models & voices
- **Providers**: OpenRouter, OpenAI, Anthropic, or **Local** — any OpenAI-compatible server, on this computer or your network: **Ollama, LM Studio, llama.cpp, Strata, vLLM, SGLang, KoboldCpp, TabbyAPI, Jan, MLX** and others. BrewLM reads the server's real context window and fits requests to it. Embeddings, image reading, transcription, voices and pictures can each use their own local server (or the built-in Whisper and Kokoro), so everything but Sync and the web itself runs without a cloud service.
- **Separate models per job**, each with its own saved list in Settings and slash commands: the main **chat model** (`/model`), an **Image model** (`/imagemodel`), and a **Research model** for Deep Research and `/search` (`/researchmodel`, defaults to your main model).
- **Voices**: a saved voice library per TTS provider (OpenAI and OpenRouter voice names, or ElevenLabs voice IDs with friendly names). Pick the Host and Co-Host voices in Settings → Audio Voices or with `/voicehost`, `/voicecohost` and `/voice swap`.

### Customization & organization
- **Clone & Template**: `/clone "<title>" [yes|no]` duplicates a notebook exactly (sources + chats + Studio). **Use as template** on the homepage makes a sources-only starter copy.
- **Folders** with `/move`, **star** pinning, renaming of chats and notebooks, per-notebook covers and chat backgrounds.
- **Looks** (Settings → Appearance) — one pick sets the theme, fonts, corner shape, density, line spacing, reading width, chat style and code colors. Eight ship built in (House Blend, Morning Pour, Espresso Bar, Night Shift, Study Hall, Typewriter, Lavender Notes, Cold Brew Lab); save your own and share them as `BREWLOOK1` codes. A **Feel** slider adjusts corners and spacing together, **Match system** follows your computer's light and dark mode, and there are accessibility options (high contrast, strong focus rings, reduce motion).
- **Themes** — Brew (default), Cream, Rose Latte, Lavender Latte, Espresso, Dark Roast, Coffee Cherry, Matcha, Cold Brew, or your own Custom Blend — and **6 interface fonts** (System, Serif, Rounded, Mono, Avenir, Typewriter), switchable instantly with `/theme` and `/font`.
- **Notebook colors** tint a notebook's Home card and accent; ready-made covers live in the Add cover picker; the app icon can be recolored.
- **Settings**: Appearance (Looks, theme, font, text size, smooth scrolling, response details), AI Model (provider, keys, models, image & research models, temperature), Local Models (local server, built-in transcription and voices), Studio Defaults, Audio Voices (TTS provider, TTS models, saved voices), Usage & Cost (per-model token ledger with cost estimates), Data & Storage (backup export/import, the largest items and what they take up in Sync, Trash auto-empty, factory reset), Phone Pairing, Sync, Sharing (your published links), and About & Updates. Everything saves instantly.

### Pair your phone
- **Settings → Phone Pairing** (or the phone icon in a notebook header) shows a QR code + 6-digit PIN, valid for ~20 minutes. Scan it from anywhere — cellular included — and a secure cloudflared tunnel pairs the device. No app to install, no account.
- **Choose the scope when pairing**: *Full access* (chat, generation, edits) or *read-only* (browse chats, sources and Studio, listen to audio, download outputs).
- **The phone does nearly everything the desktop does**, and the work runs on your computer with the desktop's own code, so results match:
  - **Home** — search, sort, star, folders, covers, edit a notebook's details, **Use as template**, clone, and the **Trash** (restore or delete forever).
  - **Chat** — cited answers that stream in, a stop button, **@mentions**, the **/ command picker** (`/search`, `/fetch`, `/image` + `/edit` `/remix` `/more`, `/summarize`, `/note`, `/url`, `/ground`, `/constitution`, Studio commands with options like `/quiz hard 10`, `/queue`, `/star`, `/move`, `/clone`, `/details`…), reasoning, **Save to Sources**, and replies drawn by the desktop's renderer — math, tables, drawings and Mermaid diagrams included. Chats can be renamed and deleted.
  - **Sources** — upload files (PDF, Office, eBooks, text, pictures, audio, video), add notes and links, add a constitution, see what the AI reads, rename, pin or remove.
  - **Studio** — every tool (flashcards, quiz, mind map, reports, deep research, audio overviews, interactive pages) starting from your Studio Defaults, with a pick of sources and a name; flashcards one at a time, quizzes, mind maps you can edit, interactive pages, **Revise**, **Download**, rename, pin, delete, Add to sources.
- **Deleting works as on the desktop**: notebooks go to the Trash first; chats, sources and Studio outputs deleted from the phone are gone for good (the phone asks first).
- Safety: every linked device is listed with **one-tap revoke** and a **recent activity log** (per-device revocable keys, rate limits on AI actions), the phone page runs under a strict Content-Security-Policy (no inline or outside scripts), and **your API keys never leave your computer**.
- The phone talks to BrewLM on your computer, so the computer must be on, awake and running BrewLM with sharing started. The tunnel address changes each time sharing starts, so the phone re-pairs after a restart. (For using BrewLM with the computer off, there's the web app with BrewLM Sync.)

### BrewLM Sync and the web app (optional)
- **Settings → Sync** signs in by email and syncs your library across computers, and to the web app at [app.brewlm.com](https://app.brewlm.com) for phones and tablets, **even with your main computer off**. Everything is **end-to-end encrypted** with your Sync password (plus a printable recovery key); the server never sees your notebooks or keys. New accounts start with a 14-day trial; plans are on [brewlm.com/pricing](https://brewlm.com/pricing).
- **Keep anything on this device only**: choose "This device only" for a notebook when you create or edit it, or use the cloud icon on a single source, chat or Studio output. Sync never uploads it; if it already synced, it's removed from the server and your other devices once, and stays here. Settings → Sync can make new notebooks start out local. (Desktop only: a browser can clear its storage.)
- **Built to keep going**: when your storage is full, deletions and changes that fit still sync and the rest waits for space; files over 100 MB stay on the device; big uploads and downloads are spread out so other devices' changes keep arriving.
- **Share a notebook** as a read-only link that anyone can open in the browser, no account needed, and "Save a copy" into their own BrewLM. The key is in the link itself, so the server can't read what you shared. Items you keep on this device only are left out.

### Local-first, bring your own keys
- Everything — notebooks, sources, chats, Studio outputs, settings and API keys — lives in one SQLite file, `brewlm.db`, in the app data folder (on macOS: `~/Library/Application Support/com.brewlm.app/`), with media (audio overviews, images, covers) as files in `blobs/` beside it. Schema migrations run automatically at startup; **Data & Storage → Export backup** saves both as one `.zip` (older `.db` backups still import).
- AI calls go straight from your computer to the provider you chose; nothing is proxied through a BrewLM server. With a local model, transcription (whisper.cpp, built in) and podcast voices (Kokoro, built in) run on your computer too.

---

## Getting started

### Option 1 — Download an installer (no toolchain needed)

Grab the latest build from [**GitHub Releases**](https://github.com/VSRemoter/BrewLM/releases):

| Platform | Download | Notes |
|---|---|---|
| **macOS** | `BrewLM_…_universal.dmg` | Intel + Apple Silicon in one image. Unsigned, so macOS blocks the first launch: try to open it once, then **System Settings → Privacy & Security → Open Anyway** (macOS 14 and earlier: right-click → Open → Open). If macOS reports the app as "damaged", run `xattr -cr /Applications/BrewLM.app` once. |
| **Windows** | `BrewLM_…_x64-setup.exe` (or the `.msi`) | SmartScreen warns on unsigned installers: **More info → Run anyway**. |
| **Linux** | `BrewLM_…_amd64.AppImage` or `…_amd64.deb` | AppImage: `chmod +x` then run. Debian/Ubuntu: `sudo apt install ./BrewLM_*.deb`. |

Then add an API key (or connect a local model) in **Settings** on first launch — see *First launch* below.

### Option 2 — Build from source

#### Requirements
- [Node.js](https://nodejs.org/) 22+
- [Rust](https://rustup.rs/) (Tauri 2 toolchain)
- An API key for OpenRouter, OpenAI or Anthropic — or a local model server (Ollama, LM Studio, llama.cpp). TTS keys are optional.

#### Run in development
```bash
git clone https://github.com/VSRemoter/BrewLM.git
cd BrewLM
npm install
npm run tauri dev
```
The app opens as a desktop window (Vite dev server on port 1420). `npm install` also copies Excalidraw's fonts into `public/excalidraw/` so Drawings work offline.

### First launch
A three-minute tour opens on a new library: it helps you turn on the AI, then walks through a sample notebook. Skip it at any step, and replay it from **Settings → About & Updates**. To set things up yourself:

1. **Turn on the AI** — sign in with OpenRouter or paste a key in the tour, or use Settings (⚙) → AI Model (choose **Local** to connect your own server), then pick a model. The OpenRouter default is `openai/gpt-4o-mini`.
2. **Create a notebook** from the homepage (title, description, folder, optional cover).
3. **Add sources**: drag files onto the chat, use the Sources panel, `/note <text>`, or `/url <link>`.
4. **Chat** — and try the slash commands below. `/help` prints the full in-app guide.

### Build for release
```bash
npm run tauri build
```
Produces a native bundle for your OS in `src-tauri/target/release/bundle/` (`.dmg` on macOS, `.msi`/`.exe` on Windows, `.AppImage`/`.deb` on Linux).

**Maintainers:** phone pairing tunnels run through [cloudflared](https://github.com/cloudflare/cloudflared) (Apache-2.0 © Cloudflare), bundled as a Tauri sidecar. Run `bash scripts/fetch-sidecars.sh` once before `tauri build` (the CI release workflow does this automatically). Built-in transcription runs [whisper.cpp](https://github.com/ggml-org/whisper.cpp) (MIT © The ggml authors), also a sidecar: run `bash scripts/build-whisper.sh` once before `tauri dev` or `tauri build` (it needs cmake; CI runs it too). Its speech models aren't bundled: the app downloads them on request from Hugging Face and checks them against SHA-256 sums pinned in `src-tauri/src/whisper.rs`. In dev (`tauri dev`) any `cloudflared` on PATH works — e.g. `brew install cloudflared`; Windows builds currently fall back to PATH (see the script header). Pushing a tag like `v5.9.0` runs the *Release* workflow (`.github/workflows/release.yml`), which builds macOS, Windows and Linux installers in CI and attaches them to a draft GitHub Release. Review the draft, then publish.

**In-app updates:** the desktop app updates itself (Settings → About & Updates, or the banner on the homepage) from the `latest.json` each release carries. The bundles are signed with the updater key whose public half is in `tauri.conf.json` (`plugins.updater.pubkey`); CI reads the private key from the `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` repository secrets. A local `tauri build` needs the same two environment variables set, or it stops at the signing step. Losing the private key means installed apps can no longer update in place, so keep a backup of it.

---

## Slash commands (all in-app)

Type `/` in chat to open the palette with autocomplete.

**App & models** (run locally — no AI tokens)

| Command | What it does |
|---|---|
| `/help` | Full in-app guide |
| `/model <id>` · `/model add <id>` · `/model remove <id>` | Switch the chat model, or edit your saved list (OpenRouter ids are checked; paste an id or an openrouter.ai link) |
| `/imagemodel <id>` · `add` · `remove` | Switch or edit the models `/image` draws with |
| `/researchmodel <id>` · `add` · `remove` · `main` | Switch or edit the model Deep Research and `/search` run on; `main` goes back to your chat model |
| `/voice` | Show the Host and Co-Host voices and your saved voices |
| `/voicehost <name>` · `/voicecohost <name>` | Switch the Host's or Co-Host's voice (autocompletes your voices) |
| `/voice swap` | Trade the Host and Co-Host voices |
| `/voice add <name> [voice ID]` · `/voice remove <name>` | Save or delete a voice (ElevenLabs: a name + its voice ID; OpenRouter: the model's voice name, e.g. `voice_3150`) |
| `/theme <name>` · `/font <name>` | Switch the app theme or interface font instantly |
| `/details [on\|off]` | Show or hide token counts and cost under AI replies |
| `/quote add "<quote>" — <author>` | Save a quote for new, empty chats to show (edit them in Settings → Appearance) |
| `/ground` | Toggle source grounding for this notebook |
| `/move <folder>` | File the notebook into a folder (`/move out` lifts it to the root) |
| `/star` | Star or un-star the notebook |
| `/new` | Fresh chat thread (the old one stays in the Chats panel) |
| `/rename <title>` | Rename this chat thread |
| `/clear` | Delete this chat thread and start fresh |
| `/clone "<title>" [yes\|no]` | Exact copy of the notebook — quoted title required; `yes` jumps to the copy |
| `/remove <sources\|chats\|studios> [type]` | Bulk delete, optionally narrowed (e.g. `/remove sources links`, `/remove studios drawings`) |
| `/note <text>` · `/url <link>` | Save pasted text, or fetch a web page, into your sources |
| `/return` | Back to the homepage |
| `/queue <prompt or command>` | Line up work to run when the current task finishes |

**AI actions** (use your provider)

| Command | What it does |
|---|---|
| `/summarize` | Summarize the whole notebook here in chat |
| `/fetch <what you want to learn>` | Find web sources to learn from; open them, add the ones you want to Sources |
| `/search <query>` | One-shot web answer with numbered source links (billed per query) |
| `/image [16:9] <prompt>` | Generate a picture with your image model — no chat context sent |
| `/edit <change>` · `/remix <idea>` · `/more` | Change, riff on, or rerun the latest picture |
| `/flashcards [8\|12\|24] [easy\|medium\|hard] [focus]` | Flashcard deck → Studio |
| `/quiz [4\|8\|15] [easy\|medium\|hard] [focus]` | Multiple-choice quiz → Studio |
| `/mindmap [focus]` | Mind map → Studio |
| `/audio [deep-dive\|brief\|debate\|critique] [short\|standard\|long] [focus]` | Podcast episode (~5 / ~10 / ~20 min) → Studio |
| `/report [summary\|study-guide\|briefing\|faq\|timeline\|analysis\|custom]` | Markdown document → Studio |
| `/research <topic>` | Web-powered cited report → Studio |

**Trivia:** quoting matters in `/clone`. `/clone "Project yes" no` clones a notebook named *Project yes* and stays put — the `no` outside the quotes is the real flag.

---

## Architecture at a glance

- **Tauri 2 + React 19 + TypeScript + Vite** frontend; Tailwind CSS 4 design system.
- **SQLite** (`@tauri-apps/plugin-sql`) as the data store — notebooks, folders, sources, chats, artifacts, settings, paired devices, and Trash (`trashed_at`) soft-delete. Media lives in a content-addressed file store (`src-tauri/src/blobs.rs`, `src/lib/blobs.ts`) served to the webview over a `brewblob://` scheme; rows hold `brewblob:<sha256>.<ext>` references. Audio overviews are stored as AAC `.m4a` (`src/lib/audioEncode.ts`). Triggers record row changes in `sync_meta`/`sync_outbox` for BrewLM Sync (`src/lib/sync.ts`: encrypted records and files, last-writer-wins on hybrid logical clocks; pulled changes are applied by `src-tauri/src/sync.rs` on desktop and `src/lib/syncApply.ts` on the web). Items kept on this device only are listed in `sync_local` (`src/lib/localOnly.ts`).
- **Web app**: the same React app built for the browser (`npm run build:web`, platform layer in `src/platform/`), with SQLite in WebAssembly; deployed to app.brewlm.com with `npm run deploy:web`. The sync server is in `sync-server/` (Cloudflare Workers).
- **AI calls** happen in the webview via `fetch` with your keys (never proxied); Tauri plugins supply native file dialogs, filesystem access and CORS-free page fetching.
- **Studio**: pipelines in `src/lib/studio.ts` (prompts), `audioScript.ts` (part-by-part podcast scripts), `tts.ts`, `research.ts` and `rag.ts`; running generations are tracked in `studioJobs.ts` so several run at once. Playback lives in `src/components/AudioPlayer.tsx`; Drawings use Excalidraw, lazily loaded from `DrawingCanvas.tsx`.
- **Phone sharing**: a small embedded web server (`src-tauri/src/server.rs`, axum) serves the phone page (`src-tauri/mobile.html` + `mobile.js`, under a strict CSP) and a device-key-authenticated API over the local DB; a `cloudflared` quick tunnel makes it reachable anywhere. Phone requests that need the app — chat, Studio, Revise, link and file imports, deletes and other edits — land in a `jobs` table that the desktop webview drains (`src/lib/jobRunner.ts`) with the desktop's own code (chat commands in `src/lib/chatTurns.ts` and Revise in `src/lib/revise.ts` are shared with the desktop UI); open desktop screens refresh after phone changes as they do after Sync. Replies on the phone are drawn by the desktop's renderer, bundled by `scripts/build-phone-render.mjs` (runs on `npm install`, `npm run dev` and `npm run build`) and embedded by `src-tauri/build.rs`; interactive pages run in `public/sandbox.html` with its own no-network policy.
- Slash commands and the queue live in `src/components/ChatPanel.tsx`; settings and model/voice lists in `src/lib/settings.ts`.

---

## License

BrewLM is free and open source under the **GNU Affero General Public License v3.0** (AGPL-3.0-only); see [`LICENSE`](LICENSE). That covers the desktop app, the web app and the sync server in [`sync-server/`](sync-server/).

In short: you can use, study, change and share BrewLM, including commercially. If you give people a modified version, or let them use one over a network, you must offer them its source code under the same license. The license text is what counts, not this summary.

The BrewLM name and logo aren't part of that license; see [`TRADEMARKS.md`](TRADEMARKS.md). Other projects BrewLM ships, and their licenses, are listed in [`public/third-party-notices.txt`](public/third-party-notices.txt), which is included in every build (`npm run notices` rebuilds it after a dependency change).

---

## Contributing

Issues and PRs are welcome. The codebase is small and single-purpose: sources → chat → Studio. If you add a slash command, also add it to the palette registry and the `/help` guide in `src/components/ChatPanel.tsx`. See [`CONTRIBUTING.md`](CONTRIBUTING.md) before you open a pull request.

Questions, ideas, or want to chat with other users? Join the [BrewLM Discord](https://discord.gg/RYRPU7pTkd).
