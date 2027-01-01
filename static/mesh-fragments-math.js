// Analyze mesh topology without modifying any source buffer. Runs in a worker.
export function smallFragments(positions, indices, ratio = .01) {
  const count = positions.length / 3;
  if (!count || !indices.length) return { triangles: new Float32Array(), centers: new Float32Array(), faceIds: new Uint32Array(), components: 0, faces: 0 };
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i++) {
    if (!Number.isFinite(positions[i])) throw new Error("Mesh contains invalid coordinates");
    const axis = i % 3; min[axis] = Math.min(min[axis], positions[i]); max[axis] = Math.max(max[axis], positions[i]);
  }
  // Weld duplicated seam vertices at a tiny relative tolerance for unindexed GLB.
  const epsilon = Math.max(Math.hypot(...max.map((v, i) => v - min[i])) * 1e-7, 1e-12);
  const parent = Int32Array.from({ length: count }, (_, i) => i), sizes = new Uint32Array(count).fill(1);
  const root = (v) => { while (parent[v] !== v) { parent[v] = parent[parent[v]]; v = parent[v]; } return v; };
  const union = (a, b) => { a = root(a); b = root(b); if (a === b) return; if (sizes[a] < sizes[b]) [a, b] = [b, a]; parent[b] = a; sizes[a] += sizes[b]; };
  let capacity = 1; while (capacity < count * 2) capacity *= 2;
  const table = new Int32Array(capacity).fill(-1), mask = capacity - 1;
  const quantized = new Int32Array(positions.length);
  for (let v = 0; v < count; v++) {
    const k = v * 3;
    const x = quantized[k] = Math.round((positions[k] - min[0]) / epsilon);
    const y = quantized[k+1] = Math.round((positions[k+1] - min[1]) / epsilon);
    const z = quantized[k+2] = Math.round((positions[k+2] - min[2]) / epsilon);
    let slot = (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) & mask;
    while (table[slot] !== -1) {
      const other = table[slot], j = other * 3;
      if (quantized[j] === x && quantized[j+1] === y && quantized[j+2] === z) { union(v, other); break; }
      slot = (slot + 1) & mask;
    }
    if (table[slot] === -1) table[slot] = v;
  }
  for (let i = 0; i < indices.length; i += 3) { union(indices[i], indices[i+1]); union(indices[i], indices[i+2]); }
  const faces = new Uint32Array(count);
  for (let i = 0; i < indices.length; i += 3) faces[root(indices[i])]++;
  let largest = -1;
  for (let i = 0; i < count; i++) if (faces[i] && (largest < 0 || faces[i] > faces[largest])) largest = i;
  const cutoff = Math.max(1, Math.floor(faces[largest] * ratio));
  const offsets = new Int32Array(count).fill(-1); let components = 0, selected = 0;
  for (let i = 0; i < count; i++) if (i !== largest && faces[i] && faces[i] <= cutoff) { offsets[i] = components++ * 3; selected += faces[i]; }
  const triangles = new Float32Array(selected * 9), centers = new Float32Array(components * 3);
  const faceIds = new Uint32Array(selected);
  let out = 0;
  for (let i = 0; i < indices.length; i += 3) {
    const r = root(indices[i]), offset = offsets[r]; if (offset < 0) continue;
    faceIds[out / 9] = i / 3;
    for (let j = 0; j < 3; j++) for (let axis = 0; axis < 3; axis++) {
      const value = positions[indices[i+j]*3+axis]; triangles[out++] = value; centers[offset+axis] += value / (faces[r] * 3);
    }
  }
  return { triangles, centers, faceIds, components, faces: selected };
}
