/** Bundle with esbuild --bundle --jsx=automatic and load the JS and CSS on a blank page. */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { setLangResolver } from '../shared/i18n.js';
import { api } from '../src/api';
import { ParameterControls } from '../src/components/ParameterControls';
import '../src/studio.css';
import '../src/inspector.css';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
api.source = async () => `# ---- params ----
hole_diameter = 8
drain = 8  # 孔径
inlet = 7  # Port
return_dia = 9  # Port
width = 20`;
api.parameters = async () => ({ path: '', hash: null, document: null });
const host = document.createElement('main');
host.className = 'studio embedded-workspace';
host.style.width = '320px';
document.body.append(host);
const root = createRoot(host);
for (const locale of ['en', 'zh'] as const) {
  setLangResolver(() => locale);
  await act(async () => root.render(<ParameterControls projectId="test" source="part.py" version="v1"
    locked={false} edits={[]} rebuild={async () => false} onEdit={() => {}} onCount={() => {}} />));
  const expected = locale === 'zh' ? ['孔径 · hole_diameter', '孔径 · drain'] : ['Hole diameter', '孔径'];
  expected.push('Port · inlet', 'Port · return_dia', locale === 'zh' ? '宽度' : 'Width');
  const rows = host.querySelectorAll('.pc-row');
  if (rows.length !== expected.length) throw new Error('Missing parameter controls');
  rows.forEach((row, i) => {
    const slider = expected[i] + (locale === 'zh' ? ' 滑块' : ' slider');
    if (row.querySelector('label > span')?.textContent !== expected[i]
      || row.querySelector('input[type=number]')?.getAttribute('aria-label') !== expected[i]
      || row.querySelector('input[type=range]')?.getAttribute('aria-label') !== slider)
      throw new Error(`Unexpected ${locale} caption for ${expected[i]}`);
  });
}
document.title = 'Parameter captions passed';
