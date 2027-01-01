import * as THREE from "three";
import { OrbitControls } from "./vendor/OrbitControls.js";
import { GLTFLoader } from "./vendor/GLTFLoader.js";
import { MesmeshTools } from "./mesmesh.js?v=mesmesh-v1";
import { AlignmentReview } from "./alignment-review.js?v=fragments-v2";
import { AdminTasks } from "./admin-tasks.js?v=shared-results-v1";
import { correctionAsset } from "./mesh-editor.js?v=fragments-v2";
import { usableSharedCorrection,sharedReviewLabel,sharedEvaluation } from "./shared-result-view.js?v=batch-automatic-v1";
import { backgroundEvaluationStatus } from "./evaluation-status.js?v=background-eval-v1";
import { FeatureDashboard } from "./feature-dashboard.js?v=features60-v2";

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
let currentUser = null;
let csrfToken = null;

const state = {
  index: null,
  sourceId: null,
  caseKey: null,
  caseName: null,
  poseSource: null,
  method: null,
  sourceGroup: null,
  frameCount: null,
  activeGroup: null,
  mode: "eval-dashboard",
  syncCameras: true,
  useSharedResults: true,
  sharedGeneration: 0,
  poses: new Map(),
  loadGeneration: 0,
  evaluationGeneration: 0,
  evaluationDashboard: null,
  evaluationDashboardMethod: null,
  evaluationDashboardCohort: "balanced",
  evaluationDashboardGeneration: 0,
};

const accents = {
  raw: 0x76dcd8,
  post: 0xc9f46b,
  gt: 0xffad6b,
  eval_pred: 0xff636c,
  eval_gt: 0x51dc94,
};

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function naturalCompare(a, b) {
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: "base" });
}

function unique(values) {
  return [...new Set(values)].sort(naturalCompare);
}

function formatNumber(value) {
  return Number(value || 0).toLocaleString("en-US");
}

function toast(message, type = "info", duration = 4200) {
  const element = document.createElement("div");
  element.className = `toast ${type}`;
  element.textContent = message;
  $("#toast-stack").append(element);
  window.setTimeout(() => element.remove(), duration);
}

async function api(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { ...(options.body ? { "Content-Type": "application/json" } : {}), ...(options.headers || {}),
      ...(csrfToken && !["GET", "HEAD"].includes(options.method || "GET") ? { "X-CSRF-Token": csrfToken } : {}) },
  });
  const payload = await response.json().catch(() => ({}));
  if (response.status === 401 || payload.code === "password_change_required") location.assign(`/login?next=${encodeURIComponent(location.pathname + location.search)}`);
  if (!response.ok) throw Object.assign(new Error(payload.error || `Request failed (${response.status})`), { code: payload.code, status: response.status });
  return payload;
}

class MeshViewer {
  constructor(id, accent) {
    this.id = id;
    this.host = $(`#viewport-${id}`);
    this.loading = $(`#loading-${id}`);
    this.missing = $(`#missing-${id}`);
    this.stats = $(`#model-stats-${id}`);
    this.accent = accent;
    this.model = null;
    this.poseGroup = null;
    this.axes = null;
    this.asset = null;
    this.group = null;
    this.metadata = null;
    this.layers = [];
    this.radius = 1;
    this.center = new THREE.Vector3();
    this.home = null;
    this.wireframe = false;
    this.showPoses = true;
    this.loadToken = 0;
    this.onCameraChange = null;
    this.onModelLoaded = null;
    this.overlayCount = 0;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x071017);
    this.scene.fog = new THREE.FogExp2(0x071017, 0.018);
    this.camera = new THREE.PerspectiveCamera(42, 1, 0.001, 10000);
    this.camera.position.set(2.5, 1.7, 2.8);
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, powerPreference: "high-performance" });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.setAnimationLoop(() => this.renderer.render(this.scene, this.camera));
    this.host.prepend(this.renderer.domElement);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.075;
    this.controls.screenSpacePanning = true;
    this.controls.zoomToCursor = true;
    this.controls.addEventListener("change", () => this.onCameraChange?.(this));

    this.scene.add(new THREE.HemisphereLight(0xc9f7ff, 0x17232d, 2.2));
    const keyLight = new THREE.DirectionalLight(0xffffff, 2.8);
    keyLight.position.set(4, 8, 6);
    this.scene.add(keyLight);
    const rimLight = new THREE.DirectionalLight(this.accent, 1.5);
    rimLight.position.set(-7, 2, -5);
    this.scene.add(rimLight);
    this.rimLight = rimLight;

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.host);
    this.resize();
  }

  setAccent(color) {
    this.accent = color;
    this.rimLight.color.setHex(color);
  }

  resize() {
    const width = Math.max(1, this.host.clientWidth);
    const height = Math.max(1, this.host.clientHeight);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height, false);
  }

  clearObject(object) {
    if (!object) return;
    this.scene.remove(object);
    object.traverse((child) => {
      child.geometry?.dispose?.();
      if (Array.isArray(child.material)) child.material.forEach((material) => material.dispose?.());
      else child.material?.dispose?.();
    });
  }

  clear() {
    this.clearObject(this.model);
    this.clearObject(this.poseGroup);
    this.clearObject(this.axes);
    this.model = null;
    this.poseGroup = null;
    this.axes = null;
    this.asset = null;
    this.metadata = null;
    this.layers = [];
    this.stats.innerHTML = "<span>Not loaded</span>";
  }

  showMissing(title, detail) {
    this.loading.classList.add("hidden");
    this.missing.classList.remove("hidden");
    this.missing.querySelector("strong").textContent = title;
    this.missing.querySelector("small").textContent = detail;
  }

  setLoading(progress, message) {
    this.missing.classList.add("hidden");
    this.loading.classList.remove("hidden");
    this.loading.querySelector(".loading-message").textContent = message || "Preparing";
    this.loading.querySelector(".progress-track i").style.width = `${Math.max(4, progress || 0)}%`;
  }

  async prepare(asset, token) {
    if (asset.kind === "manual_pred" && /^[a-f0-9]{32}$/.test(asset.correctionId || "")) {
      const record = await api(`/api/mesh-corrections/${asset.correctionId}`);
      return {modelUrl:`/api/mesh-corrections/${record.id}/model`,metadata:{key:record.id,originalFaces:record.statistics.faces,originalVertices:record.statistics.vertices,cachedBytes:record.statistics.glbBytes||record.statistics.plyBytes}};
    }
    if (state.mode === "mesmesh" && asset.kind === "raw" && this.group?.method === "2dgs" && this.group?.poseSource === "colmap") {
      this.setLoading(12, "Generating geometry-preserving measurement preview; first load may take a moment");
      return api(`/api/groups/${encodeURIComponent(this.group.id)}/mesmesh/preview`, {
        method: "POST", body: JSON.stringify({ rawAssetId: asset.id, assetId: asset.id }),
      });
    }
    let job = await api(`/api/assets/${encodeURIComponent(asset.id)}/prepare`, { method: "POST" });
    while (job.status !== "ready") {
      if (token !== this.loadToken) throw new DOMException("cancelled", "AbortError");
      if (job.status === "error") throw new Error(job.message || "Mesh optimization failed");
      this.setLoading(job.progress, job.message);
      await new Promise((resolve) => window.setTimeout(resolve, 700));
      job = await api(`/api/jobs/${encodeURIComponent(job.id)}`);
    }
    return job;
  }

  async load(asset, group, additionalAssets = []) {
    const token = ++this.loadToken;
    this.clear();
    this.group = group;
    this.overlayCount = additionalAssets.length;
    if (!asset) {
      this.showMissing("No mesh available", "No matching file found in the current frame group");
      return;
    }
    this.asset = asset;
    this.setLoading(3, asset.lossless ? "Loading full-resolution evaluation point cloud / mesh" : "Checking model cache");
    let pendingModel = null;
    try {
      const prepared = await this.prepare(asset, token);
      if (token !== this.loadToken) return;
      this.metadata = prepared.metadata || null;
      this.setLoading(92, "Downloading browser-optimized model");
      const loader = new GLTFLoader();
      // Cache policy changes can rebuild a model without changing the source
      // mtime. Use the server cache key so browsers cannot reuse an obsolete,
      // over-decimated GLB after a policy update.
      const cacheToken = prepared.metadata?.key || asset.mtimeNs;
      const gltf = await loader.loadAsync(`${prepared.modelUrl}?v=${encodeURIComponent(cacheToken)}`);
      const loadedLayers = [gltf.scene];
      pendingModel = this.separateLayers ? new THREE.Group().add(gltf.scene) : gltf.scene;
      if (this.layerColors) pendingModel.traverse((child) => { child.userData.overlayColor = this.layerColors[0]; });
      if (token !== this.loadToken) return;
      for (const extra of additionalAssets) {
        const extraPrepared = await this.prepare(extra, token);
        if (token !== this.loadToken) return;
        const extraToken = extraPrepared.metadata?.key || extra.mtimeNs;
        const extraGltf = await loader.loadAsync(`${extraPrepared.modelUrl}?v=${encodeURIComponent(extraToken)}`);
        if (this.layerColors) extraGltf.scene.traverse((child) => { child.userData.overlayColor = this.layerColors[1]; });
        pendingModel.add(extraGltf.scene);
        loadedLayers.push(extraGltf.scene);
        if (token !== this.loadToken) return;
      }
      this.model = pendingModel;
      this.layers = loadedLayers;
      pendingModel = null;
      this.styleModel();
      this.scene.add(this.model);
      this.fitToObject();
      await this.refreshPoses();
      if (token !== this.loadToken) return;
      this.loading.classList.add("hidden");
      this.missing.classList.add("hidden");
      this.renderStats();
      this.onModelLoaded?.(this);
    } catch (error) {
      if (error?.name === "AbortError" || token !== this.loadToken) return;
      this.showMissing("Failed to load mesh", error.message || String(error));
      this.stats.innerHTML = `<span>ERROR · ${escapeHtml(error.message || error)}</span>`;
      toast(`${asset.name}: ${error.message || error}`, "error", 7000);
    } finally {
      // A group/mode switch can cancel an overlay while its second PLY loads.
      // Only publish a complete model; dispose cancelled, unmounted scenes.
      if (pendingModel) this.clearObject(pendingModel);
    }
  }

  styleModel() {
    const fallback = new THREE.Color(this.accent).lerp(new THREE.Color(0xc9d5da), 0.56);
    this.model.traverse((child) => {
      if (child.isMesh) {
        if (!child.geometry.attributes.normal) child.geometry.computeVertexNormals();
        const hasVertexColor = Boolean(child.geometry.attributes.color);
        child.material?.dispose?.();
        child.material = new THREE.MeshStandardMaterial({
          color: child.userData.overlayColor ?? (hasVertexColor ? 0xffffff : fallback),
          vertexColors: hasVertexColor && child.userData.overlayColor == null,
          roughness: 0.76,
          metalness: 0.04,
          side: THREE.DoubleSide,
          wireframe: this.wireframe,
        });
      } else if (child.isPoints) {
        const hasVertexColor = Boolean(child.geometry.attributes.color);
        child.material?.dispose?.();
        child.material = new THREE.PointsMaterial({
          color: child.userData.overlayColor ?? (hasVertexColor ? 0xffffff : fallback),
          vertexColors: hasVertexColor && child.userData.overlayColor == null,
          size: 0.004,
          sizeAttenuation: true,
        });
      }
    });
  }

  fitToObject(sharedBox = null) {
    const box = sharedBox || new THREE.Box3().setFromObject(this.model);
    if (box.isEmpty()) throw new Error("Mesh bounding box is empty");
    const sphere = box.getBoundingSphere(new THREE.Sphere());
    this.center.copy(sphere.center);
    this.radius = Math.max(sphere.radius, 0.001);
    this.scene.fog.density = 0.13 / this.radius;
    this.camera.near = Math.max(this.radius / 3000, 0.00001);
    this.camera.far = Math.max(this.radius * 250, 100);
    this.camera.position.copy(this.center).add(new THREE.Vector3(1.15, 0.72, 1.35).normalize().multiplyScalar(this.radius * 2.75));
    this.camera.updateProjectionMatrix();
    this.controls.target.copy(this.center);
    this.controls.minDistance = this.radius * 0.015;
    this.controls.maxDistance = this.radius * 60;
    this.controls.update();
    this.home = {
      position: this.camera.position.clone(),
      target: this.controls.target.clone(),
      quaternion: this.camera.quaternion.clone(),
      up: this.camera.up.clone(),
    };
    this.clearObject(this.axes);
    this.axes = new THREE.AxesHelper(this.radius * 0.14);
    this.axes.position.copy(box.min).lerp(box.max, 0.06);
    this.axes.material.transparent = true;
    this.axes.material.opacity = 0.55;
    this.scene.add(this.axes);
    this.model.traverse((child) => {
      if (child.isPoints && child.material) child.material.size = this.radius * 0.0022;
    });
  }

  reset() {
    if (!this.home) return;
    this.camera.position.copy(this.home.position);
    this.camera.quaternion.copy(this.home.quaternion);
    if (this.home.up) this.camera.up.copy(this.home.up);
    this.controls.target.copy(this.home.target);
    this.controls.update();
  }

  setWireframe(value) {
    this.wireframe = value;
    this.model?.traverse((child) => {
      if (child.isMesh && child.material) child.material.wireframe = value;
    });
  }

  async refreshPoses() {
    this.clearObject(this.poseGroup);
    this.poseGroup = null;
    if (state.mode === "eval" || this.asset?.kind==="manual_pred" || !this.showPoses || !this.group?.cameraAvailable || !this.model) return;
    const poseData = await getPoses(this.group.id);
    if (!poseData.poses?.length) return;
    this.poseGroup = createCameraVisualization(poseData.poses, this.radius, this.accent);
    this.scene.add(this.poseGroup);
  }

  async setPoses(value) {
    this.showPoses = value;
    await this.refreshPoses();
  }

  copyCameraFrom(other) {
    this.camera.up.copy(other.camera.up);
    this.camera.position.copy(other.camera.position);
    this.camera.quaternion.copy(other.camera.quaternion);
    this.camera.zoom = other.camera.zoom;
    this.camera.updateProjectionMatrix();
    this.controls.target.copy(other.controls.target);
    this.controls.update();
  }

  renderStats() {
    const metadata = this.metadata;
    const entries = [];
    if (metadata?.originalFaces) entries.push(`<span>FACES <b>${formatNumber(metadata.originalFaces)}</b></span>`);
    if (metadata?.originalVertices) entries.push(`<span>VERTICES <b>${formatNumber(metadata.originalVertices)}</b></span>`);
    if (metadata?.originalPoints) entries.push(`<span>POINTS <b>${formatNumber(metadata.originalPoints)}</b></span>`);
    entries.push(`<span>SOURCE <b>${escapeHtml(this.asset.sizeLabel)}</b></span>`);
    entries.push(`<span>${metadata?.simplified ? "DOWNSAMPLED" : "CACHED"} <b>${metadata ? formatBytes(metadata.cachedBytes) : "READY"}</b></span>`);
    if (this.asset.lossless) entries.push("<span>FULL RESOLUTION</span>");
    if (this.overlayCount) entries.push("<span>+ ALIGNED GT</span>");
    this.stats.innerHTML = entries.join("");
  }
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return "—";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) { value /= 1024; index += 1; }
  return `${value.toFixed(index ? 1 : 0)} ${units[index]}`;
}

