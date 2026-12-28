import { importsGmsh } from '../shared/build-engine';
import type { Artifact, Assembly, AssemblyView, Part, Plugin, Project, Revision, RevisionComparison, RevisionFileDiff } from '../shared/types';
import type { ReviewDocument, ReviewNote } from '../shared/types';
import type { BuildRun, NativeAssemblySummary, NativeParameterLinks, RuntimeProbe } from '../shared/types';
import type { NativeDriverInput } from '../shared/native-history';
import type { ParameterState } from '../shared/parameters';
import type { Measurement, MeasurementDocument } from '../shared/measurements';
import { tr } from '../shared/i18n';
function publicationChoice(message: string, choices: string[]): Promise<string> {
  return new Promise(resolve => {
    const dialog = document.createElement('dialog');
    dialog.className = 'studio-publication-choice';
    const label = document.createElement('p');
    label.textContent = message;
    dialog.append(label);
    for (const choice of ['', ...choices]) {
      const button = document.createElement('button');
      button.textContent = choice || tr('取消', 'Cancel');
      button.onclick = () => dialog.close(choice);
      dialog.append(button);
    }
    dialog.onclose = () => { dialog.remove(); resolve(dialog.returnValue); };
    document.body.append(dialog);
    dialog.showModal();
  });
}
export async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    if (response.status === 409 && typeof init?.body === 'string' && (body.confirmFiles || body.models)) {
      const choice = await publicationChoice(body.error, body.models ?? [tr('保存磁盘版本并继续', 'Save disk version and continue')]);
      if (!choice) throw new Error(tr('已取消，原文件未替换', 'Cancelled. The original file was not replaced'));
      const selection = body.models ? { primaryModel: choice } : { confirmFiles: body.confirmFiles };
      return request<T>(url, { ...init, body: JSON.stringify({ ...JSON.parse(init.body), ...selection }) });
    }
    throw new Error(body.error || tr(`请求失败 (${response.status})`, `Request failed (${response.status})`));
  }
  return response.json();
}
/** CATIA converter state from GET api/cad-convert/status: not installed -> installed:false; probe failure -> installed:true with code/message; otherwise version and license flags. */
export type CadConverterStatus = { installed: boolean; code?: string; message?: string; version?: string; read?: boolean; write?: boolean; formats?: string[] };
export type CadConversion = { state: 'unavailable' | 'no-read-license' | 'failed' | 'done'; message: string; step?: string; glb?: string };
export type UploadResult = { path: string; name: string; duplicate?: true; conversion?: CadConversion };
export type ExportFormat = 'glb' | 'stl' | 'obj' | 'step';
const json = (method: string, body: unknown): RequestInit => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
export type NativeField = {name:string;label:string;initial:number;choices?:Array<{value:number;label:string}>};
export type NativeParameters = Record<string,number | Array<Record<string,number>>>;
export type { NativeParameterLinks } from '../shared/types';
export type NativeHistoryFeature = {
  sourceId:string; treeName?:string; treeNames?:string[]; label?:string; step?:number;
  kind?:string; inputs?:number[];
  driverInputs?:NativeDriverInput[];
};
type BoreOperation = {id:string; op:string; label?:string};
type BoreDriver = {parameter:string;value:number;scale:number;offset:number;featureId:string;toolOrdinal?:number};
type BorePositionTerm = {name:string;unit:'mm';value:number;scale:number};
export type BorePositionBinding = (BorePositionTerm & {offset_mm?:number;terms?:never})
  | {terms:BorePositionTerm[];offset_mm:number;name?:never;unit?:never;scale?:never;value?:never};
