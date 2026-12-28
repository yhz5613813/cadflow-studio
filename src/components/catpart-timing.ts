/** Local export durations exclude the optional Save As dialog. */
const storageKey = 'castudio.catpart.timing.v1';
const methods = new Set([
  'history','stock-prism','plate','round','drilled','extrude','revolve','multibody','solid-copy','multi-copy',
  'bored-solid','ruled','arc-travel','conic-blend','surface-native','surface-driven','surface-regions',
  'surface-edit','control-net','rebuild-net','reference-frames','record-frames',
]);

/** Group comparable STEP inputs without persisting source identifiers or exact sizes. */
export function timingGroup(bytes:number, method:string, builtin?:{bundled?:boolean; skeleton?:boolean; multiple?:boolean}) {
  if (!Number.isSafeInteger(bytes) || bytes<=0) return;
  const size = Math.floor(Math.log2(bytes));
  if (builtin) {
    if (method!=='solid' && method!=='surface') return;
    const kind = method==='surface' && builtin.multiple ? 'sheets' : method;
    return `builtin:${builtin.bundled?'bundled':'custom'}:${kind}:${builtin.skeleton?'linked':'plain'}:${size}`;
  }
  if (methods.has(method)) return `local:${method}:${size}`;
}

type Sample = {group:string; ms:number; at:number};
const validDuration = (ms:number)=>Number.isFinite(ms) && ms>0 && ms<=3600000;
function history():Sample[] {
  const now = Date.now();
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw || raw.length>16384) return [];
    const rows = JSON.parse(raw);
    if (!Array.isArray(rows)) return [];
    return rows.slice(-96).filter(row=>row && typeof row.group==='string' &&
      (/^builtin:(bundled|custom):(solid|surface|sheets):(linked|plain):\d{1,2}$/.test(row.group) ||
        (/^local:[a-z-]+:\d{1,2}$/.test(row.group) && methods.has(row.group.split(':')[1]))) &&
      validDuration(row.ms) && Number.isFinite(row.at) && row.at<=now && now-row.at<30*86400000)
      .map(({group,ms,at}:Sample)=>({group,ms,at}));
  } catch {
    // Corrupt or inaccessible timing data cannot establish an estimate.
    return [];
  }
}

/** Keep only recent, successful writes on this device. */
export function recordDuration(group:string, ms:number) {
  if (!validDuration(ms)) return;
  const rows = history().slice(-95);
  rows.push({group,ms:Math.ceil(ms),at:Date.now()});
  try {
    localStorage.setItem(storageKey,JSON.stringify(rows));
  } catch {
    // A full storage quota must not turn a successful export into an error.
  }
}

/** Median of up to five recent writes, withheld if their range exceeds 1.5×. */
export function estimateDuration(group?:string) {
  if (!group) return;
  const times = history().filter(row=>row.group===group).slice(-5).map(row=>row.ms).sort((a,b)=>a-b);
  if (times.length<3 || times[times.length-1]>times[0]*1.5) return;
  const mid = Math.floor(times.length/2);
  return Math.round((times[mid]+times[times.length-1-mid])/2);
}