function createCameraVisualization(poses, radius, color) {
  const group = new THREE.Group();
  group.name = "camera-poses";
  const scale = Math.max(radius * 0.032, 0.0001);
  const halfWidth = scale * 0.62;
  const halfHeight = scale * 0.38;
  const depth = scale;
  const linePositions = [];
  const centers = [];
  const local = [
    new THREE.Vector3(0, 0, 0),
    new THREE.Vector3(-halfWidth, -halfHeight, depth),
    new THREE.Vector3(halfWidth, -halfHeight, depth),
    new THREE.Vector3(halfWidth, halfHeight, depth),
    new THREE.Vector3(-halfWidth, halfHeight, depth),
  ];
  const edges = [[0,1],[0,2],[0,3],[0,4],[1,2],[2,3],[3,4],[4,1]];
  const stride = Math.max(1, Math.ceil(poses.length / 350));
  poses.filter((_pose, index) => index % stride === 0).forEach((pose) => {
    const matrix = new THREE.Matrix4().set(...pose.matrix);
    const points = local.map((point) => point.clone().applyMatrix4(matrix));
    centers.push(points[0]);
    edges.forEach(([a, b]) => {
      linePositions.push(...points[a].toArray(), ...points[b].toArray());
    });
  });
  const frustumGeometry = new THREE.BufferGeometry();
  frustumGeometry.setAttribute("position", new THREE.Float32BufferAttribute(linePositions, 3));
  const frusta = new THREE.LineSegments(
    frustumGeometry,
    new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.82, depthWrite: false }),
  );
  frusta.renderOrder = 3;
  group.add(frusta);
  if (centers.length > 1) {
    const pathGeometry = new THREE.BufferGeometry().setFromPoints(centers);
    const path = new THREE.Line(
      pathGeometry,
      new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.28, depthWrite: false }),
    );
    path.renderOrder = 3;
    group.add(path);
  }
  return group;
}

async function getPoses(groupId) {
  if (!state.poses.has(groupId)) {
    state.poses.set(groupId, api(`/api/groups/${encodeURIComponent(groupId)}/poses`).catch((error) => ({ poses: [], error: error.message })));
  }
  const result = await state.poses.get(groupId);
  if (state.activeGroup?.id === groupId) $("#metric-cameras").textContent = result.poses?.length ? formatNumber(result.poses.length) : "—";
  return result;
}

const viewers = {
  a: new MeshViewer("a", accents.raw),
  b: new MeshViewer("b", accents.post),
};

const mesmesh = new MesmeshTools({ viewers, api, toast, getGroup: () => state.activeGroup, isActive: () => state.mode === "mesmesh" });
const features60 = new FeatureDashboard({ api, toast });
const alignmentReview = new AlignmentReview({ api, toast, escapeHtml,
  createViewer: (id = "review", accent = accents.eval_pred) => new MeshViewer(id, accent),
  getIndex: () => state.index, getSourceId: () => state.sourceId });
