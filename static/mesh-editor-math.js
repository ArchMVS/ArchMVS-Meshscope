export function rectanglePlanes(matrix, rectangle) {
  const rows = [0,1,2,3].map((i) => matrix.slice(i*4,i*4+4));
  const add = (a,b,k) => a.map((value,i) => value + k*b[i]);
  const negate = (row) => row.map((value) => -value);
  const planes = [add(rows[0],rows[3],-rectangle.minX),add(negate(rows[0]),rows[3],rectangle.maxX),
    add(rows[1],rows[3],-rectangle.minY),add(negate(rows[1]),rows[3],rectangle.maxY),
    add(rows[2],rows[3],1),add(negate(rows[2]),rows[3],1)];
  return planes.map((plane) => {
    const norm = Math.hypot(...plane.slice(0,3));
    if (!Number.isFinite(norm) || norm < 1e-12) throw new Error("Invalid clip selection");
    return plane.map((value) => value/norm);
  });
}

export function insidePlanes(x,y,z,planes) {
  for (const p of planes) if (x*p[0]+y*p[1]+z*p[2]+p[3] < -1e-7) return false;
  return true;
}

// One bit per original face, low bit first. Repeated cleanups share one mask
// regardless of the number of islands or intervening box cuts.
export function fragmentMask(cuts, faceCount) {
  const cut = cuts.find(c => c.kind === "fragments");
  if (!cut) return null;
  const raw = atob(cut.bits);
  if (cut.faceCount !== faceCount || raw.length !== Math.ceil(faceCount / 8))
    throw new Error("Fragment mask does not match the original mesh. Please reopen the editor.");
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

export function withFragmentCut(records, cuts, { faceIds, visibleCount }) {
  // Worker indices refer to visible triangles in traversal order. Walk keep
  // in exactly the order used to rebuild each mesh's index buffer.
  const faceCount = records.reduce((n, r) => n + r.keep.length, 0);
  const mask = fragmentMask(cuts, faceCount) || new Uint8Array(Math.ceil(faceCount / 8));
  const stale = "Highlighted fragments do not match the current mesh. Please run detection again.";
  if (!faceIds.length || faceIds.length >= visibleCount) throw new Error(stale);
  let original = 0, visible = 0, selected = 0;
  for (const { keep } of records) {
    for (let i = 0; i < keep.length; i++, original++) {
      if (!keep[i]) continue;
      if (visible++ === faceIds[selected]) {
        mask[original >> 3] |= 1 << (original & 7);
        selected++;
      }
    }
  }
  if (visible !== visibleCount || selected !== faceIds.length) throw new Error(stale);
  let raw = "";
  for (let i = 0; i < mask.length; i += 32768)
    raw += String.fromCharCode(...mask.subarray(i, i + 32768));
  return [...cuts.filter(c => c.kind !== "fragments"), { kind: "fragments", faceCount, bits: btoa(raw) }];
}

export function keptFaces(centers,boxes,mask=null,firstFace=0) {
  const keep = new Uint8Array(centers.length/3); keep.fill(1);
  for (let i=0;i<keep.length;i++) {
    const face = firstFace + i;
    if (mask && (mask[face >> 3] & (1 << (face & 7)))) { keep[i] = 0; continue; }
    for (const cut of boxes) if (insidePlanes(centers[i*3],centers[i*3+1],centers[i*3+2],cut.planes)) { keep[i]=0; break; }
  }
  return keep;
}
