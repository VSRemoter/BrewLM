// Writes public/third-party-notices.txt: the projects BrewLM ships and their
// license texts. Vite copies public/ into both builds, so the file travels with
// the app. Run `npm run notices` after changing dependencies, then commit it.
//
// Needs node_modules, cargo, and whisper.cpp's source (scripts/build-whisper.sh).
// Everything in the dependency trees is listed, including crates only some
// platforms use: naming too much is harmless, missing one isn't.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const OUT = "public/third-party-notices.txt";
const LICENSE_FILE = /^(licen[sc]e|copying|notice|unlicense)/i;

const read = (path) => readFileSync(path, "utf8").replace(/\r\n/g, "\n").trim();

/** The license files in a package folder. When a package offers a choice that
 *  includes MIT, MIT is the one taken, so only its text is kept. */
function licenseTexts(dir, license) {
  const files = readdirSync(dir, { withFileTypes: true })
    .filter((f) => f.isFile() && LICENSE_FILE.test(f.name) && !/\.(js|ts|json|html|spdx)$/i.test(f.name))
    .map((f) => f.name)
    .sort();
  const choice = /\bOR\b|\//.test(license) && !/\bAND\b/.test(license);
  const mit = files.filter((f) => /mit/i.test(f));
  const notices = files.filter((f) => /^notice/i.test(f));
  return (choice && mit.length ? [...mit, ...notices] : files).map((f) => read(join(dir, f))).filter(Boolean);
}

// ---- npm: everything reachable from "dependencies" ----

// Build tools and Node-only libraries that never reach the app's files.
const NOT_SHIPPED = new Set(["@tailwindcss/vite", "onnxruntime-node", "sharp"]);

function npmPackages() {
  const lock = JSON.parse(read("package-lock.json")).packages;
  const seen = new Map();
  /** Finds a dependency the way Node does: nearest node_modules first. */
  const resolve = (from, name) => {
    for (let at = from; ; ) {
      const path = `${at ? `${at}/` : ""}node_modules/${name}`;
      if (lock[path]) return path;
      if (!at) return null;
      const up = at.lastIndexOf("/node_modules/");
      at = up < 0 ? "" : at.slice(0, up);
    }
  };
  const visit = (from) => {
    const names = Object.keys({ ...lock[from].dependencies, ...lock[from].optionalDependencies });
    for (const name of names) {
      const path = resolve(from, name);
      if (NOT_SHIPPED.has(name) || !path || seen.has(path) || !existsSync(path)) continue;
      const pkg = JSON.parse(read(join(path, "package.json")));
      const license = typeof pkg.license === "string" ? pkg.license : (pkg.license?.type ?? pkg.licenses?.map((l) => l.type).join(" OR ") ?? "");
      const repo = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url;
      const author = typeof pkg.author === "string" ? pkg.author : pkg.author?.name;
      seen.set(path, { name, version: pkg.version, license, url: repo ?? pkg.homepage, author, texts: licenseTexts(path, license) });
      visit(path);
    }
  };
  visit("");
  return [...seen.values()];
}

// ---- Rust: everything compiled into the app (not build scripts or tests) ----

function rustCrates() {
  const meta = JSON.parse(
    execFileSync("cargo", ["metadata", "--format-version", "1", "--locked"], {
      cwd: "src-tauri",
      maxBuffer: 1 << 28,
      stdio: ["ignore", "pipe", "ignore"],
    })
  );
  const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]));
  const packages = new Map(meta.packages.map((p) => [p.id, p]));
  const seen = new Set();
  const queue = [meta.resolve.root];
  while (queue.length) {
    for (const dep of nodes.get(queue.pop()).deps) {
      if (seen.has(dep.pkg) || !dep.dep_kinds.some((k) => k.kind === null)) continue;
      seen.add(dep.pkg);
      queue.push(dep.pkg);
    }
  }
  return [...seen].map((id) => {
    const p = packages.get(id);
    const license = p.license ?? "";
    return {
      name: p.name,
      version: p.version,
      license,
      url: p.repository ?? p.homepage,
      author: p.authors.map((a) => a.replace(/\s*<[^>]*>/, "")).join(", "),
      texts: licenseTexts(dirname(p.manifest_path), license),
    };
  });
}

// ---- Things no package manager lists ----