const adminTasks = new AdminTasks({ api, toast, escapeHtml, getIndex: () => state.index });
let initialLinkHandled = false;

let cameraSyncGuard = false;
Object.values(viewers).forEach((viewer) => {
  viewer.onModelLoaded = (loaded) => { fitEvaluationCameras(); mesmesh.modelLoaded(loaded); };
  viewer.onCameraChange = (source) => {
    if (!state.syncCameras || cameraSyncGuard) return;
    if(state.mode==="inspect"&&(source.asset?.kind==="manual_pred"||Object.values(viewers).some(v=>v.asset?.kind==="manual_pred")))return;
    const target = source === viewers.a ? viewers.b : viewers.a;
    if (!target.model) return;
    cameraSyncGuard = true;
    target.copyCameraFrom(source);
    cameraSyncGuard = false;
  };
});

function fitEvaluationCameras() {
  if (state.mode !== "eval") return;
  const pair = Object.values(viewers);
  if (!pair.every((viewer) => viewer.model && viewer.group?.id === state.activeGroup?.id && (viewer.asset?.kind?.startsWith("eval_")||viewer.asset?.kind==="manual_pred"))) return;
  const box = new THREE.Box3();
  pair.forEach((viewer) => box.expandByObject(viewer.model));
  if (box.isEmpty()) return;
  cameraSyncGuard = true;
  try { pair.forEach((viewer) => viewer.fitToObject(box)); }
  finally { cameraSyncGuard = false; }
}

function currentSourceGroups() {
  if (!state.index || !state.sourceId) return [];
  return state.index.groups.filter((group) => group.sourceId === state.sourceId);
}

function currentCaseGroups() {
  return currentSourceGroups().filter((group) => group.case === state.caseName);
}

function selectOptions(element, values, selected) {
  element.innerHTML = values.map((value) => `<option value="${escapeHtml(value)}">${escapeHtml(value)}</option>`).join("");
  if (values.includes(selected)) element.value = selected;
  else if (values.length) element.value = values[0];
  return element.value || null;
}

function refreshDimensions(prefer = {}) {
  const groups = currentCaseGroups();
  state.poseSource = selectOptions($("#pose-filter"), unique(groups.map((group) => group.poseSource)), prefer.poseSource ?? state.poseSource);
  const poseGroups = groups.filter((group) => group.poseSource === state.poseSource);
  const methods = unique(poseGroups.map((group) => group.method));
  const preferredMethod = prefer.method ?? state.method ?? (methods.includes("openmvs") ? "openmvs" : methods[0]);
  state.method = selectOptions($("#method-filter"), methods, preferredMethod);
  const methodGroups = poseGroups.filter((group) => group.method === state.method);
  state.sourceGroup = selectOptions($("#group-filter"), unique(methodGroups.map((group) => group.sourceGroup)), prefer.sourceGroup ?? state.sourceGroup);
  const variantGroups = methodGroups.filter((group) => group.sourceGroup === state.sourceGroup).sort((a, b) => a.frameCount - b.frameCount);
  if (!variantGroups.some((group) => group.frameCount === state.frameCount)) {
    state.frameCount = variantGroups[0]?.frameCount ?? null;
  }
  $("#frame-chips").innerHTML = variantGroups.map((group) => `
    <button class="frame-chip ${group.frameCount === state.frameCount ? "active" : ""}" data-frame-count="${group.frameCount}">
      ${escapeHtml(group.frameCount || group.frameLabel)} F
    </button>
  `).join("");
  $$(".frame-chip").forEach((button) => button.addEventListener("click", () => {
    state.frameCount = Number(button.dataset.frameCount);
    refreshDimensions();
  }));
  const active = variantGroups.find((group) => group.frameCount === state.frameCount) || variantGroups[0];
  activateGroup(active);
}

function defaultAsset(assets, kind) {
  const candidates = assets.filter((asset) => asset.kind === kind);
  return candidates.find((asset) => asset.isDefault) || candidates[0] || null;
}

function configureViewer(viewerId, kind, title, kicker) {
  const viewer = viewers[viewerId];
  const group = state.activeGroup;
  const select = $(`#asset-select-${viewerId}`);
  const sharedKind=["inspect","compare","eval"].includes(state.mode)&&["post","eval_pred"].includes(kind);
  const assets = group?.assets.filter((asset) => asset.kind === kind || (sharedKind&&asset.kind==="manual_pred")) || [];
  const accent = accents[kind];
  viewer.setAccent(accent);
  $(`#viewer-title-${viewerId}`).textContent = title;
  const kickerNode = $(`#viewer-kicker-${viewerId}`);
  kickerNode.textContent = kicker;
  kickerNode.style.color = `#${accent.toString(16).padStart(6, "0")}`;
  select.innerHTML = assets.length
    ? assets.map((asset) => `<option value="${asset.id}">${escapeHtml(asset.label)} · ${escapeHtml(asset.sizeLabel)}</option>`).join("")
    : `<option value="">No ${escapeHtml(title)} found</option>`;
  select.disabled = !assets.length;
  const previous=viewer.group?.id===group?.id?assets.find(a=>a.id===viewer.asset?.id&&a.kind===kind):null;
  const original=previous||defaultAsset(assets,kind);
  const selected = state.useSharedResults&&sharedKind?assets.find(a=>a.kind==="manual_pred")||original:original;
  if(selected?.kind==="manual_pred")$("#viewer-title-"+viewerId).textContent=kind==="eval_pred"&&$("#evaluation-overlay").checked?`${selected.label} + GT Overlay`:`${selected.label} · GT Coords`;
  if (selected) select.value = selected.id;
  renderAssetBadges(viewerId, selected);
  const overlay = state.mode === "eval" && viewerId === "a" && $("#evaluation-overlay").checked
    ? group.assets.filter((asset) => asset.kind === "eval_gt") : [];
  viewer.layerColors=state.mode==="eval"?[0xff636c,0x51dc94]:null;
  const signature=JSON.stringify([state.mode,kind,group?.id,selected?.id,selected?.mtimeNs,...overlay.map(a=>[a.id,a.mtimeNs])]);
  if(viewer.requestSignature!==signature||(!viewer.model&&viewer.loading.classList.contains("hidden"))){viewer.requestSignature=signature;viewer.load(selected, group, overlay);}
}

function renderAssetBadges(viewerId, asset) {
  const host = $(`#asset-badges-${viewerId}`);
  const download = $(`#asset-download-${viewerId}`);
  download.setAttribute("aria-disabled", String(!asset));
  download.tabIndex = asset ? 0 : -1;
  if (asset) {
    download.href = sourceDownloadUrl(asset);
    download.download = asset.name;
    download.title = `Download source file: ${asset.label} (${asset.sizeLabel})`;
    download.setAttribute("aria-label", `Download raw mesh: ${asset.label}`);
  } else {
    download.removeAttribute("href");
    download.removeAttribute("download");
    download.title = "No mesh available to download";
    download.setAttribute("aria-label", "No mesh available to download");
  }
  if (!asset) { host.innerHTML = ""; return; }
  const colorText = asset.hasColor === true ? "COLOR" : asset.hasColor === false ? "GEOMETRY" : "AUTO";
  host.innerHTML = `
    <span class="asset-badge ${asset.hasColor === true ? "color" : ""}">${colorText}</span>
    <span class="asset-badge">${escapeHtml(asset.format.toUpperCase())}</span>
  `;
}

function sourceDownloadUrl(asset) {
  if(asset.kind==="manual_pred")return `/api/mesh-corrections/${encodeURIComponent(asset.correctionId)}/download`;
  return `/api/assets/${encodeURIComponent(asset.id)}/download`;
}

function renderMeshDownloads(group) {
  const assets = group.assets.filter((asset) => asset.kind !== "image");
  const kindLabels = { raw: "Raw Reconstruction", post: "Post-processed", gt: "GT", eval_pred: "Aligned Pred", eval_gt: "Aligned GT", manual_pred:"Shared Manual Correction" };
  $("#mesh-download-count").textContent = String(assets.length);
  $("#mesh-download-list").innerHTML = assets.map((asset) => `
    <div class="mesh-download-row">
      <span class="asset-badge">${escapeHtml(kindLabels[asset.kind] || asset.kind)}</span>
      <span class="mesh-download-name" title="${escapeHtml(asset.path)}">${escapeHtml(asset.label)}</span>
      <span class="mesh-download-size">${escapeHtml(asset.sizeLabel)}</span>
      <a class="tool-button mesh-download-button" href="${escapeHtml(sourceDownloadUrl(asset))}" download="${escapeHtml(asset.name)}" title="Download source file: ${escapeHtml(asset.label)}" aria-label="Download raw mesh: ${escapeHtml(asset.label)}">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5" /></svg><span>${asset.kind==="manual_pred"?"Download Corrected":"Download Raw Mesh"}</span>
      </a>
    </div>
  `).join("");
}

const evaluationPalette = ["#5ee5dc", "#ffad6b", "#c9f46b", "#a78bfa", "#ff7185", "#6ba8ff"];

