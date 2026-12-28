/** A part record carries `parentId` (its root project) and `slug`; its workspace is `<root workspace>/parts/<slug>`. */
export type Project = { partId?: string; derivedFrom?: string; id: string; name: string; createdAt: string; updatedAt: string; sessionFile?: string; parentId?: string; slug?: string };
/** Latest run of a simulation service: queued/running → 'running', failed/interrupted → 'failed'; no run or a cancelled latest run → absent. */
export type PartRunStatus = 'succeeded' | 'failed' | 'running';
/**
 * `default` is the root project itself (id = root id); other parts are addressed by their own record id.
 * GET /api/projects/:root/parts adds the optional status fields, read from files the services already write:
 * `updatedAt` (ISO) is the later of the record's `updatedAt` and its history index mtime; `published` is true when the part has a
 * parametric publication (parametric/published.json) or any CAD STEP file; `structural` / `thermal` are the state of the latest run.
 */
export type Part = { partId?: string; derivedFrom?: string; currentRevision?: string; primarySource?: string; formats?: string[]; id: string; slug: string; name: string; updatedAt?: string; published?: boolean; structural?: PartRunStatus; thermal?: PartRunStatus };
/**
 * `assembly.json` at a part's workspace root. Each component places one CAD file (STEP/GLB/STL) of part `part` (slug; `default` is the root)
 * at `position` (mm) and `rotation` (degrees, applied X then Y then Z). `visible: false` keeps the component in the file but out of the viewer.
 * Together partId and revision select an immutable publication. Components without either follow the workspace.
 */
export type AssemblyComponent = { id: string; part: string; partId?: string; revision?: string; path: string; name?: string; position: [number, number, number]; rotation: [number, number, number]; visible?: boolean };
export type Assembly = { version: 1; components: AssemblyComponent[] };
export type AssemblyGroup = Pick<AssemblyComponent,'id'|'position'|'rotation'> & { children: Array<AssemblyGroup|AssemblyComponent> };
export type NestedAssembly = { version: 2; components: AssemblyGroup['children'] };
/** GET /api/projects/:id/assembly: `etag` is the SHA-256 of the file text ('' when absent); each component carries the cross-part file `url`, and `missing` names why the referenced file cannot be read. */
export type AssemblyView = { version: 1; exists: boolean; etag: string; layout?: NestedAssembly; components: (AssemblyComponent & { url: string; missing?: string; groupPath?: string[] })[] };
export type RuntimeProbe = {
  executable: string; python: boolean; version?: string; platform?: string; cadflow: boolean; cadflowVersion?: string;
  /** Both Model and GraphSession produced valid v2 records with a named parameter binding. */
  designRecord: boolean; designRecordVersion?: 2;
  message: string; checkedAt: string;
};
export type CaptureField = 'parameters' | 'control_analysis' | 'surface_grid_analysis' | 'workplanes'
  | 'stock' | 'prism_stock' | 'patterns' | 'exact_slopes' | 'heading_ids';
