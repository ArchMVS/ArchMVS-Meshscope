import {backgroundEvaluationStatus} from "/static/evaluation-status.js?v=background-eval-v1";
import { MeshEditor,correctionAsset } from "/static/mesh-editor.js?v=fragments-v2";
import { FragmentHighlight } from "/static/mesh-fragments.js?v=fragments-v2";
const $ = (selector) => document.querySelector(selector);
const STATUS = { unchecked: "Unchecked", ok: "OK", problem: "Issue", manual: "Manual Correction" };
const FIELDS = ["case", "poseSource", "method", "sourceGroup", "frameCount"];
const STORAGE_KEY = "meshscope.alignment-review.v1";
const METRICS = [
  ["geometric", "CD_L2", "CD-L2 ↓"], ["geometric", "F-Score", "F-score ↑"],
  ["geometric", "NC", "NC ↑"], ["texture", "psnr", "PSNR ↑"],
  ["texture", "lpips", "LPIPS ↓"], ["texture", "ssim", "SSIM ↑"],
];
const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
const blankFilters = () => Object.fromEntries([...FIELDS, "status"].map((field) => [field, ""]));

export function compareReviewGroups(a, b) {
  for (const field of FIELDS.slice(0, -1)) {
    const order = collator.compare(a[field], b[field]);
    if (order) return order;
  }
  return a.frameCount - b.frameCount || collator.compare(a.id, b.id);
}

export function effectiveReview(group, reviews) {
  const record = reviews.get(group.id);
  const version = record && "currentPairVersion" in record ? record.currentPairVersion : group.evaluation?.pairVersion;
  const stale = Boolean(record && (record.stale || record.pairVersion !== version));
  return { status: record && !stale ? record.status : "unchecked", stale, record };
}

export function buildReviewQueue(groups, filters, reviews) {
  return groups.filter((group) => group.evaluation?.predictionId && group.evaluation?.groundTruthId)
    .filter((group) => FIELDS.every((field) => !filters[field] || String(group[field]) === String(filters[field])))
    .filter((group) => !filters.status || effectiveReview(group, reviews).status === filters.status)
    .sort(compareReviewGroups);
}

export function followingReviewId(previousQueue, currentId, nextQueue) {
  const currentIndex = previousQueue.findIndex((group) => group.id === currentId);
  const remaining = new Set(nextQueue.map((group) => group.id));
  return previousQueue.slice(currentIndex + 1).find((group) => remaining.has(group.id))?.id || null;
}

export function reviewMetric(value) {
  return typeof value === "number" && Number.isFinite(value)
    ? value.toLocaleString("en-US", { maximumSignificantDigits: 6 }) : "-";
}

export function originalReviewAssets(group) {
  const pick = (kind) => {
    const candidates = (group?.assets || []).filter((asset) => asset.kind === kind);
    return candidates.find((asset) => asset.isDefault) || candidates[0] || null;
  };
  return { gt: pick("gt"), seg: pick("post") };
}

export class ReviewOriginalMeshes {
  constructor(createViewer) {
    this.createViewer = createViewer;
    this.viewers = null;
    this.active = false;
    this.visible = false;
    this.generation = 0;
    this.group = null;
    this.signature = null;
    this.fragments=new FragmentHighlight(text=>$("#review-fragments-status").textContent=text);
    $("#review-highlight-fragments").addEventListener("change",event=>{
      $("#review-clean-fragments").classList.toggle("hidden",!event.target.checked);
      this.updateFragments();
    });
    this.observer = new IntersectionObserver(([entry]) => {
      this.visible = entry.isIntersecting;
      this.animate();
      this.ensureLoaded();
    }, { root: $(".workspace") });
    this.observer.observe($("#review-original-grid"));
    for (const kind of ["gt", "seg"]) {
      $(`#review-original-reset-${kind}`).addEventListener("click", () => this.viewers?.[kind].reset());
    }
    $("#review-original-retry").addEventListener("click", () => this.setGroup(this.group, true));
  }

  setActive(active) {
    this.active = active;
    if (!active) this.cancel();
    this.animate();
  }