function categoryColor(categoryId, categories = state.evaluationDashboard?.categories || []) {
  const index = Math.max(0, categories.findIndex((category) => category.id === categoryId));
  return evaluationPalette[index % evaluationPalette.length];
}

document.getElementById("nvs-open")?.addEventListener("click", event => {
  const group = state.activeGroup?.id;
  const isDashboard = state.mode === "eval-dashboard";
  const shared = isDashboard ? document.getElementById("eval-use-shared").checked : state.useSharedResults;
  const query = new URLSearchParams({mode: shared ? "shared" : "original"});
  if (group && !isDashboard) query.set("group", group);
  event.currentTarget.href = (window.__MESHSCOPE_STATIC__ ? "./nvs.html?" : "/nvs?") + query;
});

function setViewMode(mode) {
  if (mode === "admin" && currentUser?.role !== "admin") { toast("Administrator account required", "error"); return; }
  state.mode = mode;
  $$(".view-tab").forEach((tab) => {
    const selected = tab.dataset.mode === mode;
    tab.classList.toggle("active", selected);
    tab.setAttribute("aria-selected", String(selected));
  });
  renderMode();
}

function dashboardNumber(value) {
  if (!Number.isFinite(Number(value))) return "—";
  const number = Number(value);
  const absolute = Math.abs(number);
  if (absolute !== 0 && (absolute < 0.001 || absolute >= 100000)) return number.toExponential(2);
  return number.toLocaleString("en-US", { maximumSignificantDigits: 4 });
}

function svgPath(points) {
  return points.map((point, index) => `${index ? "L" : "M"}${point.x.toFixed(2)},${point.y.toFixed(2)}`).join(" ");
}

function svgConfidencePath(points) {
  const upper = points.map((point, index) => `${index ? "L" : "M"}${point.x.toFixed(2)},${point.yHigh.toFixed(2)}`).join(" ");
  const lower = [...points].reverse().map((point) => `L${point.x.toFixed(2)},${point.yLow.toFixed(2)}`).join(" ");
  return `${upper} ${lower} Z`;
}

function contiguousFrameSegments(points) {
  return points.reduce((segments, point) => {
    const active = segments[segments.length - 1];
    if (!active || point.frame - active[active.length - 1].frame > 20) segments.push([point]);
    else active.push(point);
    return segments;
  }, []);
}

function renderEvaluationChart(metric, methodId, data) {
  const width = 560;
  const height = 270;
  const margin = { top: 18, right: 18, bottom: 38, left: 58 };
  const innerWidth = width - margin.left - margin.right;
  const innerHeight = height - margin.top - margin.bottom;
  const cohort = state.evaluationDashboardCohort;
  const sourceSeries = cohort === "balanced" ? (data.balancedSeries || []) : data.series;
  const series = sourceSeries.filter((item) => item.methodId === methodId && item.metricId === metric.id && item.points.length);
  const allPoints = series.flatMap((item) => item.points);
  const direction = metric.direction === "lower" ? "↓ Lower is better" : "↑ Higher is better";
  if (!allPoints.length) {
    const emptyMessage = cohort === "balanced" ? "No cases complete across all five frame counts" : "Metric unavailable for this method";
    return `<article class="eval-chart-card glass-panel"><header><div><span>${escapeHtml(metric.family.toUpperCase())}</span><h4>${escapeHtml(metric.label)}</h4></div><b>${direction}</b></header><div class="eval-chart-empty">${emptyMessage}</div></article>`;
  }
  const frames = unique(allPoints.map((point) => point.frame)).map(Number).sort((a, b) => a - b);
  const xMin = Math.min(...frames);
  const xMax = Math.max(...frames);
  const intervalValues = allPoints.flatMap((point) => [point.ciLow ?? point.value, point.value, point.ciHigh ?? point.value]);
  let yMin = Math.min(...intervalValues);
  let yMax = Math.max(...intervalValues);
  const originalSpan = yMax - yMin;
  const padding = originalSpan > 0 ? originalSpan * 0.12 : Math.max(Math.abs(yMax) * 0.1, 0.1);
  yMin -= padding;
  yMax += padding;
  if (yMin < 0 && Math.min(...intervalValues) >= 0) yMin = 0;
  const x = (frame) => margin.left + (xMax === xMin ? innerWidth / 2 : (frame - xMin) / (xMax - xMin) * innerWidth);
  const y = (value) => margin.top + (yMax === yMin ? innerHeight / 2 : (yMax - value) / (yMax - yMin) * innerHeight);
  const yTicks = Array.from({ length: 5 }, (_, index) => yMin + (yMax - yMin) * index / 4);
  const xStep = Math.max(1, Math.ceil(frames.length / 6));
  const xTicks = frames.filter((_, index) => index % xStep === 0 || index === frames.length - 1);
  const grid = yTicks.map((tick) => `<g><line x1="${margin.left}" y1="${y(tick)}" x2="${width - margin.right}" y2="${y(tick)}"/><text x="${margin.left - 9}" y="${y(tick) + 3}" text-anchor="end">${escapeHtml(dashboardNumber(tick))}</text></g>`).join("");
  const xAxis = xTicks.map((tick) => `<g><line x1="${x(tick)}" y1="${height - margin.bottom}" x2="${x(tick)}" y2="${height - margin.bottom + 5}"/><text x="${x(tick)}" y="${height - 15}" text-anchor="middle">${tick}</text></g>`).join("");
  const lines = series.map((item) => {
    const color = categoryColor(item.categoryId, data.categories);
    const category = data.categories.find((candidate) => candidate.id === item.categoryId);
    const points = item.points.map((point) => ({
      ...point,
      x: x(point.frame),
      y: y(point.value),
      yHigh: y(point.ciHigh ?? point.value),
      yLow: y(point.ciLow ?? point.value),
    }));
    const segments = contiguousFrameSegments(points);
    const confidence = segments.filter((segment) => segment.length > 1).map((segment) => `<path class="eval-confidence-band" d="${svgConfidencePath(segment)}" style="--confidence-color:${color}"/>`).join("");
    const whiskers = points.map((point) => `<g class="eval-confidence-whisker" stroke="${color}"><line x1="${point.x}" y1="${point.yHigh}" x2="${point.x}" y2="${point.yLow}"/><line x1="${point.x - 3}" y1="${point.yHigh}" x2="${point.x + 3}" y2="${point.yHigh}"/><line x1="${point.x - 3}" y1="${point.yLow}" x2="${point.x + 3}" y2="${point.yLow}"/></g>`).join("");
    const path = segments.filter((segment) => segment.length > 1).map((segment) => `<path d="${svgPath(segment)}" stroke="${color}"/>`).join("");
    const circles = points.map((point) => `<circle cx="${point.x}" cy="${point.y}" r="4" fill="${color}"><title>${escapeHtml(category?.label || item.categoryId)} · ${point.frame} frames · ${metric.label}: ${dashboardNumber(point.value)} · 95% CI [${dashboardNumber(point.ciLow)}, ${dashboardNumber(point.ciHigh)}] · n=${point.n}${point.excluded ? ` · ${point.excluded} excluded` : ""}</title></circle>`).join("");
    return `<g class="eval-series">${confidence}${whiskers}${path}${circles}</g>`;
  }).join("");
  const cohortSummary = series.map((item) => {
    const category = data.categories.find((candidate) => candidate.id === item.categoryId);
    const pointCounts = new Map(item.points.map((point) => [point.frame, point.n]));
    const counts = cohort === "balanced" ? item.points.map((point) => point.n) : [20, 40, 60, 80, 100].map((frame) => pointCounts.get(frame) || 0);
    const lowSample = Math.min(...counts) < 5;
    const countLabel = cohort === "balanced" ? `n=${counts[0]}` : `n ${counts.join("/")}`;
    return `<span class="${lowSample ? "low-sample" : ""}"><i style="--n-color:${categoryColor(item.categoryId, data.categories)}"></i>${escapeHtml(category?.label || item.categoryId)} ${countLabel}${lowSample ? " · Low n" : ""}</span>`;
  }).join("");
  const cohortLabel = cohort === "balanced" ? "Complete-case median" : "All-available median";
  return `<article class="eval-chart-card glass-panel">
    <header><div><span>${escapeHtml(metric.family.toUpperCase())}</span><h4>${escapeHtml(metric.label)}</h4></div><b>${direction}</b></header>
    <svg class="eval-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="Line chart of ${escapeHtml(metric.label)} by frame count for ${escapeHtml(methodId)}">
      <g class="eval-grid">${grid}</g><g class="eval-x-axis">${xAxis}</g>${lines}
      <text class="eval-axis-label" x="${width - margin.right}" y="${height - 4}" text-anchor="end">FRAME COUNT</text>
    </svg>
    <footer><div><span>${cohortLabel}</span><span>Shading / whiskers: 95% bootstrap CI</span></div><div class="eval-n-strip">${cohortSummary}</div></footer>
  </article>`;
}

