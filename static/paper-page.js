import * as THREE from "three";
import { OrbitControls } from "./vendor/OrbitControls.js";
import { GLTFLoader } from "./vendor/GLTFLoader.js";

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const esc = (v) => String(v ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const fmtNum = (v, digits = 4) => {
  if (v == null || !Number.isFinite(Number(v))) return "—";
  const n = Number(v);
  const a = Math.abs(n);
  if (a !== 0 && (a < 0.001 || a >= 1e6)) return n.toExponential(2);
  return n.toLocaleString("en-US", { maximumSignificantDigits: digits });
};

const PALETTE = ["#5ee5dc", "#ffad6b", "#c9f46b", "#a78bfa", "#ff7185", "#6ba8ff"];

/* ---------- Reusable Lightweight Three.js Mesh Viewer ---------- */
class SimpleMeshViewer {
  constructor(hostId, accentHex = 0x5ee5dc) {
    this.host = document.getElementById(hostId);
    this.overlay = this.host.querySelector(".vp-overlay");
    this.overlayText = this.host.querySelector(".vp-overlay span");
    this.accent = accentHex;
    this.model = null;
    this.extraGroup = null;
    this.wireframe = false;
    this.loadToken = 0;
    this.radius = 1;
    this.center = new THREE.Vector3();
    this.home = null;
    this.onCameraChange = null;
    this.onPointerPick = null;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x050c12);
    this.camera = new THREE.PerspectiveCamera(42, 1, 0.001, 10000);
    this.camera.position.set(2.4, 1.6, 2.6);

    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.08;
    this.host.prepend(this.renderer.domElement);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.screenSpacePanning = true;
    this.controls.addEventListener("change", () => this.onCameraChange?.(this));

    this.scene.add(new THREE.HemisphereLight(0xd9f7ff, 0x162430, 2.2));
    const key = new THREE.DirectionalLight(0xffffff, 2.6);
    key.position.set(4, 8, 6);
    this.scene.add(key);
    const rim = new THREE.DirectionalLight(this.accent, 1.4);
    rim.position.set(-6, 2, -5);
    this.scene.add(rim);

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.host);
    this.resize();

    let down = null;
    this.renderer.domElement.addEventListener("pointerdown", (e) => { down = { x: e.clientX, y: e.clientY, b: e.button }; });
    this.renderer.domElement.addEventListener("pointerup", (e) => {
      if (!down || down.b !== 0 || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 5) return;
      down = null;
      this.onPointerPick?.(this, e);
    });

    this.renderer.setAnimationLoop(() => {
      this.controls.update();
      this.renderer.render(this.scene, this.camera);
    });
  }

  resize() {
    const w = Math.max(1, this.host.clientWidth);
    const h = Math.max(1, this.host.clientHeight);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h, false);
  }

  disposeObject(obj) {
    if (!obj) return;
    this.scene.remove(obj);
    obj.traverse((c) => {
      c.geometry?.dispose?.();
      if (Array.isArray(c.material)) c.material.forEach((m) => { m.map?.dispose?.(); m.dispose?.(); });
      else if (c.material) { c.material.map?.dispose?.(); c.material.dispose?.(); }
    });
  }

  setLoading(show, text = "Loading 3D model...") {
    this.overlay.classList.toggle("hidden", !show);
    if (this.overlayText) this.overlayText.textContent = text;
  }

  async load(urls, options = {}) {
    const list = Array.isArray(urls) ? urls : [urls];
    const token = ++this.loadToken;
    this.disposeObject(this.model);
    this.model = null;
    this.setLoading(true, options.message || "Loading 3D model...");
    const loader = new GLTFLoader();
    try {
      const root = new THREE.Group();
      for (let i = 0; i < list.length; i++) {
        const gltf = await loader.loadAsync(list[i]);
        if (token !== this.loadToken) return false;
        if (options.alignMatrix && i === 0) {
          const mat = new THREE.Matrix4().set(...options.alignMatrix.flat());
          gltf.scene.applyMatrix4(mat);
          gltf.scene.updateMatrixWorld(true);
        }
        const tint = options.tintColors?.[i];
        gltf.scene.traverse((child) => {
          if (child.isMesh || child.isPoints) {
            if (child.isMesh && !child.geometry.attributes.normal) child.geometry.computeVertexNormals();
            if (tint != null) {
              child.material = child.isPoints
                ? new THREE.PointsMaterial({ color: tint, size: 0.015 })
                : new THREE.MeshStandardMaterial({ color: tint, roughness: 0.55, metalness: 0.05, side: THREE.DoubleSide, wireframe: this.wireframe });
            } else if (child.isMesh && child.material) {
              const mats = Array.isArray(child.material) ? child.material : [child.material];
              mats.forEach((m) => {
                m.side = THREE.DoubleSide;
                m.wireframe = this.wireframe;
                if (child.geometry.attributes.color) m.vertexColors = true;
              });
            }
          }
        });
        root.add(gltf.scene);
      }
      if (token !== this.loadToken) return false;
      this.model = root;
      this.scene.add(root);
      this.fitObject(options.fitBox || new THREE.Box3().setFromObject(root), options.pose);
      this.setLoading(false);
      return true;
    } catch (err) {
      if (token === this.loadToken) this.setLoading(true, `Failed to load 3D mesh: ${err.message}`);
      return false;
    }
  }

  fitObject(box, pose = null) {
    if (!box || box.isEmpty()) return;
    const sphere = box.getBoundingSphere(new THREE.Sphere());
    this.center.copy(sphere.center);
    this.radius = Math.max(sphere.radius, 0.001);
    const halfFov = THREE.MathUtils.degToRad(this.camera.fov / 2);
    const limitFov = Math.min(halfFov, Math.atan(Math.tan(halfFov) * this.camera.aspect));
    const dist = (this.radius / Math.sin(limitFov)) * 1.18;
    if (pose) {
      const dir = new THREE.Vector3(...pose.position).sub(this.center).normalize();
      this.camera.up.set(-pose.matrix[1], -pose.matrix[5], -pose.matrix[9]).normalize();
      this.camera.position.copy(this.center).addScaledVector(dir, dist);
    } else {
      this.camera.up.set(0, 1, 0);
      this.camera.position.copy(this.center).add(new THREE.Vector3(dist * 0.65, dist * 0.42, dist * 0.78));
    }
    this.camera.near = Math.max(this.radius / 2500, 0.0001);
    this.camera.far = Math.max(this.radius * 200, 1000);
    this.camera.updateProjectionMatrix();
    this.controls.target.copy(this.center);
    this.controls.minDistance = this.radius * 0.05;
    this.controls.update();
    this.home = {
      pos: this.camera.position.clone(),
      up: this.camera.up.clone(),
      target: this.center.clone(),
    };
  }

  reset() {
    if (!this.home) return;
    this.camera.position.copy(this.home.pos);
    this.camera.up.copy(this.home.up);
    this.controls.target.copy(this.home.target);
    this.controls.update();
  }

  copyCameraFrom(other) {
    this.camera.position.copy(other.camera.position);
    this.camera.up.copy(other.camera.up);
    this.controls.target.copy(other.controls.target);
    this.controls.update();
  }

  setWireframe(on) {
    this.wireframe = on;
    this.model?.traverse((c) => {
      if (c.isMesh && c.material) {
        const mats = Array.isArray(c.material) ? c.material : [c.material];
        mats.forEach((m) => { m.wireframe = on; });
      }
    });
  }
}

