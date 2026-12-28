/** Camera-linked world axes for one workbench viewport. */
import { Fragment, useEffect, useState } from 'react';
import { OrthographicCamera } from 'three';
import { tr } from '../../shared/i18n';
import { atIso, projectAxes } from '../scene/orientation';
import type { CadRenderer } from '../scene/renderer';
import styles from './OrientationWidget.module.css';

/**
 * @param props Viewport camera and preset controls.
 * @returns Six signed view buttons and an orthographic isometric preset.
 */
export function OrientationWidget({ engine }: { engine: Pick<CadRenderer, 'camera' | 'fit' | 'onOrientation'> }) {
  const [pose, setPose] = useState(() => ({ rotation: engine.camera.quaternion.clone(), ortho: engine.camera instanceof OrthographicCamera }));
  useEffect(() => {
    let last = pose;
    engine.onOrientation = () => {
      const { camera } = engine, ortho = camera instanceof OrthographicCamera;
      if (last.ortho === ortho && last.rotation.equals(camera.quaternion)) return;
      last = { rotation: camera.quaternion.clone(), ortho };
      setPose(last);
    };
    engine.onOrientation();
    return () => { engine.onOrientation = undefined; };
  }, [engine]);
  const points = projectAxes(pose.rotation);
  const iso = tr('等轴测视图 · 从 +X、−Y、+Z 正交看向模型中心', 'Isometric view · Look from +X, −Y, +Z toward the model center in parallel projection');
  return <div className={`axis-widget ${styles.widget}`} role="group" aria-label={tr('视图方向', 'View orientation')}>
    <svg aria-hidden="true" viewBox="-58 -58 116 116">
      {points.map(p => <line key={p.view} data-axis={p.sign[1]} data-negative={p.sign[0] === '−'} x1="0" y1="0" x2={p.x} y2={p.y}/>)}
      <circle r="2.5"/>
    </svg>
    {points.map(p => <Fragment key={p.view}>
      <button type="button" data-axis={p.sign[1]} data-negative={p.sign[0] === '−'} style={{ left: 58 + p.left, top: 58 + p.top }}
        aria-label={p.label} aria-pressed={p.depth > 1 - 1e-9} onClick={() => engine.fit(p.view)}>{p.sign}</button>
      <span aria-hidden="true">{p.label}</span>
    </Fragment>)}
    <button type="button" className={styles.iso} aria-label={iso} aria-pressed={pose.ortho && atIso(pose.rotation)}
      onClick={() => engine.fit('iso')}>{tr('等轴测', 'ISO')}</button>
    <span aria-hidden="true">{iso}</span>
  </div>;
}