function renderEvaluationDashboard() {
  const data = state.evaluationDashboard;
  if (!data) return;
  const stats = data.stats || {};
  $("#eval-stat-files").textContent = formatNumber(stats.metricsFiles);
  $("#eval-stat-cases").textContent = formatNumber(stats.cases);
  $("#eval-stat-methods").textContent = formatNumber(stats.methods);
  $("#eval-stat-outliers").textContent = formatNumber(stats.quarantinedCases);
  $("#group-status").textContent = `${stats.methods} METHODS`;
  $("#group-status").classList.remove("muted");
  if (!data.methods.some((method) => method.id === state.evaluationDashboardMethod)) state.evaluationDashboardMethod = data.methods[0]?.id || null;
  const methodId = state.evaluationDashboardMethod;
  $("#eval-method-tabs").innerHTML = data.methods.map((method) => `<button class="eval-method-tab ${method.id === methodId ? "active" : ""}" data-method="${escapeHtml(method.id)}" role="tab" aria-selected="${method.id === methodId}">${escapeHtml(method.label)}</button>`).join("");
  $$(".eval-method-tab").forEach((button) => button.addEventListener("click", () => {
    state.evaluationDashboardMethod = button.dataset.method;
    renderEvaluationDashboard();
  }));
  $$(".eval-cohort-tab").forEach((button) => {
    const selected = button.dataset.cohort === state.evaluationDashboardCohort;
    button.classList.toggle("active", selected);
    button.setAttribute("aria-selected", String(selected));
    button.onclick = () => {
      state.evaluationDashboardCohort = button.dataset.cohort;
      renderEvaluationDashboard();
    };
  });
  const balancedMode = state.evaluationDashboardCohort === "balanced";
  $("#eval-cohort-help").innerHTML = balancedMode
    ? "Fixed case cohort: retains only cases valid at all five frame tiers (<b>20 / 40 / 60 / 80 / 100</b>) for each metric, ideal for reading frame-count trends."
    : "Uses all valid cases available at each frame tier; sample composition and n may vary, so curve shifts may reflect <b>changing case composition</b>.";
  $("#eval-category-legend").innerHTML = data.categories.map((category) => `<span><i style="--legend-color:${categoryColor(category.id, data.categories)}"></i>${escapeHtml(category.label)} <em>${formatNumber(category.observedCases)} cases</em></span>`).join("");

  const referenceMetric = data.metrics.find((metric) => metric.id === "CD_L2")?.id || data.metrics[0]?.id;
  const availableForMethod = data.series.filter((item) => item.methodId === methodId && item.metricId === referenceMetric);
  const balancedForMethod = (data.balancedSeries || []).filter((item) => item.methodId === methodId && item.metricId === referenceMetric);
  const dashboardFrames = [20, 40, 60, 80, 100];
  $("#eval-cohort-health").innerHTML = data.categories
    .filter((category) => category.observedCases > 0)
    .map((category) => {
      const available = availableForMethod.find((item) => item.categoryId === category.id);
      const balanced = balancedForMethod.find((item) => item.categoryId === category.id);
      const availableByFrame = new Map((available?.points || []).map((point) => [point.frame, point.n]));
      const availableCounts = dashboardFrames.map((frame) => availableByFrame.get(frame) || 0);
      const completeCount = balanced?.completeCases || balanced?.points?.[0]?.n || 0;
      const healthClass = completeCount <= 1 ? "critical-sample" : completeCount < 5 ? "low-sample" : "";
      const warning = completeCount <= 1 ? "Not generalizable" : completeCount < 5 ? "Interpret with caution" : "Stable panel";
      return `<article class="eval-health-card ${healthClass}" style="--health-color:${categoryColor(category.id, data.categories)}">
        <div><i></i><b>${escapeHtml(category.label)}</b><em>${warning}</em></div>
        <strong>Complete n=${completeCount}</strong>
        <small>All available n · ${availableCounts.join(" / ")}</small>
      </article>`;
    }).join("");
  $("#eval-chart-grid").innerHTML = data.metrics.map((metric) => renderEvaluationChart(metric, methodId, data)).join("");

  const allOutliers = data.outliers;
  $("#eval-outlier-count").textContent = `${allOutliers.length} OBS`;
  $("#eval-outlier-list").innerHTML = allOutliers.length ? allOutliers.map((outlier) => {
    const category = data.categories.find((item) => item.id === outlier.categoryId);
    const reasons = outlier.triggers.slice(0, 3).map((trigger) => `<span><b>${escapeHtml(trigger.label)}</b> ${dashboardNumber(trigger.value)} <small>Baseline ${dashboardNumber(trigger.baseline)} · robust z ${trigger.score.toFixed(1)}</small></span>`).join("");
    return `<button class="eval-outlier-row" data-group-id="${escapeHtml(outlier.groupId)}">
      <i style="--outlier-color:${categoryColor(outlier.categoryId, data.categories)}"></i>
      <span class="eval-outlier-case"><b>${escapeHtml(outlier.case)}</b><small>${escapeHtml(category?.label || "Uncategorized")} · ${escapeHtml(outlier.methodId)} · ${outlier.frame} frames</small></span>
      <span class="eval-outlier-reasons">${reasons}</span>
      <span class="eval-outlier-open">Inspect alignment →</span>
    </button>`;
  }).join("") : `<div class="eval-outlier-empty">No quarantined extreme observations for this method.</div>`;
  $$(".eval-outlier-row").forEach((button) => button.addEventListener("click", () => openEvaluationObservation(button.dataset.groupId)));
  const updated = new Date(data.builtAt * 1000).toLocaleString("en-US", { hour12: false });
  const warnings = data.errors?.length ? ` · ${data.errors.length} files skipped (check server logs)` : "";
  const ignoredFrames = data.stats.ignoredFrames?.length ? data.stats.ignoredFrames.join(" / ") : "—";
  const cohortStatus = balancedMode ? "Complete-case panel (fixed n)" : "All-available panel (n varies by frame)";
  const scope=data.resultScope==="original"?"Original auto evaluation":`Shared reviewed results · ${data.sharedResults?.correctedGroups||0} manual corrections · ${data.sharedResults?.pendingCorrectedMetrics||0} pending new metrics`;
  const relabelled = data.sharedResults?.pendingRelabelMetrics;
  const pending = relabelled ? ` · ${relabelled} updated Seg groups pending evaluation` : "";
  $("#eval-dashboard-status").textContent = `${scope}${pending} · Updated ${updated} · ${cohortStatus} · Median & 95% bootstrap CI · Frame tiers 20 / 40 / 60 / 80 / 100 only · ${data.stats.ignoredMetricsFiles || 0} files ignored (${ignoredFrames} frames) · ${data.outliers.length} extreme observations quarantined${warnings}`;
}

async function loadEvaluationDashboard(force = false) {
  const generation = ++state.evaluationDashboardGeneration;
  const button = $("#refresh-evaluation-dashboard");
  button.disabled = true;
  $("#eval-dashboard-status").textContent = force ? "Reloading all metrics.json files..." : "Aggregating evaluation metrics...";
  try {
    const data = await api(`/api/evaluation/summary?results=${$("#eval-use-shared").checked?"shared":"original"}${force?"&refresh=1":""}`);
    if (generation !== state.evaluationDashboardGeneration) return;
    state.evaluationDashboard = data;
    renderEvaluationDashboard();
  } catch (error) {
    if (generation !== state.evaluationDashboardGeneration) return;
    $("#eval-dashboard-status").textContent = `Failed to load evaluation overview: ${error.message}`;
    toast(error.message, "error", 7000);
  } finally {
    if (generation === state.evaluationDashboardGeneration) button.disabled = false;
  }
}

function openEvaluationObservation(groupId) {
  const group = state.index?.groups.find((candidate) => candidate.id === groupId);
  if (!group) {
    toast("This observation is not in the current index. Please rescan and try again.", "error");
    return;
  }
  state.sourceId = group.sourceId;
  renderSources();
  setViewMode("eval");
  selectCase(group.case, { poseSource: group.poseSource, method: group.method, sourceGroup: group.sourceGroup, frameCount: group.frameCount });
}

