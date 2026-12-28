import * as THREE from 'three';

/** Neutral machined metal for geometry that brings no colour of its own. */
export const studioMetal = () => new THREE.MeshStandardMaterial({ color: '#b4c8d4', metalness: 0.72, roughness: 0.32, side: THREE.DoubleSide });

/** Reflections for the workbench: warm light from above, a cool side and a soft floor, so faces of different direction separate without outlines. */
export function studioEnvironment(renderer: THREE.WebGLRenderer): THREE.Texture {
  const scene = new THREE.Scene(), geometry = new THREE.SphereGeometry(10, 48, 24);
  const material = new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false,
    vertexShader: 'varying vec3 vDirection; void main(){ vDirection = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: `varying vec3 vDirection;
      void main(){
        vec3 d = normalize(vDirection);
        vec3 c = mix(vec3(0.58, 0.61, 0.64), vec3(1.04, 1.04, 1.03), smoothstep(-0.5, 0.75, d.z));
        float cool = smoothstep(0.15, 0.8, dot(d, normalize(vec3(-0.72, -0.66, -0.18))));
        c = mix(c, vec3(0.045, 0.10, 0.155), cool);
        float panel = smoothstep(-0.28, -0.09, d.z) * (1.0 - smoothstep(0.16, 0.28, d.z));
        c = mix(c, vec3(0.085, 0.15, 0.21), panel * 0.82);
        c += vec3(1.05, 1.04, 1.02) * smoothstep(0.91, 0.99, dot(d, normalize(vec3(-0.2, -1.0, 0.4))));
        float shade = smoothstep(0.35, 0.95, dot(d, normalize(vec3(0.35, 0.95, -0.10))));
        c = mix(c, vec3(0.28, 0.33, 0.39), shade * 0.8);
        c += vec3(1.9, 1.8, 1.65) * smoothstep(0.93, 0.985, dot(d, normalize(vec3(0.45, -0.60, 0.66))));
        c += vec3(0.7) * smoothstep(0.90, 0.98, dot(d, normalize(vec3(-0.35, 0.25, 0.90))));
        gl_FragColor = vec4(c, 1.0);
      }`,
  });
  scene.add(new THREE.Mesh(geometry, material));
  const generator = new THREE.PMREMGenerator(renderer), texture = generator.fromScene(scene, 0.02).texture;
  generator.dispose(); geometry.dispose(); material.dispose();
  return texture;
}

/** Ground grid with constant line width that thins out and fades with distance. One small cell measures `cell` units and every fifth line is stronger. */
export class StudioGrid extends THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial> {
  constructor() {
    super(new THREE.PlaneGeometry(1, 1), new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, side: THREE.DoubleSide,
      uniforms: { uCell: { value: 10 }, uRadius: { value: 1000 }, uCenter: { value: new THREE.Vector2() }, uInk: { value: new THREE.Color('#8d979d') }, uStrength: { value: 0.9 } },
      vertexShader: 'varying vec2 vGround; void main(){ vec4 world = modelMatrix * vec4(position, 1.0); vGround = world.xy; gl_Position = projectionMatrix * viewMatrix * world; }',
      fragmentShader: `varying vec2 vGround; uniform float uCell, uRadius, uStrength; uniform vec2 uCenter; uniform vec3 uInk;
        float lines(float cell){
          vec2 at = vGround / cell, width = fwidth(at);
          vec2 near = abs(fract(at - 0.5) - 0.5) / max(width, vec2(1e-6));
          vec2 line = (1.0 - clamp(near - 0.35, 0.0, 1.0)) * (1.0 - smoothstep(0.25, 0.7, width));
          return max(line.x, line.y);
        }
        void main(){
          float far = distance(vGround, uCenter) / uRadius, fade = mix(1.0, 0.2, smoothstep(0.08, 0.5, far)) * (1.0 - smoothstep(0.6, 1.0, far));
          gl_FragColor = vec4(uInk, max(lines(uCell) * 0.36, lines(uCell * 5.0) * 0.6) * fade * uStrength);
          #include <colorspace_fragment>
        }`,
    }));
    this.raycast = () => {}; this.renderOrder = -1;
  }
  setInk(dark: boolean) {
    this.material.uniforms.uInk.value.set(dark ? '#939398' : '#a8a8aa');
    this.material.uniforms.uStrength.value = dark ? 0.17 : 0.25;
  }
  /** Places the grid just below `box`; the cell is the 1-2-5 step that gives a model about sixteen small cells. */
  frame(box: THREE.Box3) {
    const size = box.getSize(new THREE.Vector3()), span = Math.max(size.x, size.y, size.z), center = box.getCenter(new THREE.Vector3());
    const raw = span / 16, power = 10 ** Math.floor(Math.log10(raw)), cell = power * ([1, 2, 5].find(step => step * power >= raw) ?? 10);
    this.position.set(center.x, center.y, box.min.z - size.length() * 0.004);
    this.scale.setScalar(span * 24);
    this.material.uniforms.uCell.value = cell; this.material.uniforms.uRadius.value = span * 11; this.material.uniforms.uCenter.value.set(center.x, center.y);
  }
  dispose() { this.geometry.dispose(); this.material.dispose(); }
}
