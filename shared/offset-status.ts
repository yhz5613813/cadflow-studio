/** Same numeric allowance for publication checks and displayed measurements, in mm. */
export function offsetStatus(actual: number, target: number, tolerance: number) {
  if (![actual, target, tolerance].every(Number.isFinite) || tolerance < 0) return 'unknown';
  return Math.abs(actual - target) <= tolerance + 1e-9 ? 'pass' : 'fail';
}
