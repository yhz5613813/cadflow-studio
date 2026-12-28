import { sourceParameters } from './source-parameters.js';

type Node = { source: string; kind: string; line: number; name: string; parameters: string[]; inputs: string[] };
export const parameterLinksAdvisory =
  'Values are source declarations, not saved overrides or evaluated values. Features list direct lexical references and cell inputs only. ' +
  'Derived parameters and repeated instances may share a driver. Check source, saved overrides and published graph use before editing. ' +
  'Neither features nor affectedLines proves isolation or authorizes parameterEdit.';

export type ParameterLink = {
  source: string; name: string; label: string; value: number; unit?: string;
  features: { name: string; line: number }[];
};

// Earlier notebooks often placed the unit in the caption instead of the unit field.
function quantity(label: string, unit?: string) {
  const suffix = /(?:\s+(mm|cm|毫米|厘米|个)|\s*\((mm|cm|毫米|厘米|个)\)|\s*（(mm|cm|毫米|厘米|个)）)\s*$/i.exec(label);
  if (!suffix) return { label, unit };
  const captionUnit = (suffix[1] || suffix[2] || suffix[3]).toLowerCase();
  const canonical = (u: string) => u.toLowerCase().replace(/^毫米$/, 'mm').replace(/^厘米$/, 'cm');
  if (unit && canonical(unit) !== canonical(captionUnit)) return;
  return { label: label.slice(0, suffix.index).trim(), unit: unit || captionUnit };
}

/** Navigation index of a frozen publication. Inputs are references, not proof of geometric effect. */
export function parameterLinks(nodes: Node[]): ParameterLink[] {
  const bySource = new Map<string, Map<string, ParameterLink | null>>();
  for (const node of nodes) {
    if (node.kind !== 'params') continue;
    const source = node.source;
    const declarations = bySource.get(source) ?? new Map<string, ParameterLink | null>();
    bySource.set(source, declarations);
    for (const line of node.parameters) {
      const name = /^([A-Za-z_]\w*)\s*=/.exec(line)?.[1];
      if (!name) continue;
      const [p] = sourceParameters('# ---- params\n' + line);
      const caption = p && quantity(p.label, p.unit);
      // A second assignment (even a computed value) invalidates the literal.
      declarations.set(name, declarations.has(name) || !caption || !p || !Number.isFinite(p.value) ? null :
        { source, name, ...caption, value: p.value, features: [] });
    }
  }
  for (const node of nodes) {
    if (node.kind !== 'feature') continue;
    const params = bySource.get(node.source);
    for (const input of new Set(node.inputs)) {
      params?.get(input)?.features.push({ name: node.name, line: node.line });
    }
  }
  return [...bySource.values()].flatMap(map => [...map.values()].filter((p): p is ParameterLink => !!p));
}
