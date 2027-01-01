import {readFile} from 'node:fs/promises';
import test from 'node:test';
import assert from 'node:assert/strict';
const source=(await readFile(new URL('./static/mesh-editor.js',import.meta.url),'utf8')).replace(/^import[^\n]*\n/gm,'');
const {MeshEditor}=await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
const statusSource=await readFile(new URL('./static/evaluation-status.js',import.meta.url),'utf8');
const {backgroundEvaluationStatus}=await import(`data:text/javascript;base64,${Buffer.from(statusSource).toString('base64')}`);
const record={id:'saved-revision',metrics:{},evaluationJob:{status:'queued'}};
function editor(){
 const events=[];
 return {events,ready:true,busy:false,readOnly:false,dirty:true,opened:true,generation:1,group:{id:'frame1'},
  process:async()=>record,snapshot:()=>({matrix:[],cuts:[]}),renderMetrics:()=>{},message:()=>{},render:()=>{},watchEvaluation:()=>{},toast:()=>{},
  close(){this.opened=false;events.push('closed');},
  onNext:async(saved,group)=>{assert.equal(saved,record);assert.equal(group.id,'frame1');events.push('next');},
  onSaved:async()=>{events.push('reload');}};
}
test('save and next navigates after mesh persistence while GPU evaluation is still queued',async()=>{
 const e=editor();await MeshEditor.prototype.save.call(e,true);
 assert.deepEqual(e.events,['closed','next']);assert.equal(e.savedRecord.evaluationJob.status,'queued');assert.equal(e.dirty,false);
});
test('failed mesh save stays on current frame and preserves unsaved edits',async()=>{
 const e=editor();e.process=async()=>null;await MeshEditor.prototype.save.call(e,true);
 assert.deepEqual(e.events,[]);assert.equal(e.opened,true);assert.equal(e.dirty,true);
});
test('next on an already saved revision does not save or enqueue duplicate work',async()=>{
 const e=editor();e.dirty=false;e.savedRecord=record;e.process=async()=>{throw Error('must not save twice');};
 await MeshEditor.prototype.save.call(e,true);assert.deepEqual(e.events,['closed','next']);
});
test('explicit reevaluation only schedules a job and leaves editing available',async()=>{
 const e=editor();e.dirty=false;e.savedRecord=structuredClone(record);let calls=0;
 e.api=async()=>{calls++;return {id:'job',status:'queued'};};e.isCurrent=()=>true;
 await MeshEditor.prototype.evaluate.call(e);assert.equal(calls,1);assert.equal(e.busy,false);assert.equal(e.opened,true);
 assert.equal(e.savedRecord.evaluationJob.status,'queued');assert.equal(e.schedulingEvaluation,false);
});
test('late evaluation polling cannot replace a newer saved revision',async()=>{
 const e=editor();e.savedRecord=structuredClone(record);e.isCurrent=()=>true;
 let tick,resolve;const previousSetTimeout=globalThis.setTimeout;
 try{globalThis.setTimeout=(callback)=>{tick=callback;return 0;};MeshEditor.prototype.watchEvaluation.call(e);}finally{globalThis.setTimeout=previousSetTimeout;}
 e.api=()=>new Promise(r=>{resolve=r;});const running=tick();e.savedRecord={id:'new-revision'};
 resolve({...record,metrics:{geometric:{CD_L2:1}}});await running;
 assert.equal(e.savedRecord.id,'new-revision');
});
test('queued, running, failed and completed evaluations have distinct status text',()=>{
 assert.match(backgroundEvaluationStatus({evaluationJob:{status:'queued',queuePosition:3}}),/2 ahead/);
 assert.match(backgroundEvaluationStatus({evaluationJob:{status:'working',progress:50}}),/50%/);
 assert.match(backgroundEvaluationStatus({evaluationJob:{status:'error',message:'Retryable'}}),/failed/);
 assert.match(backgroundEvaluationStatus({metrics:{configuration:{engine:'archmvs'}}}),/complete/);
});