export type CaptureFeedback = {
  stepPath: string;
  sha256: string;
  reason: 'publication-size-limit';
  retained: CaptureField[];
  omitted: CaptureField[];
  missingEvidenceFor: string[];
};
/** Advisory source labels and tracing gaps. They cannot establish native editability or shared dimensions. */
export type DesignFeedback = {
  stage: 'build' | 'published';
  status: 'missing' | 'too-large' | 'invalid' | 'failed' | 'unavailable' | 'captured' | 'partial';
  capture?: CaptureFeedback;
  parameterCount?: number;
  parameterGaps?: {
    parameterCount: number;
    examples: {parameter: string; featureId: string; kind: 'dependencyOnly' | 'untraced'; path?: string}[];
  };
  parametersWithoutDistinctLabel?: number;
  duplicateParameterLabels?: number;
  sameStockCutHeadings?: number;
};
/** Build-only evidence on an exported first-operand chain. It does not establish acceptance. */
export type GeometryObservations = {
  scope: 'primary-chain';
  summary?: string;
  compared: number;
  total: number;
  stopped?: 'operationLimit' | 'faceLimit' | 'timeLimit' | 'nonSolid' | 'measurementUnavailable';
  finalSolids?: number;
  examples: {
    step: number;
    operation: 'cut' | 'union' | 'intersect';
    label: string;
    kind: 'equalMetrics' | 'solidCountChanged' | 'sameOperand';
    solidsBefore: number;
    solidsAfter: number;
    facesBefore: number;
    facesAfter: number;
    volume?: number;
  }[];
} & (
  | {source?: never; equalMetricCount: number; solidCountChangeCount: number; sameOperandCount?: never}
  | {source: 'GraphSession'; sameOperandCount: number; equalMetricCount?: never; solidCountChangeCount?: never}
);
export type BuildRun = {
  geometryObservations?: GeometryObservations;
  /** Multiple STEP files have independent main bodies. Only listed files have observations. */
  geometryByStep?: {
    total: number;
    items: {stepPath: string; sha256: string; observations: GeometryObservations}[];
  };
  designFeedback?: DesignFeedback;
  featurePreview?: string[]; featureRegions?: [string, number, number, number, number, number, number][]; baseRevision?: string | null; candidateHash?: string; /** Declared parameters the candidate changes, for live progress. */ edits?: import('./source-parameters').ParameterEdit[]; id: string; source: string; sourceHash: string; parameters?: import('./parameters').BuildParameters; executable: string; engine?: 'cadflow' | 'gmsh'; createdAt: string; finishedAt?: string; state: 'preparing' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted'; log: string; truncated: boolean; exitCode?: number | null; error?: string; revision?: string; artifacts: { path: string; size: number; hash: string }[]; published?: string; publishedRevision?: string };
export type ArtifactCategory = 'cad' | 'source' | 'import' | 'simulation' | 'report' | 'system' | 'other';
/** `detail` distinguishes same-named files: parent folder with run ids shortened to 8 characters, `导入 <id>` for imports, '' at the workspace root. */
export type Artifact = { path: string; name: string; size: number; modified: number; kind: 'model' | 'source' | 'image' | 'file'; category: ArtifactCategory; detail: string };
export type ReviewAnchor = { file: string; sourceHash: string; profile: string; meshKey: string; name: string; kind: 'component' | 'step-face' | 'triangle'; faceIndex?: number; triangleIndex?: number; nodeId?: string; definitionId?: string; bounds: number[]; units?: 'mm' };
export type ReviewNote = { id: string; anchor: ReviewAnchor; text: string; intent: 'inspect' | 'dimension' | 'hole' | 'fillet' | 'assembly'; status: 'open' | 'resolved'; priority: 'normal' | 'important'; createdAt: string; updatedAt: string };
export type ReviewDocument = { schemaVersion: 1; notes: ReviewNote[]; etag: string };
export type RevisionKind = 'manual' | 'before-save' | 'after-save' | 'before-agent' | 'after-agent' | 'before-import' | 'after-import' | 'before-restore' | 'after-restore';
export type Revision = { id: string; label: string; kind: RevisionKind; createdAt: string; files: number; bytes: number; fingerprint: string };
export type FileChange = { path: string; status: 'added' | 'modified' | 'deleted'; beforeSize: number; afterSize: number };
export type RevisionParameterValue = { value: number; unit?: string; label?: string };
export type RevisionDesignDiff = {
  source: string;
  /** Absent for a saved file compared with its working copy. Publications compare two frozen records. */
  published?: { before: string; after: string };
  parameters: { name: string; before?: RevisionParameterValue; after?: RevisionParameterValue }[];
  features: { id: string; label: string; previousLabel?: string; op: string; status: 'added' | 'removed' | 'modified' | 'affected' | 'renamed' }[];
};
export type RevisionComparison = { revision: Revision; fingerprint: string; changes: FileChange[]; models: { path: string; size: number }[]; design?: RevisionDesignDiff[] };
export type RevisionFileDiff = { path: string; before: string | null; after: string | null; binary: boolean; truncated: boolean };
/** Single CATPart only. Absence makes no claim about native boundary measurements. */
/** Sampling limits at export, in millimetres. Neither value is a measured deviation. */
export type NativeSamplingTolerance = {boundaryMm:number; interiorMm:number};

/**
 * @param value Sampling limits reported for one CATPart.
 * @param proof Native intersection evidence, valid only at the strict limits.
 * @returns Whether both limits are explicit, supported and consistent with the evidence.
 */
export function isNativeSamplingTolerance(value:unknown, proof?:NativeBoundaryVerification):value is NativeSamplingTolerance {
  if (!value || typeof value!=='object' || Array.isArray(value) || Object.keys(value).length!==2 ||
      !Object.hasOwn(value,'boundaryMm') || !Object.hasOwn(value,'interiorMm')) return false;
  const {boundaryMm,interiorMm}=value as Partial<NativeSamplingTolerance>;
  return [boundaryMm,interiorMm].every(n=>typeof n==='number' && Number.isFinite(n) && n>0 && n<=0.001 &&
    (proof===undefined || n===0.0001));
}
export type NativeBoundaryVerification = {
  route:'native-intersections';rawStep:'failed';toleranceMm:0.0001;curveCount:number;
  sampleCount:number;nativeToSourceMm:number;sourceToNativeMm:number;
};
export function isNativeBoundaryVerification(value:unknown):value is NativeBoundaryVerification {
  if (!value || typeof value!=='object' || Array.isArray(value)) return false;
  const proof=value as Partial<NativeBoundaryVerification>;
  const keys=['route','rawStep','toleranceMm','curveCount','sampleCount','nativeToSourceMm','sourceToNativeMm'];
  return Object.keys(proof).length===keys.length && keys.every(key=>Object.hasOwn(proof,key))
    && proof.route==='native-intersections' && proof.rawStep==='failed' && proof.toleranceMm===0.0001
    && [proof.curveCount,proof.sampleCount].every(n=>typeof n==='number' && Number.isSafeInteger(n) && n>0)
    && [proof.nativeToSourceMm,proof.sourceToNativeMm].every(n=>typeof n==='number' && Number.isFinite(n) && n>=0 && n<=0.0001);
}
export type NativeAssemblySummary = {
  /** Reported together for hidden source occurrences, counting shared instances separately. */
  visibility?:'visible-only'|'keep-hidden';
  hiddenCount?:number;
  localSegments:number; localSegmentOccurrences:number;
  manualBoreOccurrences:number; reportedUnboundParameters:number;
  localBoreGroups?:{file:string;paths:string[];holes:string[]}[];
  parameterGroups?:{file:string;paths:string[];method?:string;parameters:NativeParameterLinks['linked'];
    surfaceEdit?:'plugin-rebuild';unboundParameters?:string[];blindHoles?:string[]}[];
  parameterGroupsOmitted?:true;
};
export type NativeParameterLinks = {linked:{name:string;root:string;label?:string}[];unbound:string[]};
export type Plugin = { id: string; name: string; description: string; source: string; revision: string; installedAt: string; enabled: boolean; skills: { name: string; description: string; path: string }[] };
export type StudioEvent = { id: number; type: string; data: Record<string, unknown> };
