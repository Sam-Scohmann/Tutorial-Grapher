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

export type NodeKind = 'source' | 'clip' | 'text' | 'image';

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
  stripId?: string;
  html?: string;
  frameId?: string | null;
  loop?: boolean;
  exploded?: boolean;
  color?: string;
}

export interface GLink { id: string; from: string; to: string; color?: string }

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

export interface ClipRef { key: string; path: string }

export interface Project {
  version: 1;
  id: string;
  name: string;
  created: number;
  sources: Record<string, Source>;
  strips: Strip[];
  clips: Record<string, ClipRef>;
  graph: {
    nodes: GNode[];
    links: GLink[];
    frames: GFrame[];
    views: Record<string, View>;
    /** Strip ids whose clip node the user removed from the canvas. */
    dismissed: string[];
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
}