export type NativeBorePreview = {
  treeName:string; fixedDepthMm:number; localSegment?:boolean; wallCount?:number;
  boreKind?:'blind'|'through'|'local-through'; floorDepthMm?:number; entryOffsetMm?:number;
  diameterDriver?:BoreDriver;
  seatRole?:'through'|'recess'; seatMate?:number;
  positionSketch?:string;
  positionDriver?:{featureId:string;toolOrdinal?:number;standalone?:true;x?:BorePositionBinding;y?:BorePositionBinding};
  /** Total travel at export, including the fixed entry offset. */
  depthDriver?:BoreDriver & {depth:number};
  boreSource?:{cut:BoreOperation;cutter:BoreOperation;toolOrdinal?:number;toolTransforms:BoreOperation[];resultTransforms:BoreOperation[]};
};
export type NativeReferenceFrame = {
  groupName:string; prefix:string; referenceOnly:true;
  workplaneId?:string; workplaneLabel?:string; partialWorkplane?:true;
  dimensions?:{width:string;depth:string;height:string};
  originRoots?:Partial<Record<'X'|'Y'|'Z',{name:string;root:string}[]>>;
};
export type NativeOffer = {
  provider:string; id:string; label:string; detail:string; source:boolean; token?:string; format?:string;
  hint?:string; caution?:string;
  fields?:NativeField[];
  groups?:Array<{name:string;label:string;fields:NativeField[];maxRows:number}>;
};
export const api = {
  nativeStatus: (id:string,path:string) => request<{freecad:boolean;experimentalCatpart?:string;catpartConfigured?:boolean;catpartBundled?:true;
    catpartKind?:'solid'|'surface';sheetCount?:number;catpartLinksWithheld?:true;unsupportedProfile?:true;catpartRefusal?:{code:string;message:string;alternatives:string[]};
    referenceSkeleton?:boolean}>(`api/projects/${id}/native-export?path=${encodeURIComponent(path)}`),
  nativeActions: (id:string,path?:string) => request<{
    offers:NativeOffer[];warnings:string[];actionFailures?:{provider:string;warningIndex:number}[];
  }>(`api/projects/${id}/native-export/actions`+(path?'?path='+encodeURIComponent(path):'')),
  nativeExport: (id:string,path:string,format:'FCStd'|'experimental-catpart',token?:string,referenceSkeleton?:boolean) =>
    request<{path:string;name:string;catpartKind?:'solid'|'surface';linkage?:'complete'|'partial'|'none';unavailable?:Record<string,string>;referenceSkeleton?:boolean;sourceSha256?:string;revision?:string;
      historyWarning?:string;
      editScope?:'geometry-only'|'reference-corners-only'|'reference-poles-only';liveGeometry?:false;
      referenceLinks?:{name:string;root:string;label?:string;coordinates:{u:number;v:number;axis:'X'|'Y'|'Z';scale:number}[]}[];
      referenceGrid?:{path:string[];kind:'Bezier'|'BSpline';points:string[][]};
      referenceUnlinked?:string[];referenceIssue?:'unverified'|'unsupported';
      parameterLinks?:NativeParameterLinks;historyFeatures?:NativeHistoryFeature[];
      sourceParameters?:Record<string,string>;conditionalReachParameters?:string[];limitsEnforcedInCatia?:false;
      semanticLimits?:Array<{kind:string;conditional_reach_parameters?:string[];max_stock_height_mm?:number;
        parameter_intervals?:Record<string,{unit:string;lower:number|null;upper:number|null;lower_inclusive:boolean;upper_inclusive:boolean}|null>;
        parameter?:string;comparison?:'>'|'<';threshold_mm?:number}>;
    }>(`api/projects/${id}/native-export`,json('POST',{path,format,token,referenceSkeleton})),
  exportNativeAction: (id:string,provider:string,action:string,path?:string,parameters?:NativeParameters,token?:string) =>
    request<{path:string;name:string;method?:string;assemblySummary?:NativeAssemblySummary;parameterLinks?:NativeParameterLinks;reconstructedBores?:NativeBorePreview[];
      historyWarning?:string;
      boundaryVerification?:import('../shared/types').NativeBoundaryVerification;
      samplingTolerance?:import('../shared/types').NativeSamplingTolerance;
      surfaceUses?:import('../server/native-plugins').NativeSurfaceUse[];seamConflictCount?:number;
      tangentPoleCount?:number;
      referenceFrames?:NativeReferenceFrame[];unrepresentedWorkplanes?:{workplaneLabel:string}[];
      historyFeatures?:NativeHistoryFeature[]}>(`api/projects/${id}/native-export`,json('POST',{provider,action,path,parameters,token})),
  saveNativeCopy: (id:string,provider:string,path:string) => request<{path:string|null}>(`api/projects/${id}/native-export/save-copy`,json('POST',{provider,path})),
  plugins: () => request<Plugin[]>('api/plugins'),
  install: (source: string) => request<Plugin>('api/plugins', json('POST', { source })),
  enable: (id: string, enabled: boolean) => request<Plugin>(`api/plugins/${id}`, json('PATCH', { enabled })),
  remove: (id: string) => request(`api/plugins/${id}`, { method: 'DELETE' }),
  measurements: (id: string) => request<MeasurementDocument>(`api/projects/${id}/measurements`),
  saveMeasurement: (id: string, etag: string, measurement: Pick<Measurement, 'anchor' | 'metrics'>) => request<MeasurementDocument>(`api/projects/${id}/measurements`, json('POST', { etag, measurement })),
  deleteMeasurement: (id: string, etag: string, measurement: string) => request<MeasurementDocument>(`api/projects/${id}/measurements/${encodeURIComponent(measurement)}`, json('DELETE', { etag })),
  runtime: () => request<{ executable: string }>('api/runtime'),
  probeRuntime: (executable: string) => request<RuntimeProbe>('api/runtime/probe', json('POST', { executable })),
  saveRuntime: (executable: string) => request<RuntimeProbe>('api/runtime', json('PUT', { executable })),
  builds: (id: string) => request<BuildRun[]>(`api/projects/${id}/builds`),
  startBuild: (id: string, source: string, expectedSource: string, expectedParameters?: string | null, scope?: { partId?: string; baseRevision: string | null }, candidate?: string) => {
    return request<BuildRun>(`api/projects/${id}/builds`, json('POST', { ...scope, source, expectedSource, expectedParameters, candidate, engine: importsGmsh(expectedSource) ? 'gmsh' : 'cadflow' }));
  },
  parameters: (id: string, source: string) => request<ParameterState>(`api/projects/${id}/parameters?source=${encodeURIComponent(source)}`),
  saveParameters: (id: string, source: string, hash: string, values: Record<string, number>) => request<ParameterState>(`api/projects/${id}/parameters`, json('PUT', { source, hash, values })),
  cancelBuild: (id: string, run: string) => request<BuildRun>(`api/projects/${id}/builds/${run}/cancel`, json('POST', {})),
  publishBuild: (id: string, run: string) => request<{ path: string }>(`api/projects/${id}/builds/${run}/publish`, json('POST', {})),
  buildFileUrl: (id: string, run: string, file: string) => `api/projects/${id}/builds/${run}/file?path=${encodeURIComponent(file)}`,
  projects: () => request<Project[]>('api/projects'),
  createProject: (name: string) => request<Project>('api/projects', json('POST', { name })),
  parts: (id: string) => request<Part[]>(`api/projects/${id}/parts`),
  createPart: (id: string, name: string) => request<Part>(`api/projects/${id}/parts`, json('POST', { name })),
  renamePart: (id: string, slug: string, name: string) => request<Part>(`api/projects/${id}/parts/${encodeURIComponent(slug)}`, json('PATCH', { name })),
  deletePart: (id: string, slug: string) => request<{ deleted: true; id: string; trash: string }>(`api/projects/${id}/parts/${encodeURIComponent(slug)}`, json('DELETE', {})),
  renameProject: (id: string, name: string) => request<Project>(`api/projects/${id}`, json('PATCH', { name })),
  files: (id: string) => request<Artifact[]>(`api/projects/${id}/files`),
  reviews: (id: string) => request<ReviewDocument>(`api/projects/${id}/annotations`),
  addReview: (id: string, etag: string, note: Omit<ReviewNote, 'id' | 'createdAt' | 'updatedAt'>) => request<ReviewDocument>(`api/projects/${id}/annotations`, json('POST', { etag, note })),
  updateReview: (id: string, noteId: string, etag: string, note: Pick<ReviewNote, 'text' | 'intent' | 'status' | 'priority'>) => request<ReviewDocument>(`api/projects/${id}/annotations/${encodeURIComponent(noteId)}`, json('PATCH', { etag, note })),
  removeReview: (id: string, noteId: string, etag: string) => request<ReviewDocument>(`api/projects/${id}/annotations/${encodeURIComponent(noteId)}`, json('DELETE', { etag })),
  fileUrl: (id: string, file: string) => `api/projects/${id}/file?path=${encodeURIComponent(file)}`,
  /** The current part's assembly.json, read through the server so each component carries its cross-part file URL. */
  assemblyUrl: (id: string) => `api/projects/${id}/assembly`,
  assembly: (id: string) => request<AssemblyView>(api.assemblyUrl(id)),
  saveAssembly: (id: string, etag: string, assembly: Assembly) => request<AssemblyView>(api.assemblyUrl(id), json('PUT', { etag, assembly })),
  source: async (id: string, file: string) => { const r = await fetch(`${api.fileUrl(id, file)}&text=1`); if (!r.ok) throw new Error((await r.json()).error); return r.text(); },
  saveSource: (id: string, file: string, text: string, baseText?: string | null, scope?: { partId?: string; baseRevision: string | null }) => request(`api/projects/${id}/file`, json('PUT', { ...scope, path: file, text, baseText })),
  history: (id: string) => request<Revision[]>(`api/projects/${id}/history`),
  checkpoint: (id: string, label: string) => request<Revision>(`api/projects/${id}/history`, json('POST', { label })),
  compareRevision: (id: string, revision: string) => request<RevisionComparison>(`api/projects/${id}/history/${revision}/compare`),
  revisionDiff: (id: string, revision: string, file: string) => request<RevisionFileDiff>(`api/projects/${id}/history/${revision}/diff?path=${encodeURIComponent(file)}`),
  revisionFileUrl: (id: string, revision: string, file: string) => `api/projects/${id}/history/${revision}/file?path=${encodeURIComponent(file)}`,
  restoreRevision: (id: string, revision: string, fingerprint: string) => request(`api/projects/${id}/history/${revision}/restore`, json('POST', { fingerprint })),
  upload: (id: string, file: File) => { const form = new FormData(); form.set('file', file); return request<UploadResult>(`api/projects/${id}/upload`, { method: 'POST', body: form }); },
  cadConvertStatus: () => request<CadConverterStatus>('api/cad-convert/status'),
  importCatia: (id: string, file: string) => request<CadConversion>(`api/projects/${id}/cad-convert/import`, json('POST', { path: file })),
  /** Saves bytes as exports/<format>/<timestamp>/<name>.<format> in the current part. */
  saveExport: (id: string, format: ExportFormat, name: string, data: Blob) => request<{ path: string; name: string; size: number }>(`api/projects/${id}/exports?format=${format}&name=${encodeURIComponent(name)}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: data }),
};
