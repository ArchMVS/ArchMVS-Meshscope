import * as THREE from "three";

const $ = (selector) => document.querySelector(selector);
const esc = (text) => String(text ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const names = { distance: "Point-to-Point Distance", polyline: "Polyline Length", angle: "3-Point Angle", bounds: "World-Axis Bounding Box" };
const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (x) => x.toString(16).padStart(2, "0")).join("");

export class MesmeshTools {
  constructor({ viewers, api, toast, getGroup, isActive }) {
    Object.assign(this, { viewers, api, toast, getGroup, isActive });
    this.group = null;
    this.result = null;
    this.records = [];
    this.points = [];
    this.tool = "orbit";
    this.generation = 0;
    this.pickToken = 0;
    this.overlays = new Map();
    this.raycaster = new THREE.Raycaster();
    this.working = false;
    this.pendingPick = false;
    $("#mm-calibrate").addEventListener("click", () => this.calibrate());
    $("#mm-raw").addEventListener("change", () => this.refreshScale());
    $("#mm-square").addEventListener("change", () => this.refreshScale());
    $("#mm-grid-cols").addEventListener("change", () => this.refreshScale());
    $("#mm-grid-rows").addEventListener("change", () => this.refreshScale());
    $("#mm-unit").addEventListener("change", () => this.render());
    document.querySelectorAll("[data-mm-tool]").forEach((b) => b.addEventListener("click", () => {
      this.setTool(b.dataset.mmTool);
      if (b.dataset.mmTool !== "orbit") $("#mm-livebar").scrollIntoView({ block: "start", behavior: "auto" });
    }));
    $("#mm-live-tool").addEventListener("change", () => this.setTool($("#mm-live-tool").value));
    $("#mm-live-finish").addEventListener("click", () => this.finish());
    $("#mm-live-cancel").addEventListener("click", () => this.setTool(this.tool));
    $("#mm-camera-view").addEventListener("click", () => this.frameFromCapture(true));
    document.addEventListener("keydown", (event) => {
      if (!this.isActive() || ["INPUT", "SELECT", "TEXTAREA"].includes(event.target.tagName)) return;
      if (event.key === "Escape") this.setTool(this.tool);
      if (event.key === "Enter" && this.tool === "polyline" && !this.pendingPick) this.finish();
    });
    $("#mm-finish").addEventListener("click", () => this.finish());
    $("#mm-cancel").addEventListener("click", () => this.setTool(this.tool));
    $("#mm-undo").addEventListener("click", () => {
      if (this.points.length) { this.points.pop(); this.render(); }
      else if (this.records.length) { this.records.pop(); this.save(); this.render(); }
    });
    $("#mm-bounds").addEventListener("click", () => this.dimensions());
    $("#mm-json").addEventListener("click", () => this.exportRecords("json"));
    $("#mm-csv").addEventListener("click", () => this.exportRecords("csv"));
    $("#mm-export-mesh").addEventListener("click", () => this.exportMesh());
    $("#mm-records").addEventListener("click", (event) => {
      const button = event.target.closest("[data-remove-measurement]");
      if (!button) return;
      this.records = this.records.filter((r) => r.id !== button.dataset.removeMeasurement);
      this.save(); this.render();
    });
    Object.values(viewers).forEach((viewer) => {
      const canvas = viewer.renderer.domElement;
      let down = null;
      canvas.addEventListener("pointerdown", (event) => { down = { x: event.clientX, y: event.clientY, button: event.button }; });
      canvas.addEventListener("pointerup", (event) => {
        if (!down || down.button !== 0 || Math.hypot(event.clientX - down.x, event.clientY - down.y) > 5) return;
        down = null;
        if (this.isActive() && this.tool !== "orbit") this.pick(viewer, event);
      });
    });
  }

  setActive(active) {
    $("#mesmesh-panel").classList.toggle("hidden", !active);
    $("#mm-livebar").classList.toggle("hidden", !active);
    for (const overlay of this.overlays.values()) overlay.visible = active;
    if (!active) { this.pickToken++; this.pendingPick = false; this.points = []; }
    Object.values(this.viewers).forEach((v) => v.renderer.domElement.classList.toggle("mm-crosshair", active && this.tool !== "orbit"));
  }

