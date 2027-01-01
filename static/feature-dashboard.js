const STATUS = {pending:"Pending",processing:"Running",complete:"Auto-check Passed",needs_review:"Needs Review",failed:"Failed",unavailable:"Missing Input",partial:"Sample Verified"};
export const FEATURE_METRICS = [
  ["raw_total","Total Raw Feature Observations"],["raw_mean","Mean Raw Features per Frame"],
  ["raw_min","Min Raw Features per Frame"],["raw_max","Max Raw Features per Frame"],
  ["inliers_total","Total Geometrically Verified Inliers"],["reconstructed_total","Total Reconstructed Observations"],
  ["unique_3d","Unique 3D Points (by ID)"]
];
export function featureNumber(value) {
  return value == null || !Number.isFinite(Number(value)) ? "-" : Number(value).toLocaleString("en-US",{maximumFractionDigits:2});
}
export function categoryMetric(category, scope, key) {
  return category?.metrics?.[scope]?.[key]?.mean ?? null;
}
const esc = value => String(value ?? "").replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;").replaceAll("'","&#039;");

export class FeatureDashboard {
  constructor({api,toast}) {
    this.api=api; this.toast=toast; this.host=document.querySelector("#features60-panel");
    this.active=false; this.category=""; this.search=""; this.caseId=null; this.frameIndex=0;
    this.metric="raw_total"; this.includeReview=false; this.featureMode="geometry_features"; this.caseToken=0; this.frameToken=0; this.refreshToken=0;
    this.host.innerHTML=`
      <article class="glass-panel f60-hero">
        <div><div class="eyebrow">AI TASK · 60 FRAMES · API → SAM2 → COLMAP</div><h3>Artifact Foreground & Feature Statistics</h3>
        <p>Compare feature counts by vessel category, and inspect API foreground/background prompts and SAM2 segmentation frame by frame.</p></div>
        <button id="f60-refresh" class="button ghost" type="button">Refresh Progress</button>
        <div id="f60-progress" class="f60-progress" role="status">Loading batch results...</div>
        <div id="f60-totals" class="f60-totals"></div>
      </article>
      <section class="glass-panel f60-category-panel">
        <div class="f60-section-heading"><h3>Category Means · Equal Weight per Artifact</h3><div class="f60-links"><a href="${window.__MESHSCOPE_STATIC__ ? "./data/features60/category_summary.csv" : "/api/features60/download/categories"}" download>Download Category CSV</a><a href="${window.__MESHSCOPE_STATIC__ ? "./data/features60/all_cases.csv" : "/api/features60/download/cases"}" download>Download All Cases CSV</a></div></div>
        <p id="f60-cohort-help" class="f60-help">Only includes cases with all 60 frames complete and auto-check passed; needs-review, failed, and incomplete items are counted separately. Auto-check is not equivalent to manual ground truth.</p>
        <div class="f60-chart-controls"><label>Metric <select id="f60-metric" class="select-control">${FEATURE_METRICS.map(([id,label])=>`<option value="${id}">${label}</option>`).join("")}</select></label><label><input id="f60-include-review" type="checkbox">Include 60-frame segmented cases pending review</label><span><i class="f60-swatch all"></i>Full Image (incl. background) <i class="f60-swatch object"></i>Inside Artifact Mask</span></div>
        <div id="f60-chart" class="f60-category-chart" aria-label="Mean features by category"></div>
        <div class="f60-table-scroll"><table class="f60-table"><thead><tr><th>Category</th><th>Included / Total</th><th>Mean Object Raw Obs.</th><th>Mean / Frame</th><th>Mean Total Inliers</th><th>Mean Reconstructed Obs.</th><th>Mean Unique 3D Points</th><th>Review / Failed</th></tr></thead><tbody id="f60-category-table"></tbody></table></div>
        <div id="f60-category-detail"></div>
      </section>
      <section class="glass-panel f60-cases-panel"><div class="f60-section-heading"><h3>Individual Artifacts</h3><div class="f60-filters"><select id="f60-category" class="select-control" aria-label="Filter by category"><option value="">All Categories</option></select><input id="f60-search" type="search" placeholder="Search artifact ID" aria-label="Search artifact ID"></div></div><div id="f60-case-grid" class="f60-case-grid"></div></section>
      <section id="f60-case-detail" class="glass-panel f60-case-detail"><p class="f60-help">Select an artifact to view statistics, API prompts, and segmentation results.</p></section>`;
    this.host.querySelector("#f60-refresh").onclick=()=>this.refresh();
    this.host.querySelector("#f60-metric").onchange=e=>{this.metric=e.target.value;this.renderCategories();};
    this.host.querySelector("#f60-include-review").onchange=e=>{this.includeReview=e.target.checked;this.renderCategories();};
    this.host.querySelector("#f60-category").onchange=e=>{this.category=e.target.value;this.renderCategories();this.renderCases();};
    this.host.querySelector("#f60-search").oninput=e=>{this.search=e.target.value;this.renderCases();};
    if (!window.__MESHSCOPE_STATIC__) {
      this.timer=window.setInterval(()=>{if(this.active&&!document.hidden)this.refresh();},15000);
    }
  }

