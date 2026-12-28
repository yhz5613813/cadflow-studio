import type { Artifact } from '../../shared/types';

// Analysis snapshots are solver inputs,
// so they must not replace the editable design when reopening the project.
export function choosePreview(files: Artifact[]): Artifact | undefined {
  const models = files.filter(file => file.kind === 'model'
    && !file.path.startsWith('structural/') && !file.path.startsWith('studio/cad-inspections/')
    && /\.(glb|gltf|stl|obj|step|stp|scadpkg|zip)$/i.test(file.name));
  // Saving an export updates its timestamp. Reopen the working model when present.
  const first = models.find(file => !file.path.startsWith('exports/')) ?? models[0];
  if (!first) return files.find(file => file.kind === 'model' && file.path === 'assembly.json');
  // A notebook publishes a scene and a STEP. The latter carries measurable CAD faces.
  if (!/\.stl$/i.test(first.path) && !/^[^/]+\.scadpkg$/i.test(first.path)) return first;
  // Prefer CAD faces only from the same export, never from an older design.
  const stem = first.path.replace(/\.(stl|scadpkg)$/i, '').toLowerCase();
  return models.find(file => /\.(step|stp)$/i.test(file.path) && file.path.replace(/\.(step|stp)$/i, '').toLowerCase() === stem) || first;
}