  async open(group) {
    const changed = this.group?.id !== group.id;
    this.group = group;
    this.framedAssets = null;
    if (changed) {
      this.records = []; this.points = []; this.result = null; this.referenceBox = null;
      this.pickToken++; this.pendingPick = false;
      $("#mm-raw").innerHTML = group.assets.filter((a) => a.kind === "raw").map((a) => `<option value="${esc(a.id)}" ${a.isDefault ? "selected" : ""}>${esc(a.label)}</option>`).join("");
      const generation = ++this.generation;
      this.render();
      try {
        const data = await this.api(`/api/groups/${group.id}/mesmesh/measurements`);
        if (generation === this.generation) { this.records = data.measurements || []; this.render(); }
      } catch (error) { this.toast(`Failed to load measurements: ${error.message}`, "error"); }
    }
    await this.refreshScale();
  }

  modelLoaded(viewer) {
    this.draw(viewer);
    if (this.isActive()) {
      viewer.showPoses = false;
      if (viewer.poseGroup) viewer.poseGroup.visible = false;
      document.querySelector(`.tool-button[data-viewer="${viewer.id}"][data-action="poses"]`)?.classList.remove("active");
      this.frameFromCapture();
    }
  }

  async frameFromCapture(force = false) {
    const groupId = this.group?.id;
    const pair = Object.values(this.viewers).filter((v) => v.model && v.group?.id === groupId);
    if (!this.isActive() || !pair.length) return;
    const key = groupId + pair.map((v) => v.asset?.id).join(":");
    if (!force && this.framedAssets === key) return;
    this.framedAssets = key;
    try {
      const data = await this.api(`/api/groups/${groupId}/poses`);
      if (!this.isActive() || this.group?.id !== groupId || this.framedAssets !== key || !data.poses?.length) return;
      const pose = data.poses.find((p) => p.name.replace(/\.[^.]+$/, "") === "0") || data.poses[0];
      const segmented = pair.find((v) => v.asset?.kind === "post");
      if (segmented) this.referenceBox = new THREE.Box3().setFromObject(segmented.model);
      const box = this.referenceBox || new THREE.Box3().setFromObject(pair[0].model);
      const sphere = box.getBoundingSphere(new THREE.Sphere());
      const target = sphere.center, radius = Math.max(sphere.radius, .001);
      const direction = new THREE.Vector3(...pose.position).sub(target).normalize();
      for (const viewer of pair) {
        const halfFov = THREE.MathUtils.degToRad(viewer.camera.fov / 2);
        const limitingFov = Math.min(halfFov, Math.atan(Math.tan(halfFov) * viewer.camera.aspect));
        viewer.radius = radius;
        viewer.center.copy(target);
        viewer.scene.fog.density = .05 / radius;
        viewer.camera.up.set(-pose.matrix[1], -pose.matrix[5], -pose.matrix[9]).normalize();
        viewer.camera.position.copy(target).addScaledVector(direction, radius / Math.sin(limitingFov) * 1.15);
        viewer.camera.near = Math.max(radius / 3000, .00001);
        viewer.camera.updateProjectionMatrix();
        viewer.controls.target.copy(target);
        viewer.controls.minDistance = radius * .015;
        viewer.controls.update();
        if (viewer.axes) viewer.axes.visible = false;
        viewer.home = { position: viewer.camera.position.clone(), quaternion: viewer.camera.quaternion.clone(), target: target.clone(), up: viewer.camera.up.clone() };
        this.draw(viewer);
      }
    } catch (error) { this.toast(`Failed to load capture pose: ${error.message}`, "error"); }
  }

  payload(extra = {}) {
    const cols = Number($("#mm-grid-cols").value), rows = Number($("#mm-grid-rows").value);
    if ((cols && !rows) || (rows && !cols)) throw new Error("Enter both inner-corner rows and columns for a standard checkerboard, or leave both blank for auto-detection");
    return { rawAssetId: $("#mm-raw").value, squareSizeCm: Number($("#mm-square").value),
      options: { maxViews: Number($("#mm-views").value), maxWidth: Number($("#mm-width").value), pattern: cols && rows ? [cols, rows] : null }, ...extra };
  }

  async post(action, extra = {}, groupId = this.group?.id) {
    return this.api(`/api/groups/${groupId}/mesmesh/${action}`, { method: "POST", body: JSON.stringify(this.payload(extra)) });
  }

