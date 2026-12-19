/**
 * Where the app serves each PDF font (Vite copies the files from their
 * packages into the build). Only fonts.ts's loader for the app reads this;
 * tests load the same files from node_modules.
 */
import f1 from "computer-modern/fonts/cmu-serif-500-roman.ttf?url";
import f2 from "computer-modern/fonts/cmu-serif-500-italic.ttf?url";
import f3 from "computer-modern/fonts/cmu-serif-700-roman.ttf?url";
import f4 from "computer-modern/fonts/cmu-serif-700-italic.ttf?url";
import f5 from "@expo-google-fonts/source-serif-4/400Regular/SourceSerif4_400Regular.ttf?url";
import f6 from "@expo-google-fonts/source-serif-4/400Regular_Italic/SourceSerif4_400Regular_Italic.ttf?url";
import f7 from "@expo-google-fonts/source-serif-4/700Bold/SourceSerif4_700Bold.ttf?url";
import f8 from "@expo-google-fonts/source-serif-4/700Bold_Italic/SourceSerif4_700Bold_Italic.ttf?url";
import f9 from "@expo-google-fonts/inter/400Regular/Inter_400Regular.ttf?url";
import f10 from "@expo-google-fonts/inter/400Regular_Italic/Inter_400Regular_Italic.ttf?url";
import f11 from "@expo-google-fonts/inter/700Bold/Inter_700Bold.ttf?url";
import f12 from "@expo-google-fonts/inter/700Bold_Italic/Inter_700Bold_Italic.ttf?url";
import f13 from "@expo-google-fonts/jetbrains-mono/400Regular/JetBrainsMono_400Regular.ttf?url";
import f14 from "@expo-google-fonts/jetbrains-mono/400Regular_Italic/JetBrainsMono_400Regular_Italic.ttf?url";
import f15 from "@expo-google-fonts/jetbrains-mono/700Bold/JetBrainsMono_700Bold.ttf?url";
import f16 from "@expo-google-fonts/jetbrains-mono/700Bold_Italic/JetBrainsMono_700Bold_Italic.ttf?url";
import f17 from "computer-modern/fonts/cmu-typewriter-text-500-roman.ttf?url";
import f18 from "computer-modern/fonts/cmu-typewriter-text-500-italic.ttf?url";
import f19 from "computer-modern/fonts/cmu-typewriter-text-700-roman.ttf?url";
import f20 from "computer-modern/fonts/cmu-typewriter-text-700-italic.ttf?url";
import f21 from "dejavu-fonts-ttf/ttf/DejaVuSans.ttf?url";
import f22 from "dejavu-fonts-ttf/ttf/DejaVuSans-Oblique.ttf?url";
import f23 from "dejavu-fonts-ttf/ttf/DejaVuSans-Bold.ttf?url";
import f24 from "dejavu-fonts-ttf/ttf/DejaVuSans-BoldOblique.ttf?url";
import type { FontLoader } from "./fonts";

const URLS: Record<string, string> = {
  "cmu-serif-500-roman.ttf": f1,
  "cmu-serif-500-italic.ttf": f2,
  "cmu-serif-700-roman.ttf": f3,
  "cmu-serif-700-italic.ttf": f4,
  "SourceSerif4_400Regular.ttf": f5,
  "SourceSerif4_400Regular_Italic.ttf": f6,
  "SourceSerif4_700Bold.ttf": f7,
  "SourceSerif4_700Bold_Italic.ttf": f8,
  "Inter_400Regular.ttf": f9,
  "Inter_400Regular_Italic.ttf": f10,
  "Inter_700Bold.ttf": f11,
  "Inter_700Bold_Italic.ttf": f12,
  "JetBrainsMono_400Regular.ttf": f13,
  "JetBrainsMono_400Regular_Italic.ttf": f14,
  "JetBrainsMono_700Bold.ttf": f15,
  "JetBrainsMono_700Bold_Italic.ttf": f16,
  "cmu-typewriter-text-500-roman.ttf": f17,
  "cmu-typewriter-text-500-italic.ttf": f18,
  "cmu-typewriter-text-700-roman.ttf": f19,
  "cmu-typewriter-text-700-italic.ttf": f20,
  "DejaVuSans.ttf": f21,
  "DejaVuSans-Oblique.ttf": f22,
  "DejaVuSans-Bold.ttf": f23,
  "DejaVuSans-BoldOblique.ttf": f24,
};

const cache = new Map<string, Promise<Uint8Array>>();

export const appFontLoader: FontLoader = (file) => {
  let hit = cache.get(file);
  if (!hit) {
    const url = URLS[file];
    if (!url) return Promise.reject(new Error(`Unknown font ${file}`));
    hit = fetch(url).then(async (r) => {
      if (!r.ok) throw new Error(`Couldn't load the font ${file} (${r.status})`);
      return new Uint8Array(await r.arrayBuffer());
    });
    hit.catch(() => cache.delete(file));
    cache.set(file, hit);
  }
  return hit;
};
