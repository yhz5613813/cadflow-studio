import { tr } from './i18n.js';

// Release gate. Enable only after implementing and verifying a customer-licensed
// Dassault installation/translator adapter. A legacy wrapper's probe is insufficient.
export const CATIA_NATIVE_CONVERSION_ENABLED = false;
export const CATIA_STEP_HINT = '原生 CATIA 转换已停用。CATIA 可直接打开 STEP（AP214）文件。';
export const catiaStepHint = () => tr(CATIA_STEP_HINT, 'Native CATIA conversion is disabled. CATIA can open STEP (AP214) files directly.');
