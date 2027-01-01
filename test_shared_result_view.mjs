import {readFile} from 'node:fs/promises';
import test from 'node:test';
import assert from 'node:assert/strict';
const source=await readFile(new URL('./static/shared-result-view.js',import.meta.url),'utf8');
const {sharedEvaluation,sharedReviewLabel,usableSharedCorrection}=await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
test('shared corrected metrics replace original metrics and point to corrected download',()=>{
 const data={metrics:{geometric:{CD_L2:100}},sharedCorrection:{id:'new',metrics:{geometric:{CD_L2:1}},evaluation:{metricsUrl:'/corrected'}}};
 const selected=sharedEvaluation(data);assert.equal(selected.metrics.geometric.CD_L2,1);assert.equal(selected.correctedMetricsUrl,'/corrected');
 assert.equal(sharedEvaluation(data,false),data);assert.equal(data.metrics.geometric.CD_L2,100);
});
test('pending or invalid corrected values show missing values without leaking previous metrics',()=>{
 const data={metrics:{geometric:{CD_L2:100}},sharedCorrection:{metrics:{geometric:{CD_L2:NaN,'F-Score':Infinity}}}};
 const selected=sharedEvaluation(data);assert.equal(selected.metrics.geometric.CD_L2,null);assert.equal(selected.metrics.geometric['F-Score'],null);
 assert.equal(selected.metrics.texture.psnr,null);assert.equal(selected.metricsAvailable,false);
});
test('updated source invalidates the corrected display and marks the shared review stale',()=>{
 const data={sharedCorrection:{id:'old',stale:true}};assert.equal(usableSharedCorrection(data),null);assert.equal(sharedEvaluation(data),data);
 assert.match(sharedReviewLabel({status:'manual',stale:true}),/Needs re-review/);assert.equal(sharedReviewLabel({status:'manual'}),'Manual Correction');
});
