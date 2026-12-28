/** ISO 10303-21 string contents. X2 carries UTF-16BE code units, including surrogate pairs. */
function x2(run: string) {
  let hex = '';
  for (let i = 0; i < run.length; i++) hex += run.charCodeAt(i).toString(16).padStart(4, '0');
  return '\\X2\\' + hex.toUpperCase() + '\\X0\\';
}
export function stepName(name: string) {
  return name.replace(/'/g, "''").replace(/\\/g, '\\\\').replace(/[^\x20-\x7e]+/g, x2);
}

/** CadFlow publishes one solid with one product. Change its labels without rebuilding the B-rep. */
export function namedPartStep(step: string, name: string) {
  const label = "'" + stepName(name) + "'";
  const ascii = step.replace(/[^\x00-\x7f]+/g, x2);
  // Historical multi-product files already have their own component names.
  if (/=\s*NEXT_ASSEMBLY_USAGE_OCCURRENCE\s*\(/i.test(ascii)) return ascii;
  return ascii.replace(/(#[0-9]+\s*=\s*PRODUCT\s*\()\s*'(?:''|[^'])*'\s*,\s*'(?:''|[^'])*'/gi,
    (_, start) => start + label + ',' + label)
    .replace(/(#[0-9]+\s*=\s*(?:[A-Z_]*SHAPE_REPRESENTATION|MANIFOLD_SOLID_BREP|BREP_WITH_VOIDS)\s*\()\s*'(?:''|[^'])*'/gi,
      (_, start) => start + label);
}