/* ---------- Helper: Render Metrics Strip ---------- */
function renderMetricsStrip(container, metrics, sourceLabel, downloadName) {
  if (!metrics) {
    container.innerHTML = `<span class="badge-dim">Evaluation metrics unavailable for this selection.</span>`;
    return;
  }
  const g = metrics.geometric || {};
  const t = metrics.texture || {};
  const items = [
    ["Chamfer-L2 ↓", g.CD_L2],
    ["F-score ↑", g["F-Score"]],
    ["Normal Cons. ↑", g.NC],
    ["PSNR ↑", t.psnr],
    ["SSIM ↑", t.ssim],
    ["LPIPS ↓", t.lpips],
    ["Mask IoU ↑", t.mask_overlap_iou],
  ].filter(([, v]) => v != null);

  container.innerHTML = `
    <div class="metrics-cells">
      ${items.map(([k, v]) => `<div class="metric-chip"><span>${esc(k)}</span><strong>${esc(fmtNum(v, 5))}</strong></div>`).join("")}
    </div>
    <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
      ${sourceLabel ? `<span style="font-size:0.78rem;color:var(--muted)">${esc(sourceLabel)}</span>` : ""}
      <button type="button" class="btn compact" data-dl-metrics>Download metrics.json</button>
    </div>
  `;
  container.querySelector("[data-dl-metrics]")?.addEventListener("click", () => {
    const blob = new Blob([JSON.stringify(metrics, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = downloadName || "metrics.json";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  });
}

/* ---------- Section 1: H149-3 Hero + Mesmesh Scale + Raw/ArchMVS/GT Comparison ---------- */
async function initHeroSection(catalog) {
  const hero = catalog.hero;
  const mmBundle = await fetch(hero.mesmeshUrl).then((r) => r.json());
  const cal = mmBundle.state?.result;
  const pose0 = (mmBundle.poses?.poses || []).find((p) => p.name.replace(/\.[^.]+$/, "") === "0") || mmBundle.poses?.poses?.[0] || null;

  const leftV = new SimpleMeshViewer("h149-vp-left", 0x5ee5dc);
  const rightV = new SimpleMeshViewer("h149-vp-right", 0xc9f46b);
  let syncOn = true;
  let syncGuard = false;
  let mode = "scale"; // 'scale' | 'gt' | 'eval'

  const wireSync = (src, dst) => {
    if (!syncOn || syncGuard || !dst.model) return;
    syncGuard = true;
    dst.copyCameraFrom(src);
    syncGuard = false;
  };
  leftV.onCameraChange = () => wireSync(leftV, rightV);
  rightV.onCameraChange = () => wireSync(rightV, leftV);

  // Mesmesh interactive measurement state
  const raycaster = new THREE.Raycaster();
  const unitFactor = () => (cal ? cal.cmPerUnit * ({ mm: 10, cm: 1, m: 0.01 }[$("#h149-unit").value] || 1) : 1);
  const unitLabel = () => (cal ? $("#h149-unit").value : "units");
  let activeTool = "orbit";
  let pendingPoints = [];
  let pendingTarget = null;
  let records = structuredClone(mmBundle.measurements?.measurements || []);
  // Ensure XYZ bounds preset is also present if missing
  const postBounds = mmBundle.dimensions?.[hero.postAssetId]?.bounds;
  if (postBounds && !records.some((r) => r.type === "bounds")) {
    records.push({
      id: "preset_bounds",
      type: "bounds",
      bounds: postBounds,
      assetName: "ArchMVS · artifact_mesh.ply",
    });
  }

  const measureValue = (rec) => {
    if (rec.type === "bounds") return rec.bounds[0].map((x, i) => Math.abs(rec.bounds[1][i] - x));
    const pts = rec.points.map((p) => new THREE.Vector3(...p));
    if (rec.type === "angle") {
      const a = pts[0].clone().sub(pts[1]);
      const b = pts[2].clone().sub(pts[1]);
      return a.length() * b.length() > 1e-12 ? THREE.MathUtils.radToDeg(a.angleTo(b)) : NaN;
    }
    return pts.slice(1).reduce((s, p, i) => s + p.distanceTo(pts[i]), 0);
  };

  const formatRecord = (rec) => {
    const val = measureValue(rec);
    const f = unitFactor();
    if (rec.type === "angle") return Number.isFinite(val) ? `${val.toFixed(2)}°` : "—";
    if (rec.type === "bounds") return val.map((v, i) => `${"XYZ"[i]} ${(v * f).toFixed(2)}`).join(" × ") + ` ${unitLabel()}`;
    return `${(val * f).toFixed(3)} ${unitLabel()}`;
  };

  const makeSprite = (text, radius) => {
    const c = document.createElement("canvas");
    c.width = 512; c.height = 88;
    const ctx = c.getContext("2d");
    ctx.fillStyle = "rgba(6,13,20,0.92)";
    ctx.fillRect(0, 0, 512, 88);
    ctx.strokeStyle = "rgba(94,229,220,0.6)";
    ctx.lineWidth = 3;
    ctx.strokeRect(2, 2, 508, 84);
    ctx.fillStyle = "#e8fff8";
    ctx.font = "600 38px system-ui";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(text, 256, 44, 488);
    const tex = new THREE.CanvasTexture(c);
    const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true }));
    sp.scale.set(radius * 0.9, radius * 0.155, 1);
    sp.renderOrder = 1001;
    return sp;
  };

  const redrawOverlays = () => {
    for (const v of [leftV, rightV]) {
      v.disposeObject(v.extraGroup);
      v.extraGroup = null;
      if (mode !== "scale" || !v.model) continue;
      const grp = new THREE.Group();
      const all = records.concat(pendingPoints.length ? [{ type: activeTool, points: pendingPoints, pending: true }] : []);
      all.forEach((rec, idx) => {
        const color = rec.pending ? 0xffad6b : rec.assetName?.startsWith("Raw") ? 0x5ee5dc : 0xc9f46b;
        let pts = [];
        if (rec.type === "bounds") {
          const box = new THREE.Box3(new THREE.Vector3(...rec.bounds[0]), new THREE.Vector3(...rec.bounds[1]));
          const helper = new THREE.Box3Helper(box, color);
          helper.material.depthTest = false;
          grp.add(helper);
          pts = [box.max.clone()];
        } else {
          pts = rec.points.map((p) => new THREE.Vector3(...p));
          if (pts.length > 1) {
            const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color, depthTest: false }));
            line.renderOrder = 1000;
            grp.add(line);
          }
          pts.forEach((pt) => {
            const dot = new THREE.Mesh(new THREE.SphereGeometry(v.radius * 0.012, 10, 8), new THREE.MeshBasicMaterial({ color, depthTest: false }));
            dot.position.copy(pt);
            dot.renderOrder = 1000;
            grp.add(dot);
          });
        }
        if (!rec.pending && pts.length) {
          const lbl = makeSprite(`${idx + 1} · ${rec.type === "bounds" ? "XYZ Bounds" : formatRecord(rec)}`, v.radius);
          lbl.position.copy(pts.reduce((s, p) => s.add(p), new THREE.Vector3()).divideScalar(pts.length));
          lbl.position.addScaledVector(v.camera.up, v.radius * 0.18);
          grp.add(lbl);
        }
      });
      v.scene.add(grp);
      v.extraGroup = grp;
    }
  };

  const renderMeasurementsUI = () => {
    const names = { distance: "2-Point Distance", polyline: "Polyline Length", angle: "3-Point Angle", bounds: "XYZ Bounding Box" };
    const instructions = {
      orbit: "Drag to orbit, scroll to zoom. Select a tool above to measure real dimensions on either mesh.",
      distance: "Click two surface points on either mesh to measure 3D straight-line distance.",
      polyline: "Click points along a curve, then click Finish Polyline.",
      angle: "Click three surface points; the second point is the angle vertex.",
    };
    $("#h149-measure-help").textContent = `${instructions[activeTool]}${pendingPoints.length ? ` (${pendingPoints.length} point(s) picked)` : ""}`;
    $("#h149-finish-poly").disabled = activeTool !== "polyline" || pendingPoints.length < 2;
    $("#h149-undo").disabled = !pendingPoints.length && !records.length;
    $$("[data-h149-tool]").forEach((b) => b.classList.toggle("active", b.dataset.h149Tool === activeTool));
    [leftV, rightV].forEach((v) => v.host.classList.toggle("crosshair", mode === "scale" && activeTool !== "orbit"));

    $("#h149-measure-list").innerHTML = records.length
      ? records.map((r, i) => `
          <div class="measure-row">
            <span class="measure-num">${String(i + 1).padStart(2, "0")}</span>
            <div><strong>${esc(names[r.type] || r.type)}</strong><small>${esc(r.assetName || "H149-3")}</small></div>
            <span class="measure-val">${esc(formatRecord(r))}</span>
            <button type="button" class="measure-del" data-del-idx="${i}" title="Remove">×</button>
          </div>
        `).join("")
      : `<div style="color:var(--muted);font-size:0.82rem;padding:8px">No measurements recorded. Choose a tool and click any surface point.</div>`;

    $$("[data-del-idx]").forEach((b) => b.addEventListener("click", () => {
      records.splice(Number(b.dataset.delIdx), 1);
      renderMeasurementsUI();
    }));
    redrawOverlays();
  };

  const handlePick = (viewer, event, label) => {
    if (mode !== "scale" || activeTool === "orbit" || !viewer.model) return;
    const rect = viewer.renderer.domElement.getBoundingClientRect();
    const mouse = new THREE.Vector2(
      ((event.clientX - rect.left) / rect.width) * 2 - 1,
      -((event.clientY - rect.top) / rect.height) * 2 + 1
    );
    raycaster.setFromCamera(mouse, viewer.camera);
    const hits = raycaster.intersectObject(viewer.model, true);
    if (!hits.length) return;
    if (pendingTarget && pendingTarget !== label) {
      pendingPoints = [];
    }
    pendingTarget = label;
    pendingPoints.push(hits[0].point.toArray());
    if ((activeTool === "distance" && pendingPoints.length === 2) || (activeTool === "angle" && pendingPoints.length === 3)) {
      records.push({ id: `m_${Date.now()}`, type: activeTool, points: pendingPoints.slice(), assetName: label });
      pendingPoints = [];
      pendingTarget = null;
    }
    renderMeasurementsUI();
  };

  leftV.onPointerPick = (v, e) => handlePick(v, e, "Raw · fuse_post.ply");
  rightV.onPointerPick = (v, e) => handlePick(v, e, "ArchMVS · artifact_mesh.ply");

  // Populate calibration readout & evidence
  if (cal) {
    $("#h149-scale-val").textContent = cal.cmPerUnit.toFixed(5);
    $("#h149-scale-meta").textContent = `${cal.viewsAccepted}/${cal.viewsChecked} views accepted · ${cal.edgesAccepted} grid edges · ${(cal.relativeViewStd * 100).toFixed(2)}% view dispersion · 95% CI [${cal.bootstrap95CmPerUnit[0].toFixed(2)}, ${cal.bootstrap95CmPerUnit[1].toFixed(2)}] cm/unit`;
    const base = `./data/mesmesh/evidence/${cal.id}_`;
    $("#h149-evidence-grid").innerHTML = (cal.views || []).map((v) => `
      <a href="${base}${esc(v.image)}" target="_blank" rel="noopener">
        <img src="${base}${esc(v.image)}" alt="Checkerboard detection ${esc(v.name)}" loading="lazy" />
        <span>${esc(v.name)} · ${v.boards.reduce((n, b) => n + b.validCorners, 0)} corners</span>
      </a>
    `).join("");
    $("#h149-cal-dl").href = `${base}calibration.json`;
  }

  // Controls
  $$("[data-h149-tool]").forEach((b) => b.addEventListener("click", () => {
    activeTool = b.dataset.h149Tool;
    pendingPoints = [];
    pendingTarget = null;
    renderMeasurementsUI();
  }));
  $("#h149-unit").addEventListener("change", renderMeasurementsUI);
  $("#h149-finish-poly").addEventListener("click", () => {
    if (pendingPoints.length >= 2) {
      records.push({ id: `m_${Date.now()}`, type: "polyline", points: pendingPoints.slice(), assetName: pendingTarget || "ArchMVS · artifact_mesh.ply" });
      pendingPoints = [];
      pendingTarget = null;
      renderMeasurementsUI();
    }
  });
  $("#h149-undo").addEventListener("click", () => {
    if (pendingPoints.length) pendingPoints.pop();
    else if (records.length) records.pop();
    renderMeasurementsUI();
  });
  $("#h149-add-bounds").addEventListener("click", () => {
    const target = $("#h149-bounds-target").value;
    const preset = target === "left" ? mmBundle.dimensions?.[hero.rawAssetId]?.bounds : postBounds;
    const viewer = target === "left" ? leftV : rightV;
    let b = preset;
    if (!b && viewer.model) {
      const box = new THREE.Box3().setFromObject(viewer.model);
      b = [box.min.toArray(), box.max.toArray()];
    }
    if (b) {
      records.push({
        id: `m_${Date.now()}`,
        type: "bounds",
        bounds: b,
        assetName: target === "left" ? "Raw · fuse_post.ply" : "ArchMVS · artifact_mesh.ply",
      });
      renderMeasurementsUI();
    }
  });
  $("#h149-export-csv").addEventListener("click", () => {
    const rows = ["index,type,mesh,value,unit", ...records.map((r, i) => [i + 1, r.type, `"${r.assetName}"`, `"${formatRecord(r)}"`, r.type === "angle" ? "deg" : unitLabel()].join(","))];
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob(["\ufeff" + rows.join("\n")], { type: "text/csv;charset=utf-8" }));
    a.download = "H149-3_100F_measurements.csv";
    a.click();
  });
  $("#h149-sync").addEventListener("click", (e) => {
    syncOn = !syncOn;
    e.currentTarget.classList.toggle("active", syncOn);
  });
  $("#h149-left-wire").addEventListener("click", (e) => { e.currentTarget.classList.toggle("active"); leftV.setWireframe(e.currentTarget.classList.contains("active")); });
  $("#h149-right-wire").addEventListener("click", (e) => { e.currentTarget.classList.toggle("active"); rightV.setWireframe(e.currentTarget.classList.contains("active")); });
  $("#h149-left-reset").addEventListener("click", () => leftV.reset());
  $("#h149-right-reset").addEventListener("click", () => rightV.reset());

  renderMetricsStrip($("#h149-metrics"), hero.metrics, hero.metricsSource, "H149-3_colmap_2dgs_100F_metrics.json");

  async function applyHeroMode(nextMode) {
    mode = nextMode;
    $$("[data-h149-mode]").forEach((b) => b.classList.toggle("active", b.dataset.h149Mode === mode));
    $("#h149-scale-panel").classList.toggle("hidden", mode !== "scale");
    if (mode !== "scale") {
      activeTool = "orbit";
      pendingPoints = [];
    }
    if (mode === "scale") {
      syncOn = true;
      $("#h149-sync").classList.add("active");
      $("#h149-left-tag").textContent = "RAW 2DGS RECONSTRUCTION";
      $("#h149-left-title").textContent = "Raw Mesh (with Background & Checkerboard)";
      $("#h149-right-tag").textContent = "ARCHMVS POST-PROCESSED";
      $("#h149-right-title").textContent = "ArchMVS Segmented Artifact";
      // Fit both to the segmented artifact bounding box & capture camera so both are centered identically!
      const refBox = postBounds ? new THREE.Box3(new THREE.Vector3(...postBounds[0]), new THREE.Vector3(...postBounds[1])) : null;
      await Promise.all([
        leftV.load(hero.models.raw, { fitBox: refBox, pose: pose0, message: "Loading Raw 2DGS mesh..." }),
        rightV.load(hero.models.post, { fitBox: refBox, pose: pose0, message: "Loading ArchMVS segmented mesh..." }),
      ]);
      renderMeasurementsUI();
    } else if (mode === "gt") {
      syncOn = true;
      $("#h149-sync").classList.add("active");
      $("#h149-left-tag").textContent = "ARCHMVS POST-PROCESSED · GT-ALIGNED";
      $("#h149-left-title").textContent = "ArchMVS Segmented Artifact (2DGS · 100F)";
      $("#h149-right-tag").textContent = "GROUND TRUTH";
      $("#h149-right-title").textContent = "Laser-Scanned Ground Truth (H1493.ply)";
      await Promise.all([
        leftV.load(hero.models.post, { alignMatrix: hero.alignMatrix, message: "Loading GT-aligned ArchMVS mesh..." }),
        rightV.load(hero.models.gt, { message: "Loading Ground Truth scan..." }),
      ]);
      if (leftV.model && rightV.model) {
        const gtBox = new THREE.Box3().setFromObject(rightV.model);
        leftV.fitObject(gtBox);
        rightV.fitObject(gtBox);
      }
      redrawOverlays();
    } else {
      syncOn = true;
      $("#h149-sync").classList.add("active");
      $("#h149-left-tag").textContent = "ALIGNED OVERLAY · RED = PRED · GREEN = GT";
      $("#h149-left-title").textContent = "Aligned Prediction + Ground Truth";
      $("#h149-right-tag").textContent = "ALIGNED GROUND TRUTH";
      $("#h149-right-title").textContent = "Aligned Ground Truth Reference";
      await Promise.all([
        leftV.load([hero.models.eval_pred, hero.models.eval_gt], { tintColors: [0xff636c, 0x51dc94], message: "Loading aligned overlay..." }),
        rightV.load(hero.models.eval_gt, { tintColors: [0x51dc94], message: "Loading aligned GT..." }),
      ]);
      redrawOverlays();
    }
  }

  $$("[data-h149-mode]").forEach((b) => b.addEventListener("click", () => applyHeroMode(b.dataset.h149Mode)));
  applyHeroMode("scale");
}

