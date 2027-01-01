import * as THREE from "three";

export class FragmentHighlight {
  constructor(status) { this.status = status; }
  clear() {
    this.selection = null;
    this.worker?.terminate(); this.worker = null;
    if (this.overlay) { this.overlay.removeFromParent(); this.overlay.traverse(o => { o.geometry?.dispose(); o.material?.dispose(); }); this.overlay = null; }
  }
  show(target, enabled) {
    this.clear();
    if (!enabled) { this.status("Check to highlight small disconnected fragments in yellow"); return; }
    if (!target) { this.status("Waiting for Seg mesh to load..."); return; }
    this.status("Detecting small fragments...");
    // Copy currently visible triangles into Seg-local coordinates, including cuts.
    target.updateWorldMatrix(true, true);
    const inverse = target.matrixWorld.clone().invert(), meshes = [];
    target.traverse(o => { if (o.isMesh && !o.userData.fragmentHighlight && !o.userData.editorSelection && o.geometry.getAttribute("position")) meshes.push(o); });
    const vertexCount = meshes.reduce((n, o) => n + o.geometry.getAttribute("position").count, 0);
    const indexCount = meshes.reduce((n, o) => n + (o.geometry.index?.count ?? o.geometry.getAttribute("position").count), 0);
    if (!indexCount) { this.status("Current Seg mesh has no triangles to inspect"); return; }
    const positions = new Float32Array(vertexCount * 3), indices = new Uint32Array(indexCount), point = new THREE.Vector3();
    let vertexOffset = 0, indexOffset = 0;
    for (const mesh of meshes) {
      const geometry = mesh.geometry, attribute = geometry.getAttribute("position"), matrix = inverse.clone().multiply(mesh.matrixWorld);
      for (let i = 0; i < attribute.count; i++) { point.fromBufferAttribute(attribute, i).applyMatrix4(matrix); point.toArray(positions, (vertexOffset+i)*3); }
      const count = geometry.index?.count ?? attribute.count;
      for (let i = 0; i < count; i++) indices[indexOffset++] = vertexOffset + (geometry.index ? geometry.index.getX(i) : i);
      vertexOffset += attribute.count;
    }
    const worker = this.worker = new Worker(new URL("./mesh-fragments-worker.js?v=fragments-v2", import.meta.url), { type: "module" });
    const fail = () => { if (this.worker !== worker) return; this.clear(); this.status("Detection failed. Uncheck and try again"); };
    worker.onerror = fail;
    worker.onmessage = ({ data }) => {
      if (this.worker !== worker) return;
      if (data.error) { fail(); return; }
      worker.terminate(); this.worker = null;
      if (!data.faces) { this.status("No small fragments detected"); return; }
      const overlay = this.overlay = new THREE.Group(); overlay.userData.fragmentHighlight = true;
      const geometry = new THREE.BufferGeometry(); geometry.setAttribute("position", new THREE.BufferAttribute(data.triangles, 3));
      const surface = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ color: 0xffe15a, side: THREE.DoubleSide, depthTest: false, depthWrite: false, transparent: true, opacity: .8, toneMapped: false, fog: false }));
      const points = new THREE.BufferGeometry(); points.setAttribute("position", new THREE.BufferAttribute(data.centers, 3));
      const markers = new THREE.Points(points, new THREE.ShaderMaterial({ depthTest: false, depthWrite: false, transparent: true,
        vertexShader: "void main(){gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);gl_PointSize=10.;}",
        fragmentShader: "void main(){float d=length(gl_PointCoord-vec2(.5));if(d>.5)discard;gl_FragColor=vec4(1.,.88,.22,.95);}" }));
      for (const object of [surface, markers]) { object.userData.fragmentHighlight = true; object.renderOrder = 4; object.raycast = () => {}; overlay.add(object); }
      target.add(overlay);
      this.selection = { target, visibleCount: indexCount / 3, faceIds: data.faceIds };
      this.status(`Yellow: ${data.components.toLocaleString()} small components · ${data.faces.toLocaleString()} faces`);
    };
    worker.postMessage({ positions, indices }, [positions.buffer, indices.buffer]);
  }
}
