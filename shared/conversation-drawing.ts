/**
 * What a conversation card asks to have drawn: the revision a publish request made, a geometry check or a structural run.
 * `since` is the first publish request of the same turn; the comparison starts from the version before it.
 */
export type DrawingSource = { kind: 'revision' | 'check' | 'structural'; request: string; since?: string; requirements?: { partId: string; rows: string[] }[] };
/** A label on image `image`, placed at `x`/`y` as fractions from its top left. */
export type DrawingNote = {
  image: number; x: number; y: number; tone: 'change' | 'pass' | 'fail' | 'plain';
  label: string; from?: number; to?: number; unit?: string;
  /** Local check: its kind code, limits and cited source. */
  check?: { kind: string; target?: number; tolerance?: number; evidence?: string };
};
/** A result refers to its frozen input even when the current file has the same name. */
export type ResultSnapshot = {
  run: string; sourceHash: string; sourceRevision?: string; stale?: boolean; staleInputs?: Array<'source' | 'baseline'>;
};
/** The drawn card with the publication number or the analysis snapshot. */
export type Drawing = {
  orientationReview?: string;
  projections?: Uint8Array[];
  references?: { title: string; evidence?: { image: number; x: number; y: number; width?: number; height?: number } }[];
  checks?: { title: string; actual: string; status: 'pass' | 'fail' | 'unknown'; evidence?: { image: number; x: number; y: number } }[];
  part: { slug: string; name: string; partId?: string }; file: string; size: [number, number, number] | null;
  images: string[]; notes: DrawingNote[];
  /** Parameter edits no face gives evidence for, and checks whose face is hidden; listed without a place. */
  loose: Omit<DrawingNote, 'image' | 'x' | 'y'>[];
  version?: number; revision?: string; previous?: string; changedFaces?: number; snapshot?: ResultSnapshot;
};
