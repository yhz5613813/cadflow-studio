/** Descriptive changes in declared inputs and frozen CadFlow graphs. Never execute historical sources. */
import { parseDesignRecord, type DesignFeature, type DesignRecord } from '../shared/design-record.js';
import { validateParameters } from '../shared/parameters.js';
import { sourceParameters } from '../shared/source-parameters.js';
import type { RevisionDesignDiff, RevisionParameterValue } from '../shared/types.js';
import { isDeepStrictEqual } from 'node:util';
import { InvalidDesignArchive, openDesignManifest, StaleDesignArchive, type OpenedDesign } from './design-storage.js';

type Parameter = RevisionParameterValue & { name: string };
type Parameters = RevisionDesignDiff['parameters'];
type Feature = RevisionDesignDiff['features'][number];

/** Exclude build copies and generated exports from workspace parameter edits. */
export function parameterFile(file: string, size: number) {
  if (/^(builds|parametric\/exports)\//.test(file)) return false;
  return /\.py$/i.test(file) ? size <= 2 * 1024 * 1024 : file.endsWith('.parameters.json') && size <= 256000;
}

/** Undefined means unusable metadata, distinct from a file with no declared parameters. */
export function declarations(file: string, bytes: Buffer): Parameter[] | undefined {
  const text = bytes.toString('utf8');
  if (file.endsWith('.parameters.json')) {
    try { return validateParameters(JSON.parse(text)).parameters; }
    catch { return; } // A malformed sidecar still has a normal text diff.
  }
  const params = sourceParameters(text);
  if (new Set(params.map(p => p.name)).size !== params.length || params.some(p => !Number.isFinite(p.value))) return;
  return params;
}

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** Match the record to the publication's frozen source, optional sidecar and STEP output. */
export async function publishedDesign(bytes: Buffer, archive: string, read: (file:string)=>Promise<Buffer>,
  source: string, sourceHash: string, modelHash: string, sidecar?: string, previous?: OpenedDesign) {
  let data: unknown, opened: OpenedDesign;
  try { ({data,opened} = await openDesignManifest(bytes, archive, read, archive.startsWith('parametric/exports/'), modelHash, previous)); }
  catch (error) {
    if (error instanceof SyntaxError || error instanceof InvalidDesignArchive || error instanceof StaleDesignArchive) return;
    throw error;
  }
  if (!object(data)) return;
  let template: string | undefined;
  if (archive.startsWith('parametric/exports/')) {
    if (typeof data.template !== 'string' || data.source !== archive + '/' + data.template + '.step') return;
    template = data.template;
    data = data.manifest;
    if (!object(data) || data.notebook_sha256 !== sourceHash) return;
  } else {
    if (typeof data.id !== 'string' || archive !== 'builds/' + data.id || data.source !== source || data.sourceHash !== sourceHash) return;
    const params = data.parameters;
    if ((sidecar || params) && (!object(params) || !sidecar || params.hash !== sidecar
      || params.path !== source.replace(/\.py$/i, '.parameters.json'))) return;
  }
  if (data.source_sha256 !== modelHash) return;
  const record = parseDesignRecord(data.design_record);
  if (record) return {record, manifest: data, template, opened};
}

function valueOf(p: Parameter): RevisionParameterValue {
  return { value: p.value, ...(p.unit && {unit: p.unit}), ...(p.label && {label: p.label}) };
}

function parameterChanges(before: Parameter[], after: Parameter[]) {
  const left = new Map(before.map(p => [p.name, p])), right = new Map(after.map(p => [p.name, p]));
  const changes: Parameters = [];
  for (const name of new Set([...left.keys(), ...right.keys()])) {
    const a = left.get(name), b = right.get(name);
    if (a && b && a.value === b.value && a.unit === b.unit && a.label === b.label) continue;
    changes.push({name, ...(a && {before: valueOf(a)}), ...(b && {after: valueOf(b)})});
  }
  return changes;
}

function changesInput({before, after}: Parameters[number]) {
  return before?.value !== after?.value || before?.unit !== after?.unit;
}

// A section/auto id contains an occurrence index. Compare those operands by content
// inside their nearest named consumer, without treating their positions as identities.
function namedDefinitions(record: DesignRecord, signatures: Map<string, number>) {
  const operands = new Map<string, string | number>(), named = new Map<string, number>();
  // Display labels are independent of both the operation and its input bindings.
  for (const {id, id_source, inputs, label: _label, ...definition} of record.nodes) {
    const signature = JSON.stringify([definition, inputs.map(input => operands.get(input))], (_, value) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
    if (!signatures.has(signature)) signatures.set(signature, signatures.size);
    const token = signatures.get(signature)!;
    if (id_source === 'name') named.set(id, token);
    operands.set(id, id_source === 'name' ? id : token);
  }
  return named;
}

function describe(node: DesignFeature, status: Feature['status']): Feature {
  return {id: node.id, label: node.label ?? node.id, op: node.op, status};
}

/** Records are topologically ordered. Inputs may cross any number of unnamed intermediate features. */
function affected(record: DesignRecord, names: Set<string>, changed: Map<string, Feature>, old?: Map<string, DesignFeature>) {
  const features: Feature[] = [], touched = new Set<string>();
  for (const node of record.nodes) {
    const direct = changed.get(node.id);
    const impacted = direct || node.inputs.some(id => touched.has(id)) || node.untraced_parameters?.some(name => names.has(name))
      || Object.values(node.parameter_refs).some(refs => refs.some(name => names.has(name)));
    const previous = node.id_source === 'name' && old?.get(node.id);
    const renamed = previous && previous.label !== node.label;
    if (!impacted && !renamed) continue;
    if (impacted) touched.add(node.id);
    const feature = direct ?? describe(node, impacted ? 'affected' : 'renamed');
    if (renamed) feature.previousLabel = previous.label ?? previous.id;
    features.push(feature);
  }
  return features;
}

/** Only a parameter already present in this exact baseline can imply draft impact. */
export function workspaceDiff(source: string, before: Parameter[], after: Parameter[], baseline?: DesignRecord,
  published?: RevisionDesignDiff): RevisionDesignDiff | undefined {
  const parameters = parameterChanges(before, after);
  if (!parameters.length) return;
  if (published) {
    const recorded = new Map(published.parameters.map(p => [p.name, p]));
    if (parameters.every(p => isDeepStrictEqual(p, recorded.get(p.name)))) return;
  }
  const names = new Set(parameters.filter(changesInput).filter(({name, before: old}) => old && baseline?.parameters.some(
    p => p.name === name && p.value === old.value && p.unit === old.unit)).map(p => p.name));
  return {source, parameters, features: baseline && names.size ? affected(baseline, names, new Map()) : []};
}

/** Cross-revision feature identity exists only for named results in the same engine and source. */
export function publicationDiff(source: string, published: NonNullable<RevisionDesignDiff['published']>,
  before: DesignRecord, after: DesignRecord): RevisionDesignDiff | undefined {
  if (before.engine !== after.engine) return;
  const parameters = parameterChanges(before.parameters, after.parameters);
  const signatures = new Map<string, number>();
  const left = namedDefinitions(before, signatures), right = namedDefinitions(after, signatures);
  const old = new Map(before.nodes.filter(n => left.has(n.id)).map(n => [n.id, n]));
  const changed = new Map<string, Feature>();
  for (const node of after.nodes) {
    if (!right.has(node.id) || left.get(node.id) === right.get(node.id)) continue;
    changed.set(node.id, describe(node, old.has(node.id) ? 'modified' : 'added'));
  }
  const features = affected(after, new Set(parameters.filter(changesInput).map(p => p.name)), changed, old);
  for (const node of old.values()) if (!right.has(node.id)) features.push(describe(node, 'removed'));
  if (parameters.length || features.length) return {source, published, parameters, features};
}