  setActive(active) {
    if(this.active===active)return;
    this.active=active; this.host.classList.toggle("hidden",!active);
    if(active)this.refresh();
    else {this.caseToken++;this.frameToken++;this.refreshToken++;}
  }

  async refresh() {
    if(!this.active)return;
    const token=++this.refreshToken, button=this.host.querySelector("#f60-refresh");
    button.disabled=true;
    try {
      const data=await this.api("/api/features60");
      if(token!==this.refreshToken||!this.active)return;
      this.data=data;
      const statuses=data.cases.map(c=>c.status.status), done=statuses.filter(s=>s==="complete").length;
      const review=statuses.filter(s=>s==="needs_review").length, failed=statuses.filter(s=>["failed","unavailable"].includes(s)).length;
      const masks=data.cases.reduce((n,c)=>n+(c.status.masks_done||0),0);
      const expected=data.cases.reduce((n,c)=>n+(c.status.expected_masks??60),0), skipped=data.cases.reduce((n,c)=>n+(c.status.excluded_frames?.length||0),0);
      this.host.querySelector("#f60-totals").innerHTML=[["Total Artifacts",data.cases.length],["Auto-check Passed",done],["Needs Review",review],["Failed / Missing Input",failed],["Generated Masks",`${masks.toLocaleString()} / ${expected.toLocaleString()}${skipped?` (${skipped} skipped)`:""}`]].map(([label,value])=>`<div><span>${esc(label)}</span><strong>${esc(value)}</strong></div>`).join("");
      const runtime=data.runtime, current=data.cases.find(c=>c.case===runtime.active_case);
      const runtimeLabels={running:"Batch Running",finished:"Run Finished",finished_with_failures:"Finished with Failures",interrupted:"Interrupted",not_started:"Not Started"};
      const stale=runtime.status==="running"&&runtime.heartbeat_age_seconds>300?" · Progress unchanged for over 5 min; check logs":"";
      this.host.querySelector("#f60-progress").textContent=`${runtimeLabels[runtime.status]||runtime.status}${current?` · ${current.case} · ${current.status.masks_done||0}/${current.status.expected_masks??60} masks · ${current.status.stage||""}`:""}${stale}${data.updated_at?` · Summary updated ${new Date(data.updated_at).toLocaleString()}`:""}`;
      const categorySelect=this.host.querySelector("#f60-category");
      categorySelect.innerHTML=`<option value="">All Categories</option>${data.categories.map(c=>`<option value="${esc(c.category)}">${esc(c.category)} (${c.segmented_count??c.included_count}/${c.total} segmented)</option>`).join("")}`;
      categorySelect.value=this.category;
      this.renderCategories();this.renderCases();
      if(this.caseId)await this.loadCase(this.caseId,true);
      else if(current)await this.loadCase(current.case);
    } catch(error) {
      if(token===this.refreshToken)this.host.querySelector("#f60-progress").textContent=`Load failed: ${error.message}`;
    } finally {if(token===this.refreshToken)button.disabled=false;}
  }

