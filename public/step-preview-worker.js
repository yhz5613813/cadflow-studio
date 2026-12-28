/* Local, separately replaceable OCCT WebAssembly importer. See vendor/occt licenses. */
// OCCT resolves XCAF references to their product label. Restore the occurrence labels
// within each parent assembly, keeping repeated uses of one product in component order.
function restoreOccurrenceNames(root, buffer) {
    if (!root.children.some(node => node.children.length)) return;
    const products = new Map(), formations = new Map(), definitions = new Map(), components = new Map();
    const childIds = new Set();
    const text = new TextDecoder().decode(buffer);
    const entities = /'(?:''|[^'])*'|\/\*[\s\S]*?\*\/|#(\d+)\s*=\s*(PRODUCT|PRODUCT_DEFINITION_FORMATION(?:_WITH_SPECIFIED_SOURCE)?|PRODUCT_DEFINITION|NEXT_ASSEMBLY_USAGE_OCCURRENCE)\s*\(((?:'(?:''|[^'])*'|[^;'])*?)\)\s*;/gi;
    function label(token) {
        if (!token?.startsWith("'")) return '';
        return token.slice(1, -1).replace(/''|\\\\|\\X2\\((?:[0-9a-f]{4})+)\\X0\\|\\X4\\((?:[0-9a-f]{8})+)\\X0\\/gi, (s, x2, x4) => {
            if (x2) return x2.replace(/.{4}/g, hex => String.fromCharCode(parseInt(hex, 16)));
            if (x4) return x4.replace(/.{8}/g, hex => {
                const code = parseInt(hex, 16);
                return code <= 0x10ffff ? String.fromCodePoint(code) : '\uFFFD';
            });
            return s[0];
        });
    }
    for (const match of text.matchAll(entities)) {
        if (!match[1]) continue;
        const id = '#' + match[1];
        const fields = match[3].match(/'(?:''|[^'])*'|#\d+|[$*]/g) || [];
        switch (match[2].toUpperCase()) {
            case 'PRODUCT': products.set(id, label(fields[1]) || label(fields[0])); break;
            case 'PRODUCT_DEFINITION': definitions.set(id, fields[2]); break;
            case 'NEXT_ASSEMBLY_USAGE_OCCURRENCE': {
                const parent = fields[3], child = fields[4];
                if (!components.has(parent)) components.set(parent, []);
                components.get(parent).push({ child, name: label(fields[1]) });
                childIds.add(child);
                break;
            }
            default: formations.set(id, fields[2]);
        }
    }
    const productName = id => products.get(formations.get(definitions.get(id)));
    const roots = new Map();
    for (const id of components.keys()) {
        if (!childIds.has(id)) {
            const name = productName(id);
            roots.set(name, roots.has(name) ? null : id);
        }
    }
    const pending = root.children.map(node => [node, roots.get(node.name)]);
    while (pending.length) {
        const [node, id] = pending.pop();
        const occurrences = components.get(id);
        if (!occurrences) continue;
        const byProduct = new Map();
        for (const occurrence of occurrences) {
            const name = productName(occurrence.child);
            if (!byProduct.has(name)) byProduct.set(name, []);
            byProduct.get(name).push(occurrence);
        }
        for (const queue of byProduct.values()) queue.reverse();
        for (const child of node.children) {
            const occurrence = byProduct.get(child.name)?.pop();
            if (!occurrence) continue;
            if (occurrence.name) child.name = occurrence.name;
            pending.push([child, occurrence.child]);
        }
    }
}

// The page passes the workbench language as `?locale=zh|en`.
const english = /[?&]locale=en(&|$)/.test(self.location?.search ?? '');
const tr = (zh, en) => english ? en : zh;
self.onmessage = async ({ data }) => {
  try {
    if (!(data.buffer instanceof ArrayBuffer) || data.buffer.byteLength > 128 * 1024 * 1024) throw new Error(tr('STEP 文件不能超过 128 MB', 'STEP files must not exceed 128 MB'));
    self.postMessage({ type: 'progress', text: tr('正在启动 STEP 解析器…', 'Starting the STEP parser…') });
    importScripts('sha256.js', 'vendor/occt/occt-import-js.js');
    const occt = await occtimportjs({ locateFile: name => new URL('vendor/occt/' + name, self.location.href).href, print: () => {}, printErr: () => {} });
    const hash = Array.from(new Uint8Array(await studioSha256(data.buffer)), n => n.toString(16).padStart(2, '0')).join('');
    // Bound chord error and normal rotation together on reflective curved faces.
    const qualities = { draft: [0.004, 0.35], standard: [0.0005, 0.25], fine: [0.0001, 0.12] };
    const quality = Object.hasOwn(qualities, data.quality) ? data.quality : 'standard';
    self.postMessage({ type: 'progress', text: tr('正在读取 STEP 并生成预览网格…', 'Reading STEP and building the preview mesh…') });
    const [linearDeflection, angularDeflection] = qualities[quality];
    const result = occt.ReadStepFile(new Uint8Array(data.buffer), { linearUnit: 'millimeter', linearDeflectionType: 'bounding_box_ratio', linearDeflection, angularDeflection });
    if (!result.success || !result.meshes?.length) throw new Error(tr('STEP 中没有可显示的面，或文件无法解析', 'The STEP file has no displayable faces or cannot be parsed'));
    const triangleCount = result.meshes.reduce((sum, mesh) => sum + mesh.index.array.length / 3, 0);
    if (result.meshes.length > 20000 || triangleCount > 3000000) throw new Error(tr('预览超过 20000 个网格或 300 万三角面，请选择快速精度或拆分模型', 'The preview exceeds 20,000 meshes or 3 million triangles. Choose draft quality or split the model'));
    restoreOccurrenceNames(result.root, data.buffer);
    const transfers = [];
    for (const mesh of result.meshes) {
      mesh.attributes.position.array = new Float32Array(mesh.attributes.position.array);
      mesh.index.array = new Uint32Array(mesh.index.array);
      transfers.push(mesh.attributes.position.array.buffer, mesh.index.array.buffer);
      if (mesh.attributes.normal) { mesh.attributes.normal.array = new Float32Array(mesh.attributes.normal.array); transfers.push(mesh.attributes.normal.array.buffer); }
    }
    self.postMessage({ type: 'result', result, hash, quality }, transfers);
  } catch (error) { self.postMessage({ type: 'error', message: error instanceof Error ? error.message : tr('STEP 解析失败，请检查文件或降低预览精度', 'STEP parsing failed. Check the file or lower the preview quality') }); }
};