/* ---------- Section 2: Multi-Method 3D Gallery (7 Artifacts × 4 Methods, Lazy-Loaded) ---------- */
function initGallerySection(catalog) {
  const gallery = catalog.gallery;
  if (!gallery.length) return;
  let activeCase = gallery[0];
  let activeMethod = activeCase.methods[0];
  let leftV = null;
  let rightV = null;
  let loadedGtUrl = null;
  let initialized = false;
  let galSync = true;
  let galSyncGuard = false;

  const renderCards = () => {
    $("#gallery-cards").innerHTML = gallery.map((c) => `
      <button type="button" class="gallery-card ${c.case === activeCase.case ? "active" : ""}" data-gcase="${esc(c.case)}">
        <img src="${esc(c.thumbnail)}" alt="${esc(c.case)}" loading="lazy" />
        <div>
          <span class="g-cat">${esc(c.category)}</span>
          <strong>${esc(c.case)}</strong>
          <small>${c.frameCount}F · ${c.methods.length} methods</small>
        </div>
      </button>
    `).join("");
    $$("[data-gcase]").forEach((b) => b.addEventListener("click", () => {
      activeCase = gallery.find((c) => c.case === b.dataset.gcase) || gallery[0];
      activeMethod = activeCase.methods.find((m) => m.method === activeMethod.method) || activeCase.methods[0];
      renderCards();
      renderMethods();
      loadActivePair();
    }));
  };

  const renderMethods = () => {
    $("#gallery-methods").innerHTML = activeCase.methods.map((m) => `
      <button type="button" class="pill ${m.method === activeMethod.method ? "active" : ""}" data-gmethod="${esc(m.method)}">${esc(m.label)}</button>
    `).join("");
    $$("[data-gmethod]").forEach((b) => b.addEventListener("click", () => {
      activeMethod = activeCase.methods.find((m) => m.method === b.dataset.gmethod) || activeCase.methods[0];
      renderMethods();
      loadActivePair();
    }));
  };

  const ensureViewers = () => {
    if (initialized) return;
    initialized = true;
    leftV = new SimpleMeshViewer("gal-vp-left", 0xc9f46b);
    rightV = new SimpleMeshViewer("gal-vp-right", 0xffad6b);
    const syncPair = (src, dst) => {
      if (!galSync || galSyncGuard || !dst.model) return;
      galSyncGuard = true;
      dst.copyCameraFrom(src);
      galSyncGuard = false;
    };
    leftV.onCameraChange = () => syncPair(leftV, rightV);
    rightV.onCameraChange = () => syncPair(rightV, leftV);
    $("#gal-sync")?.addEventListener("click", (e) => {
      galSync = !galSync;
      e.currentTarget.classList.toggle("active", galSync);
      if (galSync && leftV.model && rightV.model) syncPair(rightV, leftV);
    });
    $("#gal-left-wire").addEventListener("click", (e) => { e.currentTarget.classList.toggle("active"); leftV.setWireframe(e.currentTarget.classList.contains("active")); });
    $("#gal-right-wire").addEventListener("click", (e) => { e.currentTarget.classList.toggle("active"); rightV.setWireframe(e.currentTarget.classList.contains("active")); });
    $("#gal-left-reset").addEventListener("click", () => leftV.reset());
    $("#gal-right-reset").addEventListener("click", () => rightV.reset());
  };

  const loadActivePair = async () => {
    ensureViewers();
    $("#gal-left-tag").textContent = `${activeMethod.label.toUpperCase()} · ${activeCase.frameCount} FRAMES · GT-ALIGNED`;
    $("#gal-left-title").textContent = `${activeCase.case} · ${activeMethod.reconKind}`;
    $("#gal-right-title").textContent = `${activeCase.case} · Ground Truth (${activeCase.category})`;
    renderMetricsStrip($("#gal-metrics"), activeMethod.metrics, activeMethod.metricsSource, `${activeCase.case}_${activeMethod.method}_${activeCase.frameCount}F_metrics.json`);
    const needGt = loadedGtUrl !== activeCase.gtUrl;
    const tasks = [
      leftV.load(activeMethod.reconUrl, {
        alignMatrix: activeMethod.alignMatrix,
        message: `Loading ${activeCase.case} (${activeMethod.label})...`,
      }),
    ];
    if (needGt) {
      loadedGtUrl = activeCase.gtUrl;
      tasks.push(rightV.load(activeCase.gtUrl, { message: `Loading ${activeCase.case} Ground Truth...` }));
    }
    await Promise.all(tasks);
    if (leftV.model && rightV.model) {
      const gtBox = new THREE.Box3().setFromObject(rightV.model);
      galSyncGuard = true;
      leftV.fitObject(gtBox);
      if (needGt) rightV.fitObject(gtBox);
      else leftV.copyCameraFrom(rightV);
      galSyncGuard = false;
    }
  };

  renderCards();
  renderMethods();

  // Lazy load when scrolled near Section 2
  const sec = $("#sec-gallery");
  const obs = new IntersectionObserver((entries) => {
    if (entries.some((e) => e.isIntersecting)) {
      obs.disconnect();
      loadActivePair();
    }
  }, { rootMargin: "240px" });
  obs.observe(sec);
}