  status(message, error = false) {
    $("#mm-status").textContent = message;
    $("#mm-status").classList.toggle("error", error);
  }

  async refreshScale() {
    if (!this.group) return;
    const generation = ++this.generation;
    this.result = null; this.working = false;
    this.status("Checking existing calibration..."); this.render();
    try {
      const response = await this.post("state");
      if (generation !== this.generation) return;
      this.result = response.result;
      if (response.job) return this.poll(response.job, generation);
      this.status(this.result ? "Calibration loaded; shared scale applied to both meshes" : 'Not calibrated; click "Restore True Scale" to measure in real-world units');
      this.render();
    } catch (error) {
      if (generation !== this.generation) return;
      this.status(error.message, true); this.render();
    }
  }

  async calibrate() {
    if (this.working) return;
    const generation = ++this.generation;
    this.working = true; this.render();
    try {
      const job = await this.post("calibrate", { force: !!this.result });
      await this.poll(job, generation);
    } catch (error) {
      if (generation === this.generation) { this.working = false; this.status(error.message, true); this.render(); }
    }
  }

  async poll(initial, generation) {
    let job = initial;
    this.working = true;
    try {
      while (generation === this.generation) {
        this.status(job.message || "Calibrating...");
        $("#mm-progress").value = job.progress || 0;
        this.render();
        if (job.status === "ready") {
          this.result = job.result;
          this.status(`Calibration complete: ${this.result.viewsAccepted} views / ${this.result.edgesAccepted} grid edges verified`);
          this.toast("True scale applied to all measurements on both raw and segmented meshes");
          break;
        }
        if (job.status === "error") throw new Error(job.message);
        await pause(1500);
        if (generation !== this.generation) return;
        job = await this.api(`/api/mesmesh/jobs/${job.id}`);
      }
    } catch (error) {
      if (generation === this.generation) this.status(error.message, true);
    } finally {
      if (generation === this.generation) { this.working = false; this.render(); }
    }
  }

  setTool(tool) {
    this.tool = tool;
    this.points = []; this.pickToken++; this.pendingPick = false;
    this.pendingAsset = null;
    this.setActive(this.isActive());
    this.render();
  }

  async pick(viewer, event) {
    if (this.pendingPick || !viewer.model || !["raw", "post"].includes(viewer.asset?.kind)) return;
    if (this.pendingAsset && this.pendingAsset !== viewer.asset.id) {
      this.toast('Complete each measurement on a single mesh; click "Cancel Pick" to switch'); return;
    }
    const rect = viewer.renderer.domElement.getBoundingClientRect();
    const mouse = new THREE.Vector2((event.clientX - rect.left) / rect.width * 2 - 1, -(event.clientY - rect.top) / rect.height * 2 + 1);
    this.raycaster.setFromCamera(mouse, viewer.camera);
    const hits = this.raycaster.intersectObject(viewer.model, true);
    if (!hits.length) return;
    const token = ++this.pickToken, groupId = this.group.id, asset = viewer.asset;
    if (window.__MESHSCOPE_STATIC__) {
      $("#mm-target").value = viewer.id;
      this.pendingAsset = asset.id;
      this.pendingAssetName = `${asset.kind === "post" ? "Segmented" : "Raw"} · ${asset.name}`;
      this.points.push(hits[0].point.toArray());
      if ((this.tool === "distance" && this.points.length === 2) || (this.tool === "angle" && this.points.length === 3)) this.finish();
      else this.render();
      return;
    }
    const origin = this.raycaster.ray.origin.toArray(), direction = this.raycaster.ray.direction.toArray();
    this.pendingPick = true;
    $("#mm-target").value = viewer.id;
    this.render();
    try {
      const hit = await this.post("pick", { assetId: asset.id, origin, direction }, groupId);
      if (token !== this.pickToken || this.group.id !== groupId || !this.isActive()) return;
      this.pendingAsset = asset.id;
      this.pendingAssetName = `${asset.kind === "post" ? "Segmented" : "Raw"} · ${asset.name}`;
      this.points.push(hit.point);
      if ((this.tool === "distance" && this.points.length === 2) || (this.tool === "angle" && this.points.length === 3)) this.finish();
    } catch (error) { if (token === this.pickToken) this.toast(error.message, "error"); }
    finally { if (token === this.pickToken) { this.pendingPick = false; this.render(); } }
  }

