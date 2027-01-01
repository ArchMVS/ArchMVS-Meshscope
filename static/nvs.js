"use strict";
const $=id=>document.getElementById(id);
const metrics={psnr_fg:"FG PSNR ↑",ssim_fg:"FG SSIM ↑",lpips_fg_alex:"LPIPS ↓",clip_image_cosine:"CLIP ↑",coverage:"Coverage ↑",psnr_inter:"Inter PSNR ↑",ssim_inter:"Inter SSIM ↑"};
const states={ok:"Completed",pending:"Pending",auditing:"Auditing Training Frames",queued:"Queued for Localization",localizing:"Localizing",segmenting:"Segmenting",verifying:"Verifying Coordinates",scoring:"Scoring",score_review:"Score Pending Review",mapping_review:"Frame Source Pending Audit",source_pending:"Source Pending Audit",geometry:"Geometry Only",missing:"No Output",stale:"Outdated Version",revision_pending:"Revision Pending Eval",pose_pending:"Localization Failed",mask_review:"Mask Pending Review",score_pending:"Score Pending Review",coordinate_pending:"Coordinates/Silhouette Pending Audit",models_pending:"Model Pending Eval"};
const entry=new URLSearchParams(location.search);
let mode=entry.get("mode")==="original"?"original":"shared",selected=entry.get("group"),frame=null,rows=[],page=0,sortKey=null,order=1,generation=0,seq=0;
const num=(x,k)=>typeof x!=="number"?"—":k==="coverage"?(x*100).toFixed(2)+"%":x.toFixed(k.includes("psnr")?2:4);
const value=(r,k)=>r.metrics[k]?.perfect?"∞":num(r.metrics[k]?.value,k);
const el=(tag,text,cl)=>{let a=document.createElement(tag);if(text!=null)a.textContent=text;if(cl)a.className=cl;return a};
const opt=(id,items)=>Object.entries(items).forEach(([k,v])=>$(id).add(new Option(v,k)));
opt("metric",metrics);opt("status",states);
const keys=["case","pose","method","count","version","status","registered",...Object.keys(metrics),"gtpsnr","gtssim"];
const labels=["Artifact","Camera","Backend","Training Frames","Active Version","Status","Init → Final · Replaced",...Object.values(metrics),"Original GT PSNR","Original GT SSIM"];
keys.forEach((key,i)=>{const th=el("th"),b=el("button",labels[i]);b.onclick=()=>{order=sortKey===key?-order:(metrics[key]&&key!=="lpips_fg_alex"?-1:1);sortKey=key;page=0;draw()};th.append(b);$("columns").append(th)});
async function get(url){
 const res=await fetch(url,{cache:"no-store"});
 if(res.status===401){location.href="/login?next="+encodeURIComponent(location.pathname+location.search);throw Error("Please sign in")}
 if(!res.ok)throw Error(res.status===409?"Mesh or revision has changed; please refresh":("Load failed HTTP "+res.status));
 return res.json();
}
function query(){
 const q=new URLSearchParams(new FormData($("filters")));
 q.set("mode",mode);q.set("axis",$("axis").value);q.set("metric",$("metric").value);q.set("paired",$("paired").checked?"1":"0");
 return q;
}
function draw(){
 const getval=(r,k)=>metrics[k]?r.metrics[k]?.value:k.startsWith("gt")?r.gt[k.slice(2)]:r[k];
 if(sortKey)rows.sort((a,b)=>{let x=getval(a,sortKey),y=getval(b,sortKey);if(x==null||y==null)return (x==null)-(y==null);return order*(typeof x==="number"?x-y:String(x).localeCompare(String(y),"en",{numeric:true}))});
 const n=Math.max(1,Math.ceil(rows.length/50));page=Math.min(n-1,Math.max(0,page));
 $("page").textContent=(page+1)+" / "+n;$("prev").disabled=!page;$("next").disabled=page>=n-1;
 $("rows").replaceChildren();
 rows.slice(page*50,page*50+50).forEach(r=>{
  const ok=r.status==="ok",tr=el("tr",null,ok?"open":"dim");
  if(r.group===selected)tr.classList.add("chosen");
  const vs=r.revision?"Revised · -"+r.deleted+" faces":r.version==="original"?"Original":"—";
  const text=[r.case,r.pose.toUpperCase(),r.method,r.count,vs,ok&&r.batch==="qwen_v2_review_20261231"?"Completed · Pose Manually Approved":states[r.status]||r.status,r.registered?r.initial+" → "+r.registered+"/20 · "+r.replaced:"—",...Object.keys(metrics).map(k=>value(r,k)),num(r.gt.psnr,"psnr"),num(r.gt.ssim,"ssim")];
  text.forEach((x,i)=>{const cell=el("td",x,i===5?(ok?"good":"warn"):"");if(i===0&&ok){const b=el("button",x);cell.replaceChildren(b)}tr.append(cell)});
  if(ok)tr.onclick=()=>{if(selected!==r.group)frame=null;selected=r.group;detail(r,true);draw()};
  $("rows").append(tr)
 });
}
async function detail(r,scroll){
 const d=$("detail"),id=++seq;
 d.hidden=false;d.replaceChildren(el("p","Loading 20 views..."));
 if(scroll)d.scrollIntoView({behavior:"smooth",block:"start"});
 if(!r||r.status!=="ok"){d.replaceChildren(el("p",r?states[r.status]||r.status:"Experiment not found under current filters","warn"));const close=el("button","Collapse");close.onclick=()=>{selected=null;d.hidden=true;draw()};d.append(close);return}
 try{
  const root="/api/nvs/"+encodeURIComponent(r.group);
  const data=await get(root+"?mode="+mode);
  if(id!==seq)return;
  const line=el("div",null,"titleline"),select=el("select"),close=el("button","Collapse");
  close.onclick=()=>{selected=null;d.hidden=true;draw()};
  data.views.forEach(v=>select.add(new Option("Source Frame "+v.frame+(v.selection_rank>1?" · Backup "+(v.selection_rank-1):""),v.frame)));
  if(data.views.some(v=>v.frame===frame))select.value=frame;
  line.append(el("h2",r.case+" · "+r.pose.toUpperCase()+" / "+r.method+" · "+r.count+" frames"),el("span",r.revision?"Revision "+r.revision.slice(0,8):"Raw Mesh","good"),el("span",null,"grow"),select,close);
  const box=el("div");d.replaceChildren(line,box);
  function view(){
   frame=Number(select.value);const v=data.views.find(x=>x.frame===frame);
   const pics=el("div",null,"imgs");
   [["Real Photo","real.jpg"],["Real SAM2","sam2.png"],["Render","render.jpg"],["Mesh Alpha","alpha.png"],["Pixel MSE · Cyan = Gaps","error.jpg"]].forEach(([label,file])=>{
    const fig=el("figure"),a=el("a"),img=el("img");img.alt=label;
    a.href=img.src=root+"/"+frame+"/"+file+"?mode="+mode+"&key="+data.key;a.target="_blank";a.rel="noopener";
    a.append(img);fig.append(el("figcaption",label),a);pics.append(fig)
   });
   const line=el("div",null,"scoreline");for(const k of Object.keys(metrics))line.append(el("span",metrics[k]+" "+((k==="psnr_fg"&&v.perfect_fg||k==="psnr_inter"&&v.perfect_inter)?"∞":num(v[k],k))));
   const scores=el("div");
   for(const b of ["black","white"])scores.append(el("p",(b==="black"?"Black fill":"White fill")+" · "+["mse","psnr","ssim","lpips_fg_alex","clip_image_cosine"].map((k,j)=>["MSE","PSNR","SSIM","LPIPS","CLIP"][j]+" "+(k==="psnr"&&v[b+"_perfect"]?"∞":num(v[b+"_"+k],k))).join("  ")));
   const qc=el("p","Inliers "+v.loc_inliers+" · Reproj. median "+num(v.loc_median,"px")+" px · P90 "+num(v.loc_p90,"px")+" px · FG / Inter "+v.n_real+" / "+v.n_inter+" px · Coord "+r.coordinate+" · Forward scale "+Number(data.scale).toPrecision(7));
   const gates=[];
   if(/^q2[0-9a-f]{14}$/.test(r.mask||"")){
    gates.push(el("p","Real-photo mask reviewed · Qwen multi-round labeling & review · SAM2 multi-keyframe propagation · Isolated regions checked"));
    const p=data.projection;
    const review=p?.reviewed_loo;
    if(review?.accepted&&review.automatic_ok===false){
     gates.push(el("p","Localization manually approved · 20 / 20 test photos passed auto-check · Leave-one-out training frame #"+review.frame+" reprojection P90 was "+Number(review.p90).toFixed(2)+" px, above the "+Number(review.limit_px).toFixed(2)+" px auto threshold.","warn"));
    }
    if(r.method==="instant_angelo"&&p&&Array.isArray(p.train_iou)&&p.train_iou.length){
     const vals=[...p.train_iou].sort((a,b)=>a-b);
     const n=vals.length,median=(vals[Math.floor((n-1)/2)]+vals[Math.floor(n/2)])/2;
     const sourceName=p.normalization==="training_geometry"?"Cameras saved during training":"Cameras reproduced from training config";
     gates.push(el("p","Instant-Angelo · "+sourceName+" · "+n+" training views · Median silhouette IoU "+median.toFixed(3)+" · "+vals.filter(x=>x>=.55).length+"/"+n+" views >= 0.55 · Max projection offset "+Number(p.max_pixels).toFixed(4)+" px","good"));
    }
   }
   const source=el("p","Bin #"+v.bin_no+" · "+(v.pts_ms/1000).toFixed(3)+" s · Primary "+v.first_frame+" · Selected rank #"+v.selection_rank+" · Nearest training frame "+num(v.nearest_training_ms,"psnr")+" ms");
   box.replaceChildren(pics,source,line,scores,qc,...gates,el("p","AlexNet v0.1 · "+data.models.clip+" · "+data.models.preprocess+" · Mask "+r.mask+" · Batch "+r.batch));
  }
  select.onchange=view;view()
 }catch(e){if(id===seq)d.replaceChildren(el("p",e.message,"warn"))}
}
async function refresh(){
 const id=++generation;++seq;
 for(const name of ["shared","original"]){$(name).classList.toggle("active",mode===name);$(name).setAttribute("aria-pressed",String(mode===name))}
 const q=query();
 $("subtitle").textContent="Checking results and revisions...";$("detail").hidden=true;
 try{
  const data=await get("/api/nvs?"+q);
  if(id!==generation)return;
  rows=data.entries.sort((a,b)=>(b.status==="ok")-(a.status==="ok")||a.case.localeCompare(b.case));
  if($("case").options.length===1)[...new Set(rows.map(r=>r.case))].sort().forEach(x=>$("case").add(new Option(x,x)));
  const valid=rows.filter(r=>r.status==="ok");
  $("subtitle").textContent=valid.length+" / "+rows.length+" experiments completed · "+new Set(valid.map(x=>x.case)).size+" artifacts · "+valid.filter(r=>r.revision).length+" revisions · "+data.protocol;
  $("totals").textContent=rows.length+" total, "+(rows.length-valid.length)+" excluded from stats";
  ["summary","views"].forEach(k=>$(k).href="/api/nvs/export/"+k+".csv?"+q);
  const metric=q.get("metric"),max=Math.max(.00001,...data.stats.map(x=>Math.abs(x.value)));
  $("bars").replaceChildren();
  for(const x of data.stats){
   const b=el("div",null,"bar"),t=el("div",null,"track"),fill=el("div");
   fill.style.width=(x.perfect?100:Math.abs(x.value)/max*100)+"%";t.append(fill);
   b.append(el("span",x.label),t,el("b",x.perfect?"∞":num(x.value,metric)),el("span",x.cases+" artifacts · "+x.groups+" experiments"));
   $("bars").append(b)
  }
  if(!data.stats.length)$("bars").append(el("p","No matching samples. Try adjusting the filters or pairing scope."));
  page=0;draw();if(selected)detail(rows.find(x=>x.group===selected),false);
 }catch(e){if(id===generation){$("subtitle").textContent=e.message;rows=[];draw();$("bars").replaceChildren()}}
}
$("prev").onclick=()=>{page--;draw()};$("next").onclick=()=>{page++;draw()};
$("filters").onchange=()=>{selected=null;refresh()};$("filters").onreset=()=>{selected=null;setTimeout(refresh,0)};
for(const k of ["axis","metric","paired"])$(k).onchange=refresh;
for(const k of ["shared","original"])$(k).onclick=()=>{mode=k;refresh()};
$("refresh").onclick=refresh;refresh();
