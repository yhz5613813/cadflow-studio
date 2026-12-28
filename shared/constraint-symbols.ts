/**
 * The short form of a constraint row for display: comparison words, multiples, diameters, radii, angles and
 * coaxial, parallel, perpendicular and mating relations become symbols, and the reference tag and drawing location
 * are dropped. The row text itself, which review and edits match exactly, is never rewritten.
 */
export function constraintSymbols(title: string): string {
  const text = title.replace(/【参考】|【附图[^】]*】/g, '')
    .replace(/(不小于|不低于|大于等于|大于或等于|至少为?|最少为?)/g, ' ≥ ')
    .replace(/(不大于|不超过|小于等于|小于或等于|至多为?|最多为?)/g, ' ≤ ')
    .replace(/(大于|超过|高于)/g, ' > ')
    .replace(/(小于|低于)/g, ' < ')
    .replace(/(\d(?:\.\d+)?)\s*倍/g, '$1 × ')
    .replace(/直径\s*(\d)/g, '⌀$1')
    .replace(/半径\s*(\d)/g, 'R$1')
    .replace(/(\d(?:\.\d+)?)\s*(?:度|°)/g, '$1°')
    .replace(/^(.+?)与(.+?)同轴$/, '$1 ◎ $2')
    .replace(/^(.+?)与(.+?)平行$/, '$1 ∥ $2')
    .replace(/^(.+?)与(.+?)垂直$/, '$1 ⊥ $2')
    .replace(/^(.+?)与(.+?)(?:配合|连接|装配|贴合)$/, '$1 ↔ $2')
    .replace(/\s+/g, ' ').trim();
  return text || title;
}
