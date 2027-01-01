import {readFile} from 'node:fs/promises';
import test from 'node:test';
import assert from 'node:assert/strict';
const source=(await readFile(new URL('./static/mesh-editor.js',import.meta.url),'utf8')).replace(/^import[^\n]*\n/gm,'');
const {MeshEditor}=await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
function fixture(){
 const nodes=new Map();globalThis.document={querySelector:selector=>{if(!nodes.has(selector))nodes.set(selector,{value:'.5',textContent:'',innerHTML:''});return nodes.get(selector);}};
 const e=Object.create(MeshEditor.prototype),before={matrix:[[1]],cuts:[]},events=[];
 Object.assign(e,{ready:true,busy:false,readOnly:false,opened:true,generation:1,alignmentGeneration:0,group:{id:'g'},context:{sourceVersion:'v'},dirty:true,
  snapshot:()=>structuredClone(before),setMode:()=>{},render:()=>{},message:(...args)=>events.push(['message',...args]),renderMetrics:()=>{},
  restore:(state)=>events.push(['restore',state]),remember:state=>events.push(['remember',state]),events,before});
 return e;
}
test('alignment creates a preview without changing dirty state or saving a revision',async()=>{
 const e=fixture();e.api=async(url,options)=>{assert.match(url,/alignment-suggestions$/);assert.equal(JSON.parse(options.body).strength,.5);return {id:'job',status:'done',sourceVersion:'v',result:{candidates:[{matrix:[[2]],diagnostics:{}}]}};};
 await e.autoAlign();assert.equal(e.dirty,true);assert.ok(e.alignmentPreview);assert.equal(e.aligning,false);
 assert.equal(e.events.some(([name])=>name==='remember'),false);
 e.applyAlignment();assert.equal(e.alignmentPreview,null);assert.deepEqual(e.events.find(([name])=>name==='remember')[1],e.before);
});
test('discard restores precisely the pre-alignment edits and dirty flag',()=>{
 const e=fixture();e.alignmentPreview={before:e.before,beforeDirty:false,candidates:[{matrix:[[2]]}],index:0};
 e.discardAlignment();assert.equal(e.dirty,false);assert.equal(e.alignmentPreview,null);
 assert.deepEqual(e.events.find(([name])=>name==='restore')[1],e.before);
});
test('a cancelled submission arriving late is cancelled on server and never previewed',async()=>{
 const e=fixture();let resolve;const deleted=[];
 e.api=(url,options)=>options.method==='DELETE'?(deleted.push(url),Promise.resolve({})):new Promise(r=>resolve=r);
 const pending=e.autoAlign();e.cancelAlignment();resolve({id:'late',status:'done',sourceVersion:'v',result:{candidates:[{matrix:[[2]]}]}});
 await pending;assert.deepEqual(deleted,['/api/alignment-suggestion-jobs/late']);assert.equal(e.alignmentPreview,undefined);
});
test('old-source suggestions cannot replace current frame and no-improvement keeps pose',async()=>{
 const e=fixture();e.api=async()=>({id:'job',status:'done',sourceVersion:'old',result:{candidates:[{matrix:[[2]]}]}});
 await e.autoAlign();assert.equal(e.alignmentPreview,undefined);assert.equal(e.events.some(([n])=>n==='restore'),false);
 e.api=async()=>({id:'job2',status:'done',sourceVersion:'v',result:{candidates:[]}});
 await e.autoAlign();assert.equal(e.events.some(([n])=>n==='restore'),false);
});
