/** Bundle with esbuild tests/export-menu.browser.tsx --bundle --outdir=<temp> and load the CSS and JS in a blank page. */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { ExportMenu } from '../src/components/ExportMenu';
import type { NativeDriverInput } from '../shared/native-history';
import { setLangResolver } from '../shared/i18n';
import '../src/styles.css';
import '../src/theme.css';
import '../src/studio.css';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const host = document.createElement('main'), log = document.createElement('pre');
host.className = 'studio';
log.style.cssText = 'position:fixed;right:0;bottom:0;max-width:100%;max-height:30vh;overflow:auto;pointer-events:none';
const preferences = new Map<string,string>();
Object.defineProperty(window, 'localStorage', {value: {
  getItem: (key:string) => preferences.get(key) ?? null,
  setItem: (key:string, value:string) => preferences.set(key,value),
}});
document.body.append(log, host);
const root = createRoot(host);
type Call = { url: string; body?: string; resolve: (response: Response) => void };
const calls: Call[] = [];
window.fetch = (url, init) => new Promise(resolve => calls.push({ url: String(url), body: init?.body as string, resolve }));
function next() {
  const call = calls.shift();
  if (!call) throw new Error('Expected a pending request');
  return call;
}
const reply = async (call: Call, body: unknown, status = 200) => {
  await act(async () => call.resolve(Response.json(body, { status })));
};
const select = async (name: string, modified = 1, visible = false) => {
  const asset = { path: name, name, modified, size: 1, kind: 'model' as const, category: 'cad' as const, detail: '' };
  const meshes = visible ? [{id:'mesh',name,triangles:1,visible:true}] : [];
  await act(async () => root.render(<ExportMenu asset={asset} files={[asset]} meshes={meshes} viewport={{current:null}} projectId="test"/>));
};
const toggle = async () => { await act(async () => host.querySelector<HTMLButtonElement>('.export-trigger')!.click()); };
const reopen = async () => { await toggle(); await toggle(); };
const has = (text: string) => host.textContent.includes(text);
const format = () => host.querySelector<HTMLSelectElement>('.export-format select')!;
const submit = () => host.querySelector<HTMLButtonElement>('.export-submit')!;
const more = () => host.querySelector<HTMLButtonElement>('.export-more');
const secondary = () => [...host.querySelectorAll('button')].find(b => /^(保存到项目|Save to project)$/.test(b.innerText.trim()));
const click = async (element: HTMLElement) => act(async () => {
  element.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));
  element.focus();
  element.click();
});
const download = () => click(submit());
async function save() {
  await click(more()!);
  await click(secondary()!);
}
async function change(menu: HTMLSelectElement, value: string) {
  if (menu.value === value) return;
  const option = [...menu.options].find(o => o.value === value);
  if (!option || option.disabled || menu.disabled) throw new Error('Unavailable choice: ' + value);
  await act(async () => {
    menu.value = value;
    menu.dispatchEvent(new Event('change', { bubbles: true }));
  });
}
const pick = (value: string) => change(format(), value);
const routes = () => host.querySelector<HTMLSelectElement>('.export-routes select')!;
const noLocal = () => !host.querySelector('option[value="local"],.export-local') && !/本机\s*CATIA|local CATIA/i.test(host.textContent);
const savedFormat = () => localStorage.getItem('castudio.export.format');
const savedRoute = () => localStorage.getItem('castudio.catpart.route');
const chooseRoute = (value: 'local' | 'builtin') => change(routes(), value);
const settings = () => host.querySelector<HTMLDetailsElement>('details.export-settings')!;
async function expand() {
  if (!settings().open) await click(settings().querySelector('summary')!);
}
const method = () => settings().querySelector<HTMLSelectElement>('.export-local > select')!;
const experimental = '实验性';
const failure = '无法检查本机导出服务，请重新打开菜单。';
const empty = { offers: [], warnings: [] };
const enabled = { freecad: false, experimentalCatpart: 'fresh' };
function check(ok: boolean, label: string) {
  log.textContent += (ok ? 'PASS ' : 'FAIL ') + label + '\n';
}

async function testFormats() {
  await select('linked.step');
  await toggle();
  const plugin = {provider:'fixture',id:'standalone',source:false,label:'Custom',detail:'Custom settings'};
  const create = {provider:'coserve-catia',id:'new-part',source:false,label:'CATIA · 新建零件',detail:''};
  await reply(next(),{...enabled,freecad:true,referenceSkeleton:true});
  await reply(next(),{offers:[plugin,create],warnings:[]});
  const values = [...format().options].map(o=>o.value);
  check(format().value==='step' && ['original','glb','stl','obj','step','FCStd','CATPart','fixture:standalone'].every(v=>values.includes(v)), 'linked STEP default and format choices');
  const compact = () => {
    const body = host.querySelector<HTMLElement>('.export-body')!;
    const outside = body.cloneNode(true) as HTMLElement;
    outside.querySelector('.export-format select')!.remove();
    return !/CATIA|新建零件/.test(outside.textContent) && !body.querySelector('summary,button:not(.export-submit,.export-more),.export-routes,.native-action');
  };
  check(values.includes('coserve-catia:new-part') && format().selectedOptions[0].text==='STEP' && compact(), 'ancillary tools only in format dropdown');
  check(host.querySelectorAll('.export-submit').length===1 && submit().innerText==='导出到本地' && !secondary() && more()?.getAttribute('aria-label')==='更多导出操作', 'single local primary and collapsed project save');
  await click(more()!);
  const saveButton = secondary()!;
  const bounds = saveButton.getBoundingClientRect();
  check(more()?.getAttribute('aria-expanded')==='true' && document.activeElement===saveButton, 'overflow focuses save');
  check(bounds.width>0 && bounds.left>=0 && bounds.right<=innerWidth && bounds.top>=0 && bounds.bottom<=innerHeight, 'save in overflow fits viewport');
  await act(async()=>{
    saveButton.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
  });
  check(!secondary() && document.activeElement===more() && more()?.getAttribute('aria-expanded')==='false', 'Escape dismisses overflow and restores focus');
  await pick('FCStd');
  check(!submit().disabled && !!more() && !settings(),'FreeCAD can save without CATPart settings');
  await pick('CATPart');
  check(!settings().open && !settings().innerText.includes('参考骨架') && !submit().disabled, 'CATPart skeleton initially collapsed');
  await pick('original');
  check(!more() && !secondary() && format().selectedOptions[0].text==='原文件' && compact(), 'original only downloads, no stale CATPart controls');
  const downloads: string[] = [];
  const intercept = (event:MouseEvent) => {
    if (event.target instanceof HTMLAnchorElement) { event.preventDefault(); downloads.push(event.target.download); }
  };
  document.addEventListener('click',intercept,true);
  await download();
  document.removeEventListener('click',intercept,true);
  check(downloads.join() === 'linked.step' && !calls.length, 'primary downloads original exactly once');
  await toggle();
  await select('mesh.glb');
  await toggle();
  await reply(next(),{offers:[plugin,create],warnings:[]});
  check(compact() && !format().querySelector('[value=CATPart]'), 'unlinked model has no CATPart panel');
  await pick('coserve-catia:new-part');
  check(format().selectedOptions[0].text==='新建零件' && !routes() && !submit().disabled, 'new part reachable without STEP');
  await pick('fixture:standalone');
  check(!routes() && format().selectedOptions[0].text==='Custom' && has(plugin.detail) && !submit().disabled, 'standalone plugin reachable without STEP');
  await act(async()=>{ format().dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})); });
  check(!format() && document.activeElement===host.querySelector('.export-trigger'), 'Escape closes export dialog and restores trigger');
}

async function testPluginDiagnostics() {
  for (const name of ['mesh.glb','assembly.json']) {
    await select(name);
    await toggle();
    const probe = next(), warning = '插件服务连接失败 · '+name;
    check(probe.url.includes('/native-export/actions') && !calls.length, name+' only probes plugin actions');
    if (name==='assembly.json') await reply(probe,{error:warning},503);
    else await reply(probe,{offers:[],warnings:[warning]});
    const summary = [...host.querySelectorAll('summary')].find(s=>s.innerText.trim()==='插件不可用');
    const diagnostic = summary?.closest('details');
    check(diagnostic?.open===false && !host.innerText.includes(warning), name+' plugin warning initially collapsed');
    if (summary) await click(summary);
    check(diagnostic?.open===true && diagnostic.innerText.includes(warning), name+' shows the service warning on demand');
    await pick('original');
    check(!submit().disabled && !more() && !calls.length, name+' original remains available without plugins');
    await toggle();
  }
}

