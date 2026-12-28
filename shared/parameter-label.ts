import { tr } from './i18n.js';

const labels: Record<string, [string, string]> = {
  length: ['长度', 'Length'], width: ['宽度', 'Width'], height: ['高度', 'Height'], thickness: ['厚度', 'Thickness'], diameter: ['直径', 'Diameter'], radius: ['半径', 'Radius'],
  inner_diameter: ['内径', 'Inner diameter'], outer_diameter: ['外径', 'Outer diameter'], flange_thickness: ['法兰厚度', 'Flange thickness'], flange_diameter: ['法兰直径', 'Flange diameter'],
  center_bore_diameter: ['中心孔径', 'Center bore diameter'], bore_diameter: ['内孔直径', 'Bore diameter'], bolt_hole_count: ['螺栓孔数', 'Bolt hole count'],
  bolt_hole_diameter: ['螺栓孔径', 'Bolt hole diameter'], bolt_circle_diameter: ['分度圆直径', 'Bolt circle diameter'], hole_diameter: ['孔径', 'Hole diameter'],
  hole_count: ['孔数', 'Hole count'], fillet_radius: ['圆角半径', 'Fillet radius'], wall_thickness: ['壁厚', 'Wall thickness'], thread_length: ['螺纹长度', 'Thread length'],
};

type Parameter = { name: string; label?: string };

/** Display captions in Chinese and English, independent of the active locale. */
export function parameterCaptions({ name, label }: Parameter): readonly [string, string] {
  if (label && label !== name) return [label, label];
  const key = name.toLowerCase();
  if (Object.hasOwn(labels, key)) return labels[key];
  const caption = name.replaceAll('_', ' ');
  return [caption, caption];
}

/** Preserve author labels and localize only the fallback caption. */
export function parameterLabel(parameter: Parameter) {
  return tr(...parameterCaptions(parameter));
}

/** Check other parameters' fallback captions in both locales without resolving a source name. */
export function hasParameterLabelCollision(parameters: readonly Parameter[], selectedName: string, label: string): boolean {
  return parameters.some(p => p.name !== selectedName && (p.label === undefined || p.label === p.name)
    && parameterCaptions(p).includes(label));
}