  cancel() {
    this.fragments?.clear();
    this.generation += 1;
    this.loaded = null;
    this.loading = null;
    for (const viewer of Object.values(this.viewers || {})) {
      viewer.loadToken += 1;
      viewer.clear();
    }
  }

  setGroup(group, force = false) {
    const assets = originalReviewAssets(group);
    const signature = JSON.stringify([group?.id, ...Object.values(assets).map((asset) => asset && [asset.id, asset.mtimeNs, asset.size])]);
    this.group = group;
    if (force || signature !== this.signature) {
      this.cancel();
      this.signature = signature;
      this.renderGroup(assets);
    }
    this.ensureLoaded();
  }

  renderGroup(assets) {
    $("#review-original-identity").textContent = this.group
      ? `${this.group.case} / ${this.group.poseSource} / ${this.group.method} / ${this.group.sourceGroup} / ${this.group.frameLabel}`
      : "No experiment selected";
    $("#review-original-retry").disabled = !this.group;
    for (const [kind, asset] of Object.entries(assets)) {
      $(`#review-original-label-${kind}`).textContent = asset ? `${asset.label} · ${asset.sizeLabel}` : "-";
      const download = $(`#review-original-download-${kind}`);
      download.classList.toggle("hidden", !asset);
      if (asset) download.href = `/api/assets/${encodeURIComponent(asset.id)}/download`;
      else download.removeAttribute("href");
      const missing = $(`#missing-review-${kind}`);
      missing.classList.remove("hidden");
      missing.querySelector("strong").textContent = asset ? "Waiting to load original mesh" : this.group ? "No matching original mesh found" : "No experiment selected";
      missing.querySelector("small").textContent = asset ? "Loads automatically when scrolled into view" : "";
      $(`#loading-review-${kind}`).classList.add("hidden");
    }
  }

  animate() {
    for (const viewer of Object.values(this.viewers || {})) {
      viewer.renderer.setAnimationLoop(this.active && this.visible ? () => viewer.renderer.render(viewer.scene, viewer.camera) : null);
      if (this.active && this.visible) requestAnimationFrame(() => viewer.resize());
    }
  }

  async ensureLoaded() {
    if (!this.active || !this.visible || !this.group || this.loaded === this.signature || this.loading === this.signature) return;
    if (!this.viewers) {
      this.viewers = { gt: this.createViewer("review-gt", 0xffad6b), seg: this.createViewer("review-seg", 0xc9f46b) };
      for (const viewer of Object.values(this.viewers)) viewer.showPoses = false;
      this.animate();
    }
    const generation = this.generation;
    const signature = this.signature;
    const group = this.group;
    this.loading = signature;
    const assets = originalReviewAssets(group);
    await Promise.allSettled(Object.entries(this.viewers).map(([kind, viewer]) => viewer.load(assets[kind], group)));
    if (generation === this.generation) { this.loaded = signature; this.loading = null; this.updateFragments(); }
  }

  updateFragments(){this.fragments?.show(this.viewers?.seg?.model,$("#review-highlight-fragments").checked);}
}

export class AlignmentReview {
  constructor({ api, createViewer, getIndex, getSourceId, escapeHtml, toast }) {
    Object.assign(this, { api, createViewer, getIndex, getSourceId, escapeHtml, toast });
    this.active = false;
    this.viewer = null;
    this.reviews = new Map();
    this.queue = [];
    this.filters = blankFilters();
    this.current = null;
    this.ready = false;
    this.saving = false;
    this.recordsLoaded = false;
    this.recordsError = false;
    this.generation = 0;
    this.recordGeneration = 0;
    this.prefetch = null;
    this.sourceId = null;
    this.pendingGroupId = null;
    this.storageKey = STORAGE_KEY;
    this.assignedGroupIds = new Set();
    this.assignedOnly = false;
    this.originals = new ReviewOriginalMeshes(createViewer);
    this.editor = new MeshEditor({api,createViewer,toast,onSaved:async(record,group)=>{
      this.acceptCorrection(record,group);
      if(this.active&&this.current?.id===group.id)await this.showGroup(group,{preferCorrection:true});
    },onNext:async(record,group)=>{
      this.acceptCorrection(record,group);
      if(!this.active||this.current?.id!==group.id)return;
      const before=this.current.id;this.move(1);
      if(this.current?.id===before){this.showGroup(group,{preferCorrection:true});this.toast("Reached end of queue");}
    }});
    try {
      this.preferences = JSON.parse(localStorage.getItem(STORAGE_KEY)) || {};
      if (typeof this.preferences !== "object" || Array.isArray(this.preferences)) this.preferences = {};
    }
    catch { this.preferences = {}; }
    this.bind();
    this.renderMetrics(null);
  }