function bundled() {
  const whisper = readdirSync("src-tauri/whisper-src").find((d) => d.startsWith("whisper.cpp-"));
  if (!whisper) throw new Error("whisper.cpp's source is missing: run scripts/build-whisper.sh first");
  const cloudflared = /CLOUDFLARED_VERSION:-([\d.]+)/.exec(read("scripts/fetch-sidecars.sh"))[1];
  const gpl = read("scripts/licenses/GPL-3.0.txt");
  const ofl = read("scripts/licenses/OFL-1.1.txt");
  const font = (name, copyright) => ({ name, license: "OFL-1.1", author: copyright, texts: [ofl] });
  return [
    {
      name: "eSpeak NG",
      license: "GPL-3.0-or-later",
      url: "https://github.com/espeak-ng/espeak-ng",
      author: "Jonathan Duddington, Reece H. Dunn and the eSpeak NG contributors",
      note: "Compiled to WebAssembly inside the phonemizer package, which the built-in voice uses. Build source: https://github.com/xenova/phonemizer.js",
      texts: [gpl],
    },
    {
      name: "cloudflared",
      version: cloudflared,
      license: "Apache-2.0",
      url: `https://github.com/cloudflare/cloudflared/tree/${cloudflared}`,
      author: "Cloudflare, Inc.",
      note: "A separate program in the desktop app. The Go libraries inside it, with their licenses, are in the vendor folder at the address above.",
      texts: [read("scripts/licenses/Apache-2.0.txt")],
    },
    {
      name: "whisper.cpp and ggml",
      version: whisper.replace("whisper.cpp-", ""),
      license: "MIT",
      url: "https://github.com/ggml-org/whisper.cpp",
      author: "The ggml authors",
      note: "A separate program in the desktop app.",
      texts: [read(join("src-tauri/whisper-src", whisper, "LICENSE"))],
    },
    // Excalidraw's fonts (scripts/copy-excalidraw-fonts.mjs).
    font("Assistant (font)", "2020 The Assistant Project Authors; 2010 The Source Sans Pro Authors"),
    font("Cascadia Code (font)", "Microsoft Corporation"),
    font("Excalifont (font)", "2024 Excalidraw"),
    font("Liberation Sans (font)", "2010 Google Corporation; 2012 Red Hat, Inc., with Reserved Font Name Liberation"),
    font("Lilita One (font)", "2011 Juan Montoreano, with Reserved Font Name Lilita One"),
    font("Nunito (font)", "2014 The Nunito Project Authors"),
    font("Virgil (font)", "Your Own Font Foundry and Excalidraw"),
    {
      name: "Comic Shanns (font)",
      license: "MIT",
      author: "2018 Shannon Miwa; 2023 Jesus Gonzalez; 2023 Rodrigo Batista de Moraes; 2024 Fini Jastrow",
      texts: [],
    },
  ];
}

// ---- Write it out: the list first, then each different text once ----

const MIT = `Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;
const ISC = `Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY
AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM
LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR
OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR
PERFORMANCE OF THIS SOFTWARE.`;
const apache = read("scripts/licenses/Apache-2.0.txt");
// Crates published without their license file, and the crate from the same
// project and under the same license that has it.
const SAME_LICENSE_AS = { "alloc-stdlib": "alloc-no-stdlib", selectors: "cssparser" };

const texts = new Map(); // text → its number
const numberOf = (text) => {
  // The same license with different line breaks counts as one text.
  const key = text.replace(/\s+/g, " ");
  if (!texts.has(key)) texts.set(key, { number: texts.size + 1, text });
  return texts.get(key).number;
};

const crates = rustCrates();
const unresolved = [];
function entry(p) {
  // Some packages name a license but don't include its text: add the standard one.
  let list = p.texts;
  if (!list.length) {
    if (/\bMIT\b/.test(p.license)) list = [MIT];
    else if (/Apache-2\.0/.test(p.license)) list = [apache];
    else if (p.license === "ISC") list = [ISC];
    else if (SAME_LICENSE_AS[p.name]) list = crates.find((c) => c.name === SAME_LICENSE_AS[p.name] && c.license === p.license)?.texts ?? [];
    if (!list.length) unresolved.push(`${p.name} ${p.version ?? ""} (${p.license || "no license named"})`);
  }
  const url = p.url?.replace(/^git\+/, "").replace(/\.git$/, "");
  return [
    `${p.name}${p.version ? ` ${p.version}` : ""} — ${p.license || "see text"}`,
    p.author && `  Copyright: ${p.author}`,
    url && `  ${url}`,
    p.note && `  ${p.note}`,
    list.length > 0 && `  License text: ${[...new Set(list.map(numberOf))].map((n) => `[${n}]`).join(" ")}`,
  ]
    .filter(Boolean)
    .join("\n");
}

const section = (title, packages) =>
  `${title}\n${"=".repeat(title.length)}\n\n` +
  packages
    .sort((a, b) => a.name.localeCompare(b.name) || String(a.version).localeCompare(String(b.version)))
    .filter((p, i, all) => !i || p.name !== all[i - 1].name || p.version !== all[i - 1].version)
    .map(entry)
    .join("\n\n");

const sections = [
  section("Bundled programs and fonts", bundled()),
  section("JavaScript packages", npmPackages()),
  section("Rust crates", [...crates]),
];
const body = [...texts.values()].map(({ number, text }) => `[${number}]\n${"-".repeat(72)}\n${text}`).join("\n\n\n");

writeFileSync(
  OUT,
  `Third-party notices for BrewLM

BrewLM is licensed under the GNU Affero General Public License v3.0. It includes
the projects below, each under its own license. Their license texts follow the
list, numbered in [brackets].

${sections.join("\n\n\n")}


License texts
=============

${body}
`
);
console.log(`${basename(OUT)}: ${texts.size} license texts`);
if (unresolved.length) {
  console.error(`No license text found for:\n  ${unresolved.join("\n  ")}`);
  process.exit(1);
}
