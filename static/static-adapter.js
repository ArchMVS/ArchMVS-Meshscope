/* Static GitHub Pages adapter for ArchMVS MeshScope (read-only paper archive). */
(function () {
  "use strict";
  window.__MESHSCOPE_STATIC__ = true;

  const nativeFetch = window.fetch.bind(window);
  const cache = new Map();
  let groupToCase = null;
  let modelsManifest = null;
  let thumbsManifest = null;
  let lastNvsFiltered = [];

  function jsonResponse(data, status = 200) {
    return new Response(JSON.stringify(data), {
      status,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });
  }

  async function loadJson(relUrl) {
    if (!cache.has(relUrl)) {
      cache.set(
        relUrl,
        nativeFetch(relUrl).then((res) => {
          if (!res.ok) throw new Error(`Failed to load ${relUrl} (${res.status})`);
          return res.json();
        })
      );
    }
    return cache.get(relUrl);
  }

  const manifestsReady = Promise.all([
    loadJson("./data/models-manifest.json").catch(() => ({ assets: {}, corrections: {}, featuredCases: [] })),
    loadJson("./data/thumbs-manifest.json").catch(() => ({})),
  ]).then(([models, thumbs]) => {
    modelsManifest = models;
    thumbsManifest = thumbs;
    window.__meshscopeFeaturedSet = new Set((models.featuredCases || []).map((c) => c.case));
    window.__meshscopeFeaturedCases = models.featuredCases || [];
    window.__meshscopeFeaturedMap = new Map((models.featuredCases || []).map((c) => [c.case, c]));
    renderShowcaseStrip();
  });

  window.__meshscopeImageUrl = function (imageId) {
    if (thumbsManifest && thumbsManifest[imageId]) return thumbsManifest[imageId];
    return "";
  };

  async function ensureIndexMap() {
    const idx = await loadJson("./data/index.json");
    if (!groupToCase) {
      groupToCase = new Map();
      for (const g of idx.groups || []) {
        groupToCase.set(g.id, g.case);
      }
    }
    return idx;
  }

  function computeNvsStats(entries, metric, axis, paired) {
    const dims = ["pose", "method", "count"].filter((d) => d !== axis);
    const cells = new Map();
    const labels = new Set();
    for (const r of entries) {
      if (paired) labels.add(String(r[axis]));
      const m = r.metrics?.[metric];
      const val = m?.perfect ? Infinity : m?.value;
      if (val == null || r.status !== "ok") continue;
      const key = JSON.stringify([r.case, r.split, ...dims.map((d) => r[d])]);
      if (!cells.has(key)) cells.set(key, { caseName: r.case, values: new Map() });
      cells.get(key).values.set(String(r[axis]), val);
    }
    const byAxis = new Map();
    for (const { caseName, values } of cells.values()) {
      if (paired && values.size !== labels.size) continue;
      let matchAll = true;
      if (paired) {
        for (const l of labels) {
          if (!values.has(l)) {
            matchAll = false;
            break;
          }
        }
      }
      if (!matchAll) continue;
      for (const [a, v] of values.entries()) {
        if (!byAxis.has(a)) byAxis.set(a, new Map());
        const caseMap = byAxis.get(a);
        if (!caseMap.has(caseName)) caseMap.set(caseName, []);
        caseMap.get(caseName).push(v);
      }
    }
    const sortedKeys = [...byAxis.keys()].sort((a, b) =>
      axis === "count" ? Number(a) - Number(b) : a.localeCompare(b)
    );
    return sortedKeys.map((k) => {
      const caseMap = byAxis.get(k);
      let perfect = false;
      let groups = 0;
      const caseMeans = [];
      for (const vals of caseMap.values()) {
        groups += vals.length;
        if (vals.some((x) => !Number.isFinite(x))) perfect = true;
        else caseMeans.push(vals.reduce((s, x) => s + x, 0) / vals.length);
      }
      const value = perfect
        ? null
        : caseMeans.reduce((s, x) => s + x, 0) / Math.max(1, caseMeans.length);
      return { label: k, value, perfect, cases: caseMap.size, groups };
    });
  }

  function buildNvsSummaryCsv(entries, keys) {
    const headers = [
      "group", "case", "pose", "method", "count", "mode", "version", "revision",
      "deleted", "status", "registered", "initial", "replaced", "coordinate", "batch",
      ...keys.flatMap((k) => [k, `${k}_n`, `${k}_status`]),
      "gt_psnr", "gt_ssim", "gt_lpips",
    ];
    const esc = (v) => {
      const s = v == null ? "" : String(v);
      return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
    };
    const lines = [headers.map(esc).join(",")];
    for (const r of entries) {
      const row = [
        r.group, r.case, r.pose, r.method, r.count, r.mode, r.version, r.revision,
        r.deleted, r.status, r.registered, r.initial, r.replaced, r.coordinate, r.batch,
        ...keys.flatMap((k) => [r.metrics?.[k]?.value, r.metrics?.[k]?.n, r.metrics?.[k]?.status]),
        r.gt?.psnr, r.gt?.ssim, r.gt?.lpips,
      ];
      lines.push(row.map(esc).join(","));
    }
    return "\ufeff" + lines.join("\n");
  }

  async function handleApi(urlStr, init) {
    await manifestsReady;
    const url = new URL(urlStr, window.location.origin);
    const path = url.pathname;
    const params = url.searchParams;

    if (path === "/api/auth/me") {
      return jsonResponse({
        authenticated: true,
        staticMode: true,
        csrfToken: "static-readonly",
        user: {
          id: 0,
          username: "public",
          displayName: "ArchMVS Public Archive",
          role: "viewer",
          mustChangePassword: false,
        },
      });
    }

    if (path === "/api/index") {
      const idx = await ensureIndexMap();
      const cloned = structuredClone(idx);
      const countsBySource = new Map();
      for (const g of cloned.groups || []) {
        if (!countsBySource.has(g.sourceId)) countsBySource.set(g.sourceId, new Set());
        countsBySource.get(g.sourceId).add(g.case);
      }
      for (const s of cloned.sources || []) {
        const n = countsBySource.get(s.id)?.size || 0;
        s.path = `${n} artifacts`;
      }
      let readyCount = 0;
      let totalCount = 0;
      for (const g of cloned.groups || []) {
        for (const a of g.assets || []) {
          totalCount++;
          if (modelsManifest?.assets?.[a.id]) {
            a.cacheStatus = "ready";
            readyCount++;
          } else {
            a.cacheStatus = "static_omitted";
          }
        }
      }
      cloned.cache = { ready: readyCount, total: totalCount, queued: 0 };
      return jsonResponse(cloned);
    }

    if (path === "/api/evaluation/summary") {
      const scope = params.get("results") === "original" ? "original" : "shared";
      const data = structuredClone(await loadJson(`./data/eval-summary-${scope}.json`));
      if (Array.isArray(data.categories)) {
        data.categories = data.categories.filter((c) => Number(c.caseCount || 0) > 0);
      }
      return jsonResponse(data);
    }

    let m = path.match(/^\/api\/groups\/([^/]+)\/evaluation$/);
    if (m) {
      const gid = decodeURIComponent(m[1]);
      await ensureIndexMap();
      const cname = groupToCase.get(gid);
      if (!cname) return jsonResponse({ error: "Frame group not found" }, 404);
      const caseEvals = await loadJson(`./data/group-evals/${encodeURIComponent(cname)}.json`);
      const ev = caseEvals[gid];
      if (!ev) return jsonResponse({ error: "Evaluation record not found" }, 404);
      window.__meshscopeLastEval = ev;
      return jsonResponse(ev);
    }

    m = path.match(/^\/api\/groups\/([^/]+)\/poses$/);
    if (m) {
      const gid = decodeURIComponent(m[1]);
      const mmUrl = modelsManifest?.mesmeshGroups?.[gid];
      if (mmUrl) {
        const bundle = await loadJson(mmUrl);
        if (bundle.poses) return jsonResponse(bundle.poses);
      }
      return jsonResponse({ groupId: gid, count: 0, poses: [] });
    }

    m = path.match(/^\/api\/groups\/([^/]+)\/mesmesh\/(state|preview|dimensions|measurements)$/);
    if (m) {
      const gid = decodeURIComponent(m[1]);
      const action = m[2];
      const mmUrl = modelsManifest?.mesmeshGroups?.[gid];
      let reqBody = {};
      if (init?.body && typeof init.body === "string") {
        try { reqBody = JSON.parse(init.body); } catch {}
      }
      if (action === "measurements") {
        if ((init?.method || "GET").toUpperCase() === "PUT") return jsonResponse({ saved: true });
        if (mmUrl) {
          const bundle = await loadJson(mmUrl);
          return jsonResponse(bundle.measurements || { measurements: [] });
        }
        return jsonResponse({ measurements: [] });
      }
      if (action === "state") {
        if (mmUrl) {
          const bundle = await loadJson(mmUrl);
          return jsonResponse(bundle.state || { job: null, result: null });
        }
        return jsonResponse({ job: null, result: null });
      }
      if (action === "preview") {
        const aid = reqBody.assetId || reqBody.rawAssetId;
        const modelUrl =
          modelsManifest?.assets?.[`mesmesh_preview:${aid}`] ||
          modelsManifest?.assets?.[aid];
        if (modelUrl) {
          return jsonResponse({
            status: "ready",
            progress: 100,
            modelUrl,
            metadata: { key: `mm_${aid}`, staticShowcase: true },
          });
        }
        return jsonResponse(
          { error: "Mesmesh preview model is not bundled for this experiment. Select H149-3 (COLMAP · 2DGS · 100F) for interactive scale measurement." },
          404
        );
      }
      if (action === "dimensions") {
        const aid = reqBody.assetId;
        if (mmUrl) {
          const bundle = await loadJson(mmUrl);
          if (bundle.dimensions?.[aid]) return jsonResponse(bundle.dimensions[aid]);
        }
        return jsonResponse({ error: "Dimensions not precomputed" }, 404);
      }
    }

    m = path.match(/^\/api\/assets\/([^/]+)\/prepare$/);
    if (m) {
      const aid = decodeURIComponent(m[1]);
      const modelUrl = modelsManifest?.assets?.[aid];
      if (modelUrl) {
        return jsonResponse({
          id: "static_" + aid,
          status: "ready",
          progress: 100,
          modelUrl,
          metadata: { key: aid, staticShowcase: true },
        });
      }
      return jsonResponse(
        {
          error:
            "3D mesh file is not bundled in this static GitHub Pages archive (full evaluation metrics remain available). Select any [3D] featured artifact in the sidebar to inspect interactive 3D models.",
        },
        404
      );
    }

    m = path.match(/^\/api\/mesh-corrections\/([^/]+)$/);
    if (m) {
      const cid = decodeURIComponent(m[1]);
      const modelUrl = modelsManifest?.corrections?.[cid];
      if (modelUrl) {
        return jsonResponse({
          id: cid,
          statistics: { faces: 0, vertices: 0, glbBytes: 0 },
        });
      }
      return jsonResponse(
        {
          error:
            "Corrected 3D mesh is not bundled for this experiment in the static GitHub Pages archive. Switch off 'Show reviewed results' or select a [3D] featured artifact.",
        },
        404
      );
    }

    m = path.match(/^\/api\/mesh-corrections\/([^/]+)\/model$/);
    if (m) {
      const cid = decodeURIComponent(m[1]);
      const modelUrl = modelsManifest?.corrections?.[cid];
      if (modelUrl) return nativeFetch(modelUrl);
      return jsonResponse({ error: "Corrected 3D model not bundled" }, 404);
    }

    if (path === "/api/alignment-reviews") {
      return jsonResponse({ reviews: [] });
    }

    if (path === "/api/features60") {
      const data = await loadJson("./data/features60/overview.json");
      return jsonResponse(data);
    }

    m = path.match(/^\/api\/features60\/cases\/([^/]+)$/);
    if (m) {
      const cid = decodeURIComponent(m[1]);
      const data = await loadJson(`./data/features60/cases/${encodeURIComponent(cid)}.json`);
      return jsonResponse(data);
    }

    m = path.match(/^\/api\/features60\/cases\/([^/]+)\/frames\/(\d+)$/);
    if (m) {
      const cid = decodeURIComponent(m[1]);
      const idx = Number(m[2]);
      const caseData = await loadJson(`./data/features60/cases/${encodeURIComponent(cid)}.json`);
      const frameObj = (caseData.frames || []).find((f) => f.frame_index === idx) || {
        frame_index: idx,
        image: `${idx}.png`,
        image_size: null,
        excluded: false,
        exclusion_reason: null,
        assets: {},
      };
      const counts = (caseData.counts || []).find((c) => c.frame_index === idx) || null;
      return jsonResponse({
        frame_index: idx,
        image: frameObj.image,
        image_size: frameObj.image_size,
        excluded: Boolean(frameObj.excluded),
        exclusion_reason: frameObj.exclusion_reason || null,
        prompt: null,
        inference: null,
        counts,
        assets: frameObj.assets || {},
      });
    }

    if (path === "/api/nvs") {
      const mode = params.get("mode") === "original" ? "original" : "shared";
      const metric = params.get("metric") || "psnr_fg";
      const axis = params.get("axis") || "method";
      const paired = params.get("paired") !== "0";
      const raw = await loadJson(`./data/nvs-${mode}.json`);
      const filters = {
        case: params.get("case") || "",
        pose: params.get("pose") || "",
        method: params.get("method") || "",
        count: params.get("count") || "",
        origin: params.get("origin") || "",
        status: params.get("status") || "",
        group: params.get("group") || "",
      };
      const entries = (raw.entries || []).filter((r) => {
        if (filters.case && r.case !== filters.case) return false;
        if (filters.pose && r.pose !== filters.pose) return false;
        if (filters.method && r.method !== filters.method) return false;
        if (filters.count && String(r.count) !== filters.count) return false;
        if (filters.status && r.status !== filters.status) return false;
        if (filters.group && r.group !== filters.group) return false;
        if (filters.origin === "corrected" && !r.revision) return false;
        if (filters.origin === "original" && r.version !== "original") return false;
        return true;
      });
      lastNvsFiltered = { entries, keys: raw.keys || [] };
      const stats = computeNvsStats(entries, metric, axis, paired);
      return jsonResponse({
        protocol: raw.protocol,
        entries,
        keys: raw.keys,
        stats,
        cases: raw.cases,
      });
    }

    m = path.match(/^\/api\/nvs\/([^/]+)$/);
    if (m) {
      return jsonResponse(
        {
          error:
            "Per-frame 20-view render ZIPs are omitted in the static GitHub Pages archive due to repository size limits. All experiment-level NVS metrics, equal-weighted charts, and Summary CSV exports remain complete.",
        },
        409
      );
    }

    return jsonResponse({ error: `Endpoint unavailable in static archive: ${path}` }, 404);
  }

  window.fetch = function (input, init) {
    const urlStr = typeof input === "string" ? input : input?.url || "";
    let isLocalApi = false;
    try {
      const parsed = new URL(urlStr, window.location.origin);
      isLocalApi = parsed.origin === window.location.origin && parsed.pathname.startsWith("/api/");
    } catch {}
    if (isLocalApi) {
      return handleApi(urlStr, init);
    }
    return nativeFetch(input, init);
  };

  function renderShowcaseStrip() {
    const host = document.getElementById("static-showcase-strip");
    if (!host || !modelsManifest?.featuredCases?.length) return;
    const cards = modelsManifest.featuredCases
      .map((item) => {
        const thumb = `./data/features60/thumbs/${encodeURIComponent(item.case)}.webp`;
        return `<button type="button" class="showcase-card" data-case="${item.case}" data-fc="${item.frameCount}" data-pose="${item.poseSource}" data-method="${item.method || item.methods?.[0] || "2dgs"}" data-mode="${item.hasMesmesh ? "mesmesh" : "compare"}">
          <img src="${thumb}" alt="${item.case}" loading="lazy" onerror="this.style.display='none'" />
          <div class="showcase-meta">
            <span class="showcase-cat">${item.category}${item.hasMesmesh ? " · SCALE" : ""}</span>
            <strong>${item.case}</strong>
            <small>${item.frameCount}F · ${item.hasMesmesh ? "Raw vs ArchMVS + Scale" : `GT + ${item.methods.length} methods`}</small>
          </div>
        </button>`;
      })
      .join("");
    host.innerHTML = `
      <div class="showcase-head">
        <div>
          <div class="eyebrow">INTERACTIVE 3D SHOWCASE · 5 ARTIFACT CATEGORIES</div>
          <h3>Inspect Reconstructed Meshes vs. Ground Truth &amp; Metric Scale in Browser</h3>
          <p>Click any featured artifact below to orbit and compare meshes directly in Three.js. <strong>H149-3 (100F)</strong> includes full metric scale calibration (15.31 cm/unit) and interactive surface measurement. All 54 benchmark cases have full evaluation metrics in the charts and sidebar.</p>
        </div>
      </div>
      <div class="showcase-grid">${cards}</div>
    `;
    host.querySelectorAll(".showcase-card").forEach((btn) => {
      btn.addEventListener("click", () => {
        const prefer = {
          poseSource: btn.dataset.pose || "colmap",
          method: btn.dataset.method || "2dgs",
          frameCount: Number(btn.dataset.fc) || 60,
        };
        if (window.__meshscopeSelectShowcase) {
          window.__meshscopeSelectShowcase(btn.dataset.case, prefer, btn.dataset.mode || "compare");
        }
      });
    });
  }

  document.addEventListener("DOMContentLoaded", () => {
    renderShowcaseStrip();
    // Intercept metrics.json download in static mode
    const metricsBtn = document.getElementById("evaluation-metrics-download");
    if (metricsBtn) {
      metricsBtn.addEventListener("click", (ev) => {
        const data = window.__meshscopeLastEval;
        if (!data?.metrics) return;
        ev.preventDefault();
        const blob = new Blob([JSON.stringify(data.metrics, null, 2)], { type: "application/json" });
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = `${data.groupId || "metrics"}_metrics.json`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 2000);
      });
    }
    // Intercept NVS summary CSV download in static mode
    const nvsSummaryBtn = document.getElementById("summary");
    if (nvsSummaryBtn && document.getElementById("filters")) {
      nvsSummaryBtn.addEventListener("click", (ev) => {
        ev.preventDefault();
        if (!lastNvsFiltered?.entries?.length) return;
        const csv = buildNvsSummaryCsv(lastNvsFiltered.entries, lastNvsFiltered.keys);
        const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = "nvs_summary.csv";
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 2000);
      });
    }
  });
})();