function renderMode() {
  state.sharedGeneration++;
  mesmesh.setActive(state.mode === "mesmesh");
  const isFeatures = state.mode === "features60";
  const enteringFeatures = isFeatures && !features60.active;
  features60.setActive(isFeatures);
  const isAdmin = state.mode === "admin" && currentUser?.role === "admin";
  $("#admin-task-panel").classList.toggle("hidden", !isAdmin);
  if (isAdmin) {
    alignmentReview.leave();
    $("#alignment-review").classList.add("hidden");
    $("#evaluation-dashboard").classList.add("hidden");
    $("#case-workspace").classList.add("hidden");
    $("#empty-state").classList.add("hidden");
    $("#breadcrumb").textContent = "ADMIN / LABEL TASKS";
    $("#case-title").textContent = "Tasks & Review Management";
    $("#group-status").textContent = "ADMIN";
    state.evaluationGeneration += 1;
    adminTasks.show();
    return;
  }
  if (isFeatures) {
    alignmentReview.leave();
    $("#alignment-review").classList.add("hidden");
    $("#evaluation-dashboard").classList.add("hidden");
    $("#case-workspace").classList.add("hidden");
    $("#empty-state").classList.add("hidden");
    $("#breadcrumb").textContent = window.__MESHSCOPE_STATIC__ ? "ArchMVS · COLMAP · 60 frames" : "/data/AI TASK · COLMAP · 60 frames";
    $("#case-title").textContent = "Artifact Features & Foreground Segmentation";
    $("#group-status").textContent = "API + SAM2";
    $("#group-status").classList.remove("muted");
    state.evaluationGeneration += 1;
    if (enteringFeatures) Object.values(viewers).forEach(viewer => { viewer.loadToken += 1; viewer.clear(); });
    return;
  }
  const isReview = state.mode === "alignment-review";
  $("#alignment-review").classList.toggle("hidden", !isReview);
  if (isReview) {
    $("#evaluation-dashboard").classList.add("hidden");
    $("#case-workspace").classList.add("hidden");
    $("#empty-state").classList.add("hidden");
    state.evaluationGeneration += 1;
    if (!alignmentReview.active) Object.values(viewers).forEach((viewer) => { viewer.loadToken += 1; viewer.clear(); });
    alignmentReview.enter();
    return;
  }
  alignmentReview.leave();
  const isDashboard = state.mode === "eval-dashboard";
  $("#evaluation-dashboard").classList.toggle("hidden", !isDashboard);
  if (isDashboard) {
    $("#case-workspace").classList.add("hidden");
    $("#empty-state").classList.add("hidden");
    $("#breadcrumb").textContent = window.__MESHSCOPE_STATIC__ ? "ArchMVS · Category Statistics" : "/data/AI TASK · Category Statistics";
    $("#case-title").textContent = "Evaluation Atlas";
    $("#group-status").textContent = state.evaluationDashboard ? `${state.evaluationDashboard.stats.methods} METHODS` : "BUILDING";
    $("#group-status").classList.toggle("muted", !state.evaluationDashboard);
    if (!state.evaluationDashboard) loadEvaluationDashboard(false);
    else renderEvaluationDashboard();
    return;
  }
  if (!state.activeGroup) {
    $("#case-workspace").classList.add("hidden");
    $("#empty-state").classList.remove("hidden");
    $("#breadcrumb").textContent = "Select a case to begin";
    $("#case-title").textContent = "Mesh reconstruction explorer";
    $("#group-status").textContent = "Waiting for selection";
    $("#group-status").classList.add("muted");
    return;
  }
  $("#empty-state").classList.add("hidden");
  $("#case-workspace").classList.remove("hidden");
  $("#shared-result-panel").classList.toggle("hidden",!["inspect","compare","eval"].includes(state.mode));
  const isEvaluation = state.mode === "eval";
  $("#evaluation-panel").classList.toggle("hidden", !isEvaluation);
  $$('.tool-button[data-action="poses"]').forEach((button) => { button.disabled = isEvaluation; });
  state.evaluationGeneration += 1;
  if (state.mode === "mesmesh") {
    configureViewer("a", "raw", "Raw / Segmented Mesh", "MESMESH · ORIGINAL");
    configureViewer("b", "post", "Segmented / Raw Mesh", "MESMESH · SEGMENTED");
    for (const id of ["a", "b"]) {
      const select = $(`#asset-select-${id}`);
      const selected = viewers[id].asset?.id || "";
      const candidates = state.activeGroup.assets.filter((asset) => ["raw", "post"].includes(asset.kind));
      select.innerHTML = candidates.map((asset) => `<option value="${escapeHtml(asset.id)}">${asset.kind === "post" ? "Segmented" : "Raw"} · ${escapeHtml(asset.label)} · ${escapeHtml(asset.sizeLabel)}</option>`).join("");
      select.value = selected;
      select.disabled = !candidates.length;
    }
    mesmesh.open(state.activeGroup);
  } else if (state.mode === "inspect") {
    configureViewer("a", "raw", "Raw Mesh", "RECONSTRUCTION");
    configureViewer("b", "post", "ArchMVS Post-processed Mesh", "SAM2 ARTIFACT");
  } else if (state.mode === "compare") {
    configureViewer("a", "post", "ArchMVS Post-processed Mesh", "SAM2 ARTIFACT");
    configureViewer("b", "gt", "Ground Truth", "GROUND TRUTH");
  } else if (isEvaluation) {
    configureEvaluationViewers();
    $("#evaluation-status").textContent = "Reading evaluation directory...";
    $("#evaluation-metrics").innerHTML = "";
    $("#evaluation-raw-details").classList.add("hidden");
    loadEvaluation();
  }
  if(["inspect","compare"].includes(state.mode))loadSharedResult();
}

function applySharedResult(group,data){
  group.sharedData=data;group.sharedCorrection=usableSharedCorrection(data);
  group.assets=group.assets.filter(a=>a.kind!=="manual_pred").concat(group.sharedCorrection?[correctionAsset(group.sharedCorrection)]:[]);
  const review=data.sharedReview;
  $("#shared-result-state").textContent=sharedReviewLabel(review,data.relabelled);
  $("#shared-result-state").dataset.status=review?.stale?"unchecked":review?.status||"unchecked";
  const author=review?.correctionAuthorName||review?.reviewerName;
  $("#shared-result-description").textContent=`Shared across all accounts${author?` · ${author}`:""}${review?.updatedAt?` · ${new Date(review.updatedAt).toLocaleString("en-US")}`:""}${group.sharedCorrection?` · ${backgroundEvaluationStatus(group.sharedCorrection)}`:""}`;
  $("#shared-result-toggle").checked=state.useSharedResults;
  renderMeshDownloads(group);
}

async function loadSharedResult(){
  const group=state.activeGroup,mode=state.mode,generation=++state.sharedGeneration;
  if(!group||!["inspect","compare"].includes(mode))return;
  state.sharedLoading=true;$("#shared-result-state").textContent="Loading shared results...";
  try{
    const data=await api(`/api/groups/${encodeURIComponent(group.id)}/evaluation`);
    if(generation!==state.sharedGeneration||state.activeGroup?.id!==group.id||state.mode!==mode)return;
    applySharedResult(group,data);
    if(mode==="inspect")configureViewer("b","post","ArchMVS Post-processed Mesh","SAM2 ARTIFACT");
    else configureViewer("a","post","ArchMVS Post-processed Mesh","SAM2 ARTIFACT");
  }catch(error){if(generation===state.sharedGeneration)$("#shared-result-description").textContent=`Failed to load shared results: ${error.message}`;}
  finally{if(generation===state.sharedGeneration)state.sharedLoading=false;}
}

function configureEvaluationViewers() {
  configureViewer("a", "eval_pred", $("#evaluation-overlay").checked ? "Aligned Prediction + GT Overlay" : "Aligned Prediction", "ALIGNED PREDICTION · RED");
  configureViewer("b", "eval_gt", "Aligned Ground Truth", "ALIGNED GT · GREEN");
}

function metricValue(value) {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return String(value);
    if (value !== 0 && (Math.abs(value) < 0.0001 || Math.abs(value) >= 1e7)) return value.toExponential(5);
    return value.toLocaleString("en-US", { maximumSignificantDigits: 8 });
  }
  if (value === null) return "—";
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

function metricRows(record, prefix = "", depth = 0) {
  if (depth > 8) return [];
  return Object.entries(record).flatMap(([key, value]) => {
    const name = prefix ? `${prefix}.${key}` : key;
    return value && typeof value === "object" && !Array.isArray(value)
      ? metricRows(value, name, depth + 1) : [[name, value]];
  });
}

function renderEvaluationMetrics(data) {
  const metrics = data.metrics;
  const status = $("#evaluation-status");
  status.classList.toggle("error", Boolean(data.metricsError));
  const files = data.assets?.length || 0;
  status.textContent = data.displayedCorrection?`${data.displayedCorrection.statistics.automaticAlignment?"Shared Auto-Alignment Result":"Shared Manual Correction"} · ${backgroundEvaluationStatus(data.displayedCorrection)}`:data.previewNote || data.metricsError || (!data.available
    ? "No evaluation directory found for this experiment yet. Click Refresh once evaluation finishes, or wait for auto-update."
    : metrics ? (window.__MESHSCOPE_STATIC__ ? `Loaded metrics.json · ${files}/2 aligned files · Static archive` : `Loaded metrics.json · ${files}/2 aligned files · Auto-checks every 15s`)
    : `Evaluation directory found, metrics.json not generated yet · ${files}/2 aligned files`);
  const download = $("#evaluation-metrics-download");
  download.classList.toggle("hidden", !data.metricsAvailable);
  if (data.metricsAvailable) download.href = data.correctedMetricsUrl||`/api/groups/${encodeURIComponent(data.groupId)}/evaluation/metrics`;
  else download.removeAttribute("href");
  $("#evaluation-raw-details").classList.toggle("hidden", !metrics);
  $("#evaluation-raw-json").textContent = metrics ? JSON.stringify(metrics, null, 2) : "";
  if (!metrics) { $("#evaluation-metrics").innerHTML = ""; return; }
  const labels = { geometric: "Geometric Metrics", texture: "Texture / Image Metrics", alignment: "Alignment Parameters" };
  const titles = { CD_L2: "Chamfer-L2 ↓", "F-Score": "F-score ↑", NC: "Normal consistency ↑", psnr: "PSNR ↑", lpips: "LPIPS ↓", ssim: "SSIM ↑" };
  const sections=Object.entries(metrics).filter(([category])=>!data.displayedCorrection||["geometric","texture"].includes(category));
  $("#evaluation-metrics").innerHTML = sections.map(([category, record]) => {
    const rows = record && typeof record === "object" && !Array.isArray(record) ? metricRows(record) : [[category, record]];
    // Large arrays and full paths remain available in the complete JSON below.
    const scalarRows = rows.filter(([, value]) => !Array.isArray(value) && !(typeof value === "string" && value.startsWith("/")));
    return `<section class="evaluation-metric-group"><h4>${escapeHtml(labels[category] || category)}</h4><dl>${scalarRows.map(([name, value]) => `<div><dt>${escapeHtml(titles[name] || name)}</dt><dd title="${escapeHtml(String(value))}">${escapeHtml(metricValue(value))}</dd></div>`).join("") || '<div><dt>See full JSON below</dt></div>'}</dl></section>`;
  }).join("");
}