  renderCategories() {
    if(!this.data)return;
    const categories=this.data.categories.map(c=>this.includeReview?{...c,metrics:c.metrics_including_review||c.metrics,included_count:c.segmented_count??c.included_count}:c);
    this.host.querySelector("#f60-cohort-help").textContent=(this.includeReview?"Includes all cases with 60 complete frames, including needs-review results; failed and incomplete items are excluded from means. Auto-segmentation is not equivalent to manual ground truth.":"Only includes cases with all 60 frames complete and auto-check passed; needs-review, failed, and incomplete items are counted separately. Auto-check is not equivalent to manual ground truth.")+" Cases with skipped frames are shown individually only and excluded from 60-frame category means.";
    const values=categories.flatMap(c=>[categoryMetric(c,"all",this.metric),categoryMetric(c,"object",this.metric)]).filter(v=>v!=null);
    const max=Math.max(1,...values);
    this.host.querySelector("#f60-chart").innerHTML=categories.map(c=>{
      const a=categoryMetric(c,"all",this.metric),o=categoryMetric(c,"object",this.metric);
      return `<button class="f60-chart-row ${this.category===c.category?"selected":""}" data-category="${esc(c.category)}"><span class="f60-chart-label">${esc(c.category)}<small>${c.included_count}/${c.total} items</small></span><span class="f60-bars"><span class="f60-bar all" style="width:${a==null?0:100*a/max}%"></span><span class="f60-bar object" style="width:${o==null?0:100*o/max}%"></span></span><span class="f60-chart-values">${featureNumber(a)}<br><b>${featureNumber(o)}</b></span></button>`;
    }).join("")||`<p class="f60-help">Manifest has not been generated yet.</p>`;
    this.host.querySelector("#f60-category-table").innerHTML=categories.map(c=>`<tr data-category="${esc(c.category)}"><th><button class="f60-text-button" data-category="${esc(c.category)}">${esc(c.category)}</button></th><td>${c.included_count} / ${c.total}</td>${["raw_total","raw_mean","inliers_total","reconstructed_total","unique_3d"].map(k=>`<td>${featureNumber(categoryMetric(c,"object",k))}</td>`).join("")}<td>${c.needs_review.length} / ${c.failed.length}</td></tr>`).join("");
    const detail=this.host.querySelector("#f60-category-detail"), selected=categories.find(c=>c.category===this.category);
    detail.innerHTML=selected?`<h4>${esc(selected.category)} · Full Image vs. Artifact Region Means (${selected.included_count} items)</h4>${this.metricsTable({all:Object.fromEntries(FEATURE_METRICS.map(([k])=>[k,categoryMetric(selected,"all",k)])),object:Object.fromEntries(FEATURE_METRICS.map(([k])=>[k,categoryMetric(selected,"object",k)]))})}<p class="f60-help">Range shows "mean of per-case minimums - mean of per-case maximums".</p>`:"";
    this.host.querySelectorAll("button[data-category]").forEach(button=>button.onclick=()=>{
      this.category=button.dataset.category;this.host.querySelector("#f60-category").value=this.category;this.renderCategories();this.renderCases();
    });
  }