  acceptCorrection(record,group){
    this.recordGeneration++;
    this.reviews.set(group.id,{groupId:group.id,status:"manual",pairVersion:group.evaluation?.pairVersion,
      currentPairVersion:group.evaluation?.pairVersion,stale:false,correctionId:record.id,
      latestCorrectionId:record.id,updatedAt:record.createdAt});
    this.queue=buildReviewQueue(this.groups(),this.filters,this.reviews);
    this.renderStatus();this.renderNavigation();
  }

  bind() {
    $("#review-open-editor").addEventListener("click",()=>{if(this.current)this.editor.open(this.current);});
    $("#review-clean-fragments").addEventListener("click",()=>{
      if(this.current&&!this.saving)this.editor.open(this.current,{highlightFragments:true});
    });
    $("#review-use-correction").addEventListener("change",(event)=>{if(this.current)this.showGroup(this.current,{preferCorrection:event.target.checked});});
    $("#review-assigned-only").addEventListener("change", (event) => {
      this.assignedOnly = event.target.checked;
      this.renderFilters(); this.rebuild(this.current?.id);
    });
    $("#review-toggle-filters").addEventListener("click", () => {
      const expanded = $("#review-filters").classList.toggle("hidden") === false;
      $("#review-toggle-filters").setAttribute("aria-expanded", String(expanded));
    });
    for (const field of [...FIELDS, "status"]) {
      $(`#review-filter-${field}`).addEventListener("change", (event) => {
        this.filters[field] = event.target.value;
        this.rebuild(this.current?.id);
      });
    }
    $("#review-clear-filters").addEventListener("click", () => {
      this.filters = blankFilters();
      this.renderFilters();
      this.rebuild(this.current?.id);
    });
    $("#review-previous").addEventListener("click", () => this.move(-1));
    $("#review-next").addEventListener("click", () => this.move(1));
    $("#review-ok").addEventListener("click", () => this.save("ok"));
    $("#review-problem").addEventListener("click", () => this.save("problem"));
    $("#review-unchecked").addEventListener("click", () => this.save("unchecked"));
    $("#review-reset-camera").addEventListener("click", () => this.viewer?.reset());
    $("#review-retry").addEventListener("click", () => this.refresh(true));
    document.addEventListener("keydown", (event) => {
      if (!this.active || this.editor?.opened || event.defaultPrevented || event.repeat || event.altKey || event.metaKey || event.ctrlKey
          || event.target.closest?.("input, select, textarea, [contenteditable]:not([contenteditable='false'])")) return;
      const actions = { ArrowLeft: () => this.move(-1), ArrowRight: () => this.move(1), "1": () => this.save("ok"), "2": () => this.save("problem") };
      if (actions[event.key]) { event.preventDefault(); actions[event.key](); }
    });
    this.timer = window.setInterval(() => {
      if (this.active && !this.editor?.opened && !document.hidden && !this.saving && !this.refreshing) this.refresh(false);
    }, 15_000);
  }

  persist() {
    this.preferences[this.sourceId] = { filters: { ...this.filters }, groupId: this.current?.id || null, atEnd: Boolean(this.atEnd), assignedOnly: this.assignedOnly };
    try { localStorage.setItem(this.storageKey, JSON.stringify(this.preferences)); } catch { /* Browsing still works without storage. */ }
  }

  setUser(userId) {
    this.storageKey = `${STORAGE_KEY}.user.${userId}`;
    this.preferences = {};
    try { const data = JSON.parse(localStorage.getItem(this.storageKey)); if (data && typeof data === "object" && !Array.isArray(data)) this.preferences = data; } catch {}
    this.reviews = new Map(); this.assignedGroupIds = new Set(); this.recordsLoaded = false;
  }

