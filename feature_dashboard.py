"""Read-only MeshScope view of the separately running 60-frame feature pipeline.

All endpoints inherit MeshScope's existing login policy. No API key/configuration
file is exposed, and file access is restricted to enumerated result assets.
"""
from __future__ import annotations

import json
import os
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote

from flask import Blueprint, abort, jsonify, send_file

ASSET_TYPES = {
    "original": "original.webp", "annotation": "annotation.webp", "overlay": "overlay.webp",
    "mask_preview": "mask.png", "raw_features": "raw_features.webp", "geometry_features": "geometry_features.webp",
    "reconstructed_features": "reconstructed_features.webp",
}
CASE_DOWNLOADS = {"summary": "case_summary.json", "counts": "per_frame_counts.csv",
                  "tracks": "point3d_tracks.csv", "report": "case_report.md", "frames": "frames.json"}
LABELS = [("raw_total", "Total Raw Feature Observations"), ("raw_mean", "Mean Raw Features per Frame"),
          ("raw_min", "Min Raw Features per Frame"), ("raw_max", "Max Raw Features per Frame"),
          ("inliers_total", "Cumulative Geometrically Verified Inliers"), ("reconstructed_total", "Cumulative Reconstructed Feature Observations"),
          ("unique_3d", "Unique 3D Points by ID")]


def read_json(path, default=None):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return default


