#!/usr/bin/env python3
"""MeshScope: browse reconstruction experiments without moving source data."""

from __future__ import annotations

import argparse
import hashlib
import itertools
import json
import math
import multiprocessing
import os
import queue
import re
import sqlite3
import struct
import threading
import time
import traceback
import uuid
from concurrent.futures import Future, ProcessPoolExecutor
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable

import numpy as np
import trimesh
from flask import Flask, g, jsonify, request, send_file


APP_DIR = Path(__file__).resolve().parent
CONFIG_PATH = APP_DIR / "config.json"
REVIEW_DB_PATH = Path(os.environ.get("MESHSCOPE_REVIEW_DB", str(Path.home() / ".local/share/meshscope/alignment_reviews.sqlite3")))
MESH_EXTENSIONS = {".ply", ".obj", ".off", ".stl", ".glb", ".gltf"}
GT_EXTENSION_PRIORITY = {".ply": 0, ".obj": 1, ".glb": 2, ".gltf": 3, ".stl": 4, ".off": 5}
IMAGE_EXTENSIONS = {".png", ".jpg", ".jpeg", ".webp"}
FRAME_RE = re.compile(r"^frames?[_-]?(\d+)$", re.IGNORECASE)
CACHE_VERSION = "meshscope-v4"
OPENMVS_CACHE_POLICY_VERSION = "openmvs-lossless-v1"
POSTPROCESS_CACHE_POLICY_VERSION = "postprocess-lossless-v1"
EVALUATION_CACHE_POLICY_VERSION = "evaluation-lossless-v1"
EVALUATION_KINDS = {"eval_pred", "eval_gt"}
INSTANT_ANGELO_RELABEL = "sam2_artifact_ai_relabel_20261116-171723"
EVALUATION_DASHBOARD_CACHE_TTL = 3600.0
DASHBOARD_FRAMES = (20, 40, 60, 80, 100)
EVALUATION_METRICS: tuple[dict[str, Any], ...] = (
    {"id": "CD_L2", "label": "Chamfer-L2", "direction": "lower", "family": "geometry", "detectOutliers": True},
    {"id": "F-Score", "label": "F-score", "direction": "higher", "family": "geometry", "detectOutliers": True},
    {"id": "NC", "label": "Normal consistency", "direction": "higher", "family": "geometry", "detectOutliers": True},
    {"id": "psnr", "label": "PSNR", "direction": "higher", "family": "appearance", "detectOutliers": True},
    {"id": "lpips", "label": "LPIPS", "direction": "lower", "family": "appearance", "detectOutliers": True},
    {"id": "ssim", "label": "SSIM", "direction": "higher", "family": "appearance", "detectOutliers": True},
    {"id": "mask_overlap_iou", "label": "Mask overlap IoU", "direction": "higher", "family": "mask", "detectOutliers": True},
    {"id": "mask_intersection_coverage", "label": "Intersection coverage", "direction": "higher", "family": "mask", "detectOutliers": False},
    {"id": "mask_union_coverage", "label": "Union coverage", "direction": "higher", "family": "mask", "detectOutliers": False},
)

DEFAULT_CONFIG: dict[str, Any] = {
    "sources": [{"name": "Main Experiments", "path": "/data2/cuihz/exp"}],
    "gt_roots": ["/data/AI TASK"],
    "cache_dir": "/data2/cuihz/meshviz-cache",
    "auto_cache": True,
    "max_faces": 300_000,
    "max_points": 500_000,
    # OpenMVS meshes contain many open boundaries and disconnected sheets.
    # Aggressively forcing every mesh to 300k faces can collapse those sheets
    # and make intact source meshes look as if they contain large holes.
    "openmvs_full_resolution_faces": 2_000_000,
    "openmvs_min_face_retention": 1.0,
    "openmvs_boundary_weight": 100.0,
    "openmvs_cache_on_demand": True,
    "postprocess_cache_on_demand": True,
    "postprocess_names": [
        "artifact_mesh.ply",
        "artifact_mesh.obj",
        "mesh_post.ply",
        "mesh_post.obj",
        "mesh_postprocessed.ply",
        "mesh_postprocessed.obj",
        "postprocess.ply",
        "postprocess.obj",
        "postprocessed.ply",
        "postprocessed.obj",
    ],
}


app = Flask(__name__, static_folder="static", static_url_path="/static")
_registry_lock = threading.RLock()
_config_lock = threading.RLock()
_assets: dict[str, dict[str, Any]] = {}
_groups: dict[str, dict[str, Any]] = {}
_index_cache: dict[str, Any] | None = None
_index_built_at = 0.0
_evaluation_dashboard_cache: dict[str, Any] | None = None
_jobs: dict[str, dict[str, Any]] = {}
_cache_jobs: dict[str, str] = {}
_cache_queue: queue.PriorityQueue[tuple[int, int, int, int, str, dict[str, Any], dict[str, Any], str]] = queue.PriorityQueue()
_cache_sequence = itertools.count()
_cache_dispatcher: threading.Thread | None = None
_cache_dispatcher_lock = threading.Lock()
# Large PLY files can require several times their on-disk size while decimating.
# Run each cache build in a newly spawned process. Native geometry libraries can
# retain large allocations after a build; ending the process returns that memory
# to the operating system and prevents one crashed worker from poisoning later
# cache jobs.
_spawn_context = multiprocessing.get_context("spawn")


def load_config() -> dict[str, Any]:
    with _config_lock:
        if not CONFIG_PATH.exists():
            save_config(DEFAULT_CONFIG)
            return json.loads(json.dumps(DEFAULT_CONFIG))
        with CONFIG_PATH.open("r", encoding="utf-8") as handle:
            loaded = json.load(handle)
        merged = json.loads(json.dumps(DEFAULT_CONFIG))
        merged.update(loaded)
        return merged


def save_config(config: dict[str, Any]) -> None:
    CONFIG_PATH.parent.mkdir(parents=True, exist_ok=True)
    temporary = CONFIG_PATH.with_suffix(".json.tmp")
    with temporary.open("w", encoding="utf-8") as handle:
        json.dump(config, handle, ensure_ascii=False, indent=2)
        handle.write("\n")
    os.replace(temporary, CONFIG_PATH)


def stable_id(prefix: str, value: str) -> str:
    digest = hashlib.sha1(value.encode("utf-8"), usedforsecurity=False).hexdigest()[:18]
    return f"{prefix}_{digest}"


def source_id(path: Path) -> str:
    return stable_id("src", str(path.resolve()))


def human_size(size: int) -> str:
    units = ["B", "KB", "MB", "GB", "TB"]
    value = float(size)
    for unit in units:
        if value < 1024 or unit == units[-1]:
            return f"{value:.0f} {unit}" if unit == "B" else f"{value:.1f} {unit}"
        value /= 1024
    return f"{size} B"


def iter_files(root: Path, extensions: set[str]) -> Iterable[Path]:
    try:
        for dirpath, dirnames, filenames in os.walk(root):
            dirnames[:] = [name for name in dirnames if not name.startswith(".")]
            base = Path(dirpath)
            for filename in filenames:
                candidate = base / filename
                if candidate.suffix.lower() in extensions:
                    yield candidate
    except OSError:
        return


def ply_color_hint(path: Path) -> bool | None:
    try:
        with path.open("rb") as handle:
            header = handle.read(131_072)
        marker = header.find(b"end_header")
        if marker < 0:
            return None
        text = header[: marker + 10].decode("ascii", errors="ignore").lower()
        rgb = all(re.search(rf"property\s+\w+\s+{channel}\b", text) for channel in ("red", "green", "blue"))
        uv = "texture_u" in text or "texcoord" in text
        return bool(rgb or uv)
    except OSError:
        return None


def obj_color_hint(path: Path) -> bool | None:
    try:
        with path.open("r", encoding="utf-8", errors="ignore") as handle:
            for index, line in enumerate(handle):
                stripped = line.strip().lower()
                if stripped.startswith(("mtllib ", "usemtl ")):
                    return True
                if stripped.startswith("v ") and len(stripped.split()) >= 7:
                    return True
                if index >= 2_000:
                    break
        return False
    except OSError:
        return None


def color_hint(path: Path) -> bool | None:
    suffix = path.suffix.lower()
    if suffix == ".ply":
        return ply_color_hint(path)
    if suffix == ".obj":
        return obj_color_hint(path)
    if suffix in {".glb", ".gltf"}:
        return None
    return False


def classify_mesh(path: Path, config: dict[str, Any]) -> str | None:
    name = path.name.lower()
    if name in {"gt.ply", "gt.obj", "gt.glb", "gt.gltf"}:
        return "gt"

    path_tokens = {part.lower() for part in path.parts}
    if "point_cloud" in path_tokens or name in {"input.ply", "points.ply", "points3d.ply", "scene_dense.ply"}:
        return None
    return "raw"


def raw_priority(path: Path) -> int:
    name = path.name.lower()
    score = 0
    preferred = {
        # These mirror Postprocessor._resolve_mesh in archmvs.  In particular,
        # 2DGS fuse_post.ply is still a reconstruction result: it is the input
        # to the SAM2 artifact postprocess, not that postprocess's output.
        "fuse_post.ply": 220,
        "scene_dense_mesh_refine_texture_vertex_colors.ply": 215,
        "scene_dense_mesh_refine_texture.obj": 210,
        "scene_dense_mesh_refine_texture.ply": 205,
        "mesh.obj": 200,
        "scene_dense_mesh_refine.ply": 195,
        "mesh.ply": 190,
        "fuse.ply": 180,
        "scene_dense_mesh.ply": 170,
    }
    score += preferred.get(name, 0)
    if "texture_vertex_colors" in name:
        score += 25
    elif "texture" in name:
        score += 20
    if "refine" in name:
        score += 10
    iteration = re.search(r"it(\d+)-mc\d+", name)
    if iteration:
        score = max(score, 185 + int(iteration.group(1)) / 100_000)
    if "/save/" in path.as_posix():
        score -= 5
    return score


def configured_postprocess_names(config: dict[str, Any]) -> list[str]:
    """Return configured names while always recognizing canonical ArchMVS outputs."""
    names = [str(entry) for entry in config.get("postprocess_names", []) if str(entry).strip()]
    seen = {name.casefold() for name in names}
    for canonical in ("artifact_mesh.ply", "artifact_mesh.obj"):
        if canonical.casefold() not in seen:
            names.append(canonical)
            seen.add(canonical.casefold())
    return names