  groups() { return (this.getIndex()?.groups || []).filter((group) => group.sourceId === this.sourceId && (!this.assignedOnly || this.assignedGroupIds.has(group.id))); }

  enter() {
    const entering = !this.active;
    this.active = true;
    this.originals.setActive(true);
    if (!this.viewer) {
      this.viewer = this.createViewer();
      this.viewer.showPoses = false;
      this.viewer.layerColors = [0xff636c, 0x51dc94];
    }
    this.viewer.renderer.setAnimationLoop(() => this.viewer.renderer.render(this.viewer.scene, this.viewer.camera));
    const changedSource = this.sourceId !== this.getSourceId();
    if (changedSource) {
      this.sourceId = this.getSourceId();
      this.filters = { ...blankFilters(), ...this.preferences[this.sourceId]?.filters };
      this.assignedOnly = Boolean(this.preferences[this.sourceId]?.assignedOnly);
    }
    const requested = this.pendingGroupId;
    this.pendingGroupId = null;
    if (requested) { this.filters = blankFilters(); this.assignedOnly = false; }
    $("#review-assigned-only").checked = this.assignedOnly;
    this.renderFilters();
    const preferred = requested || (changedSource ? this.preferences[this.sourceId]?.groupId : this.current?.id);
    if (this.assignedOnly && !this.recordsLoaded) {
      this.restoreGroupId = preferred; this.queue = []; this.showEmpty(false);
    } else this.rebuild(preferred, { end: !requested && (changedSource ? this.preferences[this.sourceId]?.atEnd : this.atEnd) });
    if (entering || changedSource) this.loadRecords();
    requestAnimationFrame(() => this.viewer.resize());
  }

  leave() {
    if (!this.active) return;
    this.persist();
    this.active = false;
    this.originals.setActive(false);
    this.generation += 1;
    this.ready = false;
    this.loadingId = null;
    this.cancelPrefetch();
    this.cancelViewer();
    this.viewer?.renderer.setAnimationLoop(null);
  }

  cancelViewer() {
    if (!this.viewer) return;
    this.viewer.loadToken += 1;
    this.viewer.clear();
  }

  setCase(name) {
    if (this.assignedOnly && !this.groups().some((group) => group.case === name)) { this.assignedOnly = false; $("#review-assigned-only").checked = false; }
    this.filters.case = name;
    this.renderFilters();
    this.rebuild(this.current?.id);
  }

  renderFilters() {
    const pairs = (this.getIndex()?.groups || []).filter((group) => group.sourceId === this.sourceId && group.evaluation?.predictionId && group.evaluation?.groundTruthId);
    for (const field of FIELDS) {
      const values = [...new Set(pairs.map((group) => String(group[field])))].sort(collator.compare);
      if (this.filters[field] && !values.includes(String(this.filters[field]))) this.filters[field] = "";
      $(`#review-filter-${field}`).innerHTML = '<option value="">All</option>'
        + values.map((value) => `<option value="${this.escapeHtml(value)}">${this.escapeHtml(value)}</option>`).join("");
      $(`#review-filter-${field}`).value = this.filters[field];
    }
    if (!["", ...Object.keys(STATUS)].includes(this.filters.status)) this.filters.status = "";
    $("#review-filter-status").value = this.filters.status;
  }

  rebuild(preferredId, { end = false } = {}) {
    this.heldCurrent = false;
    this.queue = buildReviewQueue(this.groups(), this.filters, this.reviews);
    const target = !end && (this.queue.find((group) => group.id === preferredId) || this.queue[0]);
    if (!target) this.showEmpty(end);
    else if (this.current?.id !== target.id || (!this.viewer?.model && this.loadingId !== target.id)) this.showGroup(target);
    else { this.current = target; this.originals.setGroup(target); this.renderStatus(); this.renderNavigation(); this.prefetchNext(); }
    this.persist();
  }