async function test() {
  preferences.clear();
  await select('a.step');
  await toggle();
  check(!has(experimental), 'pending');
  await reply(next(), { freecad: false });
  await reply(next(), empty);
  check(!has(experimental), 'no opt-in');
  await reopen();
  const oldStatus = next(), oldActions = next();
  await select('b.step');
  check(calls[0]?.url.endsWith('?path=b.step') && calls[1]?.url.endsWith('/actions?path=b.step'), 'open menu follows selection');
  await reply(next(), enabled);
  await reply(next(), { ...empty, warnings: ['current'] });
  check(format().value==='step' && !host.innerText.includes('current') && !has('插件不可用'), 'linked STEP hides unrelated plugin diagnostics');
  await pick('CATPart');
  await expand();
  check(has(experimental) && has('基础实体') && has('竖直圆孔'), 'Chinese prompt');
  await reply(oldStatus, {}, 503);
  await reply(oldActions, { error: 'obsolete' }, 503);
  check(has(experimental) && !has(failure) && has('current'), 'late failures ignored');
  await reopen();
  const closedStatus = next(), closedActions = next();
  await reopen();
  await reply(next(), {}, 503);
  await reply(next(), empty);
  await pick('CATPart');
  await expand();
  check(has(failure) && !has(experimental), 'failed probe');
  await reply(closedStatus, enabled);
  await reply(closedActions, { ...empty, warnings: ['obsolete'] });
  check(has(failure) && !has(experimental) && !has('obsolete'), 'reopen rejects late success');
  await reopen();
  await reply(next(), enabled);
  await reply(next(), empty);
  await pick('CATPart');
  await save();
  const oldSave = next(), request = JSON.parse(oldSave.body!);
  check(submit().disabled && request.path === 'b.step' && request.token === 'fresh' && request.format === 'experimental-catpart', 'pending save and source token');
  await select('b.step', 2);
  check(!has(experimental) && !submit().disabled && format().value==='step' && savedFormat()==='CATPart' && noLocal(), 'revision resets pending state without losing CATPart');
  await reply(next(), enabled);
  await reply(next(), empty);
  await pick('CATPart');
  await save();
  const currentSave = next();
  await reopen();
  await reply(next(), enabled);
  await reply(next(), empty);
  check(submit().disabled, 'reopen retains current save');
  await reply(oldSave, { error: 'old save' }, 409);
  check(!has('old save') && submit().disabled, 'late export error cannot finish current save');
  await reply(currentSave, { path:'new.CATPart', name:'new.CATPart', referenceSkeleton:true, linkage:'partial', unavailable:{ width:'未支持', radius:'无法关联' } });
  check(has('修改参考骨架不会驱动实体') && has('仅部分参数联动') && has('width (未支持)') && has('radius (无法关联)'), 'reference and partial links');
  await pick('CATPart');
  await save();
  await reply(next(), { path:'new.CATPart', name:'new.CATPart', linkage:'none' });
  check(has('没有命名参数联动') && !has('参考骨架'), 'no links');
  await save();
  await reply(next(), { error:'模型版本已变更' }, 409);
  const status = () => host.querySelector<HTMLElement>('.export-message[role=status]')!;
  status().focus();
  check(has('模型版本已变更') && !submit().disabled && document.activeElement === status() && !status().querySelector('a'), 'current save failed with focusable explanation');
  await reopen();
  await reply(next(), {freecad:false});
  await reply(next(), {offers:[{provider:'fixture',id:'convert',label:'Native part',detail:'CATPart',source:true,token:'part'}],warnings:[]});
  await pick('fixture:convert');
  const file = {path:'exports/part.CATPart',name:'part.CATPart'};
  const parameterLinks = {linked:[{name:'HoleRadius',root:'HoleDiameter'}],unbound:['WallThickness','Pitch']};
  const reconstructedBores = [{fixedDepthMm:40},{fixedDepthMm:8,localSegment:true}];
  const warning = '局部孔段的切削行程固定。修改后请检查目标壁是否贯通、另一侧壁是否被误切。';
  await save();
  await reply(next(), {...file,parameterLinks,reconstructedBores:reconstructedBores.slice(0,1)});
  check(!has(warning), 'ordinary through cut has no local travel warning');
  const guidance = '请在源模型中修改这些参数后重新导出。导出后能否单独编辑，取决于具体特征。';
  const partial = ()=>has('已联动：HoleRadius → HoleDiameter') && has('未联动：WallThickness、Pitch。'+guidance);
  check(partial() && has('已保存到项目：'+file.path) && !!host.querySelector('[role=status] a[download="part.CATPart"]'), 'project download includes bindings');
  await download();
  await reply(next(), {...file,parameterLinks,reconstructedBores});
  const copy = next();
  check(copy.url.endsWith('/save-copy') && partial(), 'bindings while saving a copy');
  await reply(copy, {path:'copy.CATPart'});
  check(partial() && has(warning) && has('已另存为：copy.CATPart'), 'copy retains bindings and local travel warning');
  setLangResolver(()=>'en');
  await download();
  await reply(next(), {...file,parameterLinks,reconstructedBores});
  await reply(next(), {error:'Copy failed'}, 409);
  check(has('fixed travel') && has('intended wall') && has('opposite wall intact'), 'copy failure retains English wall check');
  check(has('Linked: HoleRadius → HoleDiameter. Unlinked: WallThickness, Pitch. Change these parameters in the source model and re-export. Individual feature edits are available only where supported.')
    && has('Copy failed') && !!status().querySelector('a[download="part.CATPart"]'), 'copy failure retains English guidance and project download');
  setLangResolver(()=>'zh');
  await save();
  await reply(next(), {...file,parameterLinks:{linked:[],unbound:['Depth']}});
  check(has('未联动：Depth。'+guidance) && !has('HoleDiameter') && status().tabIndex === 0, 'unbound source parameter with focusable guidance');
  await save();
  await reply(next(), {...file,reconstructedBores});
  check(has(warning) && has('已保存到项目：'+file.path) && !has('未联动'), 'local travel warning without parameter links');

  const offer = (id:string)=>({provider:'coserve-catia',id,label:id,source:true,token:'current',detail:''});
  const run = async (id:string,copy=false)=>{
    if (id==='assembly') await pick('coserve-catia:assembly');
    else {
      await pick('CATPart');
      await expand();
      await change(method(),id);
    }
    await (copy ? download() : save());
  };
  await select('assembly.json');
  const assembly = {...offer('assembly'),fields:[
    {name:'includeHidden',label:'隐藏实例（2）',initial:0,choices:[{value:0,label:'仅导出可见实例'},{value:1,label:'包含并保持隐藏'}]},
    {name:'historyEdgeTolerance',label:'边线采样容差 (mm)',initial:0.0001},
  ]};
  await reply(next(), {offers:[assembly],warnings:[]});
  await pick('coserve-catia:assembly');
  const hiddenChoice = () => host.querySelector<HTMLSelectElement>('.export-options > .native-fields select')!;
  check(!settings().open && hiddenChoice().value==='0' && hiddenChoice().getBoundingClientRect().width>0 &&
    !settings().querySelector('select'),'assembly visibility is explicit and defaults to visible only outside advanced options');
  await change(hiddenChoice(),'1');
  await reopen();
  await reply(next(),{offers:[assembly],warnings:[]});
  check(format().value==='coserve-catia:assembly' && hiddenChoice().value==='1','assembly format and visibility survive reopen');
  await download();
  const assemblyCall = next();
  const assemblyValues = JSON.parse(assemblyCall.body!).parameters;
  check(assemblyValues.includeHidden===1 && assemblyValues.historyEdgeTolerance===0.0001,'assembly sends visibility and unchanged tolerance together');
  await reply(assemblyCall, {path:'exports/assembly.zip',name:'assembly.zip'});
  await reply(next(), {path:'copy.zip'});
  check(has('ZIP 内的 assembly-report.json') && !status().querySelector('a'), 'assembly report inside saved ZIP');
  const zip = {path:'exports/assembly.zip',name:'assembly.zip'};
  const emptyCounts={localSegments:0,localSegmentOccurrences:0,manualBoreOccurrences:0,reportedUnboundParameters:0};
  check(!status().innerText.includes('隐藏实例'),'old assembly result does not infer hidden counts from options');
  await run('assembly',true);
  await reply(next(),{...zip,assemblySummary:{...emptyCounts,visibility:'keep-hidden',hiddenCount:2}});
  await reply(next(),{path:'copy.zip'});
  check(has('已保留 2 个隐藏实例') && !has('已略过 2 个隐藏实例'),'hidden occurrences stay explicit on saved copy');
  await change(hiddenChoice(),'0');
  await run('assembly');
  await reply(next(),{...zip,assemblySummary:{...emptyCounts,visibility:'visible-only',hiddenCount:2}});
  check(has('已略过 2 个隐藏实例') && !has('已保留 2 个隐藏实例'),'visible-only summary counts excluded instances');
  setLangResolver(()=>'en');
  await run('assembly');
  await reply(next(),{...zip,assemblySummary:{...emptyCounts,visibility:'visible-only',hiddenCount:1}});
  check(has('Skipped 1 hidden instance.') && !has('Skipped 1 hidden instances'),'English singular hidden count');
  await change(hiddenChoice(),'1');
  await run('assembly');
  await reply(next(),{...zip,assemblySummary:{...emptyCounts,visibility:'keep-hidden',hiddenCount:2}});
  check(has('Kept 2 hidden instances.'),'English keep-hidden count');
  await run('assembly');
  await reply(next(),{...zip,assemblySummary:{...emptyCounts,visibility:'keep-hidden',hiddenCount:0}});
  check(!status().innerText.includes('hidden instance'),'zero hidden occurrences add no success text');
  setLangResolver(()=>'zh');
  const manual = {file:'Cover.CATPart',paths:['left/cover','right/cover'],method:'bored-solid',parameters:[],blindHoles:['Seat']};
  const manualSummary = {localSegments:0,localSegmentOccurrences:0,manualBoreOccurrences:2,reportedUnboundParameters:0,parameterGroups:[manual]};
  await run('assembly');
  await reply(next(), {...zip,assemblySummary:manualSummary});
  check(has('定位装配编辑项') && has('可手调孔深的盲孔：Seat') && !has('设计参数 →') && !has(warning) &&
    has('Cover.CATPart') && has('left/cover') && has('right/cover') && has('修改零件会同时影响它们'), 'manual-only shared blind child');
  setLangResolver(()=>'en');
  await run('assembly',true);
  await reply(next(), {...zip,assemblySummary:{...manualSummary,localSegments:1,localSegmentOccurrences:2,
    localBoreGroups:[{file:manual.file,paths:manual.paths,holes:['Near wall']}]}});
  await reply(next(),{path:'copy.zip'});
  const scopes = [...status().querySelectorAll('details')].map(d=>d.textContent);
  check(scopes.length===2 && scopes[0].includes('Near wall') && !scopes[0].includes('Seat') &&
    scopes[1].includes('Blind holes with manually editable depth: Seat') && !scopes[1].includes('Near wall') &&
    has('Editing the part affects all of them') && has('copy.zip'), 'mixed holes preserve separate scopes on save as');
  await run('assembly');
  await reply(next(), {...zip,assemblySummary:{...manualSummary,parameterGroups:undefined,parameterGroupsOmitted:true}});
  check(!status().querySelector('details') && !has('Seat') && !has('editable depth') && has('editIndex') && has('occurrencePaths'), 'oversized manual-only scope has no partial claim');
  setLangResolver(()=>'zh');
  const assemblySummary = {localSegments:2,localSegmentOccurrences:3,manualBoreOccurrences:3,reportedUnboundParameters:1};
  const localBoreGroups = [{file:'Mount.CATPart',paths:['frame/left','frame/right','spare'],holes:['Near','Far']}];
  const parameters = [{name:'Port',root:'Bore_001'}];
  const parameterGroups = [{file:'Mount.CATPart',paths:localBoreGroups[0].paths,method:'bored-solid',parameters},
    {file:'Gauge.CATPart',paths:['bench/check'],method:'history',parameters},
    {file:'Skin.CATPart',paths:['cover','lid'],method:'control-net',parameters:[{name:'Lift',root:'Net_001'}],surfaceEdit:'plugin-rebuild'},
    {file:'Base.CATPart',paths:['foot','support'],method:'solid-copy',parameters:[],unboundParameters:['Lift']}];
  await run('assembly');
  await reply(next(), {...zip,assemblySummary:{...assemblySummary,localBoreGroups,parameterGroups}});
  const locator = status().querySelector('details')!;
  check(!locator.open && has('定位局部孔段'), 'local bore locator initially collapsed');
  const preview = status().querySelectorAll('details')[1];
  check(!preview.open && has('定位装配参数'), 'assembly parameter locator initially collapsed');
  preview.querySelector('summary')!.click();
  const groups = [...preview.querySelectorAll(':scope > div')].map(g=>g.textContent!);
  check(groups[0].includes('重建原生孔') && groups[1].includes('已重放建模历史') && groups[3].includes('未保留原始特征历史') &&
    has('未联动参数需在源模型中修改后重新导出') && has('editIndex'), 'Chinese editing scope follows the conversion method');
  check(groups.length===4 && groups.slice(0,2).every(g=>g.includes('Port → Bore_001')) && has('同名参数相互独立') &&
    groups[0].includes('Mount.CATPart') && groups[0].includes('frame/left') && !groups[0].includes('bench/check') &&
    groups[1].includes('Gauge.CATPart') && groups[1].includes('bench/check') && !groups[1].includes('spare'), 'parameter scope per definition');
  check(groups[0].includes('这 3 个实例共用该零件，修改零件会同时影响它们。') && groups[1].includes('零件实例') &&
    groups.slice(2).every(g=>g.includes('这 2 个实例引用同一个零件定义。') && !g.includes('同时影响')), 'Chinese shared part edit scope');
  check(groups[2].includes('需用插件重建') && groups[2].includes('Lift → Net_001') && groups[3].includes('未联动：Lift') &&
    !groups[3].includes('Net_001') && preview.textContent.split('需用插件重建').length===2, 'rebuild and unlinked scopes stay separate');
  locator.querySelector('summary')!.click();
  check(locator.open && locator.querySelectorAll('li').length===3 && has('Mount.CATPart') && has('Near、Far'),
    'one part lists native local holes once and all instance paths');
  check(has(warning+'局部孔段 2 处，涉及 3 个实例') && has('可手调孔径的导入基体实例 3 个') &&
    has('报告列出未联动参数 1 个') && has('assembly-report.json'), 'Chinese assembly counts and risk first');
  setLangResolver(()=>'en');
  await run('assembly',true);
  await reply(next(), {...zip,assemblySummary:{...assemblySummary,localBoreGroups,parameterGroups}});
  await reply(next(), {path:'copy.zip'});
  check(has('Locate assembly parameters') && has('Port → Bore_001'), 'copy retains assembly parameters');
  check(has('different CATParts are independent') && has('rebuild the surface with the plugin') && has('Unlinked: Lift'), 'English parameter guidance');
  const englishGroups = [...status().querySelectorAll('details')[1].querySelectorAll(':scope > div')].map(g=>g.textContent!);
  check(englishGroups[0].includes('Native holes rebuilt') && englishGroups[1].includes('Model history replayed') &&
    englishGroups[3].includes('without the original feature history'), 'English editing scope survives save copy');
  check(englishGroups[0].includes('These 3 instances share this part. Editing the part affects all of them.') && englishGroups[1].includes('Part instances') &&
    englishGroups.slice(2).every(g=>g.includes('These 2 instances reference the same part definition.') && !g.includes('affects all')), 'English shared part edit scope');
  check(has('Locate local bore segments') && has('frame/right'), 'save copy retains locator');
  check(has('leaves the opposite wall intact. Local segments: 2 (instances: 3)') &&
    has('manually editable bore diameters: 3') && has('Reported unlinked parameters: 1') &&
    has('assembly-report.json') && has('copy.zip'), 'English assembly counts survive save copy');
  await run('assembly');
  await reply(next(), {...zip,assemblySummary:{...assemblySummary,localSegmentOccurrences:9,parameterGroupsOmitted:true}});
  check(has('assembly edit scope and local bore locations') && has('editIndex') && has('all its instances listed under occurrencePaths') && !has('Bore_001') &&
    status().textContent.split('assembly-report.json').length===2, 'oversized preview routes to ZIP');
  check(!status().querySelector('details') && has('instances: 9'), 'omitted previews retain assembly counts');
  await run('assembly');
  await reply(next(), {...zip,assemblySummary:{...assemblySummary,localBoreGroups,parameterGroupsOmitted:true}});
  check(has('The assembly edit scope preview is unavailable.') && has('Locate local bore segments') &&
    status().textContent.split('assembly-report.json').length===2, 'omitted parameter preview preserves the bore locator');
  await run('assembly');
  await reply(next(), {...zip,assemblySummary:{...assemblySummary,localSegmentOccurrences:9}});
  check(!status().querySelector('details') && has('complete list of local bore locations in assembly-report.json'), 'missing bore preview points to full report');
  await run('assembly');
  await reply(next(), {...zip,assemblySummary:{...assemblySummary,localSegments:0,localSegmentOccurrences:0,reportedUnboundParameters:0}});
  check(!has('fixed travel') && !has('unlinked') && has('manually editable bore diameters: 3') && has('editIndex'), 'manual bores route to report');
  await run('assembly');
  await reply(next(), {...zip,assemblySummary:{localSegments:0,localSegmentOccurrences:0,manualBoreOccurrences:0,reportedUnboundParameters:1,
    parameterGroups:[{file:'Old.CATPart',paths:['old'],parameters:[],unboundParameters:['Pitch']}]}});
  check(has('Unlinked: Pitch') && has('editIndex') && !has('Design parameter →') && !has('history'), 'legacy unlinked only makes no method claim');
  await run('assembly');
  await reply(next(), {...zip,assemblySummary:{parameterGroups:['surface-native','surface-driven','surface-regions',undefined,'future-method'].map(
    (method,i)=>({file:i+'.CATPart',paths:['sheet'+i],method,parameters}))}});
  const sheets = [...status().querySelectorAll('details > div')].map(g=>g.textContent!);
  check(sheets[0].includes('source controls or section parameters') && sheets[1].includes('entire surface') &&
    sheets[2].includes('individual regions') && sheets.slice(3).every(s=>s.includes('Port → Bore_001') && !s.includes('surface')) &&
    !has('Edit the control points'), 'native sections, imported transforms and legacy mappings stay distinct');
  await run('assembly');
  await reply(next(), {error:'Archive failed'},422);
  check(has('Archive failed') && !has('assembly-report.json') && !has('bore diameters'), 'failed export clears summary');
  setLangResolver(()=>'zh');
  await select('part.step');
  await reply(next(), {freecad:false});
  await reply(next(), {offers:['control-net','rebuild-net','history','reference-frames','record-frames'].map(offer),warnings:[]});
  await run('control-net');
  await reply(next(), {...file,parameterLinks});
  check(has('控制点已联动，曲面需用插件重建。') && has('HoleRadius → HoleDiameter') && !has('assembly-report.json'), 'control net only');
  const lift = {name:'Lift',label:'前缘高度',root:'Net_001'};
  const tension = {name:'Tension',root:'Weight_001'};
  const rearLift = {name:'RearLift',label:'前缘高度',root:'Net_002'};
  const sweep = {name:'Sweep',label:'Sweep',root:'Net_003'};
  const surfaceUses = [
    {patch:2,role:'rebuild-control',path:['Shell','Lip'],kind:'Bezier',label:'前缘',drivers:[
      {...lift,targets:[{point:'Pole.A',axes:['X','Z']},{point:'Pole.B',axes:['Y']}]},
      {...tension,targets:[
        {point:'Pole.A',axes:[],slot:[2,3],weightScale:0.5},
        {point:'Pole.A',axes:[],slot:[4,1],weightScale:1.25},
      ]},
    ]},
    {patch:7,role:'rebuild-control',path:['Shell','Side'],kind:'BSpline',drivers:[
      {...lift,targets:[{point:'Pole.A',axes:['Z']}]},
      {...rearLift,targets:[{point:'Pole.C',axes:['Z']}]},
      {...sweep,targets:[{point:'Pole.D',axes:['X']}]},
    ]},
  ];
  await run('control-net');
  await reply(next(),{...file,surfaceUses,parameterLinks:{linked:[lift,tension,rearLift,sweep],unbound:[]}});
  const surfaceUsage = status().querySelector<HTMLDetailsElement>('.export-links')!;
  const surfaceRows = surfaceUsage.querySelectorAll<HTMLDetailsElement>('.export-driver');
  check(!surfaceUsage.open && surfaceUsage.querySelector('summary')?.innerText==='导出时用途' && !has('控制点已联动') && has('需用插件重建曲面'),
    'surface use stays collapsed and describes plugin rebuilds');
  const surfaceReceipt = status().querySelectorAll<HTMLAnchorElement>('a[download="part.CATPart.json"]');
  check(surfaceReceipt.length===1 && new URL(surfaceReceipt[0].href).searchParams.get('path')===file.path+'.json' && has('下载导出回执'),
    'surface use alone links the full receipt');
  surfaceUsage.querySelector('summary')!.click();
  check([...surfaceRows].map(row=>row.querySelector('summary strong')?.textContent).join('|')==='前缘高度 · Lift|Tension|前缘高度 · RearLift|Sweep'
    && !/Net_|Weight_|Shell/.test(surfaceUsage.innerText) && status().innerText.includes('需用插件重建曲面'),
    'surface titles distinguish shared labels, fall back to source names and hide technical paths');
  check(!surfaceRows[0].open && surfaceUsage.innerText.includes('2 个控制点 · 3 条用途记录')
    && surfaceRows[2].querySelector('summary small')?.textContent==='1 个控制点',
    'one summary per driver counts shared points once across patches');
  for (const row of surfaceRows) row.querySelector('summary')!.click();
  const liftLines = [...surfaceRows[0].querySelectorAll(':scope > div')].map(line=>line.textContent);
  check(!/Shell|Lip|Side/.test(surfaceUsage.textContent) && ['源码参数：Lift',`f(x) · ${lift.root}`,'曲面片 2 · 贝塞尔 · 前缘','Pole.A · X / Z','Pole.B · Y','曲面片 7 · B 样条','Pole.A · Z']
    .every(text=>liftLines.includes(text)) && surfaceRows[1].innerText.includes(tension.root)
    && ['1 个控制点 · 2 条用途记录','Pole.A · 权重槽 U2 V3 · 驱动倍率 × 0.5','Pole.A · 权重槽 U4 V1 · 驱动倍率 × 1.25']
      .every(text=>surfaceRows[1].innerText.includes(text))
    && !surfaceUsage.innerText.includes('插件重建')
    && surfaceUsage.scrollWidth<=surfaceUsage.clientWidth,'expanded drivers locate axes and weight-only targets without horizontal overflow');
  // Simulated receipts. Only the server reports conflicting point-axis pairs.
  const partialNet={...file,surfaceUses:[{...surfaceUses[0],drivers:[surfaceUses[0].drivers[0]]},surfaceUses[1]],
    parameterLinks:{linked:[lift,rearLift,sweep],unbound:['Offset','Rise']}};
  await run('control-net');
  await reply(next(),{...partialNet,seamConflictCount:3});
  check(status().innerText.includes('共享控制点的位移要求有 3 处冲突（按点和轴计），相关尺寸未联动')
    && status().innerText.split('插件重建').length===2 && !status().innerText.includes('2 个参数未联动')
    && has('未联动：Offset、Rise') && has('Net_001') && status().scrollWidth<=status().clientWidth,
    'explicit net counts conflicting point-axis pairs separately from withheld dimensions');
  for (const [action,seamConflictCount] of [['control-net',0],['record-frames',3]] as const) {
    await run(action);
    await reply(next(),{...partialNet,method:'control-net',seamConflictCount});
    check(!status().textContent.includes('冲突') && status().innerText.includes('2 个参数未联动')
      && status().innerText.split('插件重建').length===2,action+' avoids inferred conflicts and automatic fallback warnings');
  }
  for (const [method,role,cue,count] of [
    ['surface-native','native-control','参数通过公式直接驱动原生控制点坐标。','1 个控制点'],
    ['surface-driven','motion-reference','点仅供参考，只有关联尺寸能变换导入的曲面。','1 个参考点'],
    ['surface-regions','motion-reference','点仅供参考，只有关联尺寸能变换导入的曲面。','1 个参考点'],
  ]) {
    await run('record-frames');
    await reply(next(),{...file,method,surfaceUses:[{...surfaceUses[1],role}],parameterLinks:{linked:[lift,rearLift,sweep],unbound:[]}});
    const result = status().textContent;
    check(result.split(cue).length===2 && result.includes(count) && !result.includes('重建') && !result.includes('修改参考点')
      && result.includes('Pole.A · Z') && result.includes(lift.root) && result.includes('下载导出回执'),
      method+' shows one role-specific cue and keeps point details');
  }
  await run('control-net');
  await reply(next(), {...file,parameterLinks:{linked:[],unbound:['Pitch']}});
  check(!has('控制点已联动') && has('未联动：Pitch') && has('需用插件重建曲面') && !has('导出时用途') && !has('下载导出回执'), 'no linked poles');
  setLangResolver(()=>'en');
  await run('rebuild-net');
  await reply(next(), {...file,parameterLinks});
  check(has('Control points are linked. Rebuild the surface with the plugin.'), 'rebuild guidance');
  await run('rebuild-net',true);
  await reply(next(),{...partialNet,seamConflictCount:1});
  await reply(next(),{path:'copy.CATPart'});
  check(status().innerText.includes('Source motions conflict on 1 shared point–axis pair. Affected dimensions remain unlinked.')
    && status().innerText.split('rebuild the surface with the plugin').length===2 && !status().innerText.includes('2 unlinked')
    && has('Unlinked: Offset, Rise') && has('Saved as: copy.CATPart'),'explicit rebuild keeps one seam warning after save as');
  const historyFeatures = [
    {sourceId:'internal-a',treeName:'P002 Pad Mounting flange'},
    {sourceId:'internal-b',treeName:'P003 Shaft Axis'},
    {sourceId:'internal-a',treeName:'P004 Pad Mounting flange'},
    {sourceId:'internal-op',inputs:[2,4]},
    {sourceId:'internal-a',treeName:'P006 Pad Mounting flange'},
    {sourceId:'internal-b',treeName:'P007 Shaft Axis'},
    {sourceId:'internal-c',treeName:'P008 Pad Mounting flange'},
  ];
  const part = {path:'exports/CATPart/20/支架 #1.CATPart',name:'支架 #1.CATPart',historyFeatures};
  const mapLink = ()=>status().querySelector<HTMLAnchorElement>('a[download="支架 #1.CATPart.json"]');
  await run('history',true);
  await reply(next(), part);
  await reply(next(), {error:'Copy failed'},409);
  check(has('Download feature map (JSON)') && !!mapLink() && !!status().querySelector('a[download="支架 #1.CATPart"]'), 'copy failure keeps both downloads');
  setLangResolver(()=>'zh');
  await run('history',true);
  await reply(next(), part);
  const summary = status()?.querySelector('summary');
  check(status()?.querySelector('details')?.open===false && has('下载特征映射（JSON）'), 'tree references initially collapsed');
  summary?.focus();
  summary?.click();
  await reply(next(), {path:'另存/支架副本.CATPart'});
  check(has('特征映射保留在项目中') && status().querySelectorAll('a').length===1 &&
    new URL(mapLink()!.href).searchParams.get('path')===part.path+'.json', 'copy retains exact project JSON filename and URL');
  check(!!summary && document.activeElement===summary && status().querySelector('details')!.open, 'copy preserves expanded tree and focus');
  check([...status().querySelectorAll('ul')].map(group=>group.children.length).join(',')==='3,2' &&
    has('P006 Pad Mounting flange') && !has('P008') && !has('internal-'), 'group only repeated named occurrences by source');
  check(status().scrollWidth<=status().clientWidth, 'status fits available width');

  const named = {prefix:'Frame 01',groupName:'Frame 01 支架 A',referenceOnly:true,sourceId:'internal-body',
    workplaneId:'internal-plane',workplaneLabel:'支架 / A',placements:['internal-move']};
  const missing = [{workplaneId:'internal-other',workplaneLabel:'背面安装基准'}];
  const receipt = {path:part.path,name:part.name,referenceFrames:[named],unrepresentedWorkplanes:missing};
  const partialFrames = [{...named,partialWorkplane:true},
    {...named,partialWorkplane:true,prefix:'Frame 02',groupName:'Frame 02 支架 A'},
    {...named,workplaneId:'internal-complete',workplaneLabel:'完整基准',prefix:'Frame 03',groupName:'Frame 03 完整基准'}];
  await run('record-frames',true);
  await reply(next(),{...receipt,referenceFrames:partialFrames});
  await reply(next(),{path:'另存/支架.CATPart'});
  const warnings = ()=>[...status().querySelectorAll('.export-frame-warning')].map(e=>e.textContent);
  check(warnings().join('|')==='以下工作平面未生成参考骨架：背面安装基准|以下工作平面的部分实例未生成参考骨架：支架 / A' &&
    !has('internal-') && !!mapLink() && !status().querySelector('details')!.open, 'partial placements warn once per plane outside collapsed frames after save as');
  const surfaceLinks = {linked:[{name:'Lift',root:'Net_Lift'}],unbound:[]};
  check(!has('已重放建模历史') && !has('已导入实体'), 'legacy frame receipt makes no route claim');
  await run('reference-frames',true);
  await reply(next(),{...receipt,method:'bored-solid'});
  await reply(next(),{path:'另存/支架.CATPart'});
  check(has('已在导入的基体上重建原生孔，可修改孔径。已另存为') && !!mapLink(), 'native hole scope survives save as without links');
  const blind = {treeName:'端盖定位孔',boreKind:'blind',floorDepthMm:7.249999999999,entryOffsetMm:0.625,fixedDepthMm:7.875000000001};
  const through = {treeName:'贯穿孔',boreKind:'through',fixedDepthMm:50};
  await run('reference-frames');
  await reply(next(),{...file,method:'bored-solid',reconstructedBores:[blind,through]});
  const holes = status().querySelector('details')!;
  check(!holes.open && has('定位盲孔 (1)') && has('逐孔手动调整盲孔深度') && !has('贯穿') && !has(warning), 'mixed part locates only blind holes without a wall warning');
  holes.querySelector('summary')!.click();
  check(has('CATIA 切削行程 = 目标孔深 + 起始偏移。') && has('若孔口位置改变，请先重新测量起始偏移，再输入行程。'), 'Chinese travel input and changed entry guidance');
  check(holes.open && has('导出时的尺寸') && has('不会同步更新') && has('端盖定位孔') &&
    has('实际孔深 7.25 mm · 起始偏移 0.625 mm') && has('CATIA 总行程 7.875 mm'), 'rounded export dimensions without redundant travel field');
  setLangResolver(()=>'en');
  await run('reference-frames',true);
  const many = Array.from({length:40},(_,i)=>({...blind,treeName:'LongName'.repeat(12)+i,entryOffsetMm:0.25,fixedDepthMm:7.5}));
  await reply(next(),{...file,reconstructedBores:[blind,...many,{...through,boreKind:'local-through'}]});
  await reply(next(),{path:'copy.CATPart'});
  const list = status().querySelector('details ul')!;
  status().querySelector('summary')!.click();
  check(has('CATIA cutting travel = target hole depth + entry offset.') && has('If the hole entry moves, remeasure the entry offset before entering the travel.'), 'English travel input and changed entry guidance after save as');
  check(has('Saved as: copy.CATPart') && has('Locate blind holes (41)') && has('Dimensions at export only') &&
    has('manually in CATIA') && has('intended wall') && list.firstElementChild!.textContent.includes('Physical depth 7.25 mm · Entry offset 0.625 mm') &&
    list.lastElementChild!.textContent.includes('Entry offset 0.25 mmCATIA travel 7.5 mm'), 'copy preserves individual depths and a separate local warning');
  check(list.scrollHeight>list.clientHeight && list.scrollWidth<=list.clientWidth, 'long blind hole list scrolls vertically and wraps names');
  setLangResolver(()=>'zh');
  await run('record-frames',true);
  await reply(next(),{...receipt,method:'control-net',parameterLinks:surfaceLinks});
  await reply(next(),{path:'另存/曲面.CATPart'});
  check(status().textContent.split('插件重建').length===2 && has('Lift → Net_Lift') && !has('已联动：') && !!mapLink(), 'single control-net hint survives frame save as');
  setLangResolver(()=>'en');
  for (const [method,cue] of [
    ['history','Model history replayed. Edit the rebuilt features.'],
    ['solid-copy','Solid geometry imported without the original feature history.'],
    ['multi-copy','Solid geometry imported without the original feature history.'],
    ['extrude','Features rebuilt from STEP. Edit the generated sketches.'],
    ['ruled','Edit the section and extrusion length.'],
    ['surface-edit','Adjust the scale of each face.'],
    ['surface-driven','Linked dimensions adjust the entire surface.'],
    ['surface-regions','Linked dimensions adjust individual regions.'],
    ['control-net','After editing control points, rebuild the surface with the plugin.'],
  ]) {
    await run('record-frames');
    await reply(next(),{...file,method});
    check(status().textContent.includes(cue), method+' scope without links or receipt');
    check(status().scrollWidth<=status().clientWidth, method+' cue fits available width');
  }
  await run('history');
  await reply(next(),{...file,method:'history'});
  check(!has('Model history replayed'), 'direct history action does not repeat the route');
  await run('record-frames');
  await reply(next(),{...receipt,referenceFrames:[...partialFrames,{...named,partialWorkplane:true,workplaneId:'internal-distinct',
    prefix:'Frame 04',groupName:'Frame 04 支架 A'}]});
  check(warnings().at(-1)==='Some placements lack reference frames: 支架 / A, 支架 / A' && !has('internal-'), 'distinct workplanes with equal labels retain separate identities');
  await run('record-frames');
  await reply(next(),{...receipt,method:'surface-native',parameterLinks:surfaceLinks});
  check(has('Edit the source controls or section parameters.') && has('Linked: Lift → Net_Lift') && !has('plugin') && !has('Some placements'), 'native surface scope precedes links');
  await run('record-frames');
  await reply(next(),{...receipt,method:'ruled',parameterLinks:surfaceLinks});
  check(has('Linked: Lift → Net_Lift') && !has('Parameter map:'), 'ruled frame export reports linked parameters');
  await run('record-frames');
  await reply(next(),{...receipt,method:'future-method',parameterLinks:surfaceLinks});
  check(has('Parameter map: Lift → Net_Lift') && !has('Linked:') && !has('plugin'), 'unknown frame method makes no update claim');
  await run('reference-frames');
  await reply(next(),{...receipt,method:'rebuild-net'});
  check(has('rebuild the surface with the plugin') && !has('linked') && !has('Linked:') && !!mapLink(), 'rebuild advice without parameter links');
  setLangResolver(()=>'zh');
  await run('history',true);
  await reply(next(),receipt);
  const frames = ()=>status()?.querySelector<HTMLDetailsElement>('.export-frames');
  check(!!status() && !!mapLink() && has('下载导出回执') && frames()?.open===false &&
    !!status().querySelector('.export-frame-warning')?.textContent.includes('背面安装基准'), 'frame-only receipt with visible missing workplane warning');
  frames()?.querySelector('summary')!.click();
  await reply(next(),{path:'另存/支架副本.CATPart'});
  check(frames()?.open===true && has('定位参考骨架') && has(named.groupName) && has('仅供参考') && has('导出回执保留在项目中') &&
    !!mapLink() && !has('internal-') && !has('F01_') && !has('原点参数'), 'named workplane without sliders or dimensions survives save as');
  const root = {name:'Shift',root:'H001_positionX_Shift'};
  const dimensions = {width:'F03_Width',depth:'F03_Depth',height:'F03_Height'};
  setLangResolver(()=>'en');
  await run('history',true);
  await reply(next(),{...receipt,historyFeatures,referenceFrames:[{...named,prefix:'Frame 03',groupName:'Frame 03 Mounting flange',
    dimensions,originRoots:{X:[root],Z:[root]}}]});
  await reply(next(),{error:'Copy failed'},409);
  frames()!.querySelector('summary')!.click();
  check(has('Copy failed') && has('Download export receipt') && has('Locate reference frames') && has('For reference only') &&
    has('Workplanes without reference frames') && has('Repeated features') && !!mapLink() && !has('internal-') &&
    Object.values(dimensions).every(has) && status().textContent.split(root.root).length===2 && has('Shift → ' + root.root) &&
    status().scrollWidth<=status().clientWidth, 'copy error keeps actual dimensions, unique roots and repeated tools');
  await run('history');
  await reply(next(),{path:part.path,name:part.name});
  check(!mapLink() && !frames() && !has('背面安装基准'), 'legacy export without evidence clears receipt and warning');

  const width = {name:'Width',root:'PlateWidth'}, pitch = {name:'Pitch',root:'BoltPitch'};
  const drivers = {linked:[width,pitch],unbound:['Allowance']};
  const input = (name:string,formula:string)=>({name,formula});
  const steps = [
    {step:1,sourceId:'internal-stock',treeName:'Base pad',driverInputs:[input('Width','raw_x'),input('Width','raw_y')]},
    {step:2,kind:'pad',sourceId:'internal-tool',treeName:'Bolt tool',driverInputs:[input('Pitch','raw_x')]},
    {step:3,kind:'cut',inputs:[1,2],sourceId:'internal-pocket',treeName:'Bolt clearance',driverInputs:[]},
    {step:4,sourceId:'internal-rib',treeName:'Side rib',driverInputs:[input('Width','raw_span')]},
  ];
  const replay = {...part,parameterLinks:drivers,historyFeatures:steps};
  for (const history of [historyFeatures, [...steps,historyFeatures[0]],
    [...steps,{...steps[0],step:5,driverInputs:[input('Unknown','raw_x')]}]]) {
    await run('history');
    await reply(next(),{...replay,historyFeatures:history});
    check(has('Width → PlateWidth') && !has('Parameter use at export'), 'legacy, partial or undeclared inputs retain the simple mapping');
  }
  await run('history');
  await reply(next(),{...replay,historyFeatures:steps.map(step=>step.step===2 ? {...step,driverInputs:[]} : step)});
  check(has('Width → PlateWidth') && has('Pitch → BoltPitch') && !has('Parameter use at export') && !has('Side rib'),
    'a linked parameter without a consuming step keeps the entire legacy mapping');
  setLangResolver(()=>'zh');
  await run('history');
  await reply(next(),{...replay,parameterLinks:{linked:[{name:'Width',root:'基体\\宽度'},{name:'Pitch',root:'定位\\宽度'}],unbound:[]},
    historyFeatures:[...steps,{step:5,kind:'cut',inputs:[4,2],sourceId:'internal-other',treeName:'Second cut',driverInputs:[]}]});
  await click(status().querySelector<HTMLElement>('details.export-links summary')!);
  check(has('导出时用途') && has('基体\\宽度') && has('定位\\宽度') && has('Bolt tool') && !has('Bolt clearance') && !has('Second cut'),
    'same leaf names retain their paths and a reused tool stays on its own step');
  // Both tools are Ø8 at export. Only the seat tool also uses the stock width.
  const tools = [steps[0],
    {step:2,kind:'shaft',sourceId:'internal-seat',treeName:'Seat drill Ø8',driverInputs:[input('SeatD','seat_d'),input('Width','seat_x')]},
    {step:3,kind:'shaft',sourceId:'internal-port',treeName:'Port drill Ø8',driverInputs:[input('PortD','port_d')]},
  ];
  const cut = {step:4,kind:'cut',sourceId:'internal-cut',inputs:[1,3,2],treeNames:['Oil passage','Bearing seat'],driverInputs:[]};
  const grouped = {...part,parameterLinks:{linked:[{name:'SeatD',root:'Seat diameter'},{name:'PortD',root:'Port diameter'},width],unbound:[]}};
  for (const lang of ['zh','en'] as const) {
    setLangResolver(()=>lang);
    await run('history');
    await reply(next(),{...grouped,historyFeatures:[...tools,cut]});
    check(!!mapLink() && !has('重复特征') && !has('Repeated features'),
      lang+' one cut with several Removes keeps its map without a repeated-feature disclosure');
    await click(status().querySelector<HTMLElement>('details.export-links summary')!);
    const [seat,port,shared] = status().querySelectorAll<HTMLDetailsElement>('details.export-driver');
    check(seat.querySelector('strong')?.textContent==='Seat diameter' && seat.querySelector('small')?.textContent==='Bearing seat' &&
      port.querySelector('strong')?.textContent==='Port diameter' && port.querySelector('small')?.textContent==='Oil passage' &&
      shared.querySelector('small')?.textContent===(lang==='zh'?'Base pad、Bearing seat':'Base pad, Bearing seat'),
      lang+' multi-tool names follow cut input order and keep the shared stock use');
    await click(seat.querySelector('summary')!);
    await click(port.querySelector('summary')!);
    const seatDetail=lang==='zh'?'Bearing seat（第 4 步切除 · 第 2 刀） · 驱动刀具：第 2 步 Seat drill Ø8'
      :'Bearing seat (cut step 4 · tool 2) · Driven tool: step 2 Seat drill Ø8';
    check(seat.innerText.includes(seatDetail) &&
      port.innerText.includes(lang==='zh'?'Oil passage（第 4 步切除 · 第 1 刀） · 驱动刀具：第 3 步 Port drill Ø8'
        :'Oil passage (cut step 4 · tool 1) · Driven tool: step 3 Port drill Ø8'),
      lang+' multi-tool disclosure distinguishes the cut step, ordinal and driven tool step');
    await click(shared.querySelector('summary')!);
    const stockUse=lang==='zh'?'第 1 步 Base pad':'Step 1 Base pad';
    check(shared.innerText.includes(stockUse) && shared.innerText.includes(seatDetail) &&
      !shared.innerText.includes('Oil passage') && !seat.innerText.includes(stockUse) && !port.innerText.includes(stockUse),
      lang+' shared input shows both stock and tool steps without leaking unrelated uses');
  }
  await run('history');
  await reply(next(),{...grouped,historyFeatures:[...tools,cut,
    {...cut,step:5,inputs:[4,2,3],treeNames:['Rear seat','Rear passage']},
    {...cut,step:6,sourceId:'internal-other',inputs:[5,3,2],treeNames:['Vent','Drain']}]});
  check(has('Repeated features') && [...status().querySelectorAll('ul li')].map(li=>li.textContent).join('|')===
    'Oil passage|Bearing seat|Rear seat|Rear passage' && !!mapLink(),
    'two cuts from the same source retain all names in occurrence order, excluding the unrelated cut');
  await run('history');
  await reply(next(),{...part,historyFeatures:[{sourceId:'legacy',treeNames:['Left pad','Right pad']}]});
  check(has('Repeated features') && has('Left pad') && has('Right pad'), 'legacy multiple placements keep their tree names');
  await run('history');
  await reply(next(),{...grouped,historyFeatures:[...tools,{...cut,treeNames:['Oil passage',' ']}]});
  await click(status().querySelector<HTMLElement>('details.export-links summary')!);
  const fallback = status().querySelector<HTMLDetailsElement>('details.export-links')!;
  const [seatUse,portUse] = fallback.querySelectorAll('.export-driver small');
  check(seatUse.textContent==='Seat drill Ø8' && portUse.textContent==='Port drill Ø8' &&
    !fallback.textContent.includes('Oil passage') && !fallback.textContent.includes('Driven tool:'),
    'a corrupt Remove list keeps both original tool names without guessing ordinals');
  setLangResolver(()=>'en');
  await run('history',true);
  await reply(next(),{...replay,parameterLinks:{...drivers,linked:[width,{...pitch,root:'Layout\\Bolt spacing\\'}]}});
  const usage = status().querySelector<HTMLDetailsElement>('details.export-links')!;
  check(!usage.open && !status().innerText.includes('PlateWidth'), 'driver use stays in the existing collapsed details');
  await click(usage.querySelector('summary')!);
  await reply(next(),{path:'copies/bracket.CATPart'});
  const [stock,tool] = usage.querySelectorAll<HTMLDetailsElement>('details.export-driver');
  check(usage.open && usage.innerText.includes('Parameter use at export') &&
    stock.querySelector('strong')?.textContent==='PlateWidth' && stock.querySelector('small')?.textContent==='Base pad, Side rib' &&
    tool.querySelector('strong')?.textContent==='Bolt spacing' && tool.querySelector('small')?.textContent==='Bolt clearance' &&
    !tool.open && !usage.innerText.includes('Pitch') && !usage.innerText.includes('Bolt tool') && !usage.innerText.includes('Layout\\') && !usage.innerHTML.includes('internal-') &&
    !usage.innerHTML.includes('raw_') && has('Unlinked: Allowance. Edit in the source model and re-export.') &&
    status().scrollWidth<=status().clientWidth, 'export-time drivers use exact names, group bindings by step and retain guidance after copy');
  const purpose = tool.querySelector('summary')!;
  await click(purpose);
  check(tool.open && !stock.open && tool.innerText.includes('f(x) · Layout\\Bolt spacing\\') &&
    tool.innerText.includes('Source parameter: Pitch') && tool.innerText.includes('step 2 Bolt tool') &&
    tool.innerText.includes('Bolt clearance') && document.activeElement===purpose, 'disclosure reveals only the chosen driver and retains its use');
  await click(purpose);
  check(!tool.open && usage.open && usage.innerText.includes('Bolt clearance') && !usage.innerText.includes('Pitch'),
    'closing the driver keeps export-time usage visible');
  await run('history');
  const obsolete = next();
  await select('part.step',2);
  await reply(next(),{freecad:false});
  await reply(next(),{offers:[offer('history')],warnings:[]});
  await reply(obsolete,replay);
  check(!has('PlateWidth') && !has('Parameter use at export') && !status(), 'a late replay cannot restore consumers on a new revision');
}
async function testChoices() {
  const display = {name:'display',label:'骨架显示',initial:0,choices:[
    {value:0,label:'轴线和外框'},{value:1,label:'仅轴线'},{value:2,label:'全部隐藏'},
  ]};
  const width = {name:'width',label:'宽度',initial:2.5};
  const action = {provider:'fixture',id:'options',label:'导出参数',detail:'',source:true,token:'draft',
    fields:[display,width],groups:[{name:'sections',label:'截面',maxRows:4,fields:[{...display,initial:1},width]}]};
  const open = async (offer=action) => {
    await reopen();
    await reply(next(), {freecad:false});
    await reply(next(), {offers:[offer],warnings:[]});
    await pick('fixture:'+offer.id);
  };
  const menus = () => [...host.querySelectorAll<HTMLSelectElement>('.native-fields select')];
  const choose = async (index:number,value:string) => {
    const menu = menus()[index];
    await act(async()=>{
      menu.value = value;
      menu.dispatchEvent(new Event('change',{bubbles:true}));
    });
  };
  setLangResolver(()=>'zh');
  await open({...action,id:'required',fields:[{...display,initial:-1}],groups:[]});
  check(!settings().open && menus()[0].required && !menus()[0].value,'required choice starts unset inside collapsed settings');
  await save();
  check(settings().open && !menus()[0].validity.valid && !calls.length && !secondary(),'invalid choice opens settings without saving');
  await choose(0,'2');
  await save();
  const selected = next();
  check(JSON.parse(selected.body!).parameters.display===2,'required choice reaches project save');
  await reply(selected,{path:'exports/choice.step',name:'choice.step'});
  await open();
  await expand();
  check(menus()[0].labels?.[0].firstChild?.textContent==='骨架显示' && menus()[0].selectedOptions[0].text==='轴线和外框'
    && menus()[1].value==='1' && !!host.querySelector('.native-fields input[type=number]'), 'label, defaults and numeric input');
  await choose(0,'1');
  await choose(1,'2');
  await act(async()=>host.querySelector<HTMLButtonElement>('.native-group-heading button')!.click());
  check(menus()[2].value==='1', 'added row starts with its own default');
  await choose(2,'0');
  setLangResolver(()=>'en');
  await open();
  await expand();
  check(submit().innerText==='Export locally' && more()?.getAttribute('aria-label')==='More export actions' && !secondary(), 'English primary and save overflow');
  check(has('Add row') && menus().map(menu=>menu.value).join(',')==='1,2,0', 'independent choices survive reopen and locale change');
  setLangResolver(()=>'zh');
  await save();
  const call = next();
  log.textContent += 'Mock fetch ' + call.url + ' ' + call.body + '\n';
  const {parameters} = JSON.parse(call.body!);
  check(parameters.display===1 && parameters.width===2.5 && parameters.sections[0].display===2
    && parameters.sections[1].display===0 && parameters.sections[1].width===2.5, 'numeric choice payload');
  check(menus().every(menu=>menu.disabled), 'choices disabled during export');
  await reply(call, {path:'exports/example.CATPart',name:'example.CATPart'});
  check(menus().every(menu=>!menu.disabled && menu.getBoundingClientRect().width>0)
    && [...host.querySelectorAll('.native-fields,.native-group-row')].every(row=>row.scrollWidth<=row.clientWidth), 'enabled fields fit available width');
}
async function testRoutes() {
  setLangResolver(()=>'zh');
  const part = {provider:'coserve-catia',format:'CATPart',source:true,token:'local-token',id:'history',label:'CATIA · 按建模历史重建',detail:'STEP 不保留原始约束和参数。'};
  const frame = {...part,id:'reference-frames',label:'CATIA · 参考骨架',fields:[{name:'display',label:'骨架显示',initial:1,choices:[{value:1,label:'仅轴线'}]}]};
  const extra = [{...part,source:false,id:'skeleton',label:'新建骨架',detail:''},{...part,id:'other',format:'zip',label:'装配 ZIP',detail:''},
    {...part,provider:'other',id:'convert',label:'其他插件',detail:''}];
  const both = {...enabled,catpartConfigured:true,catpartKind:'solid',referenceSkeleton:true};
  const unavailable = (value:string) => [...routes().options].find(o=>o.value===value)!.disabled;
  const box = () => host.querySelector<HTMLInputElement>('.export-skeleton input[type=checkbox]')!;
  const panel = () => host.querySelector<HTMLElement>('.export-options')!;
  const open = async (status:object, offers:object[])=>{
    await reopen();
    await reply(next(),status);
    await reply(next(),{offers,warnings:[]});
    await pick('CATPart');
  };
  await open({freecad:false,catpartConfigured:false},extra);
  check(submit().disabled && has('内置写入未配置') && ['coserve-catia:skeleton','coserve-catia:other','other:convert'].every(value=>[...format().options].some(o=>o.value===value)) && !panel().innerText.includes('新建骨架'),'no route, unrelated tools only in dropdown');
  await open({freecad:false,catpartConfigured:true},[{...part,token:undefined}]);
  check(submit().disabled && has('不支持此模型') && noLocal(),'unsupported and missing token');
  await reopen();
  await reply(next(),both);
  const slowPlugin=next();
  await pick('CATPart');
  check(!submit().disabled && noLocal(),'built-in ready independently without advertising a pending plugin');
  await expand();
  await act(async()=>box().click());
  await reply(slowPlugin,{offers:[part],warnings:[]});
  check(!box().checked && !unavailable('local') && !localStorage.getItem('castudio.catpart.route'),'late discovery preserves edit without persisting preference');
  await reopen();
  await reply(next(),both);
  const delayed=next();
  await pick('CATPart');
  await act(async()=>{
    format().focus();
    const toggle = more()!;
    toggle.focus();
    // Background WebKit updates activeElement without delivering the keyboard focus event.
    if (!document.hasFocus()) toggle.dispatchEvent(new FocusEvent('focusin',{bubbles:true,relatedTarget:format()}));
  });
  check(document.activeElement===more(),'keyboard focus reaches overflow toggle');
  await act(async()=>more()!.click());
  check(document.activeElement===secondary(),'keyboard focus reaches project save');
  await act(async()=>secondary()!.click());
  const pending=next();
  await reply(delayed,{offers:[part],warnings:[]});
  check(box().checked && submit().disabled && routes().disabled,'late plugin cannot replace pending built-in request');
  await reply(pending,{error:'方向不支持'},422);
  check(has('方向不支持') && has('可改用 STEP') && !calls.length,'recovery guidance without retry');
  check(routes().value==='builtin','failed built-in retains route after late discovery (actual: '+routes().value+')');
  check(!!box(),'failed built-in keeps skeleton setting');
  await open(both,[part,frame,...extra]);
  check(routes().value==='local' && !settings().open && !panel().innerText.includes(part.detail) && format().querySelectorAll('[value=CATPart]').length===1,'one entry defaults to local, limits collapsed');
  check(panel().innerText.includes('按建模历史重建'),'history scope without provider hint');
  await expand();
  check(panel().innerText.includes(part.detail),'discoverable mode constraints');
  await chooseRoute('builtin');
  await expand();
  check(box().checked,'server skeleton default');
  await act(async()=>box().click());
  await chooseRoute('local');
  await chooseRoute('builtin');
  check(!box().checked,'per-export choice survives route changes');
  await save();
  const pendingSave=next(), body=JSON.parse(pendingSave.body!);
  check(body.referenceSkeleton===false && body.token===both.experimentalCatpart && body.format==='experimental-catpart' && routes().disabled && submit().innerText.includes('正在导出'),'explicit false, exact token and progress');
  await reply(pendingSave,{error:'写入失败'},409);
  check(has('写入失败') && !calls.length && !box().checked,'no automatic retry');
  await open({...both,referenceSkeleton:false,catpartKind:'surface'},[part]);
  await expand();
  check(!box().checked && panel().innerText.includes('曲面仅保留导出时的形状'),'remember built-in and reset skeleton');
  await act(async()=>box().click());
  await save();
  await reply(next(),{error:'曲面转换无效'},422);
  check(host.innerText.includes('曲面转换无效') && !calls.length && box().checked && !host.querySelector('[role=status] a'),'invalid surface stays visible without a retry or output');
  await chooseRoute('local');
  check(host.querySelector<HTMLElement>('[role=status]')!.innerText.includes('上次导出 · 内置写入') && !panel().innerText.includes('曲面转换无效'),'failure attributed to original route');
  await chooseRoute('builtin');
  await save();
  const surface=next();
  check(JSON.parse(surface.body!).referenceSkeleton===true,'explicit true');
  await reply(surface,{path:'exports/s.CATPart',name:'s.CATPart',catpartKind:'surface',unavailable:{Lift:'静态曲面'}});
  const result=host.querySelector<HTMLElement>('[role=status]')!;
  check(result.innerText.includes('已保存到项目：exports/s.CATPart') && !!result.querySelector('a[download="s.CATPart"]') && !result.innerText.includes('已发起下载'),'secondary confirms project save and offers download');
  check(result.innerText.includes('1 个参数未联动') && !result.innerText.includes('Lift') && result.innerText.includes('仅保留导出时的形状'),'static result, compact unlinked count');
  result.querySelector('summary')!.click();
  check(result.innerText.includes('Lift (静态曲面)'),'unlinked reason discoverable');
  // Simulated built-in receipts exercise the menu only, without invoking a writer or CATIA.
  const sheet={path:'exports/Wing.CATPart',name:'Wing.CATPart',catpartKind:'surface',linkage:'none',liveGeometry:false,
    referenceSkeleton:true,editScope:'reference-poles-only',unavailable:{Lift:'surface-rebuild-required'}};
  const referenceLinks=[
    {name:'Lift',label:'Leading edge lift',root:'WingLift',coordinates:[{u:1,v:2,axis:'Z',scale:1},{u:1,v:2,axis:'X',scale:-0.5},
      {u:1,v:2,axis:'Y',scale:0.2496150883013531}]},
    {name:'Tip',label:'Leading edge lift',root:'TipLift',coordinates:[{u:3,v:2,axis:'Y',scale:2}]},
  ];
  for (const lang of ['zh','en'] as const) {
    setLangResolver(()=>lang);
    await save();
    await reply(next(),{...sheet,referenceLinks});
    const status=host.querySelector<HTMLElement>('[role=status]')!;
    const usage=status.querySelector<HTMLDetailsElement>('.export-links')!;
    check(!usage.open && !status.innerText.includes('WingLift') && !/没有命名参数联动|未联动|No named parameter links|unlinked/.test(status.textContent)
      && status.innerText.includes(lang==='zh' ? '参数仅驱动参考控制点。曲面固定，改形需从源模型重建。'
        : 'Parameters drive only reference poles. The surface is fixed. Rebuild from source to reshape it.'),lang+' folded static surface scope');
    await click(usage.querySelector('summary')!);
    const rows=usage.querySelectorAll<HTMLDetailsElement>('.export-driver');
    check(rows.length===2 && rows[0].innerText.includes('Leading edge lift · Lift') && rows[1].innerText.includes('Leading edge lift · Tip')
      && rows[0].innerText.includes(lang==='zh' ? '1 个参考控制点' : 'Reference poles: 1'),lang+' duplicate labels and distinct pole count');
    await click(rows[0].querySelector('summary')!);
    check(rows[0].innerText.includes('f(x) · WingLift') && rows[0].innerText.includes('U1 V2 · Z × 1')
      && rows[0].innerText.includes('U1 V2 · X × -0.5') && rows[0].innerText.split('\n').includes('U1 V2 · Y × ≈0.249615')
      && status.scrollWidth<=status.clientWidth,lang+' only rounded pole factors carry an approximation mark');
    await save();
    const referenceGrid={path:['Wing'],kind:'Bezier',points:[['Root','LeadingEdge'],['TrailingEdge','Mid'],['Tip','WingEnd']]};
    await reply(next(),{...sheet,sheetKind:'experimental_spline',referenceGrid,referenceLinks,referenceUnlinked:['Twist','Camber']});
    const partial=host.querySelector<HTMLDetailsElement>('.export-links')!;
    check(!partial.open && !host.innerText.includes('Twist') && !partial.textContent.includes('surface-rebuild-required'),
      lang+' withheld reference inputs stay folded without geometry diagnostics');
    await click(partial.querySelector('summary')!);
    check(partial.querySelector<HTMLDivElement>(':scope > div')?.innerText===(lang==='zh' ? '参考控制点未联动的参数：Twist、Camber'
      : 'Unlinked reference pole inputs: Twist, Camber') && partial.querySelectorAll('.export-driver').length===2,
      lang+' only reported reference inputs are listed alongside surviving pole drivers');
    await click(partial.querySelector<HTMLElement>('.export-driver > summary')!);
    check(partial.innerText.includes('LeadingEdge · Y × ≈0.249615') && !partial.innerText.includes('U1 V2'),
      lang+' U-major reference grid supplies the searchable CATIA point name');
    await save();
    await reply(next(),{...sheet,referenceIssue:lang==='zh' ? 'unverified' : 'unsupported'});
    check(has(lang==='zh' ? '未能验证参数来源，参考骨架未联动' : 'Reference skeleton links are unavailable for this model')
      && !host.querySelector('.export-driver') && !!host.querySelector('a[download="Wing.CATPart.json"]'),lang+' unlinked reference receipt');
  }
  setLangResolver(()=>'zh');
  await act(async()=>box().click());
  await save();
  await reply(next(),{...sheet,referenceSkeleton:false,editScope:'geometry-only'});
  check(has('没有命名参数联动') && !host.querySelector('.export-driver') && has('1 个参数未联动'),'geometry-only surface retains legacy disclosure');
  await open({freecad:false,catpartConfigured:false},[part]);
  await expand();
  check(unavailable('builtin') && has('内置写入未配置') && !submit().disabled,'local fallback');
  await open(both,[part]);
  check(box().checked,'automatic fallback did not overwrite built-in');
  const withheld={...both,catpartLinksWithheld:true};
  const disclosure='仅保留当前尺寸。要联动参数，请构建并发布。';
  check(!has(disclosure) && panel().innerText.includes('实验性 · 基础实体'),'ordinary solid keeps its existing scope');
  await open(withheld,[part]);
  check(!settings().open && panel().innerText.includes(disclosure) && !submit().disabled,'withheld links visible before opening options');
  await expand();
  check(panel().innerText.split(disclosure).length===2,'withheld hint appears only once');
  await chooseRoute('local');
  check(!has(disclosure) && panel().innerText.includes('按建模历史重建'),'built-in disclosure never leaks to the plugin');
  setLangResolver(()=>'en');
  await chooseRoute('builtin');
  check(panel().innerText.includes('Current dimensions only. Build and publish to link parameters.'),'English built-in linkage disclosure');
  setLangResolver(()=>'zh');
  await open({...withheld,catpartKind:'surface'},[part]);
  check(!has(disclosure) && panel().innerText.includes('曲面仅保留导出时的形状'),'surface scope remains independent');
  await chooseRoute('local');
  await reopen();
  await reply(next(),{freecad:false,catpartConfigured:false});
  await reply(next(),{offers:[part],warnings:['插件诊断信息']});
  await expand();
  check(routes().value==='local' && unavailable('builtin') && !has('内置写入未配置') &&
    panel().innerText.includes('插件诊断信息'),'explicit local route omits unrelated writer status and keeps plugin diagnostics');
  await open({freecad:false,catpartConfigured:true},[part]);
  check(!has('内置写入不支持此模型') && !submit().disabled,'unsupported built-in does not distract from a valid local method');
  await reopen();
  await reply(next(),{error:'probe failed'},503);
  await reply(next(),{offers:[part],warnings:[]});
  check(routes().value==='local' && has('内置写入检查失败') && has(failure),'explicit local route keeps genuine probe errors');
  await open(both,[part]);
  await save();
  const local=next(), request=JSON.parse(local.body!);
  check(request.action==='history' && request.token===part.token && !('referenceSkeleton' in request),'separate plugin request');
  await reopen();
  check(noLocal() && submit().disabled && format().value==='CATPart','pending local job does not advertise an unconfirmed writer');
  await reply(next(),both);
  check(noLocal() && submit().disabled && has('正在导出'),'native probe alone cannot reveal the pending local writer');
  await reply(next(),{offers:[part],warnings:[]});
  check(routes().value==='local' && submit().disabled && has('本机 CATIA'),'live offer restores pending local writer');
  await reply(local,{error:'CATIA 已断开'},503);
  check(has('CATIA 已断开') && !calls.length && routes().value==='local','failed local export stays local');
  await reopen();
  check(noLocal() && has('CATIA 已断开') && !host.querySelector('.export-progress'),'reopen keeps failure without flashing a previous local writer or progress');
  await reply(next(),both);
  check(noLocal() && format().value==='CATPart' && !submit().disabled,'built-in restores before plugin discovery without stale local offers');
  await reply(next(),{offers:extra,warnings:[]});
  check(noLocal() && box().checked && !submit().disabled && savedRoute()==='local','lost local route hidden without overwriting preference');
  await select('updated.step');
  await reply(next(),both);
  await reply(next(),{offers:[part,frame,...extra],warnings:[]});
  await pick('CATPart');
  check(routes().value==='local' && panel().scrollWidth<=panel().clientWidth,'restored local route fits');
  await expand();
  await change(method(),frame.id);
  check(panel().innerText.includes('骨架显示') && panel().innerText.includes('不驱动实体') && !submit().disabled,'reference controls available alongside history');
  await open(both,[part,frame]);
  await expand();
  check(routes().value==='local' && method().value===frame.id && panel().innerText.includes('骨架显示'),'explicit local method survives reopening the same revision');
  await reopen();
  await reply(next(),both);
  await reply(next(),{offers:[part],warnings:[]});
  check(format().value==='CATPart' && routes().value==='local' && submit().disabled && (!more() || more()!.disabled) && panel().innerText.includes('请重新选择建模方式'),'restore CATPart but block both actions until the missing method is reselected');
  await expand();
  const placeholder = method().selectedOptions[0];
  check(!method().disabled && placeholder.disabled && placeholder.value==='' && placeholder.text==='请重新选择建模方式' &&
    [...method().options].some(o=>o.value===part.id && !o.disabled),'current method requires explicit selection');
  await change(method(),part.id);
  check(!submit().disabled && !panel().innerText.includes('请重新选择建模方式') && !calls.length,'reselecting a method enables export without launching it');
  await select('updated.step',2);
  await reply(next(),both);
  await reply(next(),{offers:[frame,part],warnings:[]});
  await pick('CATPart');
  await expand();
  check(method().value===frame.id,'new revision uses current default instead of the previous explicit method');
  await chooseRoute('builtin');
  const downloads:HTMLAnchorElement[]=[];
  await download();
  document.addEventListener('click',event=>{
    if (event.target instanceof HTMLAnchorElement) { event.preventDefault(); downloads.push(event.target); }
  },{once:true,capture:true});
  await reply(next(),{path:'exports/saved.CATPart',name:'saved.CATPart'});
  const output = new URL('api/projects/test/file?path=exports%2Fsaved.CATPart',document.baseURI);
  check(downloads.length===1 && downloads[0].download==='saved.CATPart' && downloads[0].href===output.href && !calls.length,'download uses project output only');
  const confirmation = host.querySelector<HTMLElement>('.export-message[role=status]')!;
  check(confirmation.innerText.includes('已发起下载 saved.CATPart') && !confirmation.innerText.includes('已保存到项目'),'primary confirms download by filename');
  await select('mixed.step');
  await reply(next(),both);
  await reply(next(),{offers:[{...part,fields:[{name:'historyEdgeTolerance',label:'历史重建实体的边线采样容差 (mm，最大 0.001)',initial:0.0001}]},frame,...extra],warnings:[]});
  await pick('CATPart');
  await chooseRoute('local');
  const advanced=settings();
  check(!advanced.open && !submit().disabled && !panel().innerText.includes('采样容差'),'history settings collapsed with primary action ready');
  await expand();
  const tolerance=advanced.querySelector('input')!;
  check(tolerance.value==='0.0001' && advanced.innerText.includes(part.detail),'unchanged tolerance and constraints accessible');
  await act(async()=>{
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(tolerance,'');
    tolerance.dispatchEvent(new Event('input',{bubbles:true}));
  });
  advanced.open=false;
  await download();
  check(advanced.open && !calls.length && !tolerance.validity.valid,'invalid hidden setting revealed before export');
  await act(async()=>{
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(tolerance,'0.0001');
    tolerance.dispatchEvent(new Event('input',{bubbles:true}));
  });
  advanced.open=false;
  const hint='重放历史，保留可编辑特征', caution='当前会话只读，请另存为。';
  const archive={...extra[1],hint:'按零件重建装配',caution:'修改零件会影响所有实例。'};
  const ruled={...part,id:'ruled',label:'拉伸曲面',hint:' ',caution:' '};
  await select('surface.step');
  await reply(next(),both);
  await reply(next(),{offers:[{...part,hint,caution},ruled,archive],warnings:[caution,'插件诊断信息']});
  await pick('CATPart');
  check(!settings().open && panel().innerText.includes(hint) && panel().innerText.includes(caution) &&
    !panel().innerText.includes('按建模历史重建') && !panel().innerText.includes('插件诊断信息') &&
    !settings().textContent.includes(caution) && settings().textContent.includes('插件诊断信息'),'selected scope and single caution above export');
  await expand();
  await change(method(),ruled.id);
  check(!method().querySelector('optgroup'),'one surface choice leaves the mixed method list flat');
  settings().open=false;
  check(panel().innerText.includes('可编辑截面和拉伸长度') && !panel().innerText.includes(hint) &&
    panel().querySelectorAll('.export-scope').length===1 && !panel().querySelector('.export-notice'),'ruled fallback without blank caution');
  await pick('coserve-catia:other');
  check(panel().innerText.includes(archive.hint) && panel().innerText.includes(archive.caution) &&
    !panel().innerText.includes(caution) && panel().scrollWidth<=panel().clientWidth,'native action scope fits');
  await pick('step');
  check(!panel().childElementCount,'ordinary format clears native scope and settings');
  await pick('CATPart');

  const ids=['surface-native','conic-blend','surface-driven','surface-regions','control-net','rebuild-net','surface-edit',
    'arc-travel','future-mode','reference-frames','record-frames'];
  const surfaces=ids.map(id=>({...part,id,label:'CATIA · '+id,hint:id==='future-mode'?'插件自定义方式':
    id==='conic-blend'?'原生圆锥截面 · 尺寸联动':''}));
  await select('blend.step');
  await reply(next(),both);
  await reply(next(),{offers:surfaces,warnings:[]});
  await pick('CATPart');
  const hintText=()=>panel().querySelector('.export-scope')?.textContent;
  check(!settings().open && method().value===ids[0] && hintText()==='原生特征，可编辑截面',
    'first provider method and native hint stay visible with options closed');
  await expand();
  check([...method().options].map(o=>o.value).join()===ids.join() &&
    method().querySelector('option[value="conic-blend"]')?.parentElement===method().querySelector('optgroup') &&
    [...method().querySelectorAll('optgroup')].map(g=>g.label).join('|')===
      '原生特征|导入几何|完整控制网与插件重建|导入几何|原生特征|辅助参考' &&
    method().querySelector('option[value="future-mode"]')?.parentElement===method(),
    'surface groups preserve interleaved order, unknown methods and separate reference actions');
  for (const [id,expected] of [
    ['conic-blend','原生圆锥截面 · 尺寸联动'],
    ['surface-driven','导入基面，关联尺寸驱动整面'],['surface-regions','导入基面，关联尺寸分区驱动'],
    ['surface-edit','仅导入外形，可逐面缩放'],['future-mode','插件自定义方式'],['arc-travel','弧形截面固定，仅联动拉伸行程'],
  ]) {
    await expand();
    await change(method(),id);
    settings().open=false;
    check(hintText()===expected && !submit().disabled,id+' selected scope stays visible when collapsed');
  }
  await reopen();
  await reply(next(),both);
  await reply(next(),{offers:surfaces.map(o=>o.id==='arc-travel'?{...o,hint:'指定行程提示'}:o),warnings:[]});
  check(method().value==='arc-travel' && hintText()==='指定行程提示','reopening restores the method and prefers its provider hint');
  for (const lang of ['zh','en'] as const) {
    setLangResolver(()=>lang);
    const zh = lang==='zh';
    const label = zh ? '共边控制点' : 'Seam poles';
    const independent = zh ? '独立编辑' : 'Independent';
    const linked = zh ? '相切联动（2 条）' : 'Link 2 seams';
    const trim = {name:'trimTolerance',label:zh ? '裁剪边界容差 (mm)' : 'Trim tolerance (mm)',initial:0.0001};
    const field = {name:'seamMode',label,initial:0,choices:[{value:0,label:independent},{value:1,label:linked}]};
    await select(`seams-${lang}.step`);
    await reply(next(),both);
    const offers = ['surface-native','control-net','rebuild-net'].map(id=>({
      ...part,id,label:'CATIA · '+id,token:`sheet-${lang}`,fields:id==='rebuild-net' ? [trim] : [trim,field],
    }));
    await reply(next(),{offers,warnings:[]});
    await pick('CATPart');
    check(!settings().open && !panel().innerText.includes(label),lang+' seam options start folded');
    await expand();
    const driver = {name:'Lift',root:'Height',targets:[{point:'Left',axes:['Z']}]};
    for (const {id} of offers) {
      await change(method(),id);
      const rebuild = id==='rebuild-net', native = id==='surface-native';
      const mode = settings().querySelector<HTMLSelectElement>('.native-fields select');
      const cue = lang+' '+id;
      check(rebuild ? !mode : mode?.labels?.[0].firstChild?.textContent===label && mode.value==='0'
        && mode.selectedOptions[0].text===independent && mode.getBoundingClientRect().width>0,cue+' seam field and default');
      const surfaceUses = [{patch:1,kind:'Bezier',role:native ? 'native-control' : 'rebuild-control',drivers:[driver]}];
      for (const active of [false,true]) {
        if (active && !rebuild) {
          await change(mode!,'1');
          check(mode!.selectedOptions[0].text===linked,cue+' linked seam option');
        }
        await save();
        const call = next();
        const body = JSON.parse(call.body!);
        check(body.action===id && body.parameters.trimTolerance===trim.initial
          && (rebuild ? !('seamMode' in body.parameters) : body.parameters.seamMode===Number(active)),
          cue+' seamMode payload '+active);
        await reply(call,{path:'exports/sheet.CATPart',name:'sheet.CATPart',method:id,surfaceUses,
          tangentPoleCount:active ? 5 : undefined});
        const status = host.querySelector<HTMLElement>('.export-message[role=status]')!.innerText;
        check(active ? status.includes(zh ? '5 个共边控制点随两侧移动。' : '5 seam poles follow both sides.')
          : !status.includes(zh ? '共边控制点' : 'seam pole'),cue+' dependent pole count '+active);
        check(status.includes(zh ? '圆锥曲线' : 'individual conic poles')===(native && active)
          && status.includes(zh ? '需用插件重建' : 'rebuild the surface with the plugin')===!native,cue+' editing limits '+active);
      }
    }
  }
  setLangResolver(()=>'zh');
  const managed={...both,catpartBundled:true,referenceSkeleton:false};
  await open(managed,[]);
  await expand();
  check(has('基础实体') && has('支持竖直圆孔') && !panel().textContent.includes('CATIA 实测') && !has(experimental),'managed basic solids keep pre-export scope concise');
  await save();
  await reply(next(),{name:'part.CATPart',path:'exports/part.CATPart',catpartKind:'solid',linkage:'complete',
    parameterLinks:{linked:[{name:'Width',root:'Width'}],unbound:[]},
    historyFeatures:[{step:1,kind:'pad',treeName:'Pad',label:'Pad',sourceId:'base',placements:[],driverInputs:[{name:'Width',formula:'#1_'}]}]});
  check(has('未在 CATIA 中复核。') && !has('未经 CATIA 实测'),'managed solid shows verification status once on success');
  await open({...managed,catpartKind:'surface'},[]);
  await expand();
  check(has('曲面仅保留导出时的形状') && !has(experimental) && !has('支持竖直圆孔'),'managed static sheet scope');
  await save();
  await reply(next(),{name:'sheet.CATPart',path:'exports/sheet.CATPart',catpartKind:'surface'});
  const sheetStatus=host.querySelector<HTMLElement>('.export-message')!.innerText;
  check(sheetStatus.split('曲面仅保留导出时的形状').length===2 && sheetStatus.split('未在 CATIA 中复核。').length===2,'managed sheet gives each limitation once');
  await open({...managed,catpartBundled:undefined,catpartKind:'surface'},[]);
  await expand();
  check(has('实验性写入'),'development surface keeps warning');
  await open(both,[part]);
  await chooseRoute('local');
  await expand();
  await change(method(),part.id);
  const proof={route:'native-intersections',rawStep:'failed',toleranceMm:0.0001,curveCount:2,sampleCount:13,nativeToSourceMm:0.0001,sourceToNativeMm:0};
  const nativeFile={name:'part.CATPart',path:'exports/part.CATPart'};
  const verifiedNote='CATIA 回导 STEP 仍超差。';
  await save();
  await reply(next(),{...nativeFile,boundaryVerification:proof});
  const statusText = () => host.querySelector<HTMLElement>('.export-message')!.innerText;
  check(statusText().includes('原生边复核通过。'+verifiedNote) && !statusText().includes('0.0001') &&
    !!host.querySelector('a[download="part.CATPart.json"]'),'legacy proof retains the raw STEP warning without implying a sampling tolerance');
  const strict={boundaryMm:0.0001,interiorMm:0.0001};
  const samplingTolerance={boundaryMm:0.001,interiorMm:0.0001};
  await save();
  await reply(next(),{...nativeFile,samplingTolerance});
  check(has('采样容差为边界 0.001 mm、面内 0.0001 mm。') && !has(verifiedNote) &&
    !!host.querySelector('a[download="part.CATPart.json"]'),'custom limits alone give a receipt and distinguish both tolerances');
  await save();
  await reply(next(),{...nativeFile,samplingTolerance:strict});
  check(!has('采样容差为') && !has(verifiedNote) && !!host.querySelector('a[download="part.CATPart.json"]'),'strict limits alone make no verification claim');
  await save();
  await reply(next(),{...nativeFile,samplingTolerance,boundaryVerification:proof});
  check(!has(verifiedNote),'contradictory limits cannot support a native edge claim');
  for (const boundaryVerification of [undefined,{...proof,sampleCount:0},{...proof,sourceToNativeMm:0.00011}]) {
    await save();
    await reply(next(),{...nativeFile,boundaryVerification});
    check(!has(verifiedNote),'missing or invalid proof has no success note');
  }
  setLangResolver(()=>'en');
  await save();
  await reply(next(),{...nativeFile,samplingTolerance:{boundaryMm:0.0001,interiorMm:0.0005}});
  check(has('Sampling tolerances were 0.0001 mm at boundaries and 0.0005 mm on face interiors.') &&
    !has('Native edges passed'),'English interior tolerance is distinct from boundary tolerance');
  await save();
  await reply(next(),{...nativeFile,boundaryVerification:proof,samplingTolerance:strict});
  check(has('Native edges passed the 0.0001 mm check. STEP re-exported from CATIA still exceeds tolerance.'),'English native boundary note');
  setLangResolver(()=>'zh');
}
async function testUnsupportedProfile() {
  preferences.clear();
  setLangResolver(()=>'zh');
  const unsupported={freecad:false,catpartConfigured:true,unsupportedProfile:true};
  const warning='内置写入暂不支持这组轮廓拉伸';
  const message='圆弧显示所需的顶点过多。请减少孔数或简化圆形轮廓。也可直接使用 STEP。';
  const limited={...unsupported,catpartRefusal:{code:'display-rank',message,alternatives:['STEP']}};
  const part={provider:'coserve-catia',id:'history',label:'按建模历史重建',source:true,token:'local',detail:''};
  const builtinDisabled=()=>routes().querySelector<HTMLOptionElement>('option[value="builtin"]')!.disabled;
  await select('profile.step');
  await toggle();
  await reply(next(),unsupported);
  await reply(next(),empty);
  await pick('CATPart');
  check(noLocal() && !routes() && !settings() && submit().disabled && host.innerText.includes(warning)
    && !has('内置写入不支持此模型'),'unsupported profile explains refusal without empty controls');
  for (const catpartRefusal of [limited.catpartRefusal,
    {code:'source-mismatch',message:'STEP 与建模记录不一致。请重新构建后导出。',alternatives:[]}]) {
    await reopen();
    await reply(next(),{...unsupported,catpartRefusal});
    await reply(next(),empty);
    await pick('CATPart');
    check(noLocal() && !routes() && submit().disabled && !settings() && !has(warning)
      && host.innerText.split(catpartRefusal.message).length===2 && !has(catpartRefusal.code)
      && has('也可直接使用 STEP。')===!!catpartRefusal.alternatives.length,
      'one specific refusal with only the supplied recovery and no plugin route: '+catpartRefusal.code);
  }
  await reopen();
  await reply(next(),unsupported);
  const diagnostic='Other exporter: CATIA probe failed\ntrace: fixture';
  await reply(next(),{offers:[],warnings:[diagnostic]});
  await pick('CATPart');
  check(noLocal() && submit().disabled && !settings().open && host.innerText.includes('选项与提示') && !host.innerText.includes('Other exporter')
    && host.innerText.split(warning).length===2,'unattributed plugin diagnostics do not replace or duplicate the profile reason');
  await expand();
  check(settings().textContent.includes(diagnostic),'unattributed warning remains available in options');
  const session='无法确认当前会话中的 CATIA 连接。请在同一 Windows 登录会话中，以相同权限级别运行两个程序。';
  const failed={offers:[],warnings:['Other exporter unavailable',session],actionFailures:[
    {provider:'other',warningIndex:0},{provider:'coserve-catia',warningIndex:1},
  ]};
  await reopen();
  await reply(next(),unsupported);
  await reply(next(),failed);
  await pick('CATPart');
  check(noLocal() && submit().disabled && !settings().open && host.innerText.includes(session)
    && !host.innerText.includes(failed.warnings[0]) && host.innerText.includes(warning)
    && !settings().textContent.includes(session) && settings().textContent.includes(failed.warnings[0]),
    'only the CATIA session failure is visible once alongside the unsupported profile');
  await reopen();
  await reply(next(),enabled);
  await reply(next(),failed);
  await pick('CATPart');
  check(noLocal() && !submit().disabled && !host.innerText.includes(session) && settings().textContent.includes(session),
    'working built-in route keeps provider failures in options');
  await reopen();
  await reply(next(),limited);
  await reply(next(),{offers:[part],warnings:[]});
  await pick('CATPart');
  await expand();
  check(routes().value==='local' && builtinDisabled() && !submit().disabled && !has(warning) && !has(message),
    'available local route hides the profile warning even with options expanded');
  await reopen();
  await reply(next(),enabled);
  await reply(next(),{offers:[part],warnings:[]});
  await pick('CATPart');
  await chooseRoute('builtin');
  await reopen();
  await reply(next(),limited);
  await reply(next(),{offers:[part],warnings:[]});
  await pick('CATPart');
  check(!host.innerText.includes(message),'working local fallback keeps the built-in refusal collapsed');
  await expand();
  check(routes().value==='local' && builtinDisabled() && !submit().disabled && savedRoute()==='builtin' && host.innerText.includes(message) && !has(warning),
    'local fallback explains the unsupported profile without replacing the built-in preference');
  await toggle();
}

