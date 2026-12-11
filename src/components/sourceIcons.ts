import {
  AudioLines,
  File as FileIcon,
  FilePen,
  FileText,
  GraduationCap,
  Image as ImageIcon,
  Landmark,
  Layers,
  Link2,
  MonitorPlay,
  Music,
  Network,
  PenLine,
  StickyNote,
  Telescope,
  Type,
} from "lucide-react";
import type { ArtifactKind, SourceType } from "../lib/types";

/** The icon each kind of source shows, in the Sources panel and source pickers. */
export const SOURCE_TYPE_ICON: Record<SourceType, typeof FileText> = {
  context: Landmark,
  pdf: FileText,
  text: Type,
  link: Link2,
  image: ImageIcon,
  audio: Music,
  file: FileIcon,
};

/** The icon each kind of Studio output shows. */
export const ARTIFACT_KIND_ICON: Record<ArtifactKind, typeof FileText> = {
  flashcards: Layers,
  quiz: GraduationCap,
  mindmap: Network,
  notes: StickyNote,
  report: FileText,
  audio: AudioLines,
  research: Telescope,
  drawing: PenLine,
  interactive: MonitorPlay,
  document: FilePen,
};