  renderNavigation() {
    const index = this.current ? this.queue.findIndex((group) => group.id === this.current.id) : this.queue.length;
    const held = Boolean(this.current && index < 0);
    $("#review-position").textContent = held ? "Current item moved out of filter" : this.current ? `${index + 1} / ${this.queue.length}` : this.queue.length ? "End of queue" : "0 / 0";
    const scope = buildReviewQueue(this.groups(), { ...this.filters, status: "" }, this.reviews);
    const checked = scope.filter((group) => effectiveReview(group, this.reviews).status !== "unchecked").length;
    $("#review-progress").textContent = this.recordsError ? "Failed to load review records · Refresh to retry" : `Reviewed ${checked} / ${scope.length} · Queue ${this.queue.length} groups`;
    $("#review-previous").disabled = this.saving || (held ? !this.queue.some((group) => compareReviewGroups(group, this.current) < 0) : index <= 0 || !this.queue.length);
    $("#review-next").disabled = this.saving || !this.current || (held ? !this.queue.some((group) => compareReviewGroups(group, this.current) > 0) : index >= this.queue.length - 1);
    for (const status of ["unchecked","ok","problem"]) $("#review-" + status).disabled = this.saving || !this.ready || !this.recordsLoaded;
    for (const field of [...FIELDS, "status"]) $(`#review-filter-${field}`).disabled = this.saving;
    $("#review-clear-filters").disabled = this.saving;
    $("#review-open-editor").disabled = !this.current || this.saving || !this.current.assets.some(a=>a.kind==="post") || !this.current.assets.some(a=>a.kind==="gt");
    $("#review-clean-fragments").disabled = $("#review-open-editor").disabled;
    $("#review-assigned-only").disabled = this.saving;
    const tasks = (this.getIndex()?.groups || []).filter((group) => group.sourceId === this.sourceId && this.assignedGroupIds.has(group.id));
    const taskDone = tasks.filter((group) => effectiveReview(group, this.reviews).status !== "unchecked").length;
    $("#review-task-count").textContent = `(${taskDone}/${tasks.length})`;
    const filterCount = Object.values(this.filters).filter(Boolean).length;
    $("#review-toggle-filters").textContent = filterCount ? `Filters · ${filterCount} active` : "Filters · All";
  }

  renderStatus() {
    const result = this.current ? effectiveReview(this.current, this.reviews) : { status: "unchecked" };
    const badge = $("#review-state");
    const needsReview = result.stale && !this.current?.evaluation?.relabelled;
    badge.textContent = this.saving ? "Saving..." : !this.recordsLoaded ? "Loading review records" : needsReview ? "Files updated · Needs Re-review" : STATUS[result.status];
    badge.dataset.status = result.status;
    $("#review-updated").textContent = result.record?.updatedAt && !result.stale
      ? `Last saved ${new Date(result.record.updatedAt).toLocaleString()}${result.status==="manual"?` · Correction saved${["ok","problem"].includes(result.record.verdictStatus)?` · ${STATUS[result.record.verdictStatus]}`:""}`:result.record.correctionId?" · On corrected mesh":" · On original mesh"}` : "Review results are shared across all accounts";
    if(result.record?.correctionAuthorName||result.record?.reviewerName)$("#review-updated").textContent+=` · ${result.record.correctionAuthorName||result.record.reviewerName}`;
    if(this.useCorrection&&result.record&&result.record.correctionId!==this.manualRecord?.id)$("#review-updated").textContent+=" · Please re-confirm current correction";
  }

  renderMetrics(data) {
    $("#review-metrics").innerHTML = METRICS.map(([category, key, label]) =>
      `<div><dt>${label}</dt><dd>${this.escapeHtml(reviewMetric(data?.metrics?.[category]?.[key]))}</dd></div>`).join("");
    $("#review-metrics-status").textContent = !data ? "Loading evaluation..." : data.metricsError ? "Metrics temporarily unavailable; refresh to retry"
      : data.metrics ? "Evaluation results for current experiment" : data.previewNote || "No evaluation results for this group";
    $("#review-raw-details").classList.toggle("hidden", !data?.metrics);
    $("#review-raw-json").textContent = data?.metrics ? JSON.stringify(data.metrics, null, 2) : "";
  }

