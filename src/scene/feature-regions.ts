import type { BuildRun } from '../../shared/types';
import { faceInBox, type Face } from './changes';
import { sourceParameters } from '../../shared/source-parameters';
import { tr } from '../../shared/i18n';

export type Feature = { name: string; kind: string; line: number; source: string; inputs: string[]; parameters: string[]; constraints: string[] };

/** A numbered build sequence, then any geometry without a unique source operation. */
export function featureTree(operations: Feature[], regions: Map<string, (Pick<Face, 'mesh' | 'face'> & Partial<Pick<Face, 'surface' | 'low' | 'high'>>)[]>) {
  const counts = new Map<string, number>();
  for (const { name } of operations) counts.set(name, (counts.get(name) ?? 0) + 1);
  const refs = (name: string) => (regions.get(name) ?? []).map(({ mesh, face, surface, low, high }) => {
    const round = (v: number) => Number(v.toFixed(3)) + 0;
    if (surface?.kind !== 'cylinder') return { mesh, face, label: tr('面 ', 'Face ') + face, boundsMm: low && high && [...low, ...high].map(round) };
    const diameterMm = round(surface.radius * 2), centerMm = surface.center.map(round);
    const label = (surface.partial ? tr('圆弧面 R', 'Arc face R') + round(surface.radius) : (surface.inward ? tr('孔壁', 'Hole wall') : tr('外圆面', 'Outer cylinder')) + ' Ø' + diameterMm) + tr(' · 面 ', ' · Face ') + face;
    return { mesh, face, label, radiusMm: round(surface.radius), diameterMm: surface.partial ? undefined : diameterMm, centerMm, axis: surface.axis.map(round) };
  });
  const steps = operations.map((node, i) => ({
    id: node.source + ':' + node.line, order: i + 1, name: node.name, node,
    faces: counts.get(node.name) === 1 ? refs(node.name) : [],
  }));
  const groups = [...regions.keys()].filter(name => counts.get(name) !== 1).map(name => ({
    id: 'region:' + name, order: null, name, node: null, faces: refs(name),
  }));
  return [...steps, ...groups];
}

/** Resolve actual picked face keys, including selections crossing several operations or meshes. */
export function localFeatures(rows: ReturnType<typeof featureTree>, nodes: Feature[], picked: Set<string>, revision?: string) {
  const params = nodes.filter(n => n.kind === 'params').flatMap(n =>
    sourceParameters(['# ---- params', ...n.parameters].join('\n')).map(p => ({ ...p, source: n.source })));
  const groups = rows.flatMap(row => {
    const matches = row.faces.filter(f => picked.has(f.mesh + ':' + f.face));
    if (!matches.length) return [];
    const node = row.node;
    const parameters = node ? node.inputs.flatMap(input => {
      const found = params.filter(p => p.source === node.source && p.name === input);
      if (found.length !== 1) return [];
      const { name, label, value, unit, min, max, step } = found[0];
      const otherFeatures = nodes.filter(n => n !== node && n.kind === 'feature' && n.source === node.source && n.inputs.includes(name));
      return [{ name, label, value, unit, min, max, step, alsoUsedBy: otherFeatures.slice(0, 6).map(n => n.name), otherUses: otherFeatures.length }];
    }) : [];
    return [{
      region: row.name, source: node?.source, line: node?.line, inputs: node?.inputs.slice(0, 20),
      parameters: parameters.slice(0, 16), parameterCount: parameters.length,
      selected: matches.length, total: row.faces.length,
      faces: matches.slice(0, 12).map(({ mesh, face, radiusMm, diameterMm, centerMm, axis, boundsMm }) =>
        ({ mesh, face, radiusMm, diameterMm, centerMm, axis, boundsMm })),
    }];
  });
  return { revision, faceCount: picked.size, groupCount: groups.length, groups: groups.slice(0, 8) };
}

/** Display text for a region name: the fallback surface-kind groups of `featureRegions` keep Chinese keys and show in the UI language. */
export const regionLabel = (name: string) => name === '平面' ? tr('平面', 'Plane') : name === '圆柱面' ? tr('圆柱面', 'Cylinder') : name === '其他曲面' ? tr('其他曲面', 'Other surface') : name;

export function featureRegions(faces: Face[], regions: BuildRun['featureRegions']) {
  const groups = new Map<string, Face[]>();
  const owners = new Map<Face, string | null>();
  for (const [name, ...box] of regions ?? []) {
    const min = box.slice(0, 3), max = box.slice(3);
    const match = faceInBox(faces, { min, max, size: max.map((v, i) => v - min[i]) });
    if (match) owners.set(match, owners.has(match) ? null : name);
  }
  for (const face of faces) {
    const name = owners.get(face) ?? { plane: '平面', cylinder: '圆柱面', free: '其他曲面' }[face.surface.kind];
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name)!.push(face);
  }
  return groups;
}
