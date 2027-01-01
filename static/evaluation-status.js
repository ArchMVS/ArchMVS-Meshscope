export function backgroundEvaluationStatus(record) {
  const job=record?.evaluationJob;
  if(job?.status==='queued')return `Background evaluation queued${job.queuePosition>1?` · ${job.queuePosition-1} ahead`:''}`;
  if(job?.status==='working')return `Evaluating in background · ${Math.max(0,Math.min(100,Number(job.progress)||0))}%`;
  if(job?.status==='error')return `Background evaluation failed · ${job.message||'Retry available; correction preserved'}`;
  if(record?.metrics?.configuration?.engine==='archmvs')return record.metrics.texture_error?'Background geometric evaluation complete · Texture unavailable, retry available':'Background evaluation complete';
  return record?'Original evaluation not submitted yet':'Auto-evaluates in background after saving';
}