async function loadEvaluation() {
  const group = state.activeGroup;
  if (!group || state.mode !== "eval") return;
  const generation = ++state.evaluationGeneration;
  $("#refresh-evaluation").disabled = true;
  try {
    const data = await api(`/api/groups/${encodeURIComponent(group.id)}/evaluation`);
    if (generation !== state.evaluationGeneration || state.activeGroup?.id !== group.id || state.mode !== "eval") return;
    group.assets = group.assets.filter((asset) => !asset.kind.startsWith("eval_")).concat(data.assets || []);
    group.evaluation = data;
    applySharedResult(group,data);
    renderEvaluationMetrics(sharedEvaluation(data,state.useSharedResults));
    renderMeshDownloads(group);
    $("#metric-meshes").textContent = formatNumber(group.assets.length);
    configureEvaluationViewers();
  } catch (error) {
    if (generation !== state.evaluationGeneration || state.mode !== "eval") return;
    $("#evaluation-status").textContent = `Failed to load evaluation: ${error.message}`;
    $("#evaluation-status").classList.add("error");
  } finally {
    if (generation === state.evaluationGeneration) $("#refresh-evaluation").disabled = false;
  }
}

function activateGroup(group) {
  if (!group) return;
  const changed = state.activeGroup?.id !== group.id;
  state.activeGroup = group;
  state.frameCount = group.frameCount;
  $$(".frame-chip").forEach((chip) => chip.classList.toggle("active", Number(chip.dataset.frameCount) === group.frameCount));
  $("#breadcrumb").textContent = `${group.sourceName} / ${group.case} / ${group.poseSource} / ${group.method} / ${group.sourceGroup}`;
  $("#case-title").textContent = `${group.case} · ${group.frameCount} frames`;
  const kinds = new Set(group.assets.map((asset) => asset.kind));
  const statuses = [kinds.has("raw") ? "RECON" : null, kinds.has("post") ? "SAM2" : null, kinds.has("gt") ? "GT" : null, group.cameraAvailable ? "POSES" : null, group.evaluation?.available ? "EVAL" : null].filter(Boolean);
  const statusNode = $("#group-status");
  statusNode.textContent = statuses.join(" · ") || "NO ASSET";
  statusNode.classList.toggle("muted", statuses.length === 0);
  renderDetails(group);
  if(changed){$("#shared-result-state").textContent="Loading shared results...";$("#shared-result-description").textContent="";renderMode();}
}

function renderDetails(group) {
  renderMeshDownloads(group);
  $("#detail-title").textContent = `${group.poseSource} / ${group.method} / ${group.sourceGroup} / ${group.frameLabel}`;
  $("#detail-path").textContent = group.path;
  $("#metric-images").textContent = group.imageCount ? formatNumber(group.imageCount) : "—";
  $("#metric-meshes").textContent = formatNumber(group.assets.length);
  $("#metric-cameras").textContent = group.cameraAvailable ? "..." : "—";
  const readyCaches = group.assets.filter((asset) => asset.cacheStatus === "ready").length;
  $("#metric-cache").textContent = readyCaches === group.assets.length
    ? "READY"
    : `${readyCaches}/${group.assets.length} Auto`;
  const thumb = $("#frame-thumb");
  const empty = $("#thumb-empty");
  const imageId = group.estimageId || group.thumbnailId;
  if (imageId) {
    thumb.src = window.__meshscopeImageUrl ? window.__meshscopeImageUrl(imageId) : `/api/images/${encodeURIComponent(imageId)}`;
    thumb.classList.remove("hidden");
    empty.classList.add("hidden");
  } else {
    thumb.removeAttribute("src");
    thumb.classList.add("hidden");
    empty.classList.remove("hidden");
  }
  if (group.cameraAvailable) getPoses(group.id);
}

function selectCase(caseName, prefer = {}) {
  state.caseName = caseName;
  state.caseKey = `${state.sourceId}::${caseName}`;
  state.poseSource = prefer.poseSource ?? null;
  state.method = prefer.method ?? null;
  state.sourceGroup = prefer.sourceGroup ?? null;
  state.frameCount = prefer.frameCount ?? null;
  state.activeGroup = null;
  $("#empty-state").classList.add("hidden");
  $("#case-workspace").classList.remove("hidden");
  $$(".case-item").forEach((item) => item.classList.toggle("active", item.dataset.caseKey === state.caseKey));
  refreshDimensions(prefer);
  requestAnimationFrame(() => Object.values(viewers).forEach((viewer) => viewer.resize()));
}

function renderCases() {
  const query = $("#case-search").value.trim().toLowerCase();
  const groups = currentSourceGroups();
  const byCase = new Map();
  groups.forEach((group) => {
    if (!byCase.has(group.case)) byCase.set(group.case, []);
    byCase.get(group.case).push(group);
  });
  const cases = [...byCase.entries()]
    .filter(([name]) => !query || name.toLowerCase().includes(query))
    .sort(([a], [b]) => naturalCompare(a, b));
  $("#case-count").textContent = cases.length;
  $("#case-list").innerHTML = cases.length ? cases.map(([name, entries]) => {
    const frameGroups = unique(entries.map((entry) => entry.frameCount));
    const methods = unique(entries.map((entry) => entry.method));
    const initials = name.replace(/[^a-z0-9]/gi, "").slice(0, 2).toUpperCase() || "3D";
    const key = `${state.sourceId}::${name}`;
    const has3d = window.__meshscopeFeaturedSet?.has(name);
    return `
      <button class="case-item ${key === state.caseKey ? "active" : ""}" data-case="${escapeHtml(name)}" data-case-key="${escapeHtml(key)}">
        <span class="case-icon">${escapeHtml(initials)}</span>
        <span><span class="case-name">${escapeHtml(name)}${has3d ? ' <em class="featured-3d-badge">3D</em>' : ""}</span><span class="case-meta">${methods.length} METHODS · ${frameGroups.length} SETS</span></span>
        <span class="case-arrow">›</span>
      </button>`;
  }).join("") : `<div class="no-cases">No matching cases</div>`;
  $$(".case-item").forEach((item) => item.addEventListener("click", () => {
    if (state.mode === "alignment-review") { alignmentReview.setCase(item.dataset.case); return; }
    if (state.mode === "features60") { if (!features60.setCase(item.dataset.case)) toast("This artifact is not in the 60-frame batch list yet", "info"); return; }
    if (state.mode === "eval-dashboard") setViewMode("compare");
    const feat = window.__meshscopeFeaturedMap?.get(item.dataset.case);
    selectCase(item.dataset.case, feat ? { poseSource: feat.poseSource, method: feat.method || feat.methods?.[0], frameCount: feat.frameCount } : {});
  }));
}

function renderSources() {
  const sources = state.index.sources;
  const available = sources.filter((source) => source.available);
  if (!state.sourceId || !available.some((source) => source.id === state.sourceId)) state.sourceId = available[0]?.id || sources[0]?.id || null;
  $("#source-select").innerHTML = sources.map((source) => `
    <option value="${source.id}">${source.available ? "●" : "○"} ${escapeHtml(source.name)} · ${escapeHtml(source.path)}</option>
  `).join("");
  $("#source-select").value = state.sourceId || "";
  renderCases();
}

