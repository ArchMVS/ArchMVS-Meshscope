import {readFile} from "node:fs/promises";
import test from "node:test";
import assert from "node:assert/strict";
const source=await readFile(new URL('./static/mesh-editor-math.js',import.meta.url),'utf8');
const {rectanglePlanes,insidePlanes,keptFaces,fragmentMask,withFragmentCut}=await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
const identity=[1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1];
test('rectangle selection contains front and back centroids but excludes outside and clipped points',()=>{
 const p=rectanglePlanes(identity,{minX:-.25,maxX:.25,minY:-.5,maxY:.5});
 assert.equal(insidePlanes(0,0,.75,p),true);assert.equal(insidePlanes(0,0,-.75,p),true);
 assert.equal(insidePlanes(.3,0,0,p),false);assert.equal(insidePlanes(0,0,2,p),false);assert.equal(insidePlanes(0,0,-2,p),false);
});
test('selection planes are stored in original coordinates after scaling and translation',()=>{
 const p=rectanglePlanes([2,0,0,1,0,2,0,0,0,0,2,0,0,0,0,1],{minX:-.5,maxX:.5,minY:-.5,maxY:.5});
 assert.equal(insidePlanes(-.5,0,0,p),true);assert.equal(insidePlanes(0,0,0,p),false);
});
test('multiple deletions use a union and keep untouched triangles',()=>{
 const a=rectanglePlanes(identity,{minX:-.3,maxX:.3,minY:-.3,maxY:.3});
 const b=rectanglePlanes(identity,{minX:.5,maxX:.9,minY:-.3,maxY:.3});
 assert.deepEqual([...keptFaces(new Float64Array([0,0,0,.7,0,0,-.8,0,0]),[{planes:a},{planes:b}])],[0,0,1]);
 assert.deepEqual([...keptFaces(new Float64Array([0,0,0,.7,0,0]),[])],[1,1]);
});
test('degenerate camera matrices are rejected',()=>{assert.throws(()=>rectanglePlanes(Array(16).fill(0),{minX:-1,maxX:1,minY:-1,maxY:1}));});

test("yellow faces map through earlier box cuts and mesh boundaries, even across bytes",()=>{
  const box={planes:rectanglePlanes(identity,{minX:-.1,maxX:.1,minY:-.1,maxY:.1})};
  const a=new Float64Array([0,0,0, .2,0,0, .3,0,0]);
  const b=new Float64Array([.4,0,0, .5,0,0, .6,0,0, .7,0,0, .8,0,0, .9,0,0, 1,0,0]);
  const records=[{keep:keptFaces(a,[box])},{keep:keptFaces(b,[box])}];
  const cuts=withFragmentCut(records,[box],{visibleCount:9,faceIds:new Uint32Array([0,2,7])});
  const mask=fragmentMask(cuts,10);
  assert.deepEqual([...mask],[10,1]);
  assert.equal(cuts[1].bits,"CgE=");
  assert.deepEqual([...keptFaces(a,[box],mask)],[0,0,1]);
  assert.deepEqual([...keptFaces(b,[box],mask,3)],[0,1,1,1,1,0,1]);
  const next=withFragmentCut([{keep:keptFaces(a,[box],mask)},{keep:keptFaces(b,[box],mask,3)}],
    cuts,{visibleCount:6,faceIds:new Uint32Array([5])});
  assert.equal(next.length,2);
  assert.deepEqual([...fragmentMask(next,10)],[10,3]);
  assert.deepEqual([...fragmentMask(cuts,10)],[10,1]); // undo snapshot is unchanged
  assert.throws(()=>fragmentMask(cuts,11));
});

test("reject empty, stale, duplicate, out-of-range and whole-mesh highlights",()=>{
  const records=[{keep:new Uint8Array([1,1,1])}];
  for(const faceIds of [[],[1,1],[3],[2,0],[0,1,2]])
    assert.throws(()=>withFragmentCut(records,[],{visibleCount:3,faceIds}));
  assert.throws(()=>withFragmentCut(records,[],{visibleCount:5,faceIds:[0]}));
});

test("only current editable highlights are deletable, with no effect from a blue selection", async()=>{
  const editor=(await readFile(new URL('./static/mesh-editor.js',import.meta.url),'utf8')).replace(/^import[^\n]*\n/gm,'');
  const module=await import(`data:text/javascript;base64,${Buffer.from(source+"\n"+editor).toString("base64")}`);
  const checkbox={checked:true},button={},target={},calls=[];
  const e=Object.create(module.MeshEditor.prototype);
  const selection={target,visibleCount:4,faceIds:new Uint32Array([1,3])};
  Object.assign(e,{ready:true,prediction:target,fragments:{selection},selection:{count:1},
    cuts:[],records:[{keep:new Uint8Array([1,1,1,1])}],message(){},commitDeletion(cuts){calls.push(cuts);}});
  const previous=globalThis.document;
  globalThis.document={querySelector:s=>s==="#editor-highlight-fragments"?checkbox:button};
  try {
    for (const [key,value] of Object.entries({busy:true,aligning:true,alignmentPreview:{},readOnly:true,ready:false,prediction:{}})) {
      const before=e[key];e[key]=value;
      e.renderFragmentButton();assert.ok(button.disabled);e.deleteFragments();e[key]=before;
    }
    e.fragments.selection=null;e.deleteFragments();
    e.fragments.selection=selection;checkbox.checked=false;e.deleteFragments();
    assert.equal(calls.length,0);
    checkbox.checked=true;e.renderFragmentButton();assert.equal(button.disabled,false);
    e.deleteFragments();
    assert.equal(calls.length,1);assert.deepEqual([...fragmentMask(calls[0],4)],[10]);
  } finally { globalThis.document=previous; }
});