async function testBoreDrivers() {
  preferences.clear();
  setLangResolver(()=>'zh');
  await select('bores.step');
  await toggle();
  await reply(next(),{freecad:false});
  await reply(next(),{offers:[{provider:'coserve-catia',id:'bored-solid',label:'重建孔',source:true,token:'current',detail:''}],warnings:[]});
  await pick('CATPart');
  const blind={boreKind:'blind',diameterMm:8,floorDepthMm:7,entryOffsetMm:1,fixedDepthMm:8};
  const bore=(treeName:string,parameter?:string)=>({...blind,treeName,
    diameterDriver:parameter ? {parameter,value:8,scale:1,offset:0,featureId:'same-cut'} : undefined});
  const reconstructedBores=[bore('A','Supply'),bore('B','Return'),bore('C','Supply'),bore('Manual')];
  const parameterLinks={linked:[{name:'Supply',root:'Bore_001'},{name:'Return',root:'Bore_002'}],unbound:['Depth']};
  const result={path:'exports/bores.CATPart',name:'bores.CATPart',parameterLinks,reconstructedBores};
  const receipt=()=>{
    const links=host.querySelectorAll<HTMLAnchorElement>('.export-message a[download="bores.CATPart.json"]');
    return links.length===1 && links[0].innerText==='下载导出回执（JSON）' && new URL(links[0].href).searchParams.get('path')===result.path+'.json';
  };
  await save();
  await reply(next(),result,201);
  const usage=host.querySelector<HTMLDetailsElement>('.export-links')!;
  check(receipt() && !usage.open && has('逐孔手动调整盲孔深度') && !has('特征映射'),'mixed bores expose one receipt without fabricated history');
  await click(usage.querySelector('summary')!);
  const rows=[...usage.querySelectorAll<HTMLElement>('.export-driver small')].map(row=>row.innerText);
  check(rows.join('|')==='孔径：A、C|孔径：B' && !usage.textContent.includes('Manual') && has('未联动：Depth')
    && has('源码参数：Supply') && has('Bore_002') && !has('未经 CATIA 实测'),'only proven diameter names group equal holes on one cut');
  check(has('定位盲孔 (4)') && has('Manual') && has('实际孔深 7 mm · 起始偏移 1 mm') && has('CATIA 总行程 8 mm'),
    'manual and driven blind holes keep physical depth distinct from cutter travel');
  for (const holes of [[bore('A','Supply'),bore('B')],[...reconstructedBores,bore('D','Unknown')]]) {
    await save();
    await reply(next(),{...result,reconstructedBores:holes});
    check(has('Supply → Bore_001') && has('Return → Bore_002') && !has('导出时用途'),'missing or unmatched bore proof retains roots only');
  }
  // Mock export previews only. The plugin supplies wallCount for a proven cutter.
  const through={treeName:'Pivot.1',boreKind:'through',fixedDepthMm:48,diameterDriver:bore('Pivot.1','Supply').diameterDriver};
  const holes=[{...through,wallCount:3},{...through,treeName:'Pivot.2'},
    {...through,treeName:'Pivot.3',boreKind:'local-through',localSegment:true},bore('Seat','Return')];
  for (const lang of ['zh','en'] as const) {
    setLangResolver(()=>lang);
    await save();
    await reply(next(),{...result,reconstructedBores:holes},201);
    const mapping=host.querySelector<HTMLDetailsElement>('.export-links')!;
    const cue=lang==='zh' ? '同一刀具贯穿 3 道壁' : 'one cutter through 3 separate walls';
    check(!mapping.open && !host.innerText.includes(cue),lang+' multi-wall cue stays collapsed');
    await click(mapping.querySelector('summary')!);
    const roles=[...mapping.querySelectorAll<HTMLElement>('.export-driver small')].map(row=>row.innerText);
    check(roles.join('|')===(lang==='zh' ? `孔径：Pivot.1（${cue}）、Pivot.2、Pivot.3|孔径：Seat`
      : `Diameter: Pivot.1 (${cue}), Pivot.2, Pivot.3|Diameter: Seat`),lang+' one cutter annotates only its own hole on a shared driver');
  }
  setLangResolver(()=>'zh');
  const source=(label:string)=>({cut:{id:'cut-'+label,op:'cut',label},cutter:{id:'tool-'+label,op:'cylinder'},toolTransforms:[],resultTransforms:[]});
  const recess={...bore('Upper','Return'),seatRole:'recess',seatMate:3,boreSource:source('精加工'),
    depthDriver:{featureId:'cut-精加工',toolOrdinal:2,parameter:'TravelInput',value:3,scale:2,offset:2,depth:8}};
  const pilot={...through,treeName:'通孔',seatRole:'through',seatMate:1,boreSource:source('auto::cut:1')};
  const seats={...result,reconstructedBores:[recess,{...through,treeName:'Other'},pilot],
    parameterLinks:{linked:[parameterLinks.linked[1],{name:'TravelInput',label:'切深控制',root:'孔尺寸\\柱形沉孔深度（共享）'},parameterLinks.linked[0]],unbound:[]}};
  await save();
  await reply(next(),seats,201);
  const depthUsage=host.querySelector<HTMLDetailsElement>('.export-links')!;
  const locator=host.querySelector<HTMLDetailsElement>('div.export-mapping > details')!;
  check(!depthUsage.open && !locator.open && !has('手动调整') && !host.innerText.includes('切深控制'),'driven seats keep the main panel compact');
  await click(depthUsage.querySelector('summary')!);
  const inputs=[...depthUsage.querySelectorAll<HTMLElement>('.export-driver summary')];
  check(inputs.map(el=>el.innerText).join('|')==='Bore_002|柱形沉孔深度（共享）|Bore_001' && !depthUsage.innerText.includes('Upper'),
    'grouped inputs show only leaf names until expanded');
  for (const input of inputs) await click(input);
  check(['孔尺寸\\柱形沉孔深度（共享）','切深控制','源码参数：TravelInput','孔径：Upper','沉孔深度：Upper','孔径：Other、通孔'].every(text=>depthUsage.innerText.includes(text)),
    'exact roots, source labels and use scope remain available');
  await click(locator.querySelector('summary')!);
  check(['位置独立','沉孔配对 (1)','通孔 ↔ Upper · 深7 mm'].every(text=>locator.innerText.includes(text)) &&
    !/Other|起始偏移|深度输入/.test(locator.innerText) && !/定位盲孔|通孔（通孔）|auto::cut/.test(host.innerText),
    'nonadjacent mates occupy one line without generated ids or repeated roles');
  await click(locator.querySelector('details > details > summary')!);
  check(['深度输入 柱形沉孔深度（共享） = 3 mm','起始偏移 1 mm','CATIA 总行程 8 mm'].every(text=>locator.innerText.includes(text)),
    'pair disclosure separates engineering input, entry offset and travel');
  setLangResolver(()=>'en');
  await save();
  await reply(next(),{...seats,reconstructedBores:[{...recess,diameterDriver:undefined},bore('Manual'),{...pilot,diameterDriver:undefined}],
    parameterLinks:{linked:[seats.parameterLinks.linked[1]],unbound:[]}},201);
  const mixed=host.querySelector<HTMLDetailsElement>('div.export-mapping > details')!;
  await click(mixed.querySelector('summary')!);
  check(has('Unlinked blind depths') && has('Counterbore depth: Upper') && !has('Diameter:') &&
    mixed.innerText.includes('通孔 ↔ Upper · Depth 7 mm') && has('Locate blind holes (1)'),
    'depth-only links keep pairs separate from manual blind holes');
  for (const lang of ['zh','en'] as const) {
    setLangResolver(()=>lang);
    await save();
    await reply(next(),{path:result.path,name:result.name,method:'bored-solid',reconstructedBores:[
      {...pilot,seatMate:2,diameterDriver:undefined},{...recess,seatMate:1,diameterDriver:undefined,depthDriver:undefined}]},201);
    const pairs=host.querySelector<HTMLDetailsElement>('div.export-mapping > details')!;
    const hint=lang==='zh' ? '孔径和沉深可逐孔手动调整，CATIA 孔限位 = 沉深 + 起始偏移。' : 'Edit each diameter and depth manually (CATIA hole limit = counterbore depth + entry offset).';
    check(!pairs.open && host.innerText.split(hint).length===2 && !host.querySelector('.export-driver'),lang+' manual pair has one edit hint and no input roots');
    await click(pairs.querySelector('summary')!);
    check(pairs.innerText.includes(lang==='zh' ? '通孔 ↔ Upper · 深7 mm' : '通孔 ↔ Upper · Depth 7 mm') &&
      !/位置独立|Positions are independent|未联动|Unlinked|深度输入|Depth input/.test(host.textContent),
      lang+' manual pair shows physical depth without positioning or driver claims');
    await click(pairs.querySelector('details > details > summary')!);
    check(pairs.innerText.includes(lang==='zh' ? '起始偏移 1 mm · CATIA 孔限位 8 mm' : 'Entry offset 1 mm · CATIA hole limit 8 mm'),
      lang+' manual CATIA limit includes entry offset above the physical depth');
  }
  setLangResolver(()=>'zh');
  const term=(name:string,scale:number)=>({name,unit:'mm',value:5,scale});
  const located=(step:number,name:string)=>[
    {...pilot,treeName:'H'+step,seatMate:step+1,positionSketch:'Axis '+step,
      positionDriver:{featureId:'cut-auto::cut:1',x:{terms:[term('Shift',1),term(name,-1)],offset_mm:20},y:term(name,1)}},
    {...recess,treeName:'R'+step,seatMate:step,positionSketch:'Seat '+step,
      positionDriver:{featureId:'cut-精加工',toolOrdinal:2,x:term(name,1),y:{terms:[term('Shift',-1),term(name,1)],offset_mm:20}}},
  ];
  const positioned={...seats,parameterLinks:{linked:[...seats.parameterLinks.linked,
    {name:'Shift',root:'Location\\Slide'},{name:'Left',root:'Left group\\Offset'},{name:'Right',root:'Right group\\Offset'}],unbound:[]},
    reconstructedBores:[...located(1,'Left'),...located(3,'Right'),{...pilot,seatMate:6},{...recess,seatMate:5}]};
  for (const lang of ['zh','en'] as const) {
    setLangResolver(()=>lang);
    await save();
    await reply(next(),positioned,201);
    const uses=host.querySelector<HTMLDetailsElement>('details.export-links')!;
    const pairs=host.querySelector<HTMLDetailsElement>('div.export-mapping > details')!;
    check(!uses.open && !pairs.open && !/Slide|未联动|Unlinked/.test(host.innerText),lang+' nominal position previews stay collapsed without warnings');
    await click(uses.querySelector('summary')!);
    const rows=[...uses.querySelectorAll<HTMLElement>('.export-driver')].slice(-3);
    check(rows[0].innerText.includes(lang==='zh' ? '位置 · 2 对孔' : 'Position · 2 pairs') &&
      rows.slice(1).every(row=>row.innerText.includes(lang==='zh' ? '位置 · 1 对孔' : 'Position · 1 pair')),
      lang+' counts distinct pairs per source, not axes or sketches');
    for (const row of rows) await click(row.querySelector('summary')!);
    check(['Location\\Slide','Axis 1 (X) ↔ Seat 1 (Y)','Axis 3 (X) ↔ Seat 3 (Y)'].every(s=>rows[0].innerText.includes(s)) &&
      rows[1].innerText.includes('Left group\\Offset') && rows[1].innerText.includes('Axis 1 (X/Y) ↔ Seat 1 (X/Y)') &&
      !rows[1].innerText.includes('Axis 3') && rows[2].innerText.includes('Right group\\Offset') && !rows[2].innerText.includes('Axis 1'),
      lang+' equal inputs keep separate sketch scopes and signed projections');
    await click(pairs.querySelector('summary')!);
    for (const summary of pairs.querySelectorAll<HTMLElement>('details > details > summary')) await click(summary);
    check(!/位置独立|Positions are independent/.test(pairs.innerText) &&
      pairs.innerText.includes(lang==='zh' ? '位置：Slide、Left group\\Offset' : 'Position: Slide, Left group\\Offset') &&
      pairs.innerText.includes(lang==='zh' ? '位置：未联动' : 'Position: Unlinked') &&
      pairs.innerText.includes(lang==='zh' ? '所列位置参数' : 'listed position inputs'),lang+' mixed pairs identify sites without position links');
    const projected=[...located(1,'Rise'),...located(3,'Rise'),...located(5,'Gauge')].map((b,i)=>{
      const name=i<4 ? 'Rise' : 'Gauge';
      return {...b,positionDriver:{...b.positionDriver,x:term(name,0.6),y:term(name,0.8)}};
    });
    await save();
    await reply(next(),{...seats,reconstructedBores:projected,parameterLinks:{linked:[...seats.parameterLinks.linked,
      {name:'Rise',root:'孔定位\\上排纵向偏移（共享）'},{name:'Gauge',root:'孔定位\\下排横向定位量'}],unbound:['Span']}},201);
    const conflict=host.querySelector<HTMLDetailsElement>('details.export-links')!;
    check(!conflict.open && host.innerText.includes(lang==='zh' ? '未联动：Span。' : 'Unlinked: Span. '),
      lang+' rejected source is visible before opening the receipt');
    await click(conflict.querySelector('summary')!);
    const linked=[...conflict.querySelectorAll<HTMLElement>('.export-driver')].slice(-2);
    for (const row of linked) await click(row.querySelector('summary')!);
    check(conflict.innerText.includes(lang==='zh' ? '仅所列位置参数联动。X/Y 表示位移在草图局部轴上的投影。' :
      'Only listed position inputs are linked. X/Y show motion projected onto local sketch axes.') &&
      !conflict.innerText.includes('Span') && linked[0].innerText.includes('Axis 3 (X/Y) ↔ Seat 3 (X/Y)') &&
      !linked[0].innerText.includes('Axis 5') && linked[1].innerText.includes('Axis 5 (X/Y) ↔ Seat 5 (X/Y)'),
      lang+' local projections stay scoped to surviving inputs');
  }
  const port={treeName:'Port',boreKind:'through',fixedDepthMm:30,positionSketch:'Port sketch',boreSource:source('port'),
    positionDriver:{featureId:'cut-port',standalone:true,y:term('Shift',-2)}};
  const pocket={...blind,treeName:'Socket',positionSketch:'Socket sketch',boreSource:{...source('socket'),toolOrdinal:3},
    positionDriver:{featureId:'cut-socket',standalone:true,toolOrdinal:3,x:term('Inset',1),y:term('Inset',0.5)}};
  const standaloneLinks=[{name:'Shift',root:'Location\\Slide'},{name:'Inset',root:'Location\\Inset'}];
  for (const lang of ['zh','en'] as const) {
    setLangResolver(()=>lang);
    await save();
    await reply(next(),{...result,parameterLinks:{linked:standaloneLinks,unbound:['Rejected']},reconstructedBores:[port,pocket]},201);
    const singles=host.querySelector<HTMLDetailsElement>('details.export-links')!;
    check(!singles.open && has('Rejected') && !has('Counterbore pairs') && !has('沉孔配对'),lang+' standalone positions keep the receipt collapsed without a pair');
    await click(singles.querySelector('summary')!);
    const rows=[...singles.querySelectorAll<HTMLElement>('.export-driver')];
    check(rows.length===2 && rows.every(row=>row.querySelector('small')?.innerText===(lang==='zh' ? '位置 · 1 个独立孔' : 'Position · 1 standalone hole')),
      lang+' equal-valued through and blind inputs each count one site');
    for (const row of rows) await click(row.querySelector('summary')!);
    check(rows[0].innerText.includes('Port · Port sketch (Y)') && !rows[0].innerText.includes('Socket') &&
      rows[1].innerText.includes('Socket · Socket sketch (X/Y)') && !rows[1].innerText.includes('Port'),lang+' standalone scopes retain local axes');
    await save();
    await reply(next(),{...positioned,reconstructedBores:[...positioned.reconstructedBores,port,
      {...pocket,positionDriver:{...pocket.positionDriver,x:term('Shift',1),y:undefined}}]},201);
    const mixedUses=host.querySelector<HTMLDetailsElement>('details.export-links')!;
    await click(mixedUses.querySelector('summary')!);
    const shared=[...mixedUses.querySelectorAll<HTMLElement>('.export-driver')].find(row=>row.innerText.includes('Slide'))!;
    check(shared.querySelector('small')?.innerText===(lang==='zh' ? '位置 · 2 对孔 + 2 个独立孔' : 'Position · 2 pairs + 2 standalone holes'),
      lang+' one shared root reports pair and standalone counts once');
    await click(shared.querySelector('summary')!);
    check(['Axis 1 (X)','Seat 3 (Y)','Port sketch (Y)','Socket sketch (X)'].every(s=>shared.innerText.includes(s)),lang+' mixed root lists both sketches and both standalone projections');
  }
  setLangResolver(()=>'zh');
  for (const invalid of [{seatRole:'through'},{seatMate:2},{localSegment:true},{wallCount:2},{boreSource:undefined},{boreSource:source('other')},
    {positionDriver:{featureId:'cut-port',y:term('Shift',-2)}},{positionDriver:{...port.positionDriver,standalone:false}}]) {
    await save();
    await reply(next(),{...result,parameterLinks:{linked:standaloneLinks.slice(0,1),unbound:[]},reconstructedBores:[{...port,...invalid}]},201);
    check(!has('独立孔') && has('Shift → Location\\Slide'),'unsupported or incomplete positions never become standalone sites');
  }
  for (const standalone of [true,false]) {
    const [first,...rest]=positioned.reconstructedBores;
    const marked={...first,positionDriver:{...located(1,'Left')[0].positionDriver,standalone}};
    await save();
    await reply(next(),{...positioned,reconstructedBores:[marked,...rest]},201);
    check(!has('位置 · ') && has('Shift → Location\\Slide'),'paired inputs require an absent standalone marker');
  }
  const manual={path:result.path,name:result.name,reconstructedBores:[{treeName:'Manual',boreKind:'through',fixedDepthMm:18}]};
  await save();
  await reply(next(),manual,201);
  check(receipt() && !host.querySelector('.export-message details') && !has('联动') && !has('特征映射'),
    'manual through bore has a direct receipt without a driver disclosure');
  await download();
  await reply(next(),manual,201);
  await reply(next(),{path:'copy.CATPart'});
  check(receipt() && has('导出回执保留在项目中') && !has('导出时用途'),'save as keeps the manual bore receipt in the project');
  await toggle();
}

