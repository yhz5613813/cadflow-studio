import * as THREE from 'three';
import { studioMetal } from './studio-look';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { unzipSync, strFromU8 } from 'fflate';
import { importStep, type ImportOptions } from './step';
import { loadScenePackage } from './package';
import type { AssemblyView } from '../../shared/types';
import { tr } from '../../shared/i18n';

const MAX = 128 * 1024 * 1024;
export function unpackPreview(data: Uint8Array) {
  let total = 0;
  return unzipSync(data, { filter: file => {
    if (file.name.includes('..') || file.name.startsWith('/')) throw new Error(tr('场景包含有无效文件路径', 'The scene package contains an invalid file path'));
    total += file.originalSize;
    if (file.originalSize > MAX || total > MAX * 2) throw new Error(tr('场景包解压后过大', 'The scene package is too large when unpacked'));
    return /\.(glb|json)$/i.test(file.name);
  } });
}
async function glb(data: ArrayBuffer) {
  const manager = new THREE.LoadingManager();
  // Uploaded files must be self-contained. Never let model data fetch arbitrary URLs.
  manager.setURLModifier(url => { if (!url.startsWith('blob:') && !url.startsWith('data:')) throw new Error(tr('请使用内嵌资源的 GLB；不加载外部 URL', 'Use a GLB with embedded resources; external URLs are not loaded')); return url; });
  const loaded = await new GLTFLoader(manager).parseAsync(data, '');
  return loaded.scene;
}
async function parseModel(name: string, data: ArrayBuffer, options: ImportOptions = {}): Promise<THREE.Group> {
  if (data.byteLength > MAX) throw new Error(tr('模型超过 128 MB', 'The model exceeds 128 MB'));
  const root = new THREE.Group(); root.name = name;
  if (/\.glb$/i.test(name)) root.add(await glb(data));
  else if (/\.gltf$/i.test(name)) root.add(await glb(data));
  else if (/\.stl$/i.test(name)) {
    const geo = new STLLoader().parse(data); geo.computeVertexNormals();
    const mesh = new THREE.Mesh(geo, studioMetal()); mesh.name = name; root.add(mesh);
  } else if (/\.obj$/i.test(name)) root.add(new OBJLoader().parse(new TextDecoder().decode(data)));
  else if (/\.(zip|scadpkg)$/i.test(name)) {
    let structured = false;
    unzipSync(new Uint8Array(data), { filter: entry => { if (entry.name === 'scene.json' || entry.name === 'package.json') structured = true; return false; } });
    if (structured) { const scene = await loadScenePackage(data, glb, options); scene.name = name; return scene; }
    if (/\.scadpkg$/i.test(name)) throw new Error(tr('场景包缺少 package.json 或 scene.json', 'The scene package is missing package.json or scene.json'));
    const files = unpackPreview(new Uint8Array(data));
    const entries = Object.entries(files).filter(([file]) => file.toLowerCase().endsWith('.glb'));
    if (!entries.length) throw new Error(tr('场景包中没有内嵌 GLB，请让 Agent 导出 GLB 或 STL', 'The scene package has no embedded GLB. Ask the agent to export GLB or STL'));
    // This importer exposes the archive's render assets; it does not pretend to reconstruct BREP or a feature graph.
    // Prefer a single unified model when available; otherwise each asset is independently named.
    const preferred = entries.find(([file]) => /(^|\/)(model|preview)\.glb$/i.test(file));
    if (!preferred && entries.length > 1) throw new Error(tr('普通 ZIP 包含多个 GLB，但没有装配清单；请选择单个模型，或导出正式场景包', 'This plain ZIP has several GLBs but no assembly manifest. Select a single model or export a proper scene package'));
    for (const [file, bytes] of preferred ? [preferred] : entries) {
      const scene = await glb(bytes.slice().buffer as ArrayBuffer); scene.name = file; root.add(scene);
    }
    root.userData.archiveAssets = true;
    const report = Object.entries(files).find(([file]) => /(^|\/)(measurements|report)\.json$/i.test(file));
    if (report) { try { root.userData.report = JSON.parse(strFromU8(report[1])); } catch { /* optional report */ } }
  } else if (/\.(step|stp)$/i.test(name)) root.add(await importStep(data, options));
  else throw new Error(tr('不支持的预览格式', 'Unsupported preview format'));
  // glTF defines Y-up. The studio uses Z-up; CadFlow GLB exporters use glTF coordinates too.
  if (/\.(glb|gltf|zip|scadpkg)$/i.test(name)) root.rotation.x = Math.PI / 2;
  return root;
}
/**
 * Loads every visible, readable component of an assembly with `loadModel` and places it at its transform (mm; degrees X→Y→Z).
 * Each component is a top-level node named after it, and its meshes are grouped under that name in the model tree.
 */
export async function loadAssembly(assembly: AssemblyView, options: ImportOptions = {}): Promise<THREE.Group> {
  const root = new THREE.Group(); root.name = 'assembly.json';
  const shown = assembly.components.filter(c => c.visible !== false && !c.missing);
  for (const [index, component] of shown.entries()) {
    const label = component.name || `${component.part} · ${component.path.split('/').pop()}`;
    options.progress?.(tr(`正在载入组件 ${index + 1}/${shown.length}：${label}`, `Loading component ${index + 1}/${shown.length}: ${label}`));
    const response = await fetch(component.url, { signal: options.signal });
    if (!response.ok) throw new Error(tr(`组件 ${label} 读取失败`, `Failed to read component ${label}`));
    const node = new THREE.Group(); node.name = label; node.userData.assembly_group = label;
    node.userData.componentId = component.id;
    node.position.fromArray(component.position);
    node.rotation.set(...component.rotation.map(THREE.MathUtils.degToRad) as [number, number, number]);
    node.add(await loadModel(component.path, await response.arrayBuffer(), { ...options, progress: text => options.progress?.(tr(`${label}：${text}`, `${label}: ${text}`)) }));
    root.add(node);
  }
  if (!root.children.length) throw new Error(assembly.components.length ? tr('装配中没有可显示的组件（组件已隐藏或文件缺失）', 'The assembly has no displayable components (hidden or missing files)') : tr('装配还没有组件，在装配面板中添加', 'The assembly has no components yet. Add them in the assembly panel'));
  return root;
}
export async function loadModel(name: string, data: ArrayBuffer, options: ImportOptions = {}): Promise<THREE.Group> {
  options.signal?.throwIfAborted();
  if (data.byteLength > MAX) throw new Error(tr('模型超过 128 MB', 'The model exceeds 128 MB'));
  // STEP transfers ownership of this buffer to its worker. Hash before parsing
  // so every selection identifies the original file, never a detached buffer.
  const hash = await studioSha256(data);
  options.signal?.throwIfAborted();
  const root = await parseModel(name, data, options);
  const sourceHash = 'sha256:' + Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
  const extension = name.split('.').at(-1)!.toLowerCase();
  root.userData.previewIdentity = { sourceHash, profile: `studio-1/three-0.178.0/${extension}${/^(step|stp)$/.test(extension) ? `/occt-0.0.23/${options.quality || 'standard'}` : ''}` };
  return root;
}