/* ---------- Section 3: Evaluation Atlas (All 54 Cases · 2,263 Evals) ---------- */
async function initEvalSection() {
  const cache = {};
  const loadScope = async (scope) => {
    if (!cache[scope]) {
      const d = await fetch(`./data/eval-summary-${scope}.json`).then((r) => r.json());
      // Strictly filter out 0-observed-case duplicate categories!
      d.categories = (d.categories || []).filter((c) => Number(c.observedCases || 0) > 0);
      cache[scope] = d;
    }
    return cache[scope];
  };

  let scope = "shared";
  let cohort = "balanced";
  let methodId = null;
  let tableController = null;

  const catColor = (catId, cats) => PALETTE[Math.max(0, cats.findIndex((c) => c.id === catId)) % PALETTE.length];
  const segments = (pts) => pts.reduce((acc, p) => {
    const cur = acc[acc.length - 1];
    if (!cur || p.frame - cur[cur.length - 1].frame > 20) acc.push([p]);
    else cur.push(p);
    return acc;
  }, []);
  const lineD = (pts) => pts.map((p, i) => `${i ? "L" : "M"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
  const bandD = (pts) => {
    const hi = pts.map((p, i) => `${i ? "L" : "M"}${p.x.toFixed(1)},${p.yHi.toFixed(1)}`).join(" ");
    const lo = [...pts].reverse().map((p) => `L${p.x.toFixed(1)},${p.yLo.toFixed(1)}`).join(" ");
    return `${hi} ${lo} Z`;
  };

  const renderChart = (metric, data) => {
    const w = 520, h = 240, m = { t: 16, r: 16, b: 34, l: 54 };
    const iw = w - m.l - m.r, ih = h - m.t - m.b;
    const src = cohort === "balanced" ? (data.balancedSeries || []) : data.series;
    const validCatIds = new Set(data.categories.map((c) => c.id));
    const series = src.filter((s) => s.methodId === methodId && s.metricId === metric.id && s.points.length && validCatIds.has(s.categoryId));
    const allPts = series.flatMap((s) => s.points);
    const dir = metric.direction === "lower" ? "↓ Lower is better" : "↑ Higher is better";
    if (!allPts.length) {
      return `<article class="chart-card panel"><header><div><span>${esc(metric.family)}</span><h4>${esc(metric.label)}</h4></div><b>${dir}</b></header><div style="padding:36px 0;text-align:center;color:var(--muted);font-size:0.84rem">No complete-cohort observations for this method</div></article>`;
    }
    const frames = [...new Set(allPts.map((p) => Number(p.frame)))].sort((a, b) => a - b);
    const xMin = frames[0], xMax = frames[frames.length - 1];
    const vals = allPts.flatMap((p) => [p.ciLow ?? p.value, p.value, p.ciHigh ?? p.value]);
    let yMin = Math.min(...vals), yMax = Math.max(...vals);
    const span = yMax - yMin;
    const pad = span > 0 ? span * 0.12 : Math.max(Math.abs(yMax) * 0.1, 0.1);
    yMin -= pad; yMax += pad;
    if (yMin < 0 && Math.min(...vals) >= 0) yMin = 0;
    const x = (f) => m.l + (xMax === xMin ? iw / 2 : ((f - xMin) / (xMax - xMin)) * iw);
    const y = (v) => m.t + (yMax === yMin ? ih / 2 : ((yMax - v) / (yMax - yMin)) * ih);
    const yTicks = Array.from({ length: 5 }, (_, i) => yMin + (yMax - yMin) * (i / 4));
    const grid = yTicks.map((t) => `<g><line x1="${m.l}" y1="${y(t)}" x2="${w - m.r}" y2="${y(t)}"/><text x="${m.l - 8}" y="${y(t) + 3}" text-anchor="end">${esc(fmtNum(t, 3))}</text></g>`).join("");
    const xAxis = frames.map((f) => `<g><line x1="${x(f)}" y1="${h - m.b}" x2="${x(f)}" y2="${h - m.b + 5}"/><text x="${x(f)}" y="${h - 14}" text-anchor="middle">${f}</text></g>`).join("");
    const plots = series.map((s) => {
      const col = catColor(s.categoryId, data.categories);
      const cat = data.categories.find((c) => c.id === s.categoryId);
      const pts = s.points.map((p) => ({ ...p, x: x(p.frame), y: y(p.value), yHi: y(p.ciHigh ?? p.value), yLo: y(p.ciLow ?? p.value) }));
      const segs = segments(pts);
      const band = segs.filter((g) => g.length > 1).map((g) => `<path class="ci-band" d="${bandD(g)}" fill="${col}"/>`).join("");
      const whisk = pts.map((p) => `<g class="ci-whisker" stroke="${col}"><line x1="${p.x}" y1="${p.yHi}" x2="${p.x}" y2="${p.yLo}"/></g>`).join("");
      const path = segs.filter((g) => g.length > 1).map((g) => `<path class="series-line" d="${lineD(g)}" stroke="${col}"/>`).join("");
      const dots = pts.map((p) => `<circle cx="${p.x}" cy="${p.y}" r="3.8" fill="${col}"><title>${esc(cat?.label)} · ${p.frame}F · ${metric.label}: ${fmtNum(p.value, 4)} (95% CI [${fmtNum(p.ciLow, 4)}, ${fmtNum(p.ciHigh, 4)}], n=${p.n})</title></circle>`).join("");
      return `<g>${band}${whisk}${path}${dots}</g>`;
    }).join("");
    const nStrip = series.map((s) => {
      const cat = data.categories.find((c) => c.id === s.categoryId);
      const col = catColor(s.categoryId, data.categories);
      const n = cohort === "balanced" ? s.points[0].n : s.points.map((p) => p.n).join("/");
      return `<span><i style="background:${col}"></i>${esc(cat?.label)} n=${n}</span>`;
    }).join("");
    return `<article class="chart-card panel">
      <header><div><span>${esc(metric.family)}</span><h4>${esc(metric.label)}</h4></div><b>${dir}</b></header>
      <svg class="eval-svg" viewBox="0 0 ${w} ${h}">${grid}${xAxis}${plots}<text x="${w - m.r}" y="${h - 2}" text-anchor="end">FRAMES</text></svg>
      <footer><span>${cohort === "balanced" ? "Complete-case median · 95% bootstrap CI" : "All-available median · 95% bootstrap CI"}</span><div class="n-strip">${nStrip}</div></footer>
    </article>`;
  };

  const render = async () => {
    const data = await loadScope(scope);
    if (!methodId || !data.methods.some((m) => m.id === methodId)) methodId = data.methods[0]?.id;
    $("#kpi-cases").textContent = data.stats.cases;
    $("#kpi-methods").textContent = data.stats.methods;
    $("#kpi-evals").textContent = data.stats.metricsFiles.toLocaleString("en-US");

    $("#eval-methods").innerHTML = data.methods.map((m) => `<button type="button" class="pill ${m.id === methodId ? "active" : ""}" data-em="${esc(m.id)}">${esc(m.label)}</button>`).join("");
    $$("[data-em]").forEach((b) => b.addEventListener("click", () => { methodId = b.dataset.em; render(); }));

    $("#eval-legend").innerHTML = data.categories.map((c) => `<span class="legend-item"><i class="legend-dot" style="background:${catColor(c.id, data.categories)}"></i>${esc(c.label)} <em>${c.observedCases} cases</em></span>`).join("");
    $("#eval-charts").innerHTML = data.metrics.map((m) => renderChart(m, data)).join("");
  };

  $$("[data-eval-scope]").forEach((b) => b.addEventListener("click", () => {
    scope = b.dataset.evalScope;
    $$("[data-eval-scope]").forEach((x) => x.classList.toggle("active", x === b));
    render();
    tableController?.setScope(scope);
  }));
  $$("[data-eval-cohort]").forEach((b) => b.addEventListener("click", () => {
    cohort = b.dataset.evalCohort;
    $$("[data-eval-cohort]").forEach((x) => x.classList.toggle("active", x === b));
    render();
  }));
  await render();
  tableController = await initEvalTable(scope);
}

/* ---------- Section 3B: Embedded Searchable Evaluation Table ---------- */
async function initEvalTable(initialScope = "shared") {
  const raw = await fetch("./data/eval-table.json?v=paper-v4", { cache: "no-cache" }).then((r) => r.json());
  const allRows = raw.rows || [];
  let scope = initialScope;
  let catFilter = "";
  let sortKey = "case";
  let sortDir = 1;
  let page = 0;
  let filtered = [];

  const METHOD_DISPLAY = { "2dgs": "2DGS", gsdf: "GSDF", instant_angelo: "Instant-Angelo", openmvs: "OpenMVS" };
  const cols = [
    ["case", "Artifact"],
    ["cat", "Category"],
    ["pose", "Camera"],
    ["method", "Backend"],
    ["frames", "Frames"],
    ["cd", "Chamfer-L2 ↓"],
    ["f", "F-score ↑"],
    ["nc", "Normal Cons. ↑"],
    ["psnr", "PSNR ↑"],
    ["ssim", "SSIM ↑"],
    ["lpips", "LPIPS ↓"],
    ["iou", "Mask IoU ↑"],
    ["tags", "Tags"],
  ];
  const metricCols = new Set(["cd", "f", "nc", "psnr", "ssim", "lpips", "iou"]);
  const lowerBetter = new Set(["cd", "lpips"]);

  $("#et-cols").innerHTML = cols.map(([k, l]) => `<th><button type="button" data-etsort="${k}">${esc(l)}</button></th>`).join("");
  $$("[data-etsort]").forEach((b) => b.addEventListener("click", () => {
    const k = b.dataset.etsort;
    if (k === "tags") return;
    sortDir = sortKey === k ? -sortDir : (metricCols.has(k) && !lowerBetter.has(k) ? -1 : 1);
    sortKey = k;
    page = 0;
    draw();
  }));

  const rowMetrics = (r) => (scope === "original" ? r.original : r.shared) || {};
  const isOutlier = (r) => (scope === "original" ? r.outOrig : r.outShared);
  const medianOf = (arr) => {
    const nums = arr.filter((v) => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
    if (!nums.length) return null;
    const mid = Math.floor(nums.length / 2);
    return nums.length % 2 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
  };
  const fmtM = (v, k) => {
    if (typeof v !== "number" || !Number.isFinite(v)) return "—";
    if (k === "cd" || k === "psnr") return v.toFixed(2);
    return v.toFixed(4);
  };

  const applyFilter = () => {
    const qTokens = $("#et-search").value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const fPose = $("#et-pose").value;
    const fMeth = $("#et-method").value;
    const fFrames = $("#et-frames").value;
    const fTag = $("#et-tag").value;

    filtered = allRows.filter((r) => {
      if (catFilter && r.cat !== catFilter) return false;
      if (fPose && r.pose !== fPose) return false;
      if (fMeth && r.method !== fMeth) return false;
      if (fFrames && String(r.frames) !== fFrames) return false;
      const out = isOutlier(r);
      if (fTag === "normal" && out) return false;
      if (fTag === "outlier" && !out) return false;
      if (fTag === "featured3d" && !r.tags.includes("featured3d")) return false;
      if (fTag === "corrected" && !r.tags.includes("corrected")) return false;
      if (qTokens.length) {
        const hay = `${r.case} ${r.cat} ${r.pose} ${r.method} ${METHOD_DISPLAY[r.method] || ""} ${r.frames} ${r.frames}f ${out ? "outlier flagged" : "normal"} ${r.tags.join(" ")}`.toLowerCase();
        if (!qTokens.every((t) => hay.includes(t))) return false;
      }
      return true;
    });

    // Live median summary strip for current filtered slice
    const ms = filtered.map(rowMetrics);
    const meds = [
      ["Chamfer-L2", medianOf(ms.map((m) => m.cd)), "cd"],
      ["F-score", medianOf(ms.map((m) => m.f)), "f"],
      ["Normal Cons.", medianOf(ms.map((m) => m.nc)), "nc"],
      ["PSNR", medianOf(ms.map((m) => m.psnr)), "psnr"],
      ["SSIM", medianOf(ms.map((m) => m.ssim)), "ssim"],
      ["LPIPS", medianOf(ms.map((m) => m.lpips)), "lpips"],
    ];
    $("#et-summary").innerHTML = `
      <span>Matched <strong>${filtered.length.toLocaleString("en-US")}</strong> / ${allRows.length.toLocaleString("en-US")} runs (${scope === "shared" ? "Reviewed Shared" : "Original Auto"}) · Slice Medians:</span>
      ${meds.map(([label, val, k]) => `<span class="et-med">${label}<strong>${fmtM(val, k)}</strong></span>`).join("")}
    `;
    page = 0;
    draw();
  };

  const draw = () => {
    const getVal = (r, k) => (metricCols.has(k) ? rowMetrics(r)[k] : r[k]);
    const sorted = [...filtered].sort((a, b) => {
      const x = getVal(a, sortKey), y = getVal(b, sortKey);
      if (x == null || y == null) return (x == null) - (y == null);
      return sortDir * (typeof x === "number" ? x - y : String(x).localeCompare(String(y), "en", { numeric: true }));
    });
    const perPage = Number($("#et-perpage").value) || 50;
    const totalPages = Math.max(1, Math.ceil(sorted.length / perPage));
    page = Math.min(totalPages - 1, Math.max(0, page));
    $("#et-page-label").textContent = `Page ${page + 1} / ${totalPages} · ${sorted.length.toLocaleString("en-US")} matching rows`;
    $("#et-prev").disabled = page <= 0;
    $("#et-next").disabled = page >= totalPages - 1;

    const slice = sorted.slice(page * perPage, (page + 1) * perPage);
    $("#et-tbody").innerHTML = slice.length
      ? slice.map((r) => {
          const m = rowMetrics(r);
          const out = isOutlier(r);
          const tagHtml = [
            r.tags.includes("featured3d") ? `<span class="tag-pill">3D</span>` : "",
            r.tags.includes("corrected") && scope === "shared" ? `<span class="tag-pill lime">Revised</span>` : "",
            out ? `<span class="tag-pill warn">Flagged</span>` : "",
          ].filter(Boolean).join("") || `<span class="badge-dim">—</span>`;
          return `<tr>
            <td><strong>${esc(r.case)}</strong></td>
            <td><span class="tag-pill cat">${esc(r.cat)}</span></td>
            <td>${esc(r.pose.toUpperCase())}</td>
            <td>${esc(METHOD_DISPLAY[r.method] || r.method)}</td>
            <td>${r.frames}</td>
            <td>${fmtM(m.cd, "cd")}</td>
            <td>${fmtM(m.f, "f")}</td>
            <td>${fmtM(m.nc, "nc")}</td>
            <td>${fmtM(m.psnr, "psnr")}</td>
            <td>${fmtM(m.ssim, "ssim")}</td>
            <td>${fmtM(m.lpips, "lpips")}</td>
            <td>${fmtM(m.iou, "iou")}</td>
            <td>${tagHtml}</td>
          </tr>`;
        }).join("")
      : `<tr><td colspan="13" style="text-align:center;padding:24px;color:var(--muted)">No matching records. Try clearing filters or search keywords.</td></tr>`;
  };

  $$("[data-et-cat]").forEach((b) => b.addEventListener("click", () => {
    catFilter = b.dataset.etCat;
    $$("[data-et-cat]").forEach((x) => x.classList.toggle("active", x === b));
    applyFilter();
  }));
  ["#et-pose", "#et-method", "#et-frames", "#et-tag", "#et-perpage"].forEach((id) => $(id).addEventListener("change", applyFilter));
  $("#et-search").addEventListener("input", applyFilter);
  $("#et-prev").addEventListener("click", () => { page--; draw(); });
  $("#et-next").addEventListener("click", () => { page++; draw(); });
  $("#et-reset").addEventListener("click", () => {
    catFilter = "";
    $$("[data-et-cat]").forEach((x) => x.classList.toggle("active", x.dataset.etCat === ""));
    $("#et-search").value = "";
    $("#et-pose").value = "";
    $("#et-method").value = "";
    $("#et-frames").value = "";
    $("#et-tag").value = "";
    applyFilter();
  });
  $("#et-csv").addEventListener("click", () => {
    const hdr = ["case", "category", "camera", "backend", "frames", "scope", "CD_L2", "F_Score", "NC", "PSNR", "SSIM", "LPIPS", "Mask_IoU", "flagged_outlier", "tags"];
    const lines = [hdr.join(","), ...filtered.map((r) => {
      const m = rowMetrics(r);
      return [r.case, `"${r.cat}"`, r.pose, r.method, r.frames, scope, m.cd ?? "", m.f ?? "", m.nc ?? "", m.psnr ?? "", m.ssim ?? "", m.lpips ?? "", m.iou ?? "", isOutlier(r), `"${r.tags.join(";")}"`].join(",");
    })];
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob(["\ufeff" + lines.join("\n")], { type: "text/csv;charset=utf-8" }));
    a.download = `archmvs_eval_${scope}_filtered.csv`;
    a.click();
  });

  applyFilter();
  return {
    setScope(next) {
      scope = next;
      applyFilter();
    },
  };
}

/* ---------- Section 4: Novel View Synthesis (All 54 Cases · 1,330 Completed) ---------- */
async function initNvsSection() {
  const NVS_METRICS = {
    psnr_fg: "FG PSNR ↑",
    ssim_fg: "FG SSIM ↑",
    lpips_fg_alex: "LPIPS ↓",
    clip_image_cosine: "CLIP ↑",
    coverage: "Coverage ↑",
    psnr_inter: "Inter PSNR ↑",
    ssim_inter: "Inter SSIM ↑",
  };
  const cache = {};
  const loadMode = async (m) => {
    if (!cache[m]) cache[m] = await fetch(`./data/nvs-${m}.json`).then((r) => r.json());
    return cache[m];
  };

  let mode = "shared", page = 0, sortKey = null, sortDir = -1, filtered = [];
  const fmtNvs = (v, k) => typeof v !== "number" ? "—" : k === "coverage" ? `${(v * 100).toFixed(2)}%` : v.toFixed(k.includes("psnr") ? 2 : 4);

  Object.entries(NVS_METRICS).forEach(([k, v]) => $("#nvs-metric").add(new Option(v, k)));

  const computeStats = (entries, metric, axis, paired) => {
    const dims = ["pose", "method", "count"].filter((d) => d !== axis);
    const cells = new Map();
    const labels = new Set();
    for (const r of entries) {
      if (paired) labels.add(String(r[axis]));
      const m = r.metrics?.[metric];
      const val = m?.perfect ? Infinity : m?.value;
      if (val == null || r.status !== "ok") continue;
      const key = JSON.stringify([r.case, r.split, ...dims.map((d) => r[d])]);
      if (!cells.has(key)) cells.set(key, { c: r.case, vals: new Map() });
      cells.get(key).vals.set(String(r[axis]), val);
    }
    const byAxis = new Map();
    for (const { c, vals } of cells.values()) {
      if (paired && vals.size !== labels.size) continue;
      for (const [a, v] of vals.entries()) {
        if (!byAxis.has(a)) byAxis.set(a, new Map());
        const cm = byAxis.get(a);
        if (!cm.has(c)) cm.set(c, []);
        cm.get(c).push(v);
      }
    }
    return [...byAxis.keys()].sort((a, b) => axis === "count" ? Number(a) - Number(b) : a.localeCompare(b)).map((k) => {
      const cm = byAxis.get(k);
      let groups = 0, perfect = false;
      const means = [];
      for (const arr of cm.values()) {
        groups += arr.length;
        if (arr.some((x) => !Number.isFinite(x))) perfect = true;
        else means.push(arr.reduce((s, x) => s + x, 0) / arr.length);
      }
      return { label: k, value: perfect ? null : means.reduce((s, x) => s + x, 0) / Math.max(1, means.length), perfect, cases: cm.size, groups };
    });
  };

  const cols = [
    ["case", "Artifact"], ["pose", "Camera"], ["method", "Backend"], ["count", "Frames"],
    ["status", "Status"], ["psnr_fg", "FG PSNR ↑"], ["ssim_fg", "FG SSIM ↑"],
    ["lpips_fg_alex", "LPIPS ↓"], ["clip_image_cosine", "CLIP ↑"], ["coverage", "Coverage ↑"],
  ];
  $("#nvs-cols").innerHTML = cols.map(([k, l]) => `<th><button type="button" data-nsort="${k}">${esc(l)}</button></th>`).join("");
  $$("[data-nsort]").forEach((b) => b.addEventListener("click", () => {
    const k = b.dataset.nsort;
    sortDir = sortKey === k ? -sortDir : (k === "lpips_fg_alex" || k === "case" ? 1 : -1);
    sortKey = k;
    page = 0;
    drawTable();
  }));

  const drawTable = () => {
    const getVal = (r, k) => NVS_METRICS[k] ? r.metrics?.[k]?.value : r[k];
    const rows = [...filtered];
    if (sortKey) {
      rows.sort((a, b) => {
        const x = getVal(a, sortKey), y = getVal(b, sortKey);
        if (x == null || y == null) return (x == null) - (y == null);
        return sortDir * (typeof x === "number" ? x - y : String(x).localeCompare(String(y), "en", { numeric: true }));
      });
    }
    const perPage = 15;
    const totalPages = Math.max(1, Math.ceil(rows.length / perPage));
    page = Math.min(totalPages - 1, Math.max(0, page));
    $("#nvs-page-label").textContent = `Page ${page + 1} / ${totalPages} (${rows.length} rows)`;
    $("#nvs-prev").disabled = page <= 0;
    $("#nvs-next").disabled = page >= totalPages - 1;
    $("#nvs-tbody").innerHTML = rows.slice(page * perPage, (page + 1) * perPage).map((r) => `
      <tr>
        <td><strong>${esc(r.case)}</strong></td>
        <td>${esc(r.pose?.toUpperCase())}</td>
        <td>${esc(r.method)}</td>
        <td>${esc(r.count)}</td>
        <td class="${r.status === "ok" ? "badge-ok" : "badge-dim"}">${r.status === "ok" ? "Completed" : esc(r.status)}</td>
        <td>${fmtNvs(r.metrics?.psnr_fg?.value, "psnr_fg")}</td>
        <td>${fmtNvs(r.metrics?.ssim_fg?.value, "ssim_fg")}</td>
        <td>${fmtNvs(r.metrics?.lpips_fg_alex?.value, "lpips_fg_alex")}</td>
        <td>${fmtNvs(r.metrics?.clip_image_cosine?.value, "clip_image_cosine")}</td>
        <td>${fmtNvs(r.metrics?.coverage?.value, "coverage")}</td>
      </tr>
    `).join("");
  };

  const render = async () => {
    const raw = await loadMode(mode);
    if ($("#nvs-case").options.length === 1) {
      [...new Set((raw.entries || []).map((r) => r.case))].sort().forEach((c) => $("#nvs-case").add(new Option(c, c)));
    }
    const fCase = $("#nvs-case").value, fPose = $("#nvs-pose").value, fMeth = $("#nvs-method").value, fCount = $("#nvs-count").value, onlyOk = $("#nvs-only-ok").checked;
    filtered = (raw.entries || []).filter((r) =>
      (!fCase || r.case === fCase) &&
      (!fPose || r.pose === fPose) &&
      (!fMeth || r.method === fMeth) &&
      (!fCount || String(r.count) === fCount) &&
      (!onlyOk || r.status === "ok")
    );
    const okRows = (raw.entries || []).filter((r) => r.status === "ok");
    if (mode === "shared") $("#kpi-nvs").textContent = okRows.length.toLocaleString("en-US");
    $("#nvs-summary-line").textContent = `${okRows.length.toLocaleString("en-US")} / ${raw.entries.length.toLocaleString("en-US")} experiments completed · ${new Set(okRows.map((r) => r.case)).size} artifacts · ${okRows.filter((r) => r.revision).length} reviewed revisions`;

    const metric = $("#nvs-metric").value, axis = $("#nvs-axis").value, paired = $("#nvs-paired").checked;
    const stats = computeStats(filtered, metric, axis, paired);
    const maxV = Math.max(1e-5, ...stats.map((s) => Math.abs(s.value || 0)));
    $("#nvs-bars").innerHTML = stats.length
      ? stats.map((s) => `
          <div class="bar-row">
            <strong>${esc(s.label)}</strong>
            <div class="bar-track"><div class="bar-fill" style="width:${(Math.abs(s.value || 0) / maxV) * 100}%"></div></div>
            <span class="bar-val">${s.perfect ? "∞" : fmtNvs(s.value, metric)}</span>
            <span class="bar-sub">${s.cases} artifacts · ${s.groups} runs</span>
          </div>
        `).join("")
      : `<div style="color:var(--muted);font-size:0.84rem">No matching samples for current filter/pairing scope.</div>`;
    page = 0;
    drawTable();
  };

  $$("[data-nvs-mode]").forEach((b) => b.addEventListener("click", () => {
    mode = b.dataset.nvsMode;
    $$("[data-nvs-mode]").forEach((x) => x.classList.toggle("active", x === b));
    render();
  }));
  ["#nvs-metric", "#nvs-axis", "#nvs-paired", "#nvs-case", "#nvs-pose", "#nvs-method", "#nvs-count", "#nvs-only-ok"].forEach((id) => $(id).addEventListener("change", render));
  $("#nvs-prev").addEventListener("click", () => { page--; drawTable(); });
  $("#nvs-next").addEventListener("click", () => { page++; drawTable(); });
  $("#nvs-csv").addEventListener("click", () => {
    const keys = Object.keys(NVS_METRICS);
    const hdr = ["case", "pose", "method", "count", "mode", "status", ...keys];
    const lines = [hdr.join(","), ...filtered.map((r) => [r.case, r.pose, r.method, r.count, r.mode, r.status, ...keys.map((k) => r.metrics?.[k]?.value ?? "")].join(","))];
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob(["\ufeff" + lines.join("\n")], { type: "text/csv;charset=utf-8" }));
    a.download = `archmvs_nvs_${mode}_summary.csv`;
    a.click();
  });
  await render();
}

/* ---------- Section 5: 60-Frame Feature Analysis (All 54 Artifacts) ---------- */
async function initFeaturesSection() {
  const F_METRICS = [
    ["raw_total", "Total Raw Feature Observations"],
    ["raw_mean", "Mean Raw Features / Frame"],
    ["inliers_total", "Geometrically Verified Inliers"],
    ["reconstructed_total", "Reconstructed Observations"],
    ["unique_3d", "Unique 3D Points (by ID)"],
  ];
  const data = await fetch("./data/features60/overview.json").then((r) => r.json());
  F_METRICS.forEach(([k, l]) => $("#f60-metric").add(new Option(l, k)));
  data.categories.forEach((c) => $("#f60-cat-filter").add(new Option(`${c.category} (${c.total})`, c.category)));

  let includeReview = true;
  $("#f60-inc-rev").checked = includeReview;

  const renderCats = () => {
    const metric = $("#f60-metric").value;
    const cats = data.categories.map((c) => includeReview ? { ...c, metrics: c.metrics_including_review || c.metrics, n: c.segmented_count ?? c.included_count } : { ...c, n: c.included_count });
    const maxV = Math.max(1, ...cats.flatMap((c) => [c.metrics?.all?.[metric]?.mean || 0, c.metrics?.object?.[metric]?.mean || 0]));
    $("#f60-bars").innerHTML = cats.map((c) => {
      const a = c.metrics?.all?.[metric]?.mean ?? null;
      const o = c.metrics?.object?.[metric]?.mean ?? null;
      return `<div class="bar-row">
        <strong>${esc(c.category)} <small style="color:var(--muted);font-weight:400">(${c.n}/${c.total})</small></strong>
        <div class="f60-dual-bar">
          <div class="bar-track" title="Full Image"><div class="bar-fill secondary" style="width:${((a || 0) / maxV) * 100}%"></div></div>
          <div class="bar-track" title="Inside Artifact Mask"><div class="bar-fill" style="width:${((o || 0) / maxV) * 100}%"></div></div>
        </div>
        <span class="bar-val">${fmtNum(o, 4)}</span>
        <span class="bar-sub">Full: ${fmtNum(a, 4)}</span>
      </div>`;
    }).join("");

    $("#f60-tbody").innerHTML = cats.map((c) => `
      <tr>
        <td><strong>${esc(c.category)}</strong></td>
        <td>${c.n} / ${c.total}</td>
        <td>${fmtNum(c.metrics?.object?.raw_total?.mean, 5)}</td>
        <td>${fmtNum(c.metrics?.object?.raw_mean?.mean, 4)}</td>
        <td>${fmtNum(c.metrics?.object?.inliers_total?.mean, 5)}</td>
        <td>${fmtNum(c.metrics?.object?.reconstructed_total?.mean, 5)}</td>
        <td>${fmtNum(c.metrics?.object?.unique_3d?.mean, 5)}</td>
      </tr>
    `).join("");
  };

  const renderGrid = () => {
    const cat = $("#f60-cat-filter").value;
    const q = $("#f60-search").value.trim().toLowerCase();
    const list = data.cases.filter((c) => (!cat || c.category === cat) && (!q || c.case.toLowerCase().includes(q)));
    $("#f60-grid").innerHTML = list.map((c) => `
      <div class="f60-card" title="${esc(c.case)} (${esc(c.category)})">
        ${c.thumbnail ? `<img src="${esc(c.thumbnail)}" alt="${esc(c.case)}" loading="lazy" />` : ""}
        <strong>${esc(c.case)}</strong>
        <small>${esc(c.category)} · ${c.metrics ? `${Math.round(c.metrics.object.raw_total).toLocaleString("en-US")} obj obs` : `${c.status.masks_done || 0}/60 masks`}</small>
      </div>
    `).join("");
  };

  $("#f60-metric").addEventListener("change", renderCats);
  $("#f60-inc-rev").addEventListener("change", (e) => { includeReview = e.target.checked; renderCats(); });
  $("#f60-cat-filter").addEventListener("change", renderGrid);
  $("#f60-search").addEventListener("input", renderGrid);
  renderCats();
  renderGrid();
}

/* ---------- Boot ---------- */
async function boot() {
  const catalog = await fetch("./data/showcase-catalog.json?v=paper-v3", { cache: "no-cache" }).then((r) => r.json());
  initGallerySection(catalog);
  await Promise.all([
    initHeroSection(catalog),
    initEvalSection(),
    initNvsSection(),
    initFeaturesSection(),
  ]);
}
boot();