async function testReach() {
  await chooseRoute('builtin');
  const part={provider:'coserve-catia',format:'CATPart',source:true,token:'local-token',id:'history',label:'CATIA · 按建模历史重建',detail:'STEP 不保留原始约束和参数。'};
  await select('支架.step');
  const status=next();
  await reply(next(),{offers:[part],warnings:[]});
  await pick('CATPart');
  check(!submit().disabled && routes().querySelector<HTMLOptionElement>('[value=builtin]')!.disabled && !has('内置写入未配置'),'local ready independently');
  await expand();
  await act(async()=>method().focus());
  await reply(status,{...enabled,catpartKind:'solid',referenceSkeleton:false});
  check(routes().value==='local' && document.activeElement===method(),'late built-in preserves focus despite saved built-in preference');
  await chooseRoute('builtin');
  const file={path:'exports/支架.CATPart',name:'支架.CATPart',catpartKind:'solid',unavailable:{},limitsEnforcedInCatia:false,
    sourceParameters:{板厚:'CS_Thickness',偏移:'CS_Offset'}};
  const sketch={kind:'sketch_offset',parameter:'偏移',comparison:'>',threshold_mm:-2.5};
  await save();
  await reply(next(),{...file,linkage:'complete',semanticLimits:[sketch],conditionalReachParameters:[]});
  check(!has('切削行程限制') && !has('复核切削行程'),'no cutter warning for sketch-only limits');
  check(has('参数位置') && has('板厚 → CS_Thickness') && !host.innerText.includes('CS_Thickness'),'exact server roots collapsed without reach');
  const sourceParameters={SupplyDia:'Shared - Supply through bore - diameter',ReturnDia:'Return through bore - diameter'};
  const parameterLinks={linked:Object.entries(sourceParameters).map(([name,root])=>({name,root})),unbound:[]};
  const feature=(step:number,kind:string,treeName:string,name?:string)=>({
    step,kind,treeName,label:treeName,sourceId:'source-'+step,placements:[],
    driverInputs:name ? [{name,formula:'(#1_) * (0.5)'}] : [],
  });
  const historyFeatures=[feature(1,'pad','Valve cover'),feature(2,'hole','Return through bore','ReturnDia'),
    feature(3,'pocket','Gauge blind bore'),feature(4,'hole','Supply through bore','SupplyDia'),
    feature(5,'hole','Auxiliary supply through bore','SupplyDia')];
  const solid={...file,sourceParameters,parameterLinks,historyFeatures,referenceSkeleton:true,linkage:'complete'};
  await save();
  await reply(next(),solid,201);
  const usage=host.querySelector<HTMLDetailsElement>('.export-message .export-links')!;
  const receipts=()=>host.querySelectorAll<HTMLAnchorElement>('.export-links a[download="支架.CATPart.json"]');
  check(receipts().length===1 && !host.innerText.includes('未经 CATIA 实测') && !host.innerText.includes('完整回执'),'solid receipt stays inside disclosure');
  check(!usage.open && has('导出时用途') && has('修改参考骨架不会驱动实体') && !has('SupplyDia →'),'built-in use replaces only the collapsed root list');
  await click(usage.querySelector('summary')!);
  const rows=[...usage.querySelectorAll('.export-driver small')].map(row=>row.textContent);
  check(usage.textContent.split(sourceParameters.SupplyDia).length===2,'built-in full root appears only once across summary and details');
  check(usage.innerText.split('导出时用途').length===2 && usage.querySelector(':scope > small')?.textContent==='未经 CATIA 实测'
    && new URL(receipts()[0].href).searchParams.get('path')===file.path+'.json',
    'usage qualifies export evidence and links the exact receipt');
  check(rows.length===2 && rows[0]==='Supply through bore、Auxiliary supply through bore' && rows[1]==='Return through bore'
    && has('源码参数：SupplyDia') && !has('Gauge blind bore') && !has('(#1_)') && !has('source-'),
    'built-in shared and independent uses follow direct tree names without a synthetic cut');
  for (const patch of [{catpartKind:'surface'},{historyFeatures:historyFeatures.slice(0,3)},
    {historyFeatures:historyFeatures.map(row=>({...row,kind:'datum'}))},{parameterLinks:{...parameterLinks,linked:parameterLinks.linked.slice(0,1)}}]) {
    await save();
    await reply(next(),{...solid,...patch});
    check(has('SupplyDia → Shared - Supply through bore - diameter') && has('ReturnDia → Return through bore - diameter')
      && !has('导出时用途'),'surface, datum or incomplete evidence keeps built-in locations');
  }
  await save();
  await reply(next(),{...file,sourceParameters:{},linkage:'none',referenceSkeleton:true,historyFeatures:[historyFeatures[0]]});
  check(receipts().length===1 && has('没有命名参数联动') && has('修改参考骨架不会驱动实体') && has('导出回执') && !has('导出时用途'),
    'fixed steps expose the receipt without a solid driver claim');
  const fixed=host.querySelector<HTMLDetailsElement>('.export-links')!;
  await click(fixed.querySelector('summary')!);
  check(fixed.open && fixed.innerText.includes('完整回执') && new URL(receipts()[0].href).searchParams.get('path')===file.path+'.json'
    && !fixed.querySelector('.export-driver'),'fixed receipt opens to the matching JSON without use rows');
  const through={kind:'through',conditional_reach_parameters:['板厚'],max_stock_height_mm:32.125,
    parameter_intervals:{板厚:{lower:0,lower_inclusive:false,upper:32.125,upper_inclusive:true,unit:'mm'}}};
  const receipt={...file,linkage:'partial',conditionalReachParameters:['板厚'],semanticLimits:[through,sketch]};
  await save();
  await reply(next(),{...receipt,unavailable:{半径:'未支持'},semanticLimits:[{...through,parameter_intervals:{板厚:null},max_stock_height_mm:undefined}]});
  check(has('板厚 · 详见回执') && has('1 个参数未联动') && has('半径 (未支持)') && !has('32.125'),'unknown interval retains receipt and genuine missing links');
  await save();
  await reply(next(),{...receipt,historyFeatures:[historyFeatures[0]]});
  check(receipts().length===1,'reach and history share one receipt');
  const result=host.querySelector<HTMLElement>('[role=status]')!;
  check(result.innerText.includes('复核切削行程') && !has('仅部分参数联动') && !has('未联动') && !result.innerText.includes('32.125'),'conditional only, compact summary');
  result.querySelector('summary')!.click();
  check(result.querySelectorAll('summary').length===1 && result.innerText.includes('偏移 → CS_Offset'),'one disclosure for locations and limits');
  check(result.innerText.includes('0 < 板厚 ≤ 32.125 mm') && result.innerText.includes('偏移 > -2.5 mm') && result.innerText.includes('CATIA 不会强制执行这些限制')
    && !!result.querySelector('a[download="支架.CATPart.json"][href$=".CATPart.json"]'),'exact bounds and full receipt');
  await select('支架.step',2);
  await reply(next(),{...enabled,catpartKind:'solid',referenceSkeleton:false});
  await reply(next(),{offers:[part],warnings:[]});
  await pick('CATPart');
  await chooseRoute('local');
  check(!host.querySelector('[role=status]') && routes().value==='local' && host.querySelectorAll('.export-submit').length===1 && !!more(),'new revision clears receipt and keeps a single action pair');
}
async function testPreferences() {
  preferences.clear();
  const fallbackNote = '上次的方式暂不可用，当前为内置写入';
  const part = {provider:'coserve-catia',id:'history',source:true,format:'CATPart',token:'live',label:'CATIA · 历史',detail:''};
  const tool = {provider:'fixture',id:'custom',source:false,label:'Custom',detail:''};
  const actions = {offers:[part,tool],warnings:[]};
  const ready = {...enabled,freecad:true};
  const discover = async () => {
    await reply(next(),ready);
    await reply(next(),actions);
  };
  // Discard the whole component tree while retaining only the isolated storage.
  const remount = async () => {
    await act(async()=>root.render(null));
    await select('first.step',1,true);
    await toggle();
  };
  const restored = (value:string) => format().value===value && savedFormat()===value && !submit().disabled;
  await remount();
  await pick('CATPart');
  check(noLocal() && submit().disabled && !savedRoute(),'no local writer while both probes are pending');
  await reply(next(),ready);
  await reply(next(),empty);
  check(noLocal() && !routes() && host.innerText.includes('内置写入 · 实验性 · 基础实体') && restored('CATPart') && !savedRoute() && !has(fallbackNote),'first use names the only writer without a redundant selector or fallback notice');
  await save();
  const request = next();
  check(JSON.parse(request.body!).format==='experimental-catpart' && noLocal(),'built-in request without plugin');
  await reply(request,{error:'转换失败'},422);
  check(has('转换失败') && host.querySelector('[role=status]')!.textContent.includes('STEP') && noLocal() && !calls.length,'failed export suggests STEP without a nonexistent plugin');
  await reopen();
  await reply(next(),ready);
  await reply(next(),{error:'probe failed'},503);
  check(noLocal() && restored('CATPart'),'plugin probe failure never advertises local writing');

  await reopen();
  await reply(next(),{freecad:false});
  await reply(next(),empty);
  check(format().value==='step' && !submit().disabled && noLocal() && savedFormat()==='CATPart','no writer falls back without losing CATPart');
  await reopen();
  await discover();
  check(routes().value==='local' && !savedRoute(),'live plugin defaults to local without storing an implicit route');
  await chooseRoute('builtin');
  await chooseRoute('local');
  await remount();
  await reply(next(),{...ready,catpartKind:'solid',catpartLinksWithheld:true});
  check(!has(fallbackNote) && restored('CATPart'),'no fallback notice while local discovery is pending');
  await reply(next(),{offers:[tool],warnings:['插件诊断信息']});
  check(noLocal() && restored('CATPart') && savedRoute()==='local' && !settings().open &&
    host.innerText.includes(fallbackNote) && host.innerText.includes('仅保留当前尺寸。要联动参数，请构建并发布。'),
    'automatic fallback is explained before submission alongside the linkage warning');
  await expand();
  check(host.innerText.includes('插件诊断信息') && host.innerText.split(fallbackNote).length===2,'fallback preserves diagnostics without repeating the notice');
  await remount();
  await discover();
  check(routes().value==='local' && !has(fallbackNote),'local preference returns when the plugin is available again');
  for (const value of ['glb','step','CATPart']) {
    await pick(value);
    await reopen();
    await discover();
    check(restored(value) && savedRoute()==='local' && (value==='CATPart' ? routes().value==='local' : !routes()),value+' survives reopening independently of route');
    await select('second.step',1,true);
    await discover();
    check(restored(value) && (value!=='CATPart' || routes().value==='local'),value+' follows source switch');
    await remount();
    await discover();
    check(restored(value) && (value!=='CATPart' || routes().value==='local'),value+' restored from storage on fresh mount');
    if (value==='glb') {
      await select('hidden.step');
      await discover();
      check(format().value==='step' && !submit().disabled && savedFormat()==='glb','disabled GLB falls back without changing preference');
      await select('visible.step',1,true);
      await discover();
      check(restored('glb'),'GLB returns with visible meshes');
    } else {
      await select('mesh.glb',1,true);
      await reply(next(),empty);
      check(format().value==='glb' && !submit().disabled && savedFormat()===value && savedRoute()==='local',value+' falls back on mesh without changing either preference');
      await select('visible.step',1,true);
      await discover();
      check(restored(value),value+' returns with linked source');
    }
  }
  await chooseRoute('builtin');
  await remount();
  await discover();
  check(restored('CATPart') && savedRoute()==='builtin' && routes().value==='builtin','explicit built-in beats live plugin after remount');
  await remount();
  await reply(next(),ready);
  await reply(next(),empty);
  check(noLocal() && restored('CATPart') && !has(fallbackNote),'explicit built-in choice needs no fallback notice without a plugin');
  await remount();
  await discover();

  for (const value of ['FCStd','fixture:custom']) {
    await pick(value);
    await reopen();
    const staleStatus=next(), staleActions=next();
    await select('missing.step',1,true);
    await reply(next(),enabled);
    await reply(next(),empty);
    await reply(staleStatus,ready);
    await reply(staleActions,actions);
    check(format().value==='step' && savedFormat()===value && ![...format().options].some(o=>o.value===value),value+' ignores stale discovery and keeps unavailable preference');
    await remount();
    const status=next(), plugins=next();
    await reply(value==='FCStd' ? plugins : status,value==='FCStd' ? actions : ready);
    check(format().value==='step' && savedFormat()===value,value+' waits for its own probe');
    await reply(value==='FCStd' ? status : plugins,value==='FCStd' ? ready : actions);
    check(restored(value),value+' restored on current probe');
    await reopen();
    await pick('glb');
    await discover();
    check(restored('glb') && savedRoute()==='builtin',value+' late result cannot replace explicit GLB or change writer');
  }
}
async function testDimensionTargets() {
  const driverInputs:NativeDriverInput[] = [
    {name:'Size',formula:'#1_ / 2',target:{owner:'sketch',dimension:'radius'}},
    {name:'Size',formula:'unknown_depth'},
    {name:'Size',formula:'#1_',target:{owner:'operation',dimension:'depth'}},
    {name:'Size',formula:'P002 input R1',target:{owner:'sketch',dimension:'radius'}},
    {name:'Size',formula:'#1_ / 4',target:{owner:'support',dimension:'offset'}},
    {name:'Size',formula:'#1_',target:{owner:'construction',dimension:'coordinate'}},
  ];
  const travel:NativeDriverInput = {name:'Size',formula:'travel_relation',target:{owner:'operation',dimension:'travel'}};
  const linked = [
    {name:'Size',root:'Geometry\\BossSize',label:'Boss gauge'},
    {name:'A',root:'Group\\First',label:'Pitch'},
    {name:'B',root:'Group\\Second',label:' Pitch '},
    {name:'C',root:'Group\\Third',label:'Fourth'},
    {name:'D',root:'Group\\Fourth',label:' '},
  ];
  for (const language of ['zh','en'] as const) {
    preferences.clear();
    setLangResolver(()=>language);
    await select(`boss-${language}.step`);
    await toggle();
    await reply(next(),{...enabled,catpartKind:'solid'});
    await reply(next(),empty);
    await pick('CATPart');
    const file = {path:'exports/boss.CATPart',name:'boss.CATPart',catpartKind:'solid',linkage:'complete',
      parameterLinks:{linked:[{name:'Size',root:'BossSize'}],unbound:[]}};
    const feature = {step:1,kind:'pad',sourceId:'boss',treeName:'Boss'};
    await save();
    await reply(next(),{...file,historyFeatures:[{...feature,driverInputs:[{name:'Size',formula:'legacy_radius'}]}]},201);
    const usage = () => host.querySelector<HTMLDetailsElement>('.export-links')!;
    const driver = () => usage().querySelector<HTMLDetailsElement>('.export-driver')!;
    const open = async (row:HTMLDetailsElement) => click(row.querySelector('summary')!);
    await open(usage());
    await open(driver());
    check(driver().open && driver().querySelectorAll('div').length===1 && !has('legacy_radius'),
      language+' legacy use keeps only the source parameter in compact details');
    await save();
    const recessInputs:NativeDriverInput[] = [driverInputs[0],travel,
      {name:'Size',formula:'edge_relation',target:{owner:'sketch',dimension:'length'}},
      {name:'Size',formula:'plane_relation',target:{owner:'construction',dimension:'offset'}},
      ...linked.slice(1).map(({name})=>({name,formula:name+' relation'}))];
    const pocket = {step:2,kind:'pocket',sourceId:'recess',treeName:'Recess',driverInputs:recessInputs};
    await reply(next(),{...file,parameterLinks:{linked,unbound:[]},historyFeatures:[{...feature,driverInputs},pocket]},201);
    const radius = language==='zh' ? '草图半径' : 'Sketch radius';
    check(!usage().open && !host.innerText.includes(radius),language+' default export hides dimension roles');
    await open(usage());
    const titles = [...usage().querySelectorAll<HTMLElement>('.export-driver strong')].map(row=>row.innerText);
    check(titles.join('|')==='Boss gauge|First|Second|Third|Fourth' && !driver().open && !usage().innerText.includes(radius)
      && driver().innerText.includes('Recess') && !driver().innerText.includes(linked[0].root),
      language+' only distinct labels replace leaf names in the collapsed summary');
    await open(driver());
    await act(async()=>new Promise<void>(resolve=>requestAnimationFrame(()=>resolve())));
    const expected = language==='zh'
      ? ['第 1 步 Boss · 草图半径、特征深度、支撑偏移量、构造坐标、未确认用途','第 2 步 Recess · 草图半径、特征行程、草图边长、三点支撑构造偏移量']
      : ['Step 1 Boss · Sketch radius, Feature depth, Support offset, Construction coordinate, Unverified dimension',
        'Step 2 Recess · Sketch radius, Feature travel, Sketch edge length, Three-point support construction offset'];
    const [rootLine,sourceLine,...lines] = [...driver().querySelectorAll('div')].map(row=>row.innerText);
    check(rootLine==='f(x) · '+linked[0].root && sourceLine===(language==='zh' ? '源码参数：Size' : 'Source parameter: Size')
      && driver().innerText.split('Recess').length===2,language+' expanded driver keeps the exact root and source without duplicating steps');
    check(driver().open && lines.length===expected.length && expected.every((line,i)=>line===lines[i])
      && !driverInputs.some(input=>has(input.formula)) && usage().scrollWidth<=usage().clientWidth
      && !!usage().querySelector('a[download="boss.CATPart.json"]'),
      language+' expanded driver lists distinct roles per step and leaves relation names in the receipt');
    await toggle();
    await select(`tool-${language}.step`);
    await toggle();
    await reply(next(),{freecad:false});
    await reply(next(),{offers:[{provider:'coserve-catia',id:'history',label:'History',detail:'',source:true,token:'current'}],warnings:[]});
    await pick('CATPart');
    await save();
    const stock = {...feature,driverInputs:[driverInputs[1],{name:'A',formula:'stock_relation'}]};
    const tool = {...feature,step:2,treeName:'Cutter',sourceId:'tool',driverInputs:[driverInputs[2],driverInputs[5],travel]};
    const cut = {step:3,kind:'cut',sourceId:'cut',treeName:'Remove',inputs:[1,2],driverInputs:[]};
    const parameterLinks = {linked:[linked[0],linked[1]],unbound:['Pitch']};
    await reply(next(),{path:file.path,name:file.name,parameterLinks,historyFeatures:[stock,tool,cut]},201);
    await open(usage());
    check(usage().querySelectorAll('strong')[1]?.innerText==='First' && usage().innerText.split('Pitch').length===2
      && usage().innerText.includes(language==='zh' ? '未联动：Pitch' : 'Unlinked: Pitch'),
      language+' a label matching an unbound source falls back to the linked root leaf');
    await open(driver());
    const local = driver().innerText;
    check(local.includes(language==='zh' ? '第 1 步 Boss · 未确认用途' : 'Step 1 Boss · Unverified dimension')
      && driver().querySelector('strong')?.innerText==='Boss gauge' && local.includes(linked[0].root)
      && local.includes(language==='zh' ? '驱动刀具：第 2 步 Cutter · 刀具深度、构造坐标、刀具行程' : 'Driven tool: step 2 Cutter · Tool depth, Construction coordinate, Tool travel')
      && !local.includes('#1_'),language+' local cut keeps operation dimensions on the tool and marks an unverified step');
    await toggle();
  }
  setLangResolver(()=>'zh');
}
async function testExportFocus() {
  preferences.clear();
  setLangResolver(()=>'zh');
  await select('focus.step');
  await toggle();
  await reply(next(),{freecad:false});
  await reply(next(),{offers:[{provider:'coserve-catia',id:'history',label:'历史',detail:'',source:true,token:'current'}],warnings:[]});
  await pick('CATPart');
  const file = {path:'exports/part.CATPart',name:'part.CATPart'};
  await download();
  await reply(next(),file);
  await reply(next(),{path:'copies/part.CATPart'});
  check(!submit().disabled && !!host.querySelector('[role=dialog]')?.contains(document.activeElement), 'completed export keeps keyboard focus inside');
  await act(async()=>{ document.activeElement!.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})); });
  check(!format() && document.activeElement===host.querySelector('.export-trigger'), 'Escape after export closes the menu and restores the trigger');
  await toggle();
  await reply(next(),enabled);
  await reply(next(),empty);
  await pick('CATPart');
  const historyWarning = '未能记录导出后的项目历史。';
  const checkSaved = (saved:typeof file, label:string) => {
    const status = host.querySelector<HTMLElement>('.export-message[role=status]');
    const link = status?.querySelector<HTMLAnchorElement>('a[download]');
    check(!!status && status.innerText.includes(historyWarning) && status.innerText.includes(saved.path) &&
      !host.querySelector('.export-message.error') && link?.download===saved.name &&
      new URL(link.href).searchParams.get('path')===saved.path, label);
  };
  await save();
  log.tabIndex = -1;
  await act(async()=>{
    const previous = document.activeElement!;
    let blurred = false;
    previous.addEventListener('focusout',()=>{ blurred=true; },{once:true});
    log.focus();
    // Background WebKit can move activeElement without dispatching focus events.
    if (!document.hasFocus() && !blurred && document.activeElement===log)
      previous.dispatchEvent(new FocusEvent('focusout',{bubbles:true,relatedTarget:log}));
  });
  check(!host.querySelector('[role=dialog]'), 'moving focus outside closes the menu during save');
  await reply(next(),{...file,historyWarning},201);
  check(document.activeElement===log && !host.querySelector('[role=dialog]'), 'finishing a save never takes focus back from outside');
  await toggle();
  checkSaved(file,'reopening restores the built-in history warning and saved file before discovery finishes');
  await reply(next(),enabled);
  await reply(next(),empty);
  checkSaved(file,'fresh discovery keeps the saved file and history warning');
  const second = {path:'exports/second.CATPart',name:'second.CATPart'};
  await save();
  await reply(next(),{...second,historyWarning},201);
  checkSaved(second,'built-in history warning preserves the saved file while the menu stays open');
  await toggle();
}
async function testStockPrism() {
  preferences.clear();
  setLangResolver(()=>'zh');
  await act(async()=>root.render(null));
  await select('housing.step');
  const stock = {provider:'coserve-catia',source:true,token:'current',id:'stock-prism',label:'CATIA · 导入基体并重建后续特征',
    fields:[{name:'historyEdgeTolerance',label:'边线采样容差 (mm)',initial:0.0001}]};
  const mode = () => host.querySelector<HTMLSelectElement>('.export-local select')!;
  const probe = async (offers:object[])=>{
    await reply(next(),enabled);
    await reply(next(),{offers,warnings:[]});
  };
  await toggle();
  await probe([stock]);
  await pick('CATPart');
  check(!mode().value && submit().disabled && mode().getBoundingClientRect().width>0,'stock requires explicit selection even as the only local method');
  await reopen();
  await probe([stock,{...stock,id:'history',label:'按建模历史重建'}]);
  check(mode().value==='history','native history takes precedence over imported stock');
  await change(mode(),'stock-prism');
  await change(mode(),'history');
  await reopen();
  await probe([stock]);
  check(!mode().value && submit().disabled,'missing selected history never falls back to stock');
  await change(mode(),'stock-prism');
  await reopen();
  await probe([stock]);
  check(format().value==='CATPart' && mode().value==='stock-prism' && host.innerText.includes('基体导入，后续特征可编辑'),'explicit stock choice and scope survive reopen');
  await save();
  const call = next();
  const body = JSON.parse(call.body!);
  check(body.action==='stock-prism' && body.parameters.historyEdgeTolerance===0.0001 && savedRoute()==='local','stock request uses the selected action and strict tolerance');
  const file = {path:'exports/housing.CATPart',name:'housing.CATPart',method:'stock-prism'};
  const stockNote = '导入基体无原始建模历史，不可编辑。后续特征可编辑。';
  const historyWarning = '未能记录导出后的项目历史。';
  await reply(call,{...file,historyWarning});
  const saved = host.querySelector<HTMLElement>('.export-message')!;
  check(saved.innerText.includes(stockNote) && !saved.innerText.includes('0.0001') && !saved.querySelector('.export-links') &&
    saved.innerText.includes(historyWarning) && saved.innerText.includes(file.path) && !saved.classList.contains('error'),
    'stock without drivers or a tolerance report explains editability and keeps post-save history warnings');
  await save();
  await reply(next(),{...file,
    parameterLinks:{linked:[{name:'Depth',root:'PocketDepth'}],unbound:['BaseWidth']},
    historyFeatures:[
      {step:1,kind:'stock',sourceId:'base',treeName:'Imported stock',driverInputs:[]},
      {step:2,kind:'pad',sourceId:'tool',treeName:'Tool',driverInputs:[{name:'Depth',formula:'length'}]},
      {step:3,kind:'cut',sourceId:'cut',inputs:[1,2],treeName:'Pocket',driverInputs:[]},
    ],
    samplingTolerance:{boundaryMm:0.0001,interiorMm:0.0001},
    boundaryVerification:{route:'native-intersections',rawStep:'failed',toleranceMm:0.0001,curveCount:62,sampleCount:8224,nativeToSourceMm:0.000013,sourceToNativeMm:0.000012}});
  const result = host.querySelector<HTMLElement>('.export-message')!;
  check(result.innerText.includes(stockNote) && !result.innerText.includes(historyWarning) && result.innerText.includes('原生边已通过 0.0001 mm 复核。CATIA 回导 STEP 仍超差。') &&
    result.querySelector('a[download="housing.CATPart.json"]')?.textContent?.includes('回执')===true,'stock receipt distinguishes native verification from failed raw STEP');
  const links = result.querySelector<HTMLDetailsElement>('.export-links')!;
  await click(links.querySelector('summary')!);
  check(links.innerText.includes('PocketDepth') && links.querySelector('.export-driver small')?.textContent==='Pocket' && links.innerText.includes('BaseWidth') &&
    !links.textContent.includes('Imported stock'),'driver uses and unlinked inputs remain separate from frozen stock');
}