  finish() {
    if (this.points.length < 2 || (this.tool === "angle" && this.points.length !== 3)) return;
    const record = { id: newId(), type: this.tool, points: this.points.map((p) => [...p]),
      assetId: this.pendingAsset, assetName: this.pendingAssetName, createdAt: new Date().toISOString(), precision: "source-triangles" };
    this.records.push(record);
    this.points = []; this.pendingAsset = null;
    this.save(); this.render();
  }

  async dimensions() {
    const viewer = this.viewers[$("#mm-target").value];
    if (!viewer?.asset) return this.toast("Please load a mesh for measurement first");
    const groupId = this.group.id, generation = this.generation, asset = viewer.asset;
    $("#mm-bounds").disabled = true;
    try {
      let result;
      try {
        result = await this.post("dimensions", { assetId: asset.id });
      } catch (err) {
        if (window.__MESHSCOPE_STATIC__ && viewer.model) {
          const box = new THREE.Box3().setFromObject(viewer.model);
          result = { bounds: [box.min.toArray(), box.max.toArray()] };
        } else {
          throw err;
        }
      }
      if (groupId !== this.group?.id || generation !== this.generation) return;
      this.records.push({ id: newId(), type: "bounds", bounds: result.bounds, assetId: asset.id,
        assetName: `${asset.kind === "post" ? "Segmented" : "Raw"} · ${asset.name}`, createdAt: new Date().toISOString(), precision: "source-vertices" });
      this.save(); this.render();
    } catch (error) { this.toast(error.message, "error"); }
    finally { $("#mm-bounds").disabled = false; }
  }

  factor() { return this.result ? this.result.cmPerUnit * ({ mm: 10, cm: 1, m: .01 }[$("#mm-unit").value] || 1) : 1; }
  unit() { return this.result ? $("#mm-unit").value : "model units"; }

  value(record) {
    if (record.type === "bounds") return record.bounds[0].map((x, i) => Math.abs(record.bounds[1][i] - x));
    const points = record.points.map((p) => new THREE.Vector3(...p));
    if (record.type === "angle") {
      const a = points[0].clone().sub(points[1]), b = points[2].clone().sub(points[1]);
      return a.length() * b.length() > 1e-12 ? THREE.MathUtils.radToDeg(a.angleTo(b)) : NaN;
    }
    return points.slice(1).reduce((sum, point, i) => sum + point.distanceTo(points[i]), 0);
  }

  text(record) {
    const value = this.value(record), factor = this.factor();
    if (record.type === "angle") return Number.isFinite(value) ? `${value.toFixed(2)}°` : "Invalid angle (coincident points)";
    if (record.type === "bounds") return value.map((v, i) => `${"XYZ"[i]} ${(v * factor).toFixed(3)}`).join(" · ") + ` ${this.unit()}`;
    return `${(value * factor).toFixed(3)} ${this.unit()}`;
  }

  async save() {
    if (window.__MESHSCOPE_STATIC__) return;
    const groupId = this.group.id;
    const payload = { version: 1, coordinateSystem: "original-mesh", groupId, measurements: this.records,
      calibration: this.result ? { id: this.result.id, cmPerUnit: this.result.cmPerUnit, signature: this.result.signature } : null };
    try { await this.api(`/api/groups/${groupId}/mesmesh/measurements`, { method: "PUT", body: JSON.stringify(payload) }); }
    catch (error) { this.toast(`Measurements not saved: ${error.message}. Export JSON as a backup.`, "error"); }
  }

