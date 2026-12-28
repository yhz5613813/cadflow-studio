// Keep STEP parsing off the HTTP event loop. Only frozen publication bytes enter this worker.
import { parentPort, workerData } from 'node:worker_threads';
import { tsImport } from 'tsx/esm/api';
import factory from 'occt-import-js';

const { readFaces } = await tsImport('../src/scene/changes.ts', import.meta.url);
const { verify, plate } = await tsImport('../src/scene/requirements.ts', import.meta.url);
const { publishedReadings } = await tsImport('../src/scene/measurements.ts', import.meta.url);
const occt = await factory({ print: () => {}, printErr: () => {} });
function geometry(bytes) {
  const model = occt.ReadStepFile(bytes, { linearUnit: 'millimeter', linearDeflectionType: 'bounding_box_ratio',
    linearDeflection: 0.001, angularDeflection: 0.35 });
  if (!model.success || !model.meshes.length) throw Error('STEP 无法解析');
  return readFaces(model.meshes.map(m => ({ positions: m.attributes.position.array, normals: m.attributes.normal.array,
    index: m.index.array, faces: m.brep_faces })));
}
const faces = geometry(workerData.bytes);
let prior;
if (workerData.previous) {
  try { prior = plate(geometry(workerData.previous)); } catch { /* comparison stays unresolved */ }
}
const evidence = publishedReadings(workerData.pin, workerData.inspection);
const results = verify(workerData.rows, plate(faces), prior, faces, evidence);
parentPort.postMessage(results.map(({ title, actual, status }) => ({ title, actual, status })));