def register_feature_dashboard(app, root=None):
    root = Path(root or os.environ.get("MESHSCOPE_FEATURES60_ROOT", "/data2/cuihz/artifact_features60/results/ai_task_60")).resolve()
    bp = Blueprint("features60", __name__)

    def confined(path):
        resolved = path.resolve()
        if not resolved.is_relative_to(root):
            abort(404)
        return resolved

    def manifest():
        return read_json(root / "manifest.json", {"cases": [], "frame_count_per_case": 60})

    def find_case(case_id):
        case = next((c for c in manifest()["cases"] if c["case"] == case_id), None)
        if case is None:
            abort(404)
        return case, confined(root / "cases" / case_id)

    def assets_for(case_id, directory, index):
        result = {}
        base = f"/api/features60/cases/{quote(case_id, safe='')}/frames/{index}"
        for kind, suffix in ASSET_TYPES.items():
            path = confined(directory / "previews" / f"{index:04d}_{suffix}")
            if path.is_file():
                stat = path.stat()
                result[kind] = f"{base}/assets/{kind}?v={stat.st_mtime_ns}"
        if confined(directory / "masks" / f"{index:04d}.png").is_file():
            result["mask"] = f"{base}/assets/mask"
        return result

    @bp.get("/api/features60")
    def overview():
        data = manifest()
        categories = read_json(root / "category_summary.json", {"categories": [], "cases_with_statistics": 0})
        result = []
        for case in data["cases"]:
            directory = confined(root / "cases" / case["case"])
            status = read_json(directory / "status.json", {"status": "pending", "prompts_done": 0, "masks_done": 0})
            summary = read_json(directory / "case_summary.json") if status["status"] in {"complete", "needs_review"} else None
            available = sorted((directory / "previews").glob("*_overlay.webp")) if (directory / "previews").is_dir() else []
            first = int(available[0].name.split("_")[0]) if available else None
            thumbnail = assets_for(case["case"], directory, first).get("overlay") if first is not None else None
            result.append({"case": case["case"], "source_name": case["source_name"], "category": case["category"],
                           "frame_root": case["frame_root"], "source_group": case["source_group"],
                           "status": status, "metrics": summary["metrics"] if summary else None,
                           "thumbnail": thumbnail, "first_available_frame": first})
        runtime = read_json(root / "run_status.json", {"status": "not_started"})
        if runtime.get("updated_at"):
            runtime["heartbeat_age_seconds"] = max(0, (datetime.now(timezone.utc) - datetime.fromisoformat(runtime["updated_at"])).total_seconds())
        return jsonify({"cases": result, "categories": categories["categories"], "runtime": runtime,
                        "frame_count_per_case": 60, "metric_definitions": [{"id": k, "label": v} for k, v in LABELS],
                        "aggregation": {"weighting": "Equal weight per artifact; includes only cases with all 60 frames present that passed automated checks.",
                                        "range": "The range column averages each case's minimum and maximum separately.",
                                        "unique_3d": "Deduplicated by POINT3D_ID; artifact-level counts require at least one frame observation inside the mask."},
                        "updated_at": categories.get("updated_at")})

    @bp.get("/api/features60/cases/<case_id>")
    def case_detail(case_id):
        case, directory = find_case(case_id)
        jobs = read_json(directory / "frames.json", [])
        status = read_json(directory / "status.json", {"status": "pending"})
        counts = read_json(directory / "per_frame_counts.json", [])
        frames = [{"frame_index": j["frame_index"], "image": j["name"], "image_size": j["image_size"],
                   "excluded": bool(j.get("excluded")), "exclusion_reason": j.get("exclusion_reason"),
                   "assets": assets_for(case_id, directory, j["frame_index"])} for j in jobs]
        downloads = {kind: f"/api/features60/cases/{quote(case_id, safe='')}/download/{kind}"
                     for kind, name in CASE_DOWNLOADS.items() if confined(directory / name).is_file()}
        summary = read_json(directory / "case_summary.json") if status["status"] in {"complete", "needs_review"} else None
        return jsonify(case=case, status=status, summary=summary, frames=frames, counts=counts, downloads=downloads)

    @bp.get("/api/features60/cases/<case_id>/frames/<int:index>")
    def frame_detail(case_id, index):
        case, directory = find_case(case_id)
        if not 0 <= index < 60:
            abort(404)
        job = next((j for j in read_json(directory / "frames.json", []) if j["frame_index"] == index), None)
        if job is None:
            abort(404)
        prompt = read_json(directory / "prompts" / f"{index:04d}.json")
        inference = read_json(directory / "inference" / f"{index:04d}.json")
        counts = next((r for r in read_json(directory / "per_frame_counts.json", []) if r["frame_index"] == index), None)
        return jsonify(frame_index=index, image=job["name"], image_size=job["image_size"],
                       excluded=bool(job.get("excluded")), exclusion_reason=job.get("exclusion_reason"),
                       prompt=prompt, inference=inference, counts=counts, assets=assets_for(case_id, directory, index))

    @bp.get("/api/features60/cases/<case_id>/frames/<int:index>/assets/<kind>")
    def asset_file(case_id, index, kind):
        _, directory = find_case(case_id)
        if not 0 <= index < 60:
            abort(404)
        if kind == "mask":
            path = directory / "masks" / f"{index:04d}.png"
        elif kind == "prompt":
            path = directory / "prompts" / f"{index:04d}.json"
        elif kind in ASSET_TYPES:
            path = directory / "previews" / f"{index:04d}_{ASSET_TYPES[kind]}"
        else:
            abort(404)
        path = confined(path)
        if not path.is_file():
            abort(404)
        return send_file(path, conditional=True, max_age=0)

    @bp.get("/api/features60/cases/<case_id>/download/<kind>")
    def case_download(case_id, kind):
        _, directory = find_case(case_id)
        if kind not in CASE_DOWNLOADS:
            abort(404)
        path = confined(directory / CASE_DOWNLOADS[kind])
        if not path.is_file():
            abort(404)
        return send_file(path, as_attachment=True, download_name=f"{case_id}_{path.name}", conditional=True)

    @bp.get("/api/features60/download/<kind>")
    def summary_download(kind):
        name = {"cases": "all_cases.csv", "categories": "category_summary.csv"}.get(kind)
        if name is None:
            abort(404)
        path = confined(root / name)
        if not path.is_file():
            abort(404)
        return send_file(path, as_attachment=True, conditional=True)

    app.register_blueprint(bp)