  showEmpty(end = false) {
    this.atEnd = end;
    this.loadingId = null;
    this.generation += 1;
    this.current = null;
    this.manualRecord=null;this.useCorrection=false;$("#review-use-correction").checked=false;$("#review-use-correction").disabled=true;
    this.originals.setGroup(null);
    this.ready = false;
    this.cancelViewer();
    this.cancelPrefetch();
    this.viewer?.showMissing(end ? "Reached end of queue" : "No matching overlays", end ? "Go back to the previous group or adjust the review status filter" : "Adjust filters or rescan to discover new alignment files");
    $("#review-identity").textContent = end ? "Review round complete" : "No matching experiments";
    $("#review-main-link").classList.add("hidden");
    $("#review-retry").disabled = !this.queue.length;
    $("#review-metrics-status").textContent = "-";
    this.renderMetrics({});
    this.renderStatus();
    this.renderNavigation();
    $("#breadcrumb").textContent = "ALIGNMENT REVIEW";
    $("#case-title").textContent = "Alignment Review";
    $("#group-status").textContent = "QUEUE";
  }

  async showGroup(group,{preferCorrection=null}={}) {
    this.heldCurrent = false;
    this.atEnd = false;
    this.loadingId = group.id;
    const generation = ++this.generation;
    this.current = group;
    this.manualRecord=null;this.useCorrection=false;
    $("#review-use-correction").disabled=true;$("#review-use-correction").checked=false;
    this.originals.setGroup(group);
    this.ready = false;
    this.cancelViewer();
    this.viewer.setLoading(2, "Loading alignment files for current group");
    this.renderMetrics(null);
    this.renderStatus();
    this.renderNavigation();
    $("#review-identity").textContent = `${group.case} / ${group.poseSource} / ${group.method} / ${group.sourceGroup} / ${group.frameLabel}`;
    $("#review-main-link").classList.remove("hidden");
    $("#review-main-link").href = `/?mode=inspect&group=${encodeURIComponent(group.id)}`;
    $("#review-retry").disabled = false;
    $("#breadcrumb").textContent = `${group.sourceName} / ${group.poseSource} / ${group.method} / ${group.sourceGroup}`;
    $("#case-title").textContent = `${group.case} · ${group.frameCount} frames`;
    $("#group-status").textContent = "ALIGNMENT REVIEW";
    this.persist();
    const cached = this.prefetch?.groupId === group.id ? this.prefetch.data : null;
    this.cancelPrefetch();
    if (cached) this.renderMetrics(cached);
    try {
      const [data,correction] = await Promise.all([
        this.api(`/api/groups/${encodeURIComponent(group.id)}/evaluation`),
        this.api(`/api/groups/${encodeURIComponent(group.id)}/mesh-corrections`).catch(()=>null)
      ]);
      if (!this.isCurrent(generation, group.id)) return;
      this.applyEvaluation(group, data);
      this.manualRecord=correction?.latest&&!correction.latest.stale?correction.latest:null;
      this.useCorrection=Boolean(this.manualRecord&&(preferCorrection===null||preferCorrection));
      $("#review-use-correction").disabled=!this.manualRecord;$("#review-use-correction").checked=this.useCorrection;
      this.renderDisplayedMetrics(data);
      this.renderStatus();
      if (!data.predictionId || !data.groundTruthId || !data.pairVersion) {
        this.viewer.showMissing("Alignment files missing", "Prediction or GT for this group was moved; please rescan or continue to the next group");
        return;
      }
      const prediction = this.useCorrection?correctionAsset(this.manualRecord):data.assets.find((asset) => asset.id === data.predictionId);
      const groundTruth = data.assets.find((asset) => asset.id === data.groundTruthId);
      await this.viewer.load(prediction, group, [groundTruth]);
      if (!this.isCurrent(generation, group.id)) return;
      this.ready = Boolean(this.viewer.model && this.viewer.asset?.id === prediction.id && this.viewer.overlayCount === 1);
      if(this.ready&&this.pendingCorrectionView){const options=this.pendingCorrectionView;this.pendingCorrectionView=null;this.editor.open(group,options);}
      this.prefetchNext();
    } catch (error) {
      if (!this.isCurrent(generation, group.id)) return;
      this.viewer.showMissing("Failed to load current group", `${error.message} · Refresh to retry or continue to the next group`);
      this.renderMetrics({});
      $("#review-metrics-status").textContent = "Failed to load evaluation · Refresh to retry";
    } finally {
      if (this.isCurrent(generation, group.id)) { this.loadingId = null; this.renderNavigation(); }
    }
  }