def post_priority(path: Path, config: dict[str, Any]) -> int:
    configured = [entry.lower() for entry in configured_postprocess_names(config)]
    try:
        return 200 - configured.index(path.name.lower())
    except ValueError:
        return 100


def mesh_label(path: Path, reconstruction_dir: Path) -> str:
    try:
        relative = path.relative_to(reconstruction_dir).as_posix()
    except ValueError:
        relative = path.name
    return relative


def discover_thumbnail(frame_dir: Path) -> tuple[Path | None, int]:
    for image_dir in (frame_dir / "images", frame_dir / "dataset" / "raw_dataset" / "images"):
        if not image_dir.is_dir():
            continue
        images = sorted(
            (path for path in image_dir.iterdir() if path.is_file() and path.suffix.lower() in IMAGE_EXTENSIONS),
            key=lambda path: natural_key(path.name),
        )
        if images:
            return images[len(images) // 2], len(images)
    return None, 0


def discover_estimage(frame_dir: Path, source_root: Path) -> Path | None:
    patterns = ("*estimage*", "*est_image*", "*estimated_image*")
    current = frame_dir
    while True:
        for pattern in patterns:
            for candidate in current.glob(pattern):
                if candidate.is_file():
                    return candidate
        if current == source_root or current.parent == current:
            break
        current = current.parent
    return None


def natural_key(value: str) -> list[Any]:
    return [int(part) if part.isdecimal() else part.lower() for part in re.split(r"(\d+)", value)]


def normalize_case_name(value: str) -> str:
    """Normalize minor naming differences between experiment and GT folders."""
    return re.sub(r"\s*-\s*", "-", value.strip()).casefold()


def gt_mesh_priority(path: Path, case_dir: Path) -> tuple[int, int, int, str]:
    relative = path.relative_to(case_dir)
    path_text = relative.as_posix().casefold()
    intermediate = int("\u8fc7\u7a0b" in path_text or "process" in path_text or "backup" in path_text)
    extension = GT_EXTENSION_PRIORITY.get(path.suffix.lower(), len(GT_EXTENSION_PRIORITY))
    return intermediate, extension, len(relative.parts), path_text


def discover_gt_meshes(config: dict[str, Any]) -> tuple[dict[str, dict[str, Any]], list[str]]:
    """Index one preferred external GT mesh for each category/case directory."""
    index: dict[str, dict[str, Any]] = {}
    errors: list[str] = []
    for configured_root in config.get("gt_roots", []):
        root = Path(str(configured_root)).expanduser()
        if not root.is_dir():
            errors.append(f"GT source unavailable: {root}")
            continue
        try:
            category_dirs = sorted((path for path in root.iterdir() if path.is_dir()), key=lambda path: natural_key(path.name))
            for category_dir in category_dirs:
                case_dirs = sorted((path for path in category_dir.iterdir() if path.is_dir()), key=lambda path: natural_key(path.name))
                for case_dir in case_dirs:
                    candidates: list[Path] = []
                    for path in iter_files(case_dir, MESH_EXTENSIONS):
                        try:
                            if path.stat().st_size >= 256:
                                candidates.append(path)
                        except OSError:
                            continue
                    if not candidates:
                        continue
                    selected = min(candidates, key=lambda path: gt_mesh_priority(path, case_dir))
                    case_key = normalize_case_name(case_dir.name)
                    entry = {
                        "case": case_dir.name,
                        "category": category_dir.name,
                        "path": str(selected),
                        "label": f"{category_dir.name}/{case_dir.name}/{selected.relative_to(case_dir).as_posix()}",
                    }
                    if case_key in index:
                        errors.append(f"Duplicate GT case, using first match: {case_dir.name} ({selected})")
                        continue
                    index[case_key] = entry
        except OSError as exc:
            errors.append(f"GT scan failed for {root}: {exc}")
    return index, errors


def discover_case_categories(config: dict[str, Any]) -> tuple[list[dict[str, Any]], dict[str, str], list[str]]:
    """Read the case taxonomy from the GT roots, including cases without a mesh."""
    categories: list[dict[str, Any]] = []
    case_lookup: dict[str, str] = {}
    errors: list[str] = []
    seen_categories: set[str] = set()
    for configured_root in config.get("gt_roots", []):
        root = Path(str(configured_root)).expanduser()
        if not root.is_dir():
            continue
        try:
            category_dirs = sorted((path for path in root.iterdir() if path.is_dir()), key=lambda path: natural_key(path.name))
            for category_dir in category_dirs:
                raw_name = category_dir.name
                category_id = re.sub(r"[^a-z0-9]+", "-", raw_name.casefold()).strip("-")
                if not category_id:
                    category_id = stable_id("category", raw_name)
                if category_id in seen_categories:
                    continue
                case_dirs = sorted((path for path in category_dir.iterdir() if path.is_dir()), key=lambda path: natural_key(path.name))
                cases = [case_dir.name for case_dir in case_dirs]
                label = re.sub(r"\s+\d+\s*$", "", raw_name).strip() or raw_name
                categories.append({"id": category_id, "label": label, "rawLabel": raw_name, "caseCount": len(cases)})
                seen_categories.add(category_id)
                for case_name in cases:
                    normalized = normalize_case_name(case_name)
                    if normalized in case_lookup:
                        errors.append(f"Duplicate case category, using first match: {case_name}")
                    else:
                        case_lookup[normalized] = category_id
        except OSError as exc:
            errors.append(f"Case category scan failed for {root}: {exc}")
    return categories, case_lookup, errors


def metric_scalar(record: Any, target: str) -> float | None:
    """Find a finite scalar metric by exact key in a nested metrics object."""
    if not isinstance(record, dict):
        return None
    if target in record:
        value = record[target]
        if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(float(value)):
            return float(value)
    for value in record.values():
        if isinstance(value, dict):
            found = metric_scalar(value, target)
            if found is not None:
                return found
    return None


def median_number(values: Iterable[float]) -> float:
    return float(np.median(np.asarray(list(values), dtype=np.float64)))


def bootstrap_median_ci(values: list[float], seed_key: str, resamples: int = 1_000) -> tuple[float, float]:
    """Deterministic case-level percentile bootstrap interval for a median."""
    if not values:
        raise ValueError("Bootstrap sample cannot be empty")
    if len(values) == 1:
        return float(values[0]), float(values[0])
    array = np.asarray(values, dtype=np.float64)
    seed = int(hashlib.sha1(seed_key.encode("utf-8"), usedforsecurity=False).hexdigest()[:16], 16)
    random = np.random.default_rng(seed)
    indices = random.integers(0, len(array), size=(resamples, len(array)))
    medians = np.median(array[indices], axis=1)
    low, high = np.quantile(medians, [0.025, 0.975])
    return float(low), float(high)


def is_dashboard_frame(frame_count: int) -> bool:
    """Keep the canonical even 20-frame cadence used by the dashboard."""
    return frame_count in DASHBOARD_FRAMES


def robust_bad_score(value: float, values: list[float], metric_id: str, direction: str) -> tuple[float, float] | None:
    """Return one-sided modified z-score and the baseline median."""
    if len(values) < 6:
        return None
    array = np.asarray(values, dtype=np.float64)
    transformed = np.log1p(np.maximum(array, 0.0)) if metric_id == "CD_L2" else array
    transformed_value = math.log1p(max(value, 0.0)) if metric_id == "CD_L2" else value
    baseline = float(np.median(transformed))
    mad = float(np.median(np.abs(transformed - baseline)))
    if mad <= max(1e-12, abs(baseline) * 1e-12):
        return None
    signed = 0.6744897501960817 * (transformed_value - baseline) / mad
    bad_score = signed if direction == "lower" else -signed
    original_baseline = math.expm1(baseline) if metric_id == "CD_L2" else baseline
    return float(bad_score), float(original_baseline)


def build_evaluation_dashboard(groups: list[dict[str, Any]], config: dict[str, Any], metric_overrides=None) -> dict[str, Any]:
    """Build method/category/frame metric series and quarantine catastrophic runs."""
    categories, case_lookup, category_errors = discover_case_categories(config)
    category_by_id = {category["id"]: category for category in categories}
    unclassified_id = "unclassified"
    buckets: dict[tuple[str, str, int], dict[str, Any]] = {}
    errors = list(category_errors)
    metrics_files = 0
    ignored_metrics_files = 0
    ignored_frames: set[int] = set()

    for group in groups:
        metrics_path = Path(group["path"]) / "evaluation" / "metrics.json"
        override=(metric_overrides or {}).get(group["id"])
        if override is None and not metrics_path.is_file():
            continue
        frame_count = int(group.get("frameCount") or 0)
        if not is_dashboard_frame(frame_count):
            ignored_metrics_files += 1
            ignored_frames.add(frame_count)
            continue
        try:
            if override is not None:
                record=override.get("metrics") or {}
                if not record:continue
            else:
                stat = metrics_path.stat()
                if stat.st_size > 4 * 1024 * 1024:
                    raise ValueError("metrics.json exceeds 4 MB")
                with metrics_path.open("r", encoding="utf-8-sig") as handle:
                    record = json.load(handle)
            if not isinstance(record, dict):
                raise ValueError("Top-level value is not a JSON object")
        except (OSError, ValueError, UnicodeError, json.JSONDecodeError) as exc:
            errors.append(f"Unable to aggregate {metrics_path}: {exc}")
            continue

        values = {
            spec["id"]: value
            for spec in EVALUATION_METRICS
            if (value := metric_scalar(record, spec["id"])) is not None
        }
        if not values:
            errors.append(f"No recognized metrics found: {metrics_path}")
            continue
        metrics_files += 1
        case_name = str(group["case"])
        case_key = normalize_case_name(case_name)
        category_id = case_lookup.get(case_key)
        # A single experiment uses dou_01 while the taxonomy calls it H316-1.
        # Keep it in the declared Dou category without pretending the identities match.
        if category_id is None and case_key.startswith("dou"):
            category_id = next((category["id"] for category in categories if category["label"].casefold().startswith("dou")), None)
        category_id = category_id or unclassified_id
        method_id = f"{group['poseSource']}+{group['method']}".casefold()
        bucket_key = (case_key, method_id, frame_count)
        bucket = buckets.setdefault(bucket_key, {
            "case": case_name,
            "caseKey": case_key,
            "categoryId": category_id,
            "methodId": method_id,
            "frame": frame_count,
            "groupIds": [],
            "sourceIds": set(),
            "metricValues": {spec["id"]: [] for spec in EVALUATION_METRICS},
        })
        bucket["groupIds"].append(group["id"])
        bucket["sourceIds"].add(group["sourceId"])
        for metric_id, value in values.items():
            bucket["metricValues"][metric_id].append(value)

    observations: list[dict[str, Any]] = []
    for bucket in buckets.values():
        values = {
            metric_id: median_number(metric_values)
            for metric_id, metric_values in bucket["metricValues"].items()
            if metric_values
        }
        observations.append({
            "case": bucket["case"],
            "caseKey": bucket["caseKey"],
            "categoryId": bucket["categoryId"],
            "methodId": bucket["methodId"],
            "frame": bucket["frame"],
            "groupId": bucket["groupIds"][0],
            "variants": len(bucket["groupIds"]),
            "sources": len(bucket["sourceIds"]),
            "values": values,
        })
    observations.sort(key=lambda item: (natural_key(item["methodId"]), item["frame"], natural_key(item["case"])))

    global_samples: dict[tuple[str, int, str], list[float]] = {}
    category_samples: dict[tuple[str, int, str, str], list[float]] = {}
    for observation in observations:
        for metric_id, value in observation["values"].items():
            global_samples.setdefault((observation["methodId"], observation["frame"], metric_id), []).append(value)
            category_samples.setdefault((observation["methodId"], observation["frame"], observation["categoryId"], metric_id), []).append(value)

    quarantined: set[tuple[str, str, int]] = set()
    outliers: list[dict[str, Any]] = []
    for observation in observations:
        triggers: list[dict[str, Any]] = []
        for spec in EVALUATION_METRICS:
            if not spec["detectOutliers"] or spec["id"] not in observation["values"]:
                continue
            metric_id = spec["id"]
            value = observation["values"][metric_id]
            # IoU is tightly clustered near one, so a merely imperfect mask can
            # have a huge MAD score. Only treat it as run-level failure when the
            # overlap itself is catastrophically low; it is always still charted.
            if metric_id == "mask_overlap_iou" and value >= 0.25:
                continue
            candidates: list[tuple[str, float, tuple[float, float] | None, int]] = []
            global_values = global_samples[(observation["methodId"], observation["frame"], metric_id)]
            category_values = category_samples[(observation["methodId"], observation["frame"], observation["categoryId"], metric_id)]
            candidates.append(("Same method / frame", 4.5, robust_bad_score(value, global_values, metric_id, spec["direction"]), len(global_values)))
            candidates.append(("Same method / frame / category", 4.0, robust_bad_score(value, category_values, metric_id, spec["direction"]), len(category_values)))
            detected = [
                (scope, result[0], result[1], sample_count)
                for scope, threshold, result, sample_count in candidates
                if result is not None and result[0] >= threshold
            ]
            if detected:
                scope, score, baseline, sample_count = max(detected, key=lambda item: item[1])
                triggers.append({
                    "metricId": metric_id,
                    "label": spec["label"],
                    "value": value,
                    "baseline": baseline,
                    "score": score,
                    "scope": scope,
                    "sampleCount": sample_count,
                    "direction": spec["direction"],
                })
        geometry_triggers = [trigger for trigger in triggers if trigger["metricId"] in {"CD_L2", "F-Score", "NC"}]
        catastrophic_geometry = any(trigger["score"] >= 10.0 for trigger in geometry_triggers)
        corroborated_geometry = len(geometry_triggers) >= 2
        if triggers and (catastrophic_geometry or corroborated_geometry):
            key = (observation["caseKey"], observation["methodId"], observation["frame"])
            quarantined.add(key)
            outliers.append({
                "case": observation["case"],
                "caseKey": observation["caseKey"],
                "categoryId": observation["categoryId"],
                "methodId": observation["methodId"],
                "frame": observation["frame"],
                "groupId": observation["groupId"],
                "triggers": sorted(triggers, key=lambda item: item["score"], reverse=True),
            })
    outliers.sort(key=lambda item: max(trigger["score"] for trigger in item["triggers"]), reverse=True)

    aggregate: dict[tuple[str, str, str, int], list[tuple[str, float]]] = {}
    balanced_panels: dict[tuple[str, str, str], dict[str, dict[int, float]]] = {}
    excluded_counts: dict[tuple[str, str, str, int], int] = {}
    for observation in observations:
        excluded = (observation["caseKey"], observation["methodId"], observation["frame"]) in quarantined
        for metric_id, value in observation["values"].items():
            key = (observation["methodId"], metric_id, observation["categoryId"], observation["frame"])
            if excluded:
                excluded_counts[key] = excluded_counts.get(key, 0) + 1
            else:
                aggregate.setdefault(key, []).append((observation["caseKey"], value))
                panel_key = (observation["methodId"], metric_id, observation["categoryId"])
                balanced_panels.setdefault(panel_key, {}).setdefault(observation["caseKey"], {})[observation["frame"]] = value

    series_buckets: dict[tuple[str, str, str], list[dict[str, Any]]] = {}
    all_keys = set(aggregate) | set(excluded_counts)
    for method_id, metric_id, category_id, frame in sorted(all_keys):
        case_values = aggregate.get((method_id, metric_id, category_id, frame), [])
        if not case_values:
            continue
        values = [value for _case, value in case_values]
        ci_low, ci_high = bootstrap_median_ci(values, f"available:{method_id}:{metric_id}:{category_id}:{frame}")
        series_buckets.setdefault((method_id, metric_id, category_id), []).append({
            "frame": frame,
            "value": median_number(values),
            "n": len(values),
            "ciLow": ci_low,
            "ciHigh": ci_high,
            "excluded": excluded_counts.get((method_id, metric_id, category_id, frame), 0),
        })
    series = [
        {"methodId": method_id, "metricId": metric_id, "categoryId": category_id, "cohort": "available", "points": points}
        for (method_id, metric_id, category_id), points in sorted(series_buckets.items())
    ]

    balanced_series: list[dict[str, Any]] = []
    for (method_id, metric_id, category_id), case_frames in sorted(balanced_panels.items()):
        complete_cases = sorted(
            case_key for case_key, frame_values in case_frames.items()
            if all(frame in frame_values for frame in DASHBOARD_FRAMES)
        )
        if not complete_cases:
            continue
        points = []
        for frame in DASHBOARD_FRAMES:
            values = [case_frames[case_key][frame] for case_key in complete_cases]
            ci_low, ci_high = bootstrap_median_ci(values, f"balanced:{method_id}:{metric_id}:{category_id}:{frame}")
            points.append({
                "frame": frame,
                "value": median_number(values),
                "n": len(values),
                "ciLow": ci_low,
                "ciHigh": ci_high,
                "excluded": excluded_counts.get((method_id, metric_id, category_id, frame), 0),
            })
        balanced_series.append({
            "methodId": method_id,
            "metricId": metric_id,
            "categoryId": category_id,
            "cohort": "balanced",
            "completeCases": len(complete_cases),
            "points": points,
        })

    observed_category_ids = {observation["categoryId"] for observation in observations}
    if unclassified_id in observed_category_ids:
        categories.append({"id": unclassified_id, "label": "Unclassified", "rawLabel": "Unclassified", "caseCount": len({observation["caseKey"] for observation in observations if observation["categoryId"] == unclassified_id})})
    for category in categories:
        category["observedCases"] = len({observation["caseKey"] for observation in observations if observation["categoryId"] == category["id"]})

    method_ids = sorted({observation["methodId"] for observation in observations}, key=natural_key)
    unclassified_cases = sorted({observation["case"] for observation in observations if observation["categoryId"] == unclassified_id}, key=natural_key)
    return {
        "builtAt": time.time(),
        "methods": [{"id": method_id, "label": method_id} for method_id in method_ids],
        "categories": categories,
        "metrics": [dict(spec) for spec in EVALUATION_METRICS],
        "series": series,
        "balancedSeries": balanced_series,
        "outliers": outliers,
        "unclassifiedCases": unclassified_cases,
        "errors": errors[:200],
        "stats": {
            "metricsFiles": metrics_files,
            "observations": len(observations),
            "cases": len({observation["caseKey"] for observation in observations}),
            "methods": len(method_ids),
            "quarantined": len(outliers),
            "quarantinedCases": len({item["caseKey"] for item in outliers}),
            "duplicateVariants": sum(max(0, observation["variants"] - 1) for observation in observations),
            "ignoredMetricsFiles": ignored_metrics_files,
            "ignoredFrames": sorted(ignored_frames),
        },
        "policy": {
            "aggregation": "Duplicate results for the same case / method / frame are first reduced by median; curve points show the median across cases in each category.",
            "frames": "Only 20 / 40 / 60 / 80 / 100 frame counts are included; odd intervals such as 10 / 30 / 50 / 70 / 90 are ignored.",
            "balanced": "Complete-case mode retains only cases where all five frame counts are present and unquarantined for the same method / category / metric.",
            "confidence": "Error bands show 95% percentile bootstrap intervals of the case-level median (1,000 resamples, fixed seed).",
            "quarantine": "Quarantines only case x method x frame observations with catastrophic geometry deviation (>=10 MAD) or at least two geometry metrics anomalous simultaneously.",
        },
    }


def evaluation_pair_version(assets: list[dict[str, Any]], stat_files: bool = False) -> str | None:
    by_kind = {asset["kind"]: asset for asset in assets if asset["kind"] in EVALUATION_KINDS}
    if set(by_kind) != EVALUATION_KINDS:
        return None
    versions = []
    for kind in ("eval_pred", "eval_gt"):
        asset = by_kind[kind]
        try:
            stat = Path(asset["path"]).stat() if stat_files else None
            size, mtime = (stat.st_size, stat.st_mtime_ns) if stat is not None else (asset["size"], asset["mtimeNs"])
        except OSError:
            return None
        if not size:
            return None
        versions.append((asset["id"], size, mtime))
        if "previewTransform" in asset:
            versions.append(asset["previewTransform"])
    return hashlib.sha256(json.dumps(versions).encode()).hexdigest()


def discover_evaluation(
    frame_dir: Path, group_id: str, relabelled_mesh: dict[str, Any] | None = None,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Discover each experiment's own evaluation folder, independently of any list."""
    directory = frame_dir / "evaluation"
    metrics_path = directory / "metrics.json"
    evaluation: dict[str, Any] = {
        "available": directory.is_dir(),
        "path": str(directory),
        "metricsAvailable": relabelled_mesh is None and metrics_path.is_file(),
        "predictionId": None,
        "groundTruthId": None,
        "pairVersion": None,
    }
    assets: list[dict[str, Any]] = []
    if relabelled_mesh is not None:
        evaluation["relabelled"] = True
        evaluation["previewNote"] = "Updated Seg - using previous alignment as preview starting point - pending re-evaluation"
    if not evaluation["available"]:
        return evaluation, assets
    for kind, field, names in (
        ("eval_pred", "predictionId", ("aligned_predict_red.ply", "aligned_predict.ply", "aligned_prediction.ply")),
        ("eval_gt", "groundTruthId", ("aligned_gt_green.ply", "aligned_gt.ply", "aligned_ground_truth.ply")),
    ):
        if kind == "eval_pred" and relabelled_mesh is not None:
            # The replacement Seg is in reconstruction coordinates. The old
            # matrix is a viewing seed; the old point cloud and scores describe
            # another mesh and must never appear as the active result.
            try:
                stat = Path(relabelled_mesh["path"]).stat()
                if stat.st_size < 256 or metrics_path.stat().st_size > 4 * 1024 * 1024:
                    continue
                record = json.loads(metrics_path.read_text(encoding="utf-8-sig"))
                matrix = validate_matrix(record["alignment"]["transformation"]).tolist()
            except (OSError, ValueError, TypeError, KeyError, CorrectionError):
                continue
            asset = {
                **relabelled_mesh,
                "id": stable_id("asset", f"relabel-preview|{relabelled_mesh['id']}"),
                "kind": kind, "label": "Updated Seg - Alignment Preview",
                "size": stat.st_size, "sizeLabel": human_size(stat.st_size),
                "mtimeNs": stat.st_mtime_ns, "lossless": True,
                "isDefault": True, "previewTransform": matrix,
            }
            assets.append(asset)
            evaluation[field] = asset["id"]
            continue
        # Keep discovery local to the evaluation directory. Paths inside an
        # arbitrary metrics JSON are informational, not file-access authority.
        path = next((directory / name for name in names if (directory / name).is_file()), None)
        if path is None:
            continue
        try:
            stat = path.stat()
        except OSError:
            continue
        if not stat.st_size:
            continue
        asset_id = stable_id("asset", str(path.resolve()))
        asset = {
            "id": asset_id, "groupId": group_id, "kind": kind,
            "label": f"evaluation/{path.name}", "name": path.name,
            "format": path.suffix.lower().lstrip("."), "size": stat.st_size,
            "sizeLabel": human_size(stat.st_size), "mtimeNs": stat.st_mtime_ns,
            "hasColor": color_hint(path), "priority": 100, "path": str(path),
            "isDefault": True, "lossless": True,
        }
        assets.append(asset)
        evaluation[field] = asset_id
    # Serialize nanosecond timestamps on the server, without JS number rounding.
    evaluation["pairVersion"] = evaluation_pair_version(assets)
    return evaluation, assets


def refresh_group_evaluation(group: dict[str, Any]) -> dict[str, Any]:
    """Refresh only a selected experiment; evaluations may appear during a run."""
    with _registry_lock:
        previous_count = len(group["assets"])
        previously_available = bool(group.get("evaluation", {}).get("available"))
        relabelled_mesh = next(
            (asset for asset in group["assets"] if asset["kind"] == "post" and asset.get("relabelled")),
            None,
        )
        evaluation, assets = discover_evaluation(Path(group["path"]), group["id"], relabelled_mesh)
        for old in group["assets"]:
            if old["kind"] in EVALUATION_KINDS:
                _assets.pop(old["id"], None)
        group["assets"] = [a for a in group["assets"] if a["kind"] not in EVALUATION_KINDS] + assets
        for asset in assets:
            _assets[asset["id"]] = asset
        group["evaluation"] = evaluation
        if _index_cache is not None:
            _index_cache["stats"]["meshes"] += len(group["assets"]) - previous_count
            _index_cache["stats"]["evaluations"] = _index_cache["stats"].get("evaluations", 0) + int(evaluation["available"]) - int(previously_available)
        return {**evaluation, "assets": assets}


def json_finite_values(value: Any) -> Any:
    """Keep NaN/Infinity diagnostics displayable without emitting invalid JSON."""
    if isinstance(value, float) and not math.isfinite(value):
        return "NaN" if math.isnan(value) else ("Infinity" if value > 0 else "-Infinity")
    if isinstance(value, dict):
        return {key: json_finite_values(item) for key, item in value.items()}
    if isinstance(value, list):
        return [json_finite_values(item) for item in value]
    return value


def scan_frame(
    source: dict[str, Any],
    root: Path,
    frame_dir: Path,
    config: dict[str, Any],
    gt_meshes: dict[str, dict[str, Any]],
) -> dict[str, Any]:
    relative = frame_dir.relative_to(root)
    parts = list(relative.parts)
    frame_index = next((i for i, part in enumerate(parts) if FRAME_RE.match(part)), len(parts) - 1)
    prefix = parts[:frame_index]
    case_name = prefix[0] if prefix else root.name
    pose_source = prefix[1] if len(prefix) > 1 else "default"
    method = prefix[2] if len(prefix) > 2 else (prefix[-1] if prefix else "reconstruction")
    source_group = next((part for part in reversed(prefix) if part.lower().startswith("source_")), "default")
    frame_match = FRAME_RE.match(frame_dir.name)
    frame_count = int(frame_match.group(1)) if frame_match else 0
    group_id = stable_id("grp", str(frame_dir.resolve()))
    reconstruction_dir = frame_dir / "reconstruction"

    candidates: list[dict[str, Any]] = []
    if reconstruction_dir.is_dir():
        for path in iter_files(reconstruction_dir, MESH_EXTENSIONS):
            kind = classify_mesh(path, config)
            if kind is None:
                continue
            try:
                stat = path.stat()
            except OSError:
                continue
            # OpenMVS can leave header-only PLY placeholders after a failed run.
            # They are not useful viewer assets and fail most geometry loaders.
            if stat.st_size < 256:
                continue
            asset_id = stable_id("asset", str(path.resolve()))
            candidate = {
                "id": asset_id,
                "groupId": group_id,
                "kind": kind,
                "method": method,
                "label": mesh_label(path, reconstruction_dir),
                "name": path.name,
                "format": path.suffix.lower().lstrip("."),
                "size": stat.st_size,
                "sizeLabel": human_size(stat.st_size),
                "mtimeNs": stat.st_mtime_ns,
                "hasColor": color_hint(path),
                "priority": raw_priority(path) if kind == "raw" else 0,
                "path": str(path),
            }
            candidates.append(candidate)
            _assets[asset_id] = candidate

    external_gt = gt_meshes.get(normalize_case_name(case_name))
    if external_gt and not any(candidate["kind"] == "gt" for candidate in candidates):
        path = Path(external_gt["path"])
        try:
            stat = path.stat()
        except OSError:
            stat = None
        if stat is not None and stat.st_size >= 256:
            # One GT mesh is shared by every reconstruction variant of a case.
            # Keep asset IDs group-specific while cache keys remain source-based.
            asset_id = stable_id("asset", f"{frame_dir.resolve()}|{path.resolve()}")
            candidate = {
                "id": asset_id,
                "groupId": group_id,
                "kind": "gt",
                "label": str(external_gt["label"]),
                "name": path.name,
                "format": path.suffix.lower().lstrip("."),
                "size": stat.st_size,
                "sizeLabel": human_size(stat.st_size),
                "mtimeNs": stat.st_mtime_ns,
                "hasColor": color_hint(path),
                "priority": 100,
                "path": str(path),
            }
            candidates.append(candidate)
            _assets[asset_id] = candidate

    relabelled_mesh = None
    post_root = frame_dir / "segment3d" / "sam2_artifact"
    post_names = configured_postprocess_names(config)
    if (
        len(relative.parts) == 4
        and pose_source in {"colmap", "vggt"}
        and method == "instant_angelo"
        and re.fullmatch(r"frames_\d+", frame_dir.name)
    ):
        replacement = frame_dir / "segment3d" / INSTANT_ANGELO_RELABEL / "artifact_mesh.obj"
        try:
            replacement_ready = replacement.is_file() and replacement.stat().st_size >= 256
        except OSError:
            replacement_ready = False
        if replacement_ready:
            post_root, post_names = replacement.parent, [replacement.name]
    if post_root.is_dir():
        seen_post_paths: set[Path] = set()
        for configured_name in post_names:
            # ArchMVS writes the artifact directly under sam2_artifact.  Do not
            # recurse into mesh_render: it can contain millions of intermediate
            # render files and is not a source of postprocessed meshes.
            path = post_root / configured_name
            if path in seen_post_paths or path.suffix.lower() not in MESH_EXTENSIONS or not path.is_file():
                continue
            seen_post_paths.add(path)
            try:
                stat = path.stat()
            except OSError:
                continue
            if stat.st_size < 256:
                continue
            asset_id = stable_id("asset", str(path.resolve()))
            candidate = {
                "id": asset_id,
                "groupId": group_id,
                "kind": "post",
                "label": mesh_label(path, frame_dir),
                "name": path.name,
                "format": path.suffix.lower().lstrip("."),
                "size": stat.st_size,
                "sizeLabel": human_size(stat.st_size),
                "mtimeNs": stat.st_mtime_ns,
                "hasColor": color_hint(path),
                "priority": post_priority(path, config),
                "path": str(path),
            }
            if post_root.name == INSTANT_ANGELO_RELABEL:
                candidate["relabelled"] = True
                relabelled_mesh = candidate
            candidates.append(candidate)
            _assets[asset_id] = candidate

    evaluation, evaluation_assets = discover_evaluation(frame_dir, group_id, relabelled_mesh)
    candidates.extend(evaluation_assets)
    for asset in evaluation_assets:
        _assets[asset["id"]] = asset

    for kind in ("raw", "post", "gt"):
        same_kind = sorted(
            (item for item in candidates if item["kind"] == kind),
            key=lambda item: (-item["priority"], natural_key(item["label"])),
        )
        if same_kind:
            same_kind[0]["isDefault"] = True

    thumbnail, image_count = discover_thumbnail(frame_dir)
    estimage = discover_estimage(frame_dir, root)
    thumbnail_id = None
    if thumbnail:
        thumbnail_id = stable_id("thumb", str(thumbnail.resolve()))
        _assets[thumbnail_id] = {"id": thumbnail_id, "kind": "image", "path": str(thumbnail)}
    estimage_id = None
    if estimage:
        estimage_id = stable_id("est", str(estimage.resolve()))
        _assets[estimage_id] = {"id": estimage_id, "kind": "image", "path": str(estimage)}

    camera_path = discover_camera_path(frame_dir)
    camera_transform = frame_dir / "segment3d" / "sam2_artifact" / "camera_world_transform.json"
    return {
        "id": group_id,
        "sourceId": source["id"],
        "sourceName": source["name"],
        "case": case_name,
        "poseSource": pose_source,
        "method": method,
        "sourceGroup": source_group,
        "frameLabel": frame_dir.name,
        "frameCount": frame_count,
        "path": str(frame_dir),
        "imageCount": image_count,
        "thumbnailId": thumbnail_id,
        "estimageId": estimage_id,
        "cameraAvailable": camera_path is not None,
        "cameraPath": str(camera_path) if camera_path else None,
        "cameraTransformPath": str(camera_transform) if camera_transform.is_file() else None,
        "evaluation": evaluation,
        "assets": sorted(candidates, key=lambda item: (item["kind"], -item["priority"], natural_key(item["label"]))),
    }


def discover_camera_path(frame_dir: Path) -> Path | None:
    json_candidates = list((frame_dir / "reconstruction").glob("**/cameras.json")) if (frame_dir / "reconstruction").is_dir() else []
    for candidate in sorted(json_candidates, key=lambda path: len(path.parts)):
        if candidate.is_file():
            return candidate
    binary_candidates = [
        frame_dir / "dataset" / "raw_dataset" / "sparse" / "0" / "images.bin",
        frame_dir / "dataset" / "raw_dataset" / "sparse" / "images.bin",
    ]
    dataset_dir = frame_dir / "dataset"
    if dataset_dir.is_dir():
        binary_candidates.extend(dataset_dir.glob("*/sparse/0/images.bin"))
        binary_candidates.extend(dataset_dir.glob("*/sparse/images.bin"))
    return next((path for path in binary_candidates if path.is_file()), None)


def scan_sources(force: bool = False) -> dict[str, Any]:
    global _index_cache, _index_built_at, _assets, _groups, _evaluation_dashboard_cache
    with _registry_lock:
        if _index_cache is not None and not force:
            return _index_cache
        _evaluation_dashboard_cache = None
        config = load_config()
        _assets = {}
        _groups = {}
        groups: list[dict[str, Any]] = []
        sources: list[dict[str, Any]] = []
        errors: list[str] = []
        gt_meshes, gt_errors = discover_gt_meshes(config)
        errors.extend(gt_errors)

        for configured in config.get("sources", []):
            root = Path(configured["path"]).expanduser()
            source = {
                "id": source_id(root),
                "name": configured.get("name") or root.name,
                "path": str(root),
                "available": root.is_dir(),
            }
            sources.append(source)
            if not root.is_dir():
                errors.append(f"Data source unavailable: {root}")
                continue
            try:
                for dirpath, dirnames, _filenames in os.walk(root):
                    dirnames[:] = [name for name in dirnames if not name.startswith(".")]
                    current = Path(dirpath)
                    if FRAME_RE.match(current.name):
                        group = scan_frame(source, root, current, config, gt_meshes)
                        if group["assets"] or group["evaluation"]["available"]:
                            groups.append(group)
                            _groups[group["id"]] = group
                        dirnames[:] = []
            except OSError as exc:
                errors.append(f"Scan failed for {root}: {exc}")

        groups.sort(
            key=lambda group: (
                natural_key(group["sourceName"]),
                natural_key(group["case"]),
                natural_key(group["poseSource"]),
                natural_key(group["method"]),
                natural_key(group["sourceGroup"]),
                group["frameCount"],
            )
        )
        case_keys = {(group["sourceId"], group["case"]) for group in groups}
        _index_built_at = time.time()
        _index_cache = {
            "sources": sources,
            "groups": groups,
            "stats": {
                "cases": len(case_keys),
                "gtCases": len(gt_meshes),
                "groups": len(groups),
                "meshes": sum(len(group["assets"]) for group in groups),
                "evaluations": sum(bool(group["evaluation"]["available"]) for group in groups),
                "builtAt": _index_built_at,
            },
            "errors": errors,
            "settings": {
                "maxFaces": config["max_faces"],
                "maxPoints": config["max_points"],
                "cacheDir": config["cache_dir"],
                "autoCache": bool(config.get("auto_cache", True)),
            },
        }
        _index_cache["cache"] = schedule_missing_caches(config)
        return _index_cache


def qvec_to_rotation(qvec: np.ndarray) -> np.ndarray:
    w, x, y, z = qvec
    return np.array(
        [
            [1 - 2 * y * y - 2 * z * z, 2 * x * y - 2 * w * z, 2 * x * z + 2 * w * y],
            [2 * x * y + 2 * w * z, 1 - 2 * x * x - 2 * z * z, 2 * y * z - 2 * w * x],
            [2 * x * z - 2 * w * y, 2 * y * z + 2 * w * x, 1 - 2 * x * x - 2 * y * y],
        ],
        dtype=np.float64,
    )


def read_exact(handle: Any, length: int) -> bytes:
    value = handle.read(length)
    if len(value) != length:
        raise EOFError("Unexpected end of COLMAP file")
    return value


def read_c_string(handle: Any, max_length: int = 16_384) -> str:
    value = bytearray()
    for _ in range(max_length):
        byte = read_exact(handle, 1)
        if byte == b"\x00":
            return value.decode("utf-8", errors="replace")
        value.extend(byte)
    raise ValueError("COLMAP image name is too long")


def parse_colmap_images(path: Path) -> list[dict[str, Any]]:
    poses: list[dict[str, Any]] = []
    with path.open("rb") as handle:
        count = struct.unpack("<Q", read_exact(handle, 8))[0]
        if count > 100_000:
            raise ValueError(f"Invalid camera count: {count}")
        for _ in range(count):
            image_id = struct.unpack("<i", read_exact(handle, 4))[0]
            qvec = np.array(struct.unpack("<dddd", read_exact(handle, 32)), dtype=np.float64)
            tvec = np.array(struct.unpack("<ddd", read_exact(handle, 24)), dtype=np.float64)
            _camera_id = struct.unpack("<i", read_exact(handle, 4))[0]
            name = read_c_string(handle)
            points_count = struct.unpack("<Q", read_exact(handle, 8))[0]
            handle.seek(points_count * 24, os.SEEK_CUR)
            rotation_cw = qvec_to_rotation(qvec)
            rotation_wc = rotation_cw.T
            position = -rotation_wc @ tvec
            poses.append(pose_record(str(image_id), name, position, rotation_wc))
    return poses


def pose_record(identifier: str, name: str, position: np.ndarray, rotation: np.ndarray) -> dict[str, Any]:
    matrix = [
        float(rotation[0, 0]), float(rotation[0, 1]), float(rotation[0, 2]), float(position[0]),
        float(rotation[1, 0]), float(rotation[1, 1]), float(rotation[1, 2]), float(position[1]),
        float(rotation[2, 0]), float(rotation[2, 1]), float(rotation[2, 2]), float(position[2]),
        0.0, 0.0, 0.0, 1.0,
    ]
    return {"id": identifier, "name": name, "position": [float(v) for v in position], "matrix": matrix}


def parse_cameras_json(path: Path) -> list[dict[str, Any]]:
    with path.open("r", encoding="utf-8") as handle:
        data = json.load(handle)
    if isinstance(data, dict):
        data = data.get("frames") or data.get("cameras") or []
    poses: list[dict[str, Any]] = []
    for index, item in enumerate(data):
        if not isinstance(item, dict):
            continue
        position = item.get("position")
        rotation = item.get("rotation")
        transform = item.get("transform_matrix")
        if transform is not None:
            transform_array = np.asarray(transform, dtype=np.float64)
            if transform_array.shape == (4, 4):
                position = transform_array[:3, 3]
                rotation = transform_array[:3, :3]
        if position is None or rotation is None:
            continue
        position_array = np.asarray(position, dtype=np.float64).reshape(3)
        rotation_array = np.asarray(rotation, dtype=np.float64).reshape(3, 3)
        poses.append(
            pose_record(
                str(item.get("id", index)),
                str(item.get("img_name") or item.get("file_path") or index),
                position_array,
                rotation_array,
            )
        )
    return poses


def apply_camera_world_transform(poses: list[dict[str, Any]], path: Path) -> list[dict[str, Any]]:
    """Map COLMAP camera centres/orientations into the exported mesh frame."""
    with path.open("r", encoding="utf-8") as handle:
        transform = json.load(handle)
    rotation = np.asarray(transform["rotation"], dtype=np.float64).reshape(3, 3)
    scale = float(transform.get("scale", 1.0))
    translation = np.asarray(transform["translation"], dtype=np.float64).reshape(3)
    transformed: list[dict[str, Any]] = []
    for pose in poses:
        matrix = np.asarray(pose["matrix"], dtype=np.float64).reshape(4, 4)
        old_rotation = matrix[:3, :3]
        old_position = matrix[:3, 3]
        transformed.append(
            pose_record(
                pose["id"],
                pose["name"],
                scale * rotation @ old_position + translation,
                rotation @ old_rotation,
            )
        )
    return transformed


def load_poses(group: dict[str, Any]) -> list[dict[str, Any]]:
    path_value = group.get("cameraPath")
    if not path_value:
        return []
    path = Path(path_value)
    is_reconstruction_json = path.name.lower() == "cameras.json" or path.suffix.lower() == ".json"
    poses = parse_cameras_json(path) if is_reconstruction_json else parse_colmap_images(path)
    transform_value = group.get("cameraTransformPath")
    # Reconstruction-produced cameras.json is already expressed in mesh space.
    # A raw COLMAP binary needs ArchMVS's optional GSDF/Instant-Angelo similarity.
    if transform_value and not is_reconstruction_json:
        poses = apply_camera_world_transform(poses, Path(transform_value))
    return poses


def cache_key(asset: dict[str, Any], config: dict[str, Any]) -> str:
    parts = [
        CACHE_VERSION,
        asset["path"],
        str(asset["mtimeNs"]),
        str(asset["size"]),
        str(config["max_faces"]),
        str(config["max_points"]),
    ]
    if is_openmvs_raw_asset(asset):
        # Keep all existing non-OpenMVS cache keys stable. Only OpenMVS raw
        # meshes need rebuilding for the topology-preserving policy.
        parts.extend(
            [
                OPENMVS_CACHE_POLICY_VERSION,
                str(config["openmvs_full_resolution_faces"]),
                str(config["openmvs_min_face_retention"]),
                str(config["openmvs_boundary_weight"]),
            ]
        )
    elif is_postprocess_asset(asset):
        parts.append(POSTPROCESS_CACHE_POLICY_VERSION)
    elif is_evaluation_asset(asset):
        parts.append(EVALUATION_CACHE_POLICY_VERSION)
    if "previewTransform" in asset:
        parts.append(json.dumps(asset["previewTransform"]))
    value = "|".join(parts)
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def cache_paths(asset: dict[str, Any], config: dict[str, Any]) -> tuple[str, Path, Path]:
    key = cache_key(asset, config)
    directory = Path(config["cache_dir"]) / key[:2] / key
    return key, directory / "model.glb", directory / "metadata.json"


def update_job(job_id: str, **values: Any) -> None:
    with _registry_lock:
        job = _jobs.get(job_id)
        if job:
            job.update(values)


def visual_colors(mesh: trimesh.Trimesh) -> np.ndarray | None:
    try:
        visual = mesh.visual
        colors_value = getattr(visual, "vertex_colors", None)
        if colors_value is None and hasattr(visual, "to_color"):
            colors_value = visual.to_color().vertex_colors
        if colors_value is None:
            return None
        colors = np.asarray(colors_value)
        if len(colors) == len(mesh.vertices) and colors.shape[1] >= 3:
            return colors.astype(np.uint8, copy=True)
    except Exception:
        return None
    return None


def is_openmvs_raw_asset(asset: dict[str, Any]) -> bool:
    return asset.get("kind") == "raw" and str(asset.get("method", "")).casefold() == "openmvs"


def is_postprocess_asset(asset: dict[str, Any]) -> bool:
    return asset.get("kind") == "post"


def is_evaluation_asset(asset: dict[str, Any]) -> bool:
    return asset.get("kind") in EVALUATION_KINDS


def cache_policy_version(asset: dict[str, Any]) -> str:
    if is_evaluation_asset(asset):
        return EVALUATION_CACHE_POLICY_VERSION
    if is_postprocess_asset(asset):
        return POSTPROCESS_CACHE_POLICY_VERSION
    if is_openmvs_raw_asset(asset):
        return OPENMVS_CACHE_POLICY_VERSION
    return CACHE_VERSION


def target_face_count(asset: dict[str, Any], config: dict[str, Any], original_faces: int) -> int:
    if is_postprocess_asset(asset) or is_evaluation_asset(asset):
        return original_faces
    if not is_openmvs_raw_asset(asset):
        return min(original_faces, max(1, int(config["max_faces"])))

    full_resolution_faces = max(1, int(config["openmvs_full_resolution_faces"]))
    retention = min(1.0, max(0.0, float(config["openmvs_min_face_retention"])))
    if original_faces <= full_resolution_faces:
        return original_faces
    return min(original_faces, max(full_resolution_faces, math.ceil(original_faces * retention)))


def simplify_mesh(
    mesh: trimesh.Trimesh,
    target_faces: int,
    boundary_weight: float | None = None,
) -> tuple[trimesh.Trimesh, bool]:
    if len(mesh.faces) <= target_faces:
        return mesh.copy(), False
    original_vertices = np.asarray(mesh.vertices)
    colors = visual_colors(mesh)
    simplified: trimesh.Trimesh
    if boundary_weight is None:
        try:
            simplified = mesh.simplify_quadric_decimation(face_count=target_faces)
        except Exception:
            boundary_weight = 1.0
    if boundary_weight is not None:
        import open3d as o3d

        open3d_mesh = o3d.geometry.TriangleMesh(
            vertices=o3d.utility.Vector3dVector(np.asarray(mesh.vertices)),
            triangles=o3d.utility.Vector3iVector(np.asarray(mesh.faces)),
        )
        simplified_o3d = open3d_mesh.simplify_quadric_decimation(
            target_faces,
            boundary_weight=float(boundary_weight),
        )
        simplified = trimesh.Trimesh(
            vertices=np.asarray(simplified_o3d.vertices),
            faces=np.asarray(simplified_o3d.triangles),
            process=False,
        )
    if colors is not None and len(simplified.vertices):
        from scipy.spatial import cKDTree

        nearest = cKDTree(original_vertices).query(np.asarray(simplified.vertices), workers=-1)[1]
        simplified.visual.vertex_colors = colors[nearest]
    return simplified, True


def flatten_scene(loaded: Any) -> list[Any]:
    if isinstance(loaded, trimesh.Scene):
        try:
            return list(loaded.dump())
        except Exception:
            return list(loaded.geometry.values())
    return [loaded]


def build_cache(asset: dict[str, Any], config: dict[str, Any]) -> dict[str, Any]:
    """Build one cache entry in a worker process and return its metadata."""
    key, model_path, metadata_path = cache_paths(asset, config)
    if model_path.is_file() and metadata_path.is_file():
        with metadata_path.open("r", encoding="utf-8") as handle:
            return json.load(handle)

    source_path = Path(asset["path"])
    loaded = trimesh.load(source_path, force="scene", process=False)
    geometries = flatten_scene(loaded)
    triangle_meshes = [geometry for geometry in geometries if isinstance(geometry, trimesh.Trimesh) and len(geometry.faces)]
    point_geometries = [geometry for geometry in geometries if hasattr(geometry, "vertices") and not (isinstance(geometry, trimesh.Trimesh) and len(geometry.faces))]

    original_faces = sum(len(mesh.faces) for mesh in triangle_meshes)
    original_vertices = sum(len(geometry.vertices) for geometry in geometries if hasattr(geometry, "vertices"))
    target_faces = target_face_count(asset, config, original_faces)
    boundary_weight = float(config["openmvs_boundary_weight"]) if is_openmvs_raw_asset(asset) else None
    output_scene = trimesh.Scene()
    preview_transform = asset.get("previewTransform")
    simplified_any = False
    has_color = False

    if triangle_meshes:
        total_faces = max(1, original_faces)
        for index, mesh in enumerate(triangle_meshes):
            allocation = min(
                len(mesh.faces),
                max(1_000, round(target_faces * len(mesh.faces) / total_faces)),
            )
            colors = visual_colors(mesh)
            has_color = has_color or colors is not None
            if colors is not None:
                mesh = mesh.copy()
                mesh.visual.vertex_colors = colors
            simplified, changed = simplify_mesh(mesh, allocation, boundary_weight=boundary_weight)
            if preview_transform is not None:
                simplified.apply_transform(np.asarray(preview_transform))
            simplified_any = simplified_any or changed
            output_scene.add_geometry(simplified, geom_name=f"mesh_{index}", node_name=f"mesh_{index}")
    elif point_geometries:
        points = np.concatenate([np.asarray(geometry.vertices) for geometry in point_geometries], axis=0)
        colors_list: list[np.ndarray] = []
        colors_valid = True
        for geometry in point_geometries:
            candidate = getattr(getattr(geometry, "visual", None), "vertex_colors", None)
            if candidate is None or len(candidate) != len(geometry.vertices):
                colors_valid = False
                break
            colors_list.append(np.asarray(candidate))
        colors = np.concatenate(colors_list, axis=0) if colors_valid and colors_list else None
        if len(points) > config["max_points"] and not is_evaluation_asset(asset):
            selection = np.linspace(0, len(points) - 1, config["max_points"], dtype=np.int64)
            points = points[selection]
            colors = colors[selection] if colors is not None else None
            simplified_any = True
        has_color = colors is not None
        output_scene.add_geometry(trimesh.points.PointCloud(points, colors=colors), geom_name="points", node_name="points")
    else:
        raise ValueError("No displayable triangle mesh or point cloud found in file")

    model_path.parent.mkdir(parents=True, exist_ok=True)
    temporary_model = model_path.with_suffix(".glb.tmp")
    temporary_metadata = metadata_path.with_suffix(".json.tmp")
    glb = output_scene.export(file_type="glb")
    cached_faces = sum(
        len(geometry.faces)
        for geometry in output_scene.geometry.values()
        if isinstance(geometry, trimesh.Trimesh)
    )
    with temporary_model.open("wb") as handle:
        handle.write(glb)
    metadata = {
        "cacheVersion": CACHE_VERSION,
        "key": key,
        "source": asset["path"],
        "sourceSize": asset["size"],
        "sourceMtimeNs": asset["mtimeNs"],
        "originalFaces": original_faces,
        "originalVertices": original_vertices,
        "cachedVertices": sum(len(geometry.vertices) for geometry in output_scene.geometry.values()),
        "originalPoints": sum(len(geometry.vertices) for geometry in point_geometries),
        "cachedPoints": sum(len(geometry.vertices) for geometry in output_scene.geometry.values() if isinstance(geometry, trimesh.points.PointCloud)),
        "targetFaces": target_faces,
        "cachedFaces": cached_faces,
        "cachedBytes": len(glb),
        "simplified": simplified_any,
        "cachePolicy": cache_policy_version(asset),
        "hasColor": has_color,
        "createdAt": time.time(),
    }
    with temporary_metadata.open("w", encoding="utf-8") as handle:
        json.dump(metadata, handle, ensure_ascii=False, indent=2)
        handle.write("\n")
    os.replace(temporary_model, model_path)
    os.replace(temporary_metadata, metadata_path)
    return metadata


def finish_cache_job(future: Future[dict[str, Any]], job_id: str, asset_id: str, key: str) -> None:
    try:
        metadata = future.result()
        with _registry_lock:
            if asset_id in _assets:
                _assets[asset_id]["cacheStatus"] = "ready"
        update_job(
            job_id,
            status="ready",
            progress=100,
            message="Cache ready",
            modelUrl=f"/api/assets/{asset_id}/model",
            metadata=metadata,
        )
    except Exception as exc:
        with _registry_lock:
            if asset_id in _assets:
                _assets[asset_id]["cacheStatus"] = "error"
        update_job(job_id, status="error", progress=100, message=str(exc), detail=traceback.format_exc(limit=8))
    finally:
        with _registry_lock:
            if _cache_jobs.get(key) == job_id:
                _cache_jobs.pop(key, None)


def cache_dispatch_loop() -> None:
    """Build caches serially, using a fresh isolated process for every asset."""
    while True:
        _trigger_priority, _kind_priority, _size, _sequence, job_id, asset, config, key = _cache_queue.get()
        try:
            with ProcessPoolExecutor(max_workers=1, mp_context=_spawn_context) as executor:
                future = executor.submit(build_cache, asset, config)
                finish_cache_job(future, job_id, asset["id"], key)
        except Exception as exc:
            with _registry_lock:
                if asset["id"] in _assets:
                    _assets[asset["id"]]["cacheStatus"] = "error"
                if _cache_jobs.get(key) == job_id:
                    _cache_jobs.pop(key, None)
            update_job(job_id, status="error", progress=100, message=str(exc), detail=traceback.format_exc(limit=8))
        finally:
            _cache_queue.task_done()


def ensure_cache_dispatcher() -> None:
    global _cache_dispatcher
    with _cache_dispatcher_lock:
        if _cache_dispatcher is not None and _cache_dispatcher.is_alive():
            return
        _cache_dispatcher = threading.Thread(target=cache_dispatch_loop, name="mesh-cache-dispatcher", daemon=True)
        _cache_dispatcher.start()


def start_cache_dispatcher_after_response() -> None:
    """Let the scan response finish before spawning the CPU-heavy worker."""
    timer = threading.Timer(2.0, ensure_cache_dispatcher)
    timer.daemon = True
    timer.start()


def enqueue_cache_job(asset: dict[str, Any], config: dict[str, Any], trigger: str) -> tuple[dict[str, Any], int]:
    """Return a cache hit or enqueue one deduplicated background build."""
    key, model_path, metadata_path = cache_paths(asset, config)
    if model_path.is_file() and metadata_path.is_file():
        try:
            with metadata_path.open("r", encoding="utf-8") as handle:
                metadata = json.load(handle)
        except Exception:
            metadata = None
        asset["cacheStatus"] = "ready"
        return (
            {
                "status": "ready",
                "progress": 100,
                "message": "Cache hit",
                "modelUrl": f"/api/assets/{asset['id']}/model",
                "metadata": metadata,
            },
            200,
        )

    with _registry_lock:
        existing_id = _cache_jobs.get(key)
        if existing_id and existing_id in _jobs:
            asset["cacheStatus"] = "queued"
            return dict(_jobs[existing_id]), 202

        job_id = uuid.uuid4().hex
        job = {
            "id": job_id,
            "assetId": asset["id"],
            "cacheKey": key,
            "trigger": trigger,
            "status": "working",
            "progress": 20,
            "message": "Optimizing in background; you can keep browsing",
            "createdAt": time.time(),
        }
        _jobs[job_id] = job
        _cache_jobs[key] = job_id
        asset["cacheStatus"] = "queued"
        trigger_priority = 0 if trigger == "viewer" else 1
        kind_priority = {"eval_pred": 0, "eval_gt": 0, "post": 1, "gt": 2, "raw": 3}.get(str(asset.get("kind")), 4)
        _cache_queue.put(
            (
                trigger_priority,
                kind_priority,
                int(asset.get("size", 0)),
                next(_cache_sequence),
                job_id,
                dict(asset),
                config,
                key,
            )
        )
        if trigger == "viewer":
            start_cache_dispatcher_after_response()
        return dict(job), 202


def schedule_missing_caches(config: dict[str, Any]) -> dict[str, Any]:
    """Queue every new or changed mesh discovered by a source scan."""
    meshes = [asset for asset in _assets.values() if asset.get("kind") != "image"]
    ready = 0
    queued = 0
    deferred = 0
    failed = 0
    auto_enabled = bool(config.get("auto_cache", True))

    for asset in meshes:
        key, model_path, metadata_path = cache_paths(asset, config)
        if model_path.is_file() and metadata_path.is_file():
            asset["cacheStatus"] = "ready"
            ready += 1
            continue
        if not auto_enabled:
            asset["cacheStatus"] = "missing"
            continue
        if is_openmvs_raw_asset(asset) and bool(config.get("openmvs_cache_on_demand", True)):
            # High-quality OpenMVS caches are substantially larger. Build only
            # the meshes a user opens instead of filling an already busy disk.
            asset["cacheStatus"] = "missing"
            deferred += 1
            continue
        if is_postprocess_asset(asset) and bool(config.get("postprocess_cache_on_demand", True)):
            # Postprocessed meshes are also lossless. Defer their larger cache
            # entries until the corresponding comparison view is opened.
            asset["cacheStatus"] = "missing"
            deferred += 1
            continue
        if is_evaluation_asset(asset):
            asset["cacheStatus"] = "missing"
            deferred += 1
            continue
        try:
            job, _status_code = enqueue_cache_job(asset, config, "scan")
            if job.get("status") == "ready":
                ready += 1
            else:
                queued += 1
        except Exception:
            asset["cacheStatus"] = "error"
            failed += 1

    if auto_enabled and queued:
        start_cache_dispatcher_after_response()

    return {
        "mode": "automatic" if auto_enabled else "on_demand",
        "total": len(meshes),
        "ready": ready,
        "queued": queued,
        "deferred": deferred,
        "failed": failed,
    }


@app.get("/")
def home() -> Any:
    return send_file(APP_DIR / "static" / "index.html")


@app.get("/api/health")
def health() -> Any:
    return jsonify({"ok": True, "service": "MeshScope", "time": time.time()})


@app.get("/api/index")
def index() -> Any:
    force = request.args.get("refresh") == "1"
    index_data = scan_sources(force=force)
    # Refresh only newly published results. Keep active review pair IDs unchanged.
    groups = []
    for group in index_data["groups"]:
        evaluation = group["evaluation"]
        if not evaluation.get("available") and (Path(group["path"]) / "evaluation").is_dir():
            refresh_group_evaluation(group)
        current = current_seg_metrics(group)
        if current:
            evaluation = dict(group["evaluation"], metricsAvailable=True,
                              previewNote="Updated Seg - evaluated with reviewed pose",
                              segSourceVersion=current[1]["configuration"]["sourceVersion"])
            group = dict(group, evaluation=evaluation)
        groups.append(group)
    return jsonify(dict(index_data, groups=groups))


@app.post("/api/sources")
def add_source() -> Any:
    global _index_cache
    payload = request.get_json(silent=True) or {}
    raw_path = str(payload.get("path", "")).strip()
    if not raw_path:
        return jsonify({"error": "Please enter a data source path"}), 400
    path = Path(raw_path).expanduser()
    if not path.is_absolute():
        return jsonify({"error": "Data source must be an absolute path"}), 400
    try:
        resolved = path.resolve(strict=True)
    except OSError:
        return jsonify({"error": f"Path does not exist: {path}"}), 404
    if not resolved.is_dir():
        return jsonify({"error": "Data source path is not a directory"}), 400

    config = load_config()
    if any(Path(entry["path"]).expanduser().resolve() == resolved for entry in config["sources"]):
        return jsonify({"error": "Data source already exists"}), 409
    config["sources"].append({"name": str(payload.get("name") or resolved.name), "path": str(resolved)})
    save_config(config)
    with _registry_lock:
        _index_cache = None
    return jsonify(scan_sources(force=True)), 201


@app.delete("/api/sources/<requested_id>")
def remove_source(requested_id: str) -> Any:
    global _index_cache
    config = load_config()
    before = len(config["sources"])
    config["sources"] = [
        entry for entry in config["sources"] if source_id(Path(entry["path"]).expanduser()) != requested_id
    ]
    if len(config["sources"]) == before:
        return jsonify({"error": "Data source not found"}), 404
    save_config(config)
    with _registry_lock:
        _index_cache = None
    return jsonify(scan_sources(force=True))


@app.get("/api/images/<image_id>")
def image(image_id: str) -> Any:
    scan_sources()
    with _registry_lock:
        item = _assets.get(image_id)
    if not item or item.get("kind") != "image":
        return jsonify({"error": "Image not found"}), 404
    path = Path(item["path"])
    if not path.is_file():
        return jsonify({"error": "Image file was moved or deleted"}), 404
    return send_file(path, conditional=True, max_age=3600)


@app.get("/api/groups/<group_id>/poses")
def poses(group_id: str) -> Any:
    scan_sources()
    with _registry_lock:
        group = _groups.get(group_id)
    if not group:
        return jsonify({"error": "Frame group not found"}), 404
    try:
        camera_poses = load_poses(group)
        return jsonify({"groupId": group_id, "count": len(camera_poses), "poses": camera_poses})
    except Exception as exc:
        return jsonify({"error": str(exc), "poses": []}), 422


def current_seg_metrics(group):
    """Read only scores tied to this Seg, its GT and the saved alignment."""
    if not group.get("evaluation", {}).get("relabelled"):
        return None
    directory = Path(group["path"]) / "evaluation" / "meshscope-seg"
    try:
        if not directory.is_dir() or directory.is_symlink():
            return None
        context = mesh_corrections.context(group["id"])
        version = context.get("sourceVersion")
        if not version or not re.fullmatch("[0-9a-f]{64}", version):
            return None
        path = directory / version / "metrics.json"
        if path.parent.is_symlink() or path.is_symlink() or not path.is_file():
            return None
        if path.stat().st_size > 4 * 1024 * 1024:
            return None
        data = json.loads(path.read_text(encoding="utf-8-sig"))
        config = data.get("configuration", {})
        if (config.get("sourceVersion") != version or config.get("groupId") != group["id"]
                or config.get("engine") != "archmvs" or config.get("autoAlignment") is not False
                or not context.get("initialMatrix") or config.get("reviewedTransformation") != context["initialMatrix"]
                or any(metric_scalar(data.get("geometric"), k) is None for k in ("CD_L2", "NC", "F-Score"))):
            return None
        return path, data
    except (OSError, AttributeError, TypeError, ValueError, CorrectionError):
        return None


@app.get("/api/groups/<group_id>/evaluation")
def group_evaluation(group_id: str) -> Any:
    scan_sources()
    with _registry_lock:
        group = _groups.get(group_id)
    if not group:
        return jsonify({"error": "Frame group not found"}), 404
    result = refresh_group_evaluation(group)
    result.update({"groupId": group_id, "metrics": None, "metricsError": None, "metricsMtimeNs": None})
    path = Path(group["path"]) / "evaluation" / "metrics.json"
    current = current_seg_metrics(group)
    if current:
        path, data = current
        result.update(metricsAvailable=True, metrics=json_finite_values(data),
                      previewNote="Updated Seg - evaluated with reviewed pose", segSourceVersion=data["configuration"]["sourceVersion"])
        try:
            result["metricsMtimeNs"] = path.stat().st_mtime_ns
        except OSError:
            pass
    elif result["metricsAvailable"]:
        try:
            stat = path.stat()
            if stat.st_size > 4 * 1024 * 1024:
                raise ValueError("metrics.json exceeds 4 MB; please download it directly")
            with path.open("r", encoding="utf-8-sig") as handle:
                metrics = json.load(handle)
            if not isinstance(metrics, dict):
                raise ValueError("Top-level value in metrics.json must be a JSON object")
            result["metrics"] = json_finite_values(metrics)
            result["metricsMtimeNs"] = stat.st_mtime_ns
        except (OSError, ValueError, UnicodeError) as exc:
            result["metricsError"] = f"Unable to read metrics.json right now (evaluation may still be writing): {exc}"
    result["sharedReview"]=next(iter(shared_results.reviews(group_id)),None)
    correction=mesh_corrections.latest_shared(group_id)
    if correction:
        try:correction["stale"]=correction["sourceVersion"]!=mesh_corrections.context(group_id).get("sourceVersion")
        except CorrectionError:correction["stale"]=True
    result["sharedCorrection"]=correction
    response = jsonify(result)
    response.headers["Cache-Control"] = "no-store"
    return response


@contextmanager
def review_database():
    REVIEW_DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(str(REVIEW_DB_PATH), timeout=10)
    connection.row_factory = sqlite3.Row
    try:
        with connection:
            connection.execute("""CREATE TABLE IF NOT EXISTS alignment_reviews (
                group_id TEXT PRIMARY KEY,
                status TEXT NOT NULL CHECK (status IN ('unchecked', 'ok', 'problem')),
                pair_version TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )""")
            yield connection
    finally:
        connection.close()


def review_record(row: Any) -> dict[str, Any]:
    return {"groupId": row["group_id"], "status": row["status"],
            "pairVersion": row["pair_version"], "updatedAt": row["updated_at"]}


@app.get("/api/alignment-reviews")
def alignment_reviews() -> Any:
    try:
        result = shared_results.for_user(g.account["id"])
    except (OSError, sqlite3.Error):
        app.logger.exception("Cannot read alignment reviews")
        return jsonify({"error": "Review records are temporarily unavailable. Please retry."}), 503
    response = jsonify(result)
    response.headers["Cache-Control"] = "no-store"
    return response


@app.put("/api/groups/<group_id>/alignment-review")
def save_alignment_review(group_id: str) -> Any:
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict) or not isinstance(payload.get("status"), str) or payload["status"] not in {"unchecked", "ok", "problem"}:
        return jsonify({"error": "Invalid review status"}), 400
    version = payload.get("pairVersion")
    if not isinstance(version, str) or not version or len(version) > 128:
        return jsonify({"error": "Missing alignment file version. Please refresh the current group."}), 400
    scan_sources()
    with _registry_lock:
        group = _groups.get(group_id)
        if not group:
            return jsonify({"error": "Frame group not found"}), 404
        current = refresh_group_evaluation(group)
        if current["pairVersion"] is None or current["pairVersion"] != version:
            return jsonify({"error": "Alignment files were updated or are missing. Please refresh the overlay and review again.", "code": "pair_changed"}), 409
        correction_id = payload.get("correctionId")
        if correction_id is not None:
            if not isinstance(correction_id,str):
                return jsonify(error="Invalid correction revision"),400
            row = mesh_corrections.get_record(correction_id)
            if row["group_id"] != group_id:
                return jsonify(error="Correction revision does not belong to the current experiment"),403
            latest=mesh_corrections.latest_shared(group_id)
            if not latest or latest["id"]!=correction_id:
                return jsonify(error="Shared correction revision was updated. Please refresh and confirm.",code="revision_changed"),409
            mesh_corrections.check_version(group_id,row["source_version"])
        try:
            result = user_access.save_review(g.account["id"], group_id, payload["status"], version, correction_id)
        except (OSError, sqlite3.Error):
            app.logger.exception("Cannot save alignment review")
            return jsonify({"error": "Failed to save review record. Please retry; current group was not changed."}), 503
    response = jsonify(result)
    response.headers["Cache-Control"] = "no-store"
    return response


@app.get("/api/groups/<group_id>/evaluation/metrics")
def evaluation_metrics_file(group_id: str) -> Any:
    scan_sources()
    with _registry_lock:
        group = _groups.get(group_id)
    if not group:
        return jsonify({"error": "Frame group not found"}), 404
    path = Path(group["path"]) / "evaluation" / "metrics.json"
    if (group["evaluation"].get("relabelled") and (path.parent / "meshscope-seg").is_dir()
            and request.args.get("results") != "original"):
        current = current_seg_metrics(group)
        if not current:
            return jsonify({"error": "Updated Seg does not have evaluation results yet"}), 404
        path = current[0]
    if not path.is_file():
        return jsonify({"error": "evaluation/metrics.json has not been generated for this experiment yet"}), 404
    try:
        return send_file(path, as_attachment=True, download_name="metrics.json", conditional=True, max_age=0)
    except FileNotFoundError:
        return jsonify({"error": "metrics.json was moved or deleted. Please refresh evaluation."}), 404
    except PermissionError:
        return jsonify({"error": "Server does not have permission to read metrics.json"}), 403


@app.get("/api/evaluation/summary")
def evaluation_summary() -> Any:
    """Return the cross-experiment Evaluation Atlas used by the homepage."""
    global _evaluation_dashboard_cache
    scan_sources()
    refresh = request.args.get("refresh") == "1"
    original=request.args.get("results")=="original"
    result_key="original" if original else shared_results.signature()
    with _registry_lock:
        groups = list(_groups.values())
    # External ArchMVS jobs publish atomically without changing correction history.
    seg_results = {}
    signature = hashlib.sha256(result_key.encode())
    for group in groups:
        if not original and group["evaluation"].get("relabelled"):
            current = current_seg_metrics(group)
            if not current:
                continue
            path, seg_results[group["id"]] = current
        else:
            path = Path(group["path"]) / "evaluation" / "metrics.json"
        try:
            signature.update(f"{group['id']}:{path}:{path.stat().st_mtime_ns}".encode())
        except OSError:
            continue
    result_key = signature.hexdigest()
    now = time.time()
    with _registry_lock:
        cached = _evaluation_dashboard_cache
        if cached is not None and cached.get("resultKey")==result_key and not refresh and now - float(cached.get("builtAt", 0.0)) < EVALUATION_DASHBOARD_CACHE_TTL:
            response = jsonify(cached)
            response.headers["Cache-Control"] = "no-store"
            return response
    overrides,shared_stats=({},dict(correctedGroups=0,pendingCorrectedMetrics=0)) if original else shared_results.metric_overrides()
    if not original:
        pending_relabels = 0
        for group in groups:
            if group["evaluation"].get("relabelled") and group["id"] not in overrides:
                record = seg_results.get(group["id"])
                overrides[group["id"]] = {"metrics": record or {}}
                pending_relabels += int(record is None)
        shared_stats["pendingRelabelMetrics"] = pending_relabels
    dashboard = build_evaluation_dashboard(groups, load_config(),overrides)
    dashboard.update(resultKey=result_key,resultScope="original" if original else "shared",sharedResults=shared_stats)
    with _registry_lock:
        _evaluation_dashboard_cache = dashboard
    response = jsonify(dashboard)
    response.headers["Cache-Control"] = "no-store"
    return response


@app.post("/api/assets/<asset_id>/prepare")
def prepare_asset(asset_id: str) -> Any:
    scan_sources()
    config = load_config()
    with _registry_lock:
        asset = _assets.get(asset_id)
        if not asset or asset.get("kind") == "image":
            return jsonify({"error": "Mesh not found"}), 404
        job, status_code = enqueue_cache_job(asset, config, "viewer")
        return jsonify(job), status_code


@app.get("/api/jobs/<job_id>")
def job_status(job_id: str) -> Any:
    with _registry_lock:
        job = _jobs.get(job_id)
        if not job:
            return jsonify({"error": "Job not found"}), 404
        return jsonify(job)


@app.get("/api/assets/<asset_id>/model")
def cached_model(asset_id: str) -> Any:
    scan_sources()
    config = load_config()
    with _registry_lock:
        asset = _assets.get(asset_id)
    if not asset or asset.get("kind") == "image":
        return jsonify({"error": "Mesh not found"}), 404
    _key, model_path, _metadata_path = cache_paths(asset, config)
    if not model_path.is_file():
        return jsonify({"error": "Cache not ready yet; please call prepare first"}), 409
    return send_file(model_path, mimetype="model/gltf-binary", conditional=True, max_age=31_536_000)


@app.get("/api/assets/<asset_id>/download")
def download_asset(asset_id: str) -> Any:
    """Stream the registered source file without conversion or cache preparation."""
    scan_sources()
    with _registry_lock:
        asset = _assets.get(asset_id)
    if not asset or asset.get("kind") == "image":
        return jsonify({"error": "Mesh not found"}), 404

    source_path = Path(asset["path"])
    if not source_path.is_file():
        return jsonify({"error": "Raw mesh file does not exist or was moved. Please rescan."}), 404
    try:
        response = send_file(
            source_path,
            mimetype="application/octet-stream",
            as_attachment=True,
            download_name=source_path.name,
            conditional=True,
            max_age=0,
        )
    except FileNotFoundError:
        return jsonify({"error": "Raw mesh file does not exist or was moved. Please rescan."}), 404
    except PermissionError:
        return jsonify({"error": "Server does not have permission to read this raw mesh file"}), 403
    response.headers["X-Content-Type-Options"] = "nosniff"
    return response


@app.errorhandler(413)
def too_large(_error: Any) -> Any:
    return jsonify({"error": "Request payload is too large"}), 413


from mesmesh_bridge import register_mesmesh
register_mesmesh(app, APP_DIR, scan_sources, lambda: _groups, lambda: _assets, load_config)
from user_tasks import UserTasks
user_access = UserTasks(app, lambda: REVIEW_DB_PATH, scan_sources, lambda: _groups, evaluation_pair_version).register()
from mesh_corrections import MeshCorrections, CorrectionError, validate_matrix
mesh_corrections = MeshCorrections(app,user_access,scan_sources,lambda:_groups).register()
from correction_evaluations import CorrectionEvaluations
correction_evaluations = CorrectionEvaluations(app,mesh_corrections).register()
from alignment_suggestions import AlignmentSuggestions
alignment_suggestions = AlignmentSuggestions(app,mesh_corrections).register()
from shared_results import SharedResults
shared_results = SharedResults(user_access,mesh_corrections)
from feature_dashboard import register_feature_dashboard
register_feature_dashboard(app)
from nvs_dashboard import register as register_nvs_dashboard
register_nvs_dashboard(app, shared_results, mesh_corrections)

@app.get("/nvs")
def nvs_page():
    return send_file(APP_DIR / "static" / "nvs.html")


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="MeshScope reconstruction viewer")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--debug", action="store_true")
    return parser.parse_args()


if __name__ == "__main__":
    arguments = parse_args()
    scan_sources(force=True)
    app.run(host=arguments.host, port=arguments.port, debug=arguments.debug, threaded=True)
