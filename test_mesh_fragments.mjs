import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import test from "node:test";
const source=await readFile(new URL("./static/mesh-fragments-math.js",import.meta.url),"utf8");
const {smallFragments}=await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);

function fixture(){
  // 200 face connected body plus a tiny, distant one face island.
  const positions=[0,0,0],indices=[];
  for(let i=0;i<=200;i++)positions.push(Math.cos(i/200*Math.PI*2),Math.sin(i/200*Math.PI*2),0);
  for(let i=0;i<200;i++)indices.push(0,i+1,i+2);
  const first=positions.length/3;positions.push(10,10,0,10.001,10,0,10,10.001,0);indices.push(first,first+1,first+2);
  return {positions:new Float32Array(positions),indices:new Uint32Array(indices)};
}
test("distant tiny component has a visible marker without changing original mesh buffers",()=>{
  const {positions,indices}=fixture(),before=positions.slice(),indexBefore=indices.slice();
  const result=smallFragments(positions,indices);
  assert.equal(result.components,1);assert.equal(result.faces,1);assert.equal(result.triangles.length,9);
  assert.deepEqual([...result.faceIds],[200]);
  assert.ok(result.centers[0]>10);assert.ok(result.centers[1]>10);
  assert.deepEqual(positions,before);assert.deepEqual(indices,indexBefore);
});
test("duplicated unindexed seam vertices are welded instead of flagging the whole body",()=>{
  const f=fixture(),positions=new Float32Array(f.indices.length*3);
  f.indices.forEach((v,i)=>positions.set(f.positions.subarray(v*3,v*3+3),i*3));
  const result=smallFragments(positions,Uint32Array.from({length:f.indices.length},(_,i)=>i));
  assert.equal(result.components,1);assert.equal(result.faces,1);
});
test("deleting an island removes the highlight, restoring faces detects it again",()=>{
  const f=fixture();assert.equal(smallFragments(f.positions,f.indices.slice(0,-3)).components,0);
  assert.equal(smallFragments(f.positions,f.indices).components,1);
});
test("large separate surfaces are retained as bodies rather than small fragments",()=>{
  const f=fixture(),positions=new Float32Array(f.positions.length*2);positions.set(f.positions);
  positions.set(f.positions.map((v,i)=>i%3===2?v+50:v),f.positions.length);
  const indices=new Uint32Array(f.indices.length*2);indices.set(f.indices);
  indices.set(f.indices.map(v=>v+f.positions.length/3),f.indices.length);
  const result=smallFragments(positions,indices);assert.equal(result.components,2);assert.equal(result.faces,2);
  assert.deepEqual([...result.faceIds],[200,401]);
  result.faceIds.forEach((face,k)=>{
    for(let j=0;j<3;j++){
      const v=indices[face*3+j];
      assert.deepEqual(result.triangles.slice(k*9+j*3,k*9+j*3+3),positions.slice(v*3,v*3+3));
    }
  });
});
test("empty and single connected models do not create false fragments",()=>{
  assert.equal(smallFragments(new Float32Array(),new Uint32Array()).components,0);
  assert.equal(smallFragments(new Float32Array(),new Uint32Array()).faceIds.length,0);
  assert.equal(smallFragments(new Float32Array([0,0,0,1,0,0,0,1,0]),new Uint32Array([0,1,2])).components,0);
});