  render() {
    $("#mm-calibrate").disabled = this.working || !$("#mm-raw").value;
    $("#mm-calibrate").textContent = this.working ? "Restoring scale..." : this.result ? "Recalibrate Scale" : "Restore True Scale";
    $("#mm-progress").classList.toggle("hidden", !this.working);
    $("#mm-scale-value").textContent = this.result ? this.result.cmPerUnit.toFixed(5) : "-";
    $("#mm-scale-state").textContent = this.result ? "cm / model unit" : "Uncalibrated · Using model units";
    $("#mm-quality").textContent = this.result ? `${this.result.viewsAccepted}/${this.result.viewsChecked} views · ${(this.result.relativeViewStd * 100).toFixed(2)}% view dispersion` : "Default square: 1 × 1 cm";
    $("#mm-export-mesh").disabled = !this.result || this.working;
    $("#mm-finish").disabled = this.tool !== "polyline" || this.points.length < 2 || this.pendingPick;
    $("#mm-cancel").disabled = !this.points.length && !this.pendingPick;
    $("#mm-undo").disabled = !this.records.length && !this.points.length;
    document.querySelectorAll("[data-mm-tool]").forEach((b) => {
      b.classList.toggle("active", b.dataset.mmTool === this.tool);
      b.setAttribute("aria-pressed", String(b.dataset.mmTool === this.tool));
    });
    const instructions = { orbit: "Select a measurement tool, then click a mesh surface to pick points. Drag to orbit.", distance: "Click two endpoints to measure 3D straight-line distance.", polyline: 'Click points along a path, then click "Finish Polyline". Result is the sum of straight segments.', angle: "Click three points; the second point is the angle vertex." };
    $("#mm-pick-help").textContent = this.pendingPick ? "Picking precise point on full source mesh (first index build may take a few seconds)..." : `${instructions[this.tool]}${this.points.length ? ` ${this.points.length} point(s) picked.` : ""}`;
    $("#mm-record-count").textContent = this.records.length;
    $("#mm-live-tool").value = this.tool;
    $("#mm-live-finish").disabled = $("#mm-finish").disabled;
    $("#mm-live-cancel").disabled = $("#mm-cancel").disabled;
    $("#mm-live-value").textContent = this.pendingPick ? "Picking point on full mesh..." : this.points.length ? `${this.points.length} point(s) picked${this.points.length > 1 && this.tool === "polyline" ? ` · ${this.text({ type: "polyline", points: this.points })}` : ""}` : this.records.length ? `Latest · ${this.text(this.records[this.records.length - 1])}` : this.result ? `Calibrated · ${this.unit()}` : "Uncalibrated · Model units";
    $("#mm-records").innerHTML = this.records.length ? this.records.map((r, i) => `<div class="mm-record"><span class="mm-record-number">${String(i + 1).padStart(2, "0")}</span><div><strong>${esc(names[r.type])}</strong><small>${esc(r.assetName)}</small></div><b>${esc(this.text(r))}</b><button type="button" class="icon-button" data-remove-measurement="${esc(r.id)}" title="Delete measurement" aria-label="Delete measurement ${i + 1}">×</button></div>`).join("") : '<p class="mm-empty">No measurements yet. Pick points on either the raw or segmented mesh; measurements are saved automatically.</p>';
    const evidence = $("#mm-evidence");
    if (this.result && evidence.dataset.resultId !== this.result.id) {
      const base = window.__MESHSCOPE_STATIC__
        ? `./data/mesmesh/evidence/${this.result.id}_`
        : `/api/mesmesh/evidence/${this.result.signature}/${this.result.id}/`;
      const accepted = this.result.views.filter((v) => v.boards.length);
      evidence.innerHTML = `<div class="mm-evidence-top"><p>${esc(this.result.uncertaintyNote)}</p><a class="button ghost compact" href="${base}calibration.json" download="calibration.json">Download Calibration Report</a></div><div class="mm-evidence-grid">${accepted.map((view) => `<a href="${base}${view.image}" target="_blank" rel="noopener"><img loading="lazy" src="${base}${view.image}" alt="Checkerboard corner detection for view ${esc(view.name)}" /><span>${esc(view.name)} · ${view.boards.reduce((n, b) => n + b.validCorners, 0)} corners</span></a>`).join("")}</div>`;
      evidence.dataset.resultId = this.result.id;
    } else if (!this.result) { evidence.innerHTML = "Camera renders, detected corners, and quality report will appear after calibration."; delete evidence.dataset.resultId; }
    Object.values(this.viewers).forEach((viewer) => this.draw(viewer));
  }