  applyEvaluation(group, data) {
    group.evaluation = data;
    group.assets = group.assets.filter((asset) => !asset.kind.startsWith("eval_")).concat(data.assets || []);
  }

  renderDisplayedMetrics(data){
    if(this.useCorrection&&this.manualRecord){
      const label=this.manualRecord.statistics.automaticAlignment?"Shared Auto-Alignment Result":"Shared Corrected Mesh";
      this.renderMetrics({...data,metrics:this.manualRecord.metrics,metricsError:null});
      $("#review-metrics-status").textContent=this.manualRecord.metrics?.configuration?.engine==="archmvs"
        ?`${label} · ${backgroundEvaluationStatus(this.manualRecord)} · F-threshold ${this.manualRecord.metrics.configuration.f_threshold}${this.manualRecord.metrics.texture_error?" · Texture evaluation unavailable":""}`
        :`${label} · ${backgroundEvaluationStatus(this.manualRecord)}`;
      const group=this.current;
      $("#review-identity").textContent=`${group.case} / ${group.poseSource} / ${group.method} / ${group.sourceGroup} / ${group.frameLabel} · ${label}`;
    }else this.renderMetrics(data);
  }

  isCurrent(generation, id) { return this.active && generation === this.generation && this.current?.id === id; }

  move(step) {
    if (!this.active || this.saving || !this.queue.length) return;
    const index = this.current ? this.queue.findIndex((group) => group.id === this.current.id) : this.queue.length;
    if (this.current && index < 0) {
      const candidates = this.queue.filter((group) => step < 0 ? compareReviewGroups(group, this.current) < 0 : compareReviewGroups(group, this.current) > 0);
      const group = step < 0 ? candidates.at(-1) : candidates[0];
      if (group) this.showGroup(group);
      return;
    }
    const target = index + step;
    if (target >= 0 && target < this.queue.length) this.showGroup(this.queue[target]);
  }

  async loadRecords() {
    const generation = ++this.recordGeneration;
    try {
      const [data,background] = await Promise.all([this.api("/api/alignment-reviews"),this.api("/api/mesh-evaluation-queue").catch(()=>null)]);
      if (generation !== this.recordGeneration) return;
      if(background&&typeof background.queued==="number")$("#review-background-evaluation").textContent=`Shared background evaluation: Queued ${background.queued} · Running ${background.working} · Done ${background.done} · Failed ${background.error}`;
      this.reviews = new Map(data.reviews.map((record) => [record.groupId, record]));
      this.assignedGroupIds = new Set(data.assignedGroupIds || []);
      this.recordsLoaded = true;
      this.recordsError = false;
      if (this.active && this.heldCurrent) {
        this.queue = buildReviewQueue(this.groups(), this.filters, this.reviews);
        this.renderStatus(); this.renderNavigation();
      } else if (this.active) this.rebuild(this.current?.id || this.restoreGroupId, { end: this.atEnd });
      this.restoreGroupId = null;
    } catch (error) {
      if (generation !== this.recordGeneration) return;
      this.recordsError = true;
      if (this.active) { this.renderNavigation(); this.toast(error.message, "error"); }
    }
  }

  async refresh(retry = false) {
    if (!this.active || this.saving || this.refreshing) return;
    this.refreshing = true;
    const group = this.current;
    const generation = this.generation;
    try {
      await this.loadRecords();
      if (!group || !this.isCurrent(generation, group.id)) return;
      if (retry || !this.ready) { this.showGroup(group); return; }
      const [data,correction] = await Promise.all([this.api(`/api/groups/${encodeURIComponent(group.id)}/evaluation`),this.api(`/api/groups/${encodeURIComponent(group.id)}/mesh-corrections`).catch(()=>null)]);
      if (!this.isCurrent(generation, group.id)) return;
      const latest=correction?.latest&&!correction.latest.stale?correction.latest:null;
      if (data.pairVersion !== group.evaluation?.pairVersion || (correction&&(latest?.id||null)!==(this.manualRecord?.id||null))) this.showGroup(group);
      else { if(correction)this.manualRecord=latest;this.applyEvaluation(group, data); this.renderDisplayedMetrics(data); this.renderStatus(); }
    } catch (error) {
      if (this.isCurrent(generation, group?.id)) $("#review-metrics-status").textContent = `Refresh failed: ${error.message}`;
    } finally { this.refreshing = false; }
  }

