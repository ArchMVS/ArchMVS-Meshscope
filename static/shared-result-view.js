export function usableSharedCorrection(data){return data?.sharedCorrection&&!data.sharedCorrection.stale?data.sharedCorrection:null;}

export function sharedReviewLabel(review, relabelled=false){
  if(review?.stale)return relabelled?"Unchecked":"Files updated · Needs re-review";
  return {manual:"Manual Correction",ok:"OK",problem:"Issue",unchecked:"Unchecked"}[review?.status]||"Unchecked";
}

export function sharedEvaluation(data,useShared=true){
  const correction=useShared&&usableSharedCorrection(data);
  if(!correction)return data;
  const metrics=correction.metrics||{},geometric=metrics.geometric||{},texture=metrics.texture||{};
  const finite=v=>typeof v==="number"&&Number.isFinite(v)?v:null;
  return {...data,metrics:{...metrics,
    geometric:{...geometric,CD_L2:finite(geometric.CD_L2),"F-Score":finite(geometric["F-Score"]),NC:finite(geometric.NC)},
    texture:{...texture,psnr:finite(texture.psnr),lpips:finite(texture.lpips),ssim:finite(texture.ssim)}},
    metricsError:null,metricsAvailable:Boolean(correction.evaluation?.metricsUrl),
    correctedMetricsUrl:correction.evaluation?.metricsUrl||null,displayedCorrection:correction};
}