async function testDownloadRecovery() {
  preferences.clear();
  setLangResolver(()=>'zh');
  preferences.set('castudio.catpart.route','local');
  await act(async()=>root.render(null));
  await select('plate.step');
  await toggle();
  await reply(next(),{...enabled,catpartBundled:true,catpartKind:'solid'});
  await reply(next(),empty);
  await pick('CATPart');
  const file={name:'plate.CATPart',path:'exports/CATPart/1798358400000/plate.CATPart',catpartKind:'solid',historyFeatures:[{step:1,kind:'pad'}]};
  const original=HTMLAnchorElement.prototype.click;
  const attempts:string[]=[];
  try {
    for (const fail of [false,true]) {
      attempts.length=0;
      HTMLAnchorElement.prototype.click=function(){
        attempts.push(this.href);
        if (fail) throw new Error('Download blocked');
      };
      await download();
      await reply(next(),file);
      const status=host.querySelector<HTMLElement>('.export-message[role=status]')!;
      const link=status.querySelector<HTMLAnchorElement>('a[download="plate.CATPart"]');
      check(!!link && link.href===attempts.at(-1) && decodeURIComponent(link.href).includes(file.path)
        && !!status.querySelector('a[download="plate.CATPart.json"]') && status.innerText.includes('未在 CATIA 中复核'),
        'project copy and receipt survive '+(fail?'download error':'download start'));
      check(fail ? status.innerText.includes(file.path) && !has('可改用 STEP') && !has('已发起下载') && status.classList.contains('error')
        : link?.title===file.path && has('已发起下载') && !status.innerText.includes(file.path),'compact download status or visible saved path');
      check(noLocal() && savedRoute()==='local' && !calls.length && attempts.length===1,'one automatic download, no route or preference changes');
      if (link) {
        link.addEventListener('click',event=>event.preventDefault(),{once:true});
        await act(async()=>original.call(link));
        check(link.href===attempts[0] && !calls.length && attempts.length===1,'retry uses the same project file without another export');
      }
    }
  } finally {
    HTMLAnchorElement.prototype.click=original;
    preferences.clear();
  }
}
testFormats().then(testPluginDiagnostics).then(testExportFocus).then(testDimensionTargets).then(testUnsupportedProfile).then(testBoreDrivers).then(test).then(testChoices).then(testRoutes).then(testReach).then(testPreferences).then(testStockPrism).then(testDownloadRecovery).then(()=>log.textContent+='DONE').catch(error => { log.textContent += 'FAIL ' + error.message + '\n' + error.stack; });