  label(text, radius) {
    const canvas = document.createElement("canvas"); canvas.width = 512; canvas.height = 96;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "rgba(5,16,24,.92)"; ctx.fillRect(0, 0, 512, 96);
    ctx.fillStyle = "#dcfff2"; ctx.font = "44px system-ui"; ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.fillText(text, 256, 48, 492);
    const map = new THREE.CanvasTexture(canvas);
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map, depthTest: false, transparent: true }));
    sprite.scale.set(radius * .95, radius * .178125, 1); sprite.renderOrder = 1001;
    return sprite;
  }

  draw(viewer) {
    const previous = this.overlays.get(viewer.id);
    if (previous) { previous.traverse((child) => child.material?.map?.dispose()); viewer.clearObject(previous); this.overlays.delete(viewer.id); }
    if (!this.isActive() || !viewer.model || viewer.group?.id !== this.group?.id) return;
    const group = new THREE.Group();
    const all = this.records.concat(this.points.length ? [{ type: this.tool, points: this.points, pending: true }] : []);
    for (const [index, record] of all.entries()) {
      const color = record.pending ? 0xffad6b : record.assetName?.startsWith("Raw") ? 0x76dcd8 : 0xc9f46b;
      let points;
      if (record.type === "bounds") {
        const box = new THREE.Box3(new THREE.Vector3(...record.bounds[0]), new THREE.Vector3(...record.bounds[1]));
        const helper = new THREE.Box3Helper(box, color); helper.material.depthTest = false; group.add(helper);
        points = [box.max.clone()];
      } else {
        points = record.points.map((p) => new THREE.Vector3(...p));
        if (points.length > 1) {
          const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints(points), new THREE.LineBasicMaterial({ color, depthTest: false }));
          line.renderOrder = 1000; group.add(line);
        }
        points.forEach((point) => {
          const marker = new THREE.Mesh(new THREE.SphereGeometry(viewer.radius * .0045, 10, 8), new THREE.MeshBasicMaterial({ color, depthTest: false }));
          marker.position.copy(point); marker.renderOrder = 1000; group.add(marker);
        });
      }
      if (!record.pending && points.length) {
        const label = this.label(`${index + 1} · ${record.type === "bounds" ? "XYZ Bounds" : this.text(record)}`, viewer.radius);
        label.position.copy(points.reduce((sum, p) => sum.add(p), new THREE.Vector3()).divideScalar(points.length));
        label.position.addScaledVector(viewer.camera.up, viewer.radius * .22); group.add(label);
      }
    }
    viewer.scene.add(group); this.overlays.set(viewer.id, group);
  }

  exportRecords(format) {
    const data = { version: 1, group: this.group, coordinateSystem: "original-mesh", calibration: this.result, unit: this.unit(), measurements: this.records.map((r) => ({ ...r, value: r.type === "angle" ? this.value(r) : r.type === "bounds" ? this.value(r).map((v) => v * this.factor()) : this.value(r) * this.factor(), unit: r.type === "angle" ? "deg" : this.unit() })) };
    const csv = (value) => `"${String(value ?? "").replaceAll('"', '""')}"`;
    const content = format === "json" ? JSON.stringify(data, null, 2) : "\ufeff" + ["id,type,mesh,value,unit,points_original,created_at", ...data.measurements.map((r) => [r.id, r.type, r.assetName, Array.isArray(r.value) ? r.value.join(" / ") : r.value, r.unit, JSON.stringify(r.points || r.bounds), r.createdAt].map(csv).join(","))].join("\r\n");
    const link = document.createElement("a");
    const url = URL.createObjectURL(new Blob([content], { type: format === "json" ? "application/json" : "text/csv;charset=utf-8" }));
    link.href = url; link.download = `${this.group.case}_${this.group.frameLabel}_measurements.${format}`; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  exportMesh() {
    const viewer = this.viewers[$("#mm-target").value];
    if (!this.result || !viewer?.asset) return;
    const data = this.payload({ assetId: viewer.asset.id });
    const params = new URLSearchParams({ rawAssetId: data.rawAssetId, squareSizeCm: data.squareSizeCm, assetId: data.assetId, options: JSON.stringify(data.options) });
    const link = document.createElement("a");
    link.href = `/api/groups/${this.group.id}/mesmesh/export?${params}`;
    link.download = `${viewer.asset.name.replace(/\.[^.]+$/, "")}_scaled_cm.ply`;
    link.click();
    this.toast("Generating full PLY in centimeters; browser download will start when ready (large models may take a moment).", "info", 8000);
  }
}