async function loadIndex(force = false) {
  $("#scan-state").innerHTML = `<span class="pulse"></span> Scanning`;
  $("#refresh-index").disabled = true;
  try {
    state.index = await api(`/api/index${force ? "?refresh=1" : ""}`);
    renderSources();
    if (force) state.evaluationDashboard = null;
    const stats = state.index.stats;
    const cache = state.index.cache;
    const cacheLabel = cache
      ? ` · CACHE ${formatNumber(cache.ready)}/${formatNumber(cache.total)}${cache.queued ? ` · ${formatNumber(cache.queued)} queued` : ""}`
      : "";
    $("#scan-state").innerHTML = `<span class="pulse ready"></span> ${formatNumber(stats.groups)} groups · ${formatNumber(stats.meshes)} meshes${cacheLabel}`;
    if (state.index.errors?.length) state.index.errors.forEach((error) => toast(error, "error"));
    if (force && state.caseName) {
      const exists = currentSourceGroups().some((group) => group.case === state.caseName);
      if (exists) selectCase(state.caseName);
    }
    const params = new URLSearchParams(window.location.search);
    if (!initialLinkHandled && params.has("group")) {
      initialLinkHandled = true;
      const group = state.index.groups.find((candidate) => candidate.id === params.get("group"));
      if (!group) toast("The frame group in the link no longer exists or was moved. Please rescan and select again.", "error", 9000);
      else {
        state.sourceId = group.sourceId;
        renderSources();
        if (params.get("mode") === "alignment-review") {
          alignmentReview.pendingGroupId = group.id;
          if(params.get("openCorrection"))alignmentReview.pendingCorrectionView={correctionId:params.get("openCorrection"),userId:params.get("correctionUser")};
          setViewMode("alignment-review");
        } else {
          setViewMode(["inspect", "eval", "compare", "mesmesh"].includes(params.get("mode")) ? params.get("mode") : "inspect");
          selectCase(group.case, { poseSource: group.poseSource, method: group.method, sourceGroup: group.sourceGroup, frameCount: group.frameCount });
        }
        return;
      }
    }
    if (!initialLinkHandled && params.get("mode") === "admin" && currentUser?.role === "admin") {
      initialLinkHandled = true; setViewMode("admin"); return;
    }
    if (!initialLinkHandled && params.get("mode") === "alignment-review") {
      initialLinkHandled = true;
      setViewMode("alignment-review");
      return;
    }
    if (!state.caseName && params.get("mode") === "mesmesh" && params.get("case")) {
      const group = state.index.groups.find((g) => g.case === params.get("case") && g.poseSource === "colmap" && g.method === "2dgs" && g.frameCount === Number(params.get("frames") || 100));
      if (group) {
        state.sourceId = group.sourceId;
        renderSources();
        setViewMode("mesmesh");
        selectCase(group.case, { poseSource: group.poseSource, method: group.method, sourceGroup: group.sourceGroup, frameCount: group.frameCount });
        return;
      }
    }
    if (!initialLinkHandled && window.__MESHSCOPE_STATIC__ && !params.has("mode") && !params.has("group")) {
      const h149 = state.index.groups.find((g) => g.id === "grp_aa157d12d65ba6997a")
        || state.index.groups.find((g) => g.case === "H149-3" && g.poseSource === "colmap" && g.method === "2dgs" && g.frameCount === 100);
      if (h149) {
        initialLinkHandled = true;
        state.sourceId = h149.sourceId;
        renderSources();
        setViewMode("mesmesh");
        selectCase(h149.case, { poseSource: h149.poseSource, method: h149.method, sourceGroup: h149.sourceGroup, frameCount: h149.frameCount });
        return;
      }
    }
    renderMode();
  } catch (error) {
    $("#scan-state").innerHTML = `<span class="pulse"></span> Scan failed`;
    toast(error.message, "error", 7000);
  } finally {
    $("#refresh-index").disabled = false;
  }
}

function bindEvents() {
  $("#account-password").addEventListener("click", () => location.assign(`/login?password=1&next=${encodeURIComponent(location.pathname + location.search)}`));
  $("#account-logout").addEventListener("click", async () => {
    try { await api("/api/auth/logout", { method: "POST", body: "{}" }); location.assign("/login"); }
    catch (error) { toast(error.message, "error"); }
  });
  $("#source-select").addEventListener("change", (event) => {
    state.sourceId = event.target.value;
    state.caseKey = null;
    state.caseName = null;
    state.activeGroup = null;
    $("#case-workspace").classList.add("hidden");
    $("#empty-state").classList.remove("hidden");
    renderCases();
    if (state.mode === "alignment-review") renderMode();
  });
  $("#case-search").addEventListener("input", renderCases);
  document.addEventListener("keydown", (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
      event.preventDefault();
      $("#case-search").focus();
    }
  });
  $("#pose-filter").addEventListener("change", (event) => { state.poseSource = event.target.value; state.method = null; state.sourceGroup = null; state.frameCount = null; refreshDimensions(); });
  $("#method-filter").addEventListener("change", (event) => { state.method = event.target.value; state.sourceGroup = null; state.frameCount = null; refreshDimensions(); });
  $("#group-filter").addEventListener("change", (event) => { state.sourceGroup = event.target.value; state.frameCount = null; refreshDimensions(); });
  $$(".view-tab").forEach((tab) => tab.addEventListener("click", () => setViewMode(tab.dataset.mode)));
  $("#refresh-evaluation-dashboard").addEventListener("click", () => loadEvaluationDashboard(true));
  $("#refresh-evaluation").addEventListener("click", loadEvaluation);
  $("#evaluation-overlay").addEventListener("change", () => {
    if (state.mode === "eval" && state.activeGroup) configureEvaluationViewers();
  });
  $("#shared-result-toggle").addEventListener("change",event=>{
    state.useSharedResults=event.target.checked;
    if(state.mode==="eval")loadEvaluation();else if(["inspect","compare"].includes(state.mode))loadSharedResult();
  });
  $("#eval-use-shared").addEventListener("change",()=>loadEvaluationDashboard(true));
  ["a", "b"].forEach((id) => {
    $(`#asset-select-${id}`).addEventListener("change", (event) => {
      const asset = state.activeGroup?.assets.find((candidate) => candidate.id === event.target.value) || null;
      if(state.activeGroup?.sharedCorrection&&["manual_pred","post","eval_pred"].includes(asset?.kind)){
        state.useSharedResults=asset.kind==="manual_pred";$("#shared-result-toggle").checked=state.useSharedResults;
        if(state.mode==="eval"){loadEvaluation();return;}
      }
      renderAssetBadges(id, asset);
      viewers[id].load(asset, state.activeGroup);
    });
  });
  $$(".tool-button").forEach((button) => button.addEventListener("click", async () => {
    const viewer = viewers[button.dataset.viewer];
    const action = button.dataset.action;
    if (action === "reset") viewer.reset();
    if (action === "wireframe") {
      button.classList.toggle("active");
      viewer.setWireframe(button.classList.contains("active"));
    }
    if (action === "poses") {
      button.classList.toggle("active");
      await viewer.setPoses(button.classList.contains("active"));
    }
  }));
  $("#sync-cameras").addEventListener("click", (event) => {
    state.syncCameras = !state.syncCameras;
    event.currentTarget.classList.toggle("active", state.syncCameras);
    if (state.syncCameras && viewers.a.model && viewers.b.model) viewers.b.copyCameraFrom(viewers.a);
  });
  $("#refresh-index").addEventListener("click", () => loadIndex(true));
  $("#toggle-source-form").addEventListener("click", () => $("#source-form").classList.toggle("hidden"));
  $("#cancel-source").addEventListener("click", () => $("#source-form").classList.add("hidden"));
  $("#source-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const submit = event.currentTarget.querySelector("button[type=submit]");
    submit.disabled = true;
    try {
      state.index = await api("/api/sources", {
        method: "POST",
        body: JSON.stringify({ name: $("#source-name").value.trim(), path: $("#source-path").value.trim() }),
      });
      const newSource = state.index.sources.find((source) => source.path === $("#source-path").value.trim());
      state.sourceId = newSource?.id || state.sourceId;
      event.currentTarget.reset();
      event.currentTarget.classList.add("hidden");
      renderSources();
      toast("Data source added and scanned");
    } catch (error) {
      toast(error.message, "error");
    } finally {
      submit.disabled = false;
    }
  });
}

bindEvents();
// Use the server-side index cache on initial page load. A full source scan is
// only triggered explicitly via the refresh button.
async function startAccount() {
  try {
    const data = await api("/api/auth/me");
    if (!data.user || data.user.mustChangePassword) { location.replace(`/login?next=${encodeURIComponent(location.pathname + location.search)}`); return; }
    currentUser = data.user; csrfToken = data.csrfToken;
    $("#account-name").textContent = `${currentUser.displayName} · ${currentUser.role === "admin" ? "Admin" : currentUser.username}`;
    $("#admin-mode-tab").classList.toggle("hidden", currentUser.role !== "admin");
    alignmentReview.setUser(currentUser.id);
    if (new URLSearchParams(window.location.search).get("mode") === "features60") { initialLinkHandled = true; setViewMode("features60"); }
    await loadIndex(false);
  } catch (error) { toast(error.message, "error", 9000); }
}
startAccount();
if (!window.__MESHSCOPE_STATIC__) {
  window.setInterval(() => {
    if (state.mode === "eval" && state.activeGroup && !document.hidden && !$("#refresh-evaluation").disabled) loadEvaluation();
    if(["inspect","compare"].includes(state.mode)&&state.activeGroup&&!document.hidden&&!state.sharedLoading)loadSharedResult();
    if(state.mode==="eval-dashboard"&&!document.hidden&&!$("#refresh-evaluation-dashboard").disabled)loadEvaluationDashboard(false);
  }, 15_000);
}
window.__meshscopeSelectShowcase = (caseName, prefer = {}, mode = "compare") => {
  const match = state.index?.groups?.find((g) => g.case === caseName);
  if (!match) return;
  state.sourceId = match.sourceId;
  renderSources();
  setViewMode(mode);
  selectCase(caseName, prefer);
};