  async save(status) {
    if (!this.active || this.saving || !this.ready || !this.recordsLoaded || !this.current) return;
    const group = this.current;
    const generation = this.generation;
    const previousQueue = [...this.queue];
    this.saving = true;
    // Invalidate any older records request before publishing this write.
    this.recordGeneration += 1;
    this.renderStatus();
    this.renderNavigation();
    try {
      const record = await this.api(`/api/groups/${encodeURIComponent(group.id)}/alignment-review`, {
        method: "PUT", body: JSON.stringify({ status, pairVersion: group.evaluation.pairVersion,
          ...(this.useCorrection&&this.manualRecord?{correctionId:this.manualRecord.id}:{}) }),
      });
      this.reviews.set(group.id, record);
      if (!this.isCurrent(generation, group.id)) return;
      const nextQueue = buildReviewQueue(this.groups(), this.filters, this.reviews);
      const nextId = status === "unchecked" ? null : previousQueue.some((candidate) => candidate.id === group.id)
        ? followingReviewId(previousQueue, group.id, nextQueue)
        : nextQueue.find((candidate) => compareReviewGroups(candidate, group) > 0)?.id;
      this.saving = false;
      if (status !== "unchecked" && nextId) this.rebuild(nextId);
      else if (status === "unchecked") {
        this.queue = nextQueue;
        this.heldCurrent = !nextQueue.some((candidate) => candidate.id === group.id);
        this.renderStatus(); this.renderNavigation();
      }
      else if (!nextQueue.some((candidate) => candidate.id === group.id)) this.rebuild(null, { end: true });
      else { this.queue = nextQueue; this.renderStatus(); this.renderNavigation(); }
      this.toast(`${status==="unchecked"&&record.status==="manual"?"Review verdict reset · Manual correction preserved":`Saved: ${STATUS[status]}`}${status !== "unchecked" && !nextId ? " · Reached end of queue" : ""}`);
    } catch (error) {
      if (!this.isCurrent(generation, group.id)) return;
      this.toast(error.message, "error", 7000);
      if (["pair_changed","source_changed","revision_changed"].includes(error.code)) { this.ready = false; this.showGroup(group); }
    } finally {
      this.saving = false;
      if (this.active) { this.renderStatus(); this.renderNavigation(); this.persist(); }
    }
  }

  cancelPrefetch() { this.prefetch?.controller.abort(); this.prefetch = null; }

  prefetchNext() {
    if (!this.active || !this.current) return;
    const index = this.queue.findIndex((group) => group.id === this.current.id);
    const next = index < 0 ? this.queue.find((group) => compareReviewGroups(group, this.current) > 0) : this.queue[index + 1];
    if (!next) { this.cancelPrefetch(); return; }
    if (this.prefetch?.groupId === next.id) return;
    this.cancelPrefetch();
    const controller = new AbortController();
    const slot = { groupId: next.id, controller, data: null };
    this.prefetch = slot;
    const signal = controller.signal;
    (async () => {
      const data = await this.api(`/api/groups/${encodeURIComponent(next.id)}/evaluation`, { signal });
      if (signal.aborted) return;
      slot.data = data;
      for (const asset of data.assets || []) {
        if (signal.aborted) return;
        let job = await this.api(`/api/assets/${encodeURIComponent(asset.id)}/prepare`, { method: "POST", signal });
        while (job.status !== "ready") {
          if (signal.aborted || job.status === "error") return;
          await new Promise((resolve) => setTimeout(resolve, 700));
          if (signal.aborted) return;
          job = await this.api(`/api/jobs/${encodeURIComponent(job.id)}`, { signal });
        }
        const version = job.metadata?.key || asset.mtimeNs;
        const response = await fetch(`${job.modelUrl}?v=${encodeURIComponent(version)}`, { signal });
        if (response.ok) await response.arrayBuffer();
      }
    })().catch(() => { /* Prefetch failures are retried when the group is opened. */ });
  }
}
