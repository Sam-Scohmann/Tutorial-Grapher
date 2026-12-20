/** Normalised (0..1) rectangle inside the source frame. */
export interface Crop { x: number; y: number; w: number; h: number }

export interface Source {
  id: string;
  path: string;
  name: string;
  duration: number;
  width: number;
  height: number;
  chapter: string;
  /** Sidecar subtitle files (.srt/.vtt); undefined = not looked for yet. */
  subs?: string[];
  /** Playable copies for files WebView2 can't decode: video-only (canvas) and with AAC audio (editor). */
  proxy?: string;
  proxyAv?: string;
  /** Copies that had to be re-encoded because the stream itself wouldn't decode. */
  proxyFixed?: { v?: boolean; av?: boolean };
  /** "copy" = full length; "preview" = the first 90 s only (damaged stream, canvas). */
  proxyKind?: 'copy' | 'preview';
}

/** A rich-text note covering a sub-range of its parent strip (times are absolute, in source seconds). */
export interface InfoStrip { id: string; start: number; end: number; html: string }

/** A coloured frame range on a source video; becomes one clip node. */
export interface Strip {
  id: string;
  sourceId: string;
  start: number;
  end: number;
  color: string;
  label: string;
  crop: Crop | null;
  infos: InfoStrip[];
}

export type NodeKind = 'source' | 'clip' | 'text' | 'image' | 'doc';

export interface GNode {
  id: string;
  kind: NodeKind;
  /** Canvas scope: null = root canvas, otherwise the id of the source node whose group it lives in. */
  parent: string | null;
  x: number;
  y: number;
  w: number;
  /** Media height in world units (unused for text). */
  h: number;
  aspect?: number;
  sourceId?: string;
  /** Image file (image nodes). */
  path?: string;
  name?: string;
  /** Source time a still was captured at. */
  time?: number;
  /** Document node: id in project.docs. */
  docId?: string;
  /** Image snipped from a document: where it came from (to reopen the reader there). */
  docRef?: DocRef;
  stripId?: string;
  html?: string;
  frameId?: string | null;
  loop?: boolean;
  exploded?: boolean;
  /** A source node shown inside its own group so the video can be watched there (not a separate video). */
  ref?: boolean;
  color?: string;
}

export type DocFormat = 'pdf' | 'epub' | 'cbz';

/** A PDF / EPUB / CBZ registered in a shelf. */
export interface Doc {
  id: string;
  path: string;
  name: string;
  format: DocFormat;
  chapter?: string;
  cover?: string;
  coverFailed?: boolean;
  /** Cover generator version the cover (or failure) came from. */
  coverV?: number;
  aspect?: number;
  pages?: number;
  progress?: { page?: number; cfi?: string; pct?: number };
}

/** Enough to open a document in the reader (and say where a snippet came from). */
export interface DocRef {
  path: string;
  name: string;
  format: DocFormat;
  docId?: string;
  shelfId?: string;
  shelfName?: string;
  page?: number;
  cfi?: string;
}

export type AnnoTool = 'pen' | 'brush' | 'marker' | 'shape';

/** A vector annotation stroke, drawn on top of everything. */
export interface Anno {
  id: string;
  /** Canvas scope it was drawn in (ignored while anchored: it follows its node). */
  scope: string | null;
  /** 0..2 */
  layer: number;
  tool: AnnoTool;
  /** Flat [x, y, pressure, …]. World coords, or local to the anchor node when anchored. */
  pts: number[];
  color: string;
  /** Line width in world units. */
  size: number;
  opacity: number;
  /** Fill shapes */
  fill?: string;
  fillOpacity?: number;
  outline?: boolean;
  /** Brush: width follows pressure / speed. */
  pressure?: boolean;
  /** Node this stroke sticks to; points are relative to its top-left, scaled by its width / aw. */
  anchor?: string | null;
  aw?: number;
}

export interface AnnoLayer { name: string; visible: boolean; locked: boolean; opacity: number }

export interface GLink {
  id: string;
  from: string;
  to: string;
  color?: string;
  /** Made by Explode (source ⇄ its clips); Regroup removes them. */
  auto?: 'explode';
}

export interface GFrame {
  id: string;
  parent: string | null;
  x: number;
  y: number;
  w: number;
  h: number;
  color: string;
  title: string;
}

export interface View { x: number; y: number; z: number }

/** A shelf's canvas colours; absent = Graphite. */
export interface ShelfTheme { bg: string; grid: string; gridAlpha: number; accent: string }

export interface ClipRef { key: string; path: string }

export interface Project {
  version: 1;
  id: string;
  name: string;
  created: number;
  /** "docs" = a document shelf (books, PDFs, comics); default is a video shelf. */
  kind?: "video" | "docs";
  theme?: ShelfTheme;
  sources: Record<string, Source>;
  docs?: Record<string, Doc>;
  strips: Strip[];
  clips: Record<string, ClipRef>;
  graph: {
    nodes: GNode[];
    links: GLink[];
    frames: GFrame[];
    views: Record<string, View>;
    /** Strip ids whose clip node the user removed from the canvas. */
    dismissed: string[];
    annos?: Anno[];
    annoLayers?: AnnoLayer[];
  };
}

export interface ProjectSummary {
  id: string;
  name: string;
  created: number;
  modified: number;
  sources: number;
  strips: number;
  nodes: number;
  previews: string[];
  kind?: "video" | "docs";
  docs?: number;
  /** Video shelves: the shelf's videos changed since `previews` (cached stills) were made. */
  thumbsStale?: boolean;
  theme?: ShelfTheme;
}
