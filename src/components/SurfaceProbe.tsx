import { useContext, useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { fieldColor, type SolidSurface } from '../scene/solid-field';
import type { ThermalSurface } from '../../shared/thermal';
import { StageCard, StageContext, StageScale } from './Stage';
import { pickedColor, surfaceExtrema } from './face-feedback';
import { tr } from '../../shared/i18n';

type Source = { geometry: string; temperatures?: string; frames?: number };
type Sample = { value: number; point: THREE.Vector3 };
type Result = { min: Sample; max: Sample; unit: string };

/** Probe the saved, undeformed surface. A triangle sample is the linear field at its centroid. */
export function SurfaceProbe({ geometry, temperatures, frames }: Source) {
  const { view } = useContext(StageContext);
  const [field, setField] = useState<'stress' | 'displacement'>('stress');
  const [result, setResult] = useState<Result>(), [sample, setSample] = useState<Sample>(), [error, setError] = useState('');
  const marker = useRef<THREE.Mesh | null>(null);
  const show = (next: Sample) => {
    if (!marker.current) return;
    marker.current.position.copy(next.point); marker.current.visible = true;
    view.current?.engine()?.controls.dispatchEvent({ type: 'change' });
    setSample(next);
  };
  useEffect(() => {
    const stage = view.current, abort = new AbortController(), { signal } = abort;
    if (!stage) return;
    setError(''); setResult(undefined); setSample(undefined);
    const load = async (url: string) => {
      const response = await fetch(url, { signal });
      if (!response.ok) throw Error(tr('表面取样读取失败 · HTTP ', 'Failed to read surface samples · HTTP ') + response.status);
      return response;
    };
    async function display() {
      const data = await (await load(geometry)).json();
      let points: number[], indices: number[], values: Float32Array | number[], unit: string;
      if (temperatures && frames) {
        const surface: ThermalSurface = data;
        points = surface.points; indices = surface.faces; unit = '°C';
        const all = new Float32Array(await (await load(temperatures)).arrayBuffer()), count = points.length / 3;
        if (all.length !== count * frames) throw Error(tr('温度帧与表面节点不匹配', 'Temperature frames do not match the surface nodes'));
        values = all.slice(all.length - count);
      } else {
        const surface: SolidSurface = data;
        points = surface.points.flat(); indices = surface.triangles.flat();
        unit = field === 'stress' ? 'MPa' : 'mm';
        values = surface.fields![field].map(v => Math.abs(v) * (field === 'stress' ? 1e-6 : 1000));
      }
      if (signal.aborted) return;
      if (!indices.length || indices.length % 3 || points.length !== values.length * 3 || !points.every(Number.isFinite)
        || !values.every(Number.isFinite) || !indices.every(i => Number.isInteger(i) && i >= 0 && i < values.length)) throw Error(tr('表面网格与节点值不匹配', 'Surface mesh does not match the node values'));
      const { low, high } = surfaceExtrema(indices, values);
      const vertex = (i: number) => new THREE.Vector3().fromArray(points, i * 3);
      const min = { value: values[low], point: vertex(low) }, max = { value: values[high], point: vertex(high) };
      const buffer = new THREE.BufferGeometry().setIndex(indices), colors = new Float32Array(points.length), color = new THREE.Color();
      buffer.setAttribute('position', new THREE.Float32BufferAttribute(points, 3));
      for (let i = 0; i < values.length; i++) fieldColor((values[i] - min.value) / (max.value - min.value || 1), color).toArray(colors, i * 3);
      buffer.setAttribute('color', new THREE.BufferAttribute(colors, 3)); buffer.computeBoundingSphere();
      const group = new THREE.Group();
      group.add(new THREE.Mesh(buffer, new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide, toneMapped: false })));
      const pin = new THREE.Mesh(new THREE.SphereGeometry(buffer.boundingSphere!.radius * .022), new THREE.MeshBasicMaterial({ color: pickedColor, depthTest: false, transparent: true }));
      pin.raycast = () => {}; pin.renderOrder = 5; pin.visible = false; pin.position.copy(max.point);
      group.add(pin); marker.current = pin;
      stage!.field(group, triangle => {
        const [a, b, c] = indices.slice(triangle * 3, triangle * 3 + 3);
        show({ point: vertex(a).add(vertex(b)).add(vertex(c)).multiplyScalar(1 / 3), value: (values[a] + values[b] + values[c]) / 3 });
      });
      setResult({ min, max, unit });
    }
    void display().catch(e => { if (!signal.aborted) setError(e.message); });
    return () => { abort.abort(); if (marker.current) { marker.current = null; stage.field(null); } };
  }, [geometry, temperatures, frames, field, view]);
  const format = (s: Sample) => Number(s.value.toPrecision(5)) + ' ' + result?.unit;
  return <>
    {!temperatures && <select className="ui-select" aria-label={tr('取样变量', 'Sampled quantity')} value={field} onChange={e => setField(e.target.value === 'stress' ? 'stress' : 'displacement')}>
      <option value="stress">{tr('等效应力', 'Von Mises stress')}</option><option value="displacement">{tr('总位移', 'Total displacement')}</option>
    </select>}
    {error ? <p role="alert" className="form-error">{error}</p> : !result ? <p>{tr('读取表面节点…', 'Reading surface nodes…')}</p> :
      <StageCard title={temperatures ? tr('末帧表面温度', 'Surface temperature, last frame') : field === 'stress' ? tr('表面等效应力', 'Surface von Mises stress') : tr('表面总位移', 'Surface total displacement')}>
        <StageScale low={format(result.min)} high={format(result.max)}/>
        <div className="face-legend">
          <button onClick={() => show(result.min)}><i style={{ background: '#' + fieldColor(0).getHexString() }}/>{tr('最低点', 'Minimum')}</button>
          <button onClick={() => show(result.max)}><i style={{ background: '#' + fieldColor(result.max.value === result.min.value ? 0 : 1).getHexString() }}/>{tr('最高点', 'Maximum')}</button>
        </div>
        {sample && <output className="face-key"><i style={{ background: pickedColor }}/>{format(sample)}</output>}
        <p>{sample ? 'XYZ · ' + sample.point.toArray().map(n => (n * 1000).toFixed(2)).join(' / ') + ' mm' : tr('点击模型，读取三角面中心值', 'Click the model to read the value at a triangle center')}</p>
      </StageCard>}
  </>;
}