  metricsTable(metrics) {
    const rows=[...FEATURE_METRICS.filter(([k])=>!["raw_min","raw_max"].includes(k))];
    rows.splice(2,0,["range","Per-Frame Raw Feature Range"]);
    return `<div class="f60-table-scroll"><table class="f60-table f60-comparison"><thead><tr><th>Metric</th><th>Full Image (incl. background)</th><th>Inside Artifact Mask</th></tr></thead><tbody>${rows.map(([k,label])=>`<tr><th>${esc(label)}</th>${["all","object"].map(scope=>`<td>${k==="range"?`${featureNumber(metrics?.[scope]?.raw_min)} - ${featureNumber(metrics?.[scope]?.raw_max)}`:featureNumber(metrics?.[scope]?.[k])}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
  }

  renderCases() {
    if(!this.data)return;
    const cases=this.data.cases.filter(c=>(!this.category||c.category===this.category)&&(!this.search||`${c.case} ${c.source_name}`.toLowerCase().includes(this.search.toLowerCase())));
    this.host.querySelector("#f60-case-grid").innerHTML=cases.map(c=>`<button class="f60-case-card ${this.caseId===c.case?"selected":""}" data-feature-case="${esc(c.case)}">${c.thumbnail?`<img src="${esc(c.thumbnail)}" loading="lazy" alt="${esc(c.case)} segmentation preview">`:`<div class="f60-thumbnail-placeholder">${esc(c.category)} · 60 frames</div>`}<span class="f60-case-heading"><strong>${esc(c.case)}</strong><small>${esc(c.category)}</small></span><span class="f60-case-status" data-status="${esc(c.status.status)}">${esc(STATUS[c.status.status]||c.status.status)} · ${c.status.masks_done||0}/${c.status.expected_masks??60}${c.status.excluded_frames?.length?` · ${c.status.excluded_frames.length} skipped`:""}</span>${c.metrics?`<span class="f60-case-number">Object Obs. ${featureNumber(c.metrics.object.raw_total)}</span>`:""}</button>`).join("")||`<p class="f60-help">No matching artifacts.</p>`;
    this.host.querySelectorAll("[data-feature-case]").forEach(button=>button.onclick=()=>this.loadCase(button.dataset.featureCase));
  }

  setCase(caseId) {
    if(this.data?.cases.some(c=>c.case===caseId)) {this.loadCase(caseId);return true;}
    return false;
  }

  async loadCase(caseId,refresh=false) {
    const token=++this.caseToken;
    if(!refresh) {this.caseId=caseId;this.frameIndex=this.data?.cases.find(c=>c.case===caseId)?.first_available_frame??0;this.renderCases();}
    try {
      const data=await this.api(`/api/features60/cases/${encodeURIComponent(caseId)}`);
      if(token!==this.caseToken||!this.active||this.caseId!==caseId)return;
      this.caseData=data;this.renderCaseDetail();
      if(data.frames.length)await this.loadFrame(this.frameIndex);
    } catch(error) {if(token===this.caseToken)this.host.querySelector("#f60-case-detail").textContent=`Failed to load artifact: ${error.message}`;}
  }

  renderCaseDetail() {
    const d=this.caseData, summary=d.summary, directory=d.case.frame_root;
    const excluded=summary?.excluded_frames||d.status.excluded_frames||[];
    this.host.querySelector("#f60-case-detail").innerHTML=`
      <div class="f60-section-heading"><div><h3>${esc(d.case.case)} <small>${esc(d.case.category)} · 60 frames</small></h3><span class="f60-case-status" data-status="${esc(d.status.status)}">${esc(STATUS[d.status.status]||d.status.status)}</span></div><div class="f60-links">${Object.entries(d.downloads).filter(([k])=>["counts","summary","report","tracks"].includes(k)).map(([k,url])=>`<a href="${esc(url)}" download>${{counts:"Per-Frame CSV",summary:"Summary JSON",report:"Report",tracks:"3D Tracks CSV"}[k]}</a>`).join("")}</div></div>
      <p class="f60-help f60-source">${esc(directory||"Input not located yet")}</p>
      ${d.status.error?`<p class="f60-warning">${esc(d.status.error)}</p>`:""}
      ${excluded.length?`<p class="f60-warning">Skipped ${esc(excluded.map(e=>e.image).join(", "))} as requested; statistics cover ${summary?.frame_count??d.status.expected_masks} frames (means use actual frame count), and this case is excluded from 60-frame category means.</p>`:""}
      ${summary?`${this.metricsTable(summary.metrics)}<p class="f60-help">Totals are sums of 2D observations across ${summary.frame_count} frames and may repeat across photos. 3D points are deduplicated by POINT3D_ID; artifact scope counts points falling inside the mask in at least one frame. Unique 3D points inside the mask in at least two frames: ${featureNumber(summary.unique_reconstructed_3d.in_object_mask_at_least_twice)}.${summary.quality_flags.length?` <strong>${summary.quality_flags.length} frame(s) need review; this case is excluded from default category means.</strong>`:""}</p>`:`<p class="f60-help">${d.status.masks_done||0}/${d.status.expected_masks??60} masks generated; the summary table for this case will be generated once all non-skipped frames finish.</p>`}
      <div class="f60-frame-controls"><button id="f60-prev" class="button ghost compact" type="button">← Prev</button><input id="f60-frame-slider" type="range" min="0" max="59" step="1" value="${this.frameIndex}" aria-label="Frame index"><span id="f60-frame-name">${this.frameIndex+1}/60</span><button id="f60-next" class="button ghost compact" type="button">Next →</button><label>Jump to <input id="f60-frame-number" type="number" min="0" max="59" value="${this.frameIndex}" aria-label="Jump to frame index"></label></div>
      <div id="f60-frame-content"><p class="f60-help">${d.frames.length?"Loading frame...":"Photos have not been prepared for this artifact yet."}</p></div>`;
    const slider=this.host.querySelector("#f60-frame-slider"), number=this.host.querySelector("#f60-frame-number");
    slider.oninput=()=>{this.host.querySelector("#f60-frame-name").textContent=`${Number(slider.value)+1}/60`;};
    slider.onchange=()=>this.loadFrame(Number(slider.value));
    number.onchange=()=>this.loadFrame(Math.max(0,Math.min(59,Math.round(Number(number.value)||0))));
    this.host.querySelector("#f60-prev").onclick=()=>this.loadFrame(Math.max(0,this.frameIndex-1));
    this.host.querySelector("#f60-next").onclick=()=>this.loadFrame(Math.min(59,this.frameIndex+1));
  }

  async loadFrame(index) {
    if(!this.caseData?.frames.length)return;
    const token=++this.frameToken,caseId=this.caseId;this.frameIndex=index;
    this.host.querySelector("#f60-frame-slider").value=index;
    this.host.querySelector("#f60-frame-number").value=index;
    this.host.querySelector("#f60-prev").disabled=index===0;
    this.host.querySelector("#f60-next").disabled=index===59;
    try {
      const f=await this.api(`/api/features60/cases/${encodeURIComponent(caseId)}/frames/${index}`);
      if(token!==this.frameToken||this.caseId!==caseId||!this.active)return;
      this.host.querySelector("#f60-frame-name").textContent=`${index+1}/60 · ${f.image}`;
      const tile=(label,url,note="")=>`<figure><figcaption>${esc(label)}</figcaption>${url?`<a href="${esc(url)}" target="_blank" rel="noopener"><img src="${esc(url)}" alt="${esc(label)}"></a>`:`<div class="f60-image-placeholder">Not generated yet</div>`}${note?`<small>${esc(note)}</small>`:""}</figure>`;
      if(f.excluded) {
        this.host.querySelector("#f60-frame-content").innerHTML=`<p class="f60-warning">${esc(f.image)} was skipped as requested; no mask generated and excluded from feature statistics. Reason: ${esc(f.exclusion_reason)}</p>${f.assets.original?`<div class="f60-frame-images">${tile("Original Photo",f.assets.original)}</div>`:""}`;
        return;
      }
      const p=f.prompt, inf=f.inference, c=f.counts;
      this.host.querySelector("#f60-frame-content").innerHTML=`<div class="f60-frame-images">${tile("Original Photo",f.assets.original)}${tile("API Prompt",f.assets.annotation,"Green P: foreground; Red N: background; Yellow box: API artifact bounding box")}${tile("SAM2 Segmentation",f.assets.overlay,"Green shows segmented region; click image to enlarge")}</div>
        <div class="f60-frame-meta">${p?`<span>API: ${esc(p.model)} · +${p.positive_points.length} / −${p.negative_points.length} · ${p.label_rounds} round(s) · ${p.api_checked?"API Reviewed":"Not Reviewed"}</span>`:"<span>API prompting not completed yet</span>"}${inf?`<span>SAM2 Pred. IoU ${inf.predicted_iou.toFixed(3)} · ${inf.quality_status==="passed"?"Auto-check Passed":"Needs Review"}</span>`:""}${f.assets.mask?`<a href="${esc(f.assets.mask)}" download="${esc(caseId)}_${index}_mask.png">Full-res Binary Mask</a>`:""}${p?`<a href="/api/features60/cases/${encodeURIComponent(caseId)}/frames/${index}/assets/prompt" download="${esc(caseId)}_${index}_prompts.json">Prompt Coordinates JSON</a>`:""}</div>
        ${inf?.quality_warnings.length?`<p class="f60-warning">Needs review: ${esc(inf.quality_warnings.join("; "))}</p>`:""}
        ${c?`<div class="f60-table-scroll"><table class="f60-table"><thead><tr><th>Current Frame</th><th>Full Image</th><th>Inside Artifact</th></tr></thead><tbody>${[["Raw Features",c.all_features,c.object_features],["Geometric Inliers",c.all_inliers,c.object_inliers],["Reconstructed Obs.",c.all_reconstructed_observations,c.object_reconstructed_observations]].map(r=>`<tr><th>${r[0]}</th><td>${featureNumber(r[1])}</td><td>${featureNumber(r[2])}</td></tr>`).join("")}</tbody></table></div>`:""}
        <details class="f60-prompt-details"><summary>View Foreground / Background Prompt Coordinates (Original Pixels)</summary><pre>${p?esc(JSON.stringify({image_size:p.image_size,positive_points:p.positive_points,negative_points:p.negative_points,bounding_box:p.bounding_box,reason:p.reason},null,2)):"Not generated yet"}</pre></details>
        ${f.assets.raw_features?`<details class="f60-feature-detail"><summary>View COLMAP Feature Visualization</summary><label>Stage <select id="f60-feature-mode" class="select-control"><option value="raw_features">Raw Features · Yellow</option><option value="geometry_features">Geometric Verification · Green/Red/Gray</option><option value="reconstructed_features">Sparse Reconstruction · Green/Red/Gray</option></select></label><p class="f60-help">Geometric Verification: green = inliers, red = matched but failed verification, gray = unmatched. Reconstruction: green = linked to 3D point, red = inlier not reconstructed, gray = other unreconstructed points.</p><img id="f60-feature-image" src="${esc(f.assets[this.featureMode]||f.assets.raw_features)}" alt="COLMAP features"></details>`:""}`;
      const selector=this.host.querySelector("#f60-feature-mode");
      if(selector){selector.value=this.featureMode;selector.onchange=()=>{this.featureMode=selector.value;this.host.querySelector("#f60-feature-image").src=f.assets[this.featureMode];};}
    } catch(error) {if(token===this.frameToken)this.host.querySelector("#f60-frame-content").textContent=`Failed to load frame: ${error.message}`;}
  }
}
