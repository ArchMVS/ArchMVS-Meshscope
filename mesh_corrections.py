"""Versioned, per-user mesh corrections. Source files are always read-only."""
import base64
import binascii
import hashlib
import json
import os
import re
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import trimesh
from flask import g, jsonify, request, send_file
from scipy.spatial import cKDTree
from mesh_source_archive import archive_seg

MAX_MESH_FACES = 10_000_000
# One Base64 bitset at the mesh limit takes 1,666,668 bytes, plus box cuts.
MAX_EDIT_BYTES = 2 * 1024 * 1024

SCHEMA = """CREATE TABLE IF NOT EXISTS mesh_corrections (
 id TEXT PRIMARY KEY,user_id INTEGER NOT NULL REFERENCES users(id),group_id TEXT NOT NULL,
 source_version TEXT NOT NULL,matrix_json TEXT NOT NULL,cuts_json TEXT NOT NULL,
 metrics_json TEXT NOT NULL,statistics_json TEXT NOT NULL,created_at TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS mesh_corrections_owner ON mesh_corrections(user_id,group_id,created_at);"""


class CorrectionError(Exception):
    def __init__(self, message, status=400, code="correction_error"):
        super().__init__(message)
        self.status, self.code = status, code


def validate_matrix(value):
    try:
        matrix = np.asarray(value, dtype=np.float64)
    except (ValueError, TypeError):
        raise CorrectionError("Invalid transformation matrix")
    if matrix.shape != (4, 4) or not np.isfinite(matrix).all() or not np.allclose(matrix[3], [0, 0, 0, 1], atol=1e-8):
        raise CorrectionError("Transformation matrix must be a finite 4x4 matrix")
    gram = matrix[:3, :3].T @ matrix[:3, :3]
    scale2 = float(np.trace(gram) / 3)
    if not 1e-16 < scale2 < 1e16 or np.linalg.det(matrix[:3, :3]) <= 0 or not np.allclose(gram, np.eye(3) * scale2, rtol=1e-5, atol=scale2 * 1e-5):
        raise CorrectionError("Only rotation, translation, and positive uniform scaling are supported")
    if np.max(np.abs(matrix[:3, 3])) > 1e10:
        raise CorrectionError("Translation distance is out of range")
    return matrix


def fragment_bits(cut):
    count, bits = cut.get("faceCount"), cut.get("bits")
    if type(count) is not int or not 1 < count <= MAX_MESH_FACES:
        raise CorrectionError("Invalid original face count for stray fragment mask")
    size = (count + 7) // 8
    if not isinstance(bits, str) or len(bits) != 4 * ((size + 2) // 3):
        raise CorrectionError("Invalid stray fragment mask length")
    try:
        raw = base64.b64decode(bits, validate=True)
    except (ValueError, binascii.Error):
        raise CorrectionError("Invalid stray fragment mask encoding") from None
    if len(raw) != size or (count % 8 and raw[-1] >> (count % 8)) or not any(raw):
        raise CorrectionError("Stray fragment mask is empty or out of mesh bounds")
    return raw


def validate_cuts(value):
    if not isinstance(value, list) or len(value) > 65:
        raise CorrectionError("At most 64 box selections and 1 stray fragment mask are supported")
    cuts = []
    has_fragments = False
    for item in value:
        if isinstance(item, dict) and item.get("kind") == "fragments":
            if has_fragments or set(item) != {"kind", "faceCount", "bits"}:
                raise CorrectionError("Duplicate or invalid stray fragment mask")
            fragment_bits(item)
            cuts.append(item.copy())
            has_fragments = True
            continue
        if len(cuts) - int(has_fragments) >= 64:
            raise CorrectionError("At most 64 box selections are supported")
        try:
            planes = np.asarray(item["planes"], dtype=np.float64)
        except (TypeError, ValueError, KeyError):
            raise CorrectionError("Invalid crop selection")
        if planes.shape != (6, 4) or not np.isfinite(planes).all() or np.max(np.abs(planes)) > 1e12:
            raise CorrectionError("Crop selection requires six finite planes")
        lengths = np.linalg.norm(planes[:, :3], axis=1)
        if np.any(lengths < 1e-12):
            raise CorrectionError("Crop planes cannot be degenerate")
        cuts.append({"planes": (planes / lengths[:, None]).tolist()})
    return cuts


def load_triangle_mesh(path):
    loaded = trimesh.load(path, force="scene", process=False)
    meshes = [mesh for mesh in loaded.dump() if isinstance(mesh, trimesh.Trimesh) and len(mesh.faces)]
    if not meshes:
        raise CorrectionError("Source file contains no editable triangle mesh", 422)
    mesh = trimesh.util.concatenate(meshes)
    if len(mesh.faces) > MAX_MESH_FACES or not np.isfinite(mesh.vertices).all():
        raise CorrectionError("Mesh is too large or contains invalid coordinates", 422)
    try:
        if mesh.visual.kind == "texture":
            mesh.visual = mesh.visual.to_color()
    except Exception:
        pass
    return mesh


def crop_mesh(mesh, cuts):
    # Both kinds of cut refer to the original, lossless Seg in dump() order.
    keep = np.ones(len(mesh.faces), dtype=bool)
    for cut in cuts:
        if cut.get("kind") == "fragments":
            if cut["faceCount"] != len(keep):
                raise CorrectionError("Stray fragment mask does not match the source mesh. Please reopen the editor.", 409, "source_changed")
            bits = np.frombuffer(fragment_bits(cut), dtype=np.uint8)
            keep &= np.unpackbits(bits, count=len(keep), bitorder="little") == 0
            continue
        centers = np.asarray(mesh.triangles_center)
        planes = np.asarray(cut["planes"])
        inside = np.ones(len(centers), dtype=bool)
        for plane in planes:
            inside &= centers @ plane[:3] + plane[3] >= -1e-7
        keep &= ~inside
    if not np.any(keep):
        raise CorrectionError("No mesh faces remain after cropping. Please undo or shrink the selection.", 422)
    cropped = mesh.copy()
    cropped.update_faces(keep)
    cropped.remove_unreferenced_vertices()
    return cropped


def sample_surface(mesh, count=20000, seed=0):
    rng = np.random.default_rng(seed)
    areas = np.asarray(mesh.area_faces)
    if not np.isfinite(areas).all() or areas.sum() <= 0:
        raise CorrectionError("Mesh has no valid surface area", 422)
    indices = rng.choice(len(mesh.faces), count, p=areas / areas.sum())
    triangles = np.asarray(mesh.triangles)[indices]
    r = np.sqrt(rng.random(count)); s = rng.random(count)
    points = triangles[:, 0] * (1-r[:, None]) + triangles[:, 1] * (r*(1-s))[:, None] + triangles[:, 2] * (r*s)[:, None]
    return points, np.asarray(mesh.face_normals)[indices]


def geometric_check(source, target, count=20000):
    a, na = sample_surface(source, count, 42)
    b, nb = sample_surface(target, count, 43)
    da, ia = cKDTree(b).query(a)
    db, ib = cKDTree(a).query(b)
    diagonal = float(np.linalg.norm(target.bounds[1] - target.bounds[0]))
    threshold = max(diagonal * .01, 1e-9)
    precision, recall = float(np.mean(da < threshold)), float(np.mean(db < threshold))
    return {"geometric": {"CD_L2": float(np.mean(da**2) + np.mean(db**2)),
            "F-Score": 2 * precision * recall / (precision + recall) if precision + recall else 0.0,
            "NC": float((np.mean(np.abs(np.sum(na * nb[ia], axis=1))) + np.mean(np.abs(np.sum(nb * na[ib], axis=1)))) / 2)},
            "configuration": {"samples": count, "fThreshold": threshold, "fThresholdFraction": .01,
                "normals": "surface-face normals", "texture": "not recomputed", "kind": "independent corrected-geometry check"}}


class MeshCorrections:
    def __init__(self, app, users, scan_sources, get_groups):
        self.app, self.users = app, users
        self.scan_sources, self.get_groups = scan_sources, get_groups
        self.executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="mesh-correction")
        self.jobs = {}; self.lock = threading.RLock()
        users.corrections = self

    @property
    def root(self):
        return Path(self.users.database_path()).parent / "mesh-corrections"

    def database(self):
        return self.users.database()

    def ensure_schema(self, c):
        c.executescript(SCHEMA)
        if hasattr(self,"evaluations"): self.evaluations.ensure_schema(c)

    def context(self, group_id):
        self.scan_sources()
        group = self.get_groups().get(group_id)
        if not group:
            raise CorrectionError("Experiment was moved or deleted. Please rescan.", 404)
        def pick(kind):
            choices = [a for a in group["assets"] if a["kind"] == kind]
            return next((a for a in choices if a.get("isDefault")), choices[0] if choices else None)
        prediction, target = pick("post"), pick("gt")
        if not prediction or not target:
            return {"available": False, "groupId": group_id, "reason": "Requires both original segmented (Seg) and GT meshes"}
        matrix = None
        path = Path(group["path"]) / "evaluation/metrics.json"
        try:
            if path.stat().st_size <= 4 * 1024 * 1024:
                matrix = validate_matrix(json.loads(path.read_text(encoding="utf-8-sig")).get("alignment", {}).get("transformation")).tolist()
        except (OSError, ValueError, TypeError, CorrectionError):
            pass
        signatures = []
        for asset in (prediction, target):
            try:
                stat = Path(asset["path"]).stat()
            except OSError:
                raise CorrectionError("Source mesh file does not exist. Please rescan.", 409, "source_changed")
            signatures.append([asset["id"], stat.st_size, stat.st_mtime_ns])
        version = hashlib.sha256(json.dumps([signatures, matrix]).encode()).hexdigest()
        return {"available": True, "groupId": group_id, "prediction": prediction, "groundTruth": target,
                "sourceVersion": version, "initialMatrix": matrix}

    def record_json(self, row, include_evaluation=True):
        record = {"id": row["id"], "userId": row["user_id"], "groupId": row["group_id"],
                "sourceVersion": row["source_version"], "matrix": json.loads(row["matrix_json"]),
                "cuts": json.loads(row["cuts_json"]), "metrics": json.loads(row["metrics_json"]),
                "statistics": json.loads(row["statistics_json"]), "createdAt": row["created_at"],
                "modelUrl": f'/api/mesh-corrections/{row["id"]}/model', "downloadUrl": f'/api/mesh-corrections/{row["id"]}/download'}
        if record["statistics"].get("originalSeg"):
            record["originalSegUrl"] = f'/api/mesh-corrections/{row["id"]}/original-seg'
        if include_evaluation and hasattr(self,"evaluations"):
            record["evaluationJob"] = self.evaluations.latest_job(row["id"])
            evaluation = self.evaluations.latest(row["id"])
            if evaluation:
                record["quickMetrics"] = record["metrics"]
                record["metrics"] = evaluation["metrics"]
                record["evaluation"] = {k:v for k,v in evaluation.items() if k!="metrics"}
        return record

    def latest(self, user_id, group_id):
        with self.database() as c:
            self.ensure_schema(c)
            row = c.execute("SELECT * FROM mesh_corrections WHERE user_id=? AND group_id=? ORDER BY created_at DESC,id DESC LIMIT 1", (user_id, group_id)).fetchone()
            return self.record_json(row) if row else None

    def latest_shared(self, group_id):
        with self.database() as c:
            self.ensure_schema(c)
            row=c.execute("SELECT m.*,u.display_name AS author_name FROM mesh_corrections m JOIN users u ON u.id=m.user_id WHERE m.group_id=? ORDER BY m.created_at DESC,m.id DESC LIMIT 1",(group_id,)).fetchone()
        if not row:return None
        return {**self.record_json(row),"authorName":row["author_name"]}

    def latest_for_user(self, user_id):
        with self.database() as c:
            self.ensure_schema(c)
            rows = c.execute("SELECT * FROM mesh_corrections WHERE user_id=? ORDER BY created_at,id", (user_id,)).fetchall()
        return {row["group_id"]: self.record_json(row,include_evaluation=False) for row in rows}

    def get_record(self, correction_id):
        if not re.fullmatch(r"[a-f0-9]{32}", correction_id):
            raise CorrectionError("Correction revision not found", 404)
        with self.database() as c:
            self.ensure_schema(c)
            row = c.execute("SELECT * FROM mesh_corrections WHERE id=?", (correction_id,)).fetchone()
        if not row:
            raise CorrectionError("Correction revision not found", 404)
        return row

    def files(self, user_id, group_id, revision):
        folder = self.root / f'user_{user_id}' / hashlib.sha256(group_id.encode()).hexdigest()[:24]
        return folder / (revision + ".ply"), folder / (revision + ".glb")

    def check_version(self, group_id, version):
        context = self.context(group_id)
        if not context["available"] or context["sourceVersion"] != version:
            raise CorrectionError("Source mesh or automatic alignment was updated. Please reopen the editor.", 409, "source_changed")
        return context

    def update_job(self, job_id, **values):
        with self.lock:
            self.jobs[job_id].update(values)

    def submit(self, user_id, group_id, data, kind):
        matrix = validate_matrix(data.get("matrix"))
        cuts = validate_cuts(data.get("cuts", []))
        context = self.check_version(group_id, data.get("sourceVersion"))
        expected = data.get("expectedRevision")
        latest = self.latest_shared(group_id)
        if kind == "save" and expected != (latest["id"] if latest else None):
            raise CorrectionError("Another window saved a newer revision. Please reopen before editing.", 409, "revision_changed")
        with self.lock:
            running = [j for j in self.jobs.values() if j["status"] in {"queued", "working"}]
            if any(j["userId"] == user_id and j["kind"] != "evaluate" for j in running):
                raise CorrectionError("Previous mesh processing job is still running. Please wait.", 409)
            if len(running) >= 16:
                raise CorrectionError("Processing queue is temporarily full. Please retry later.", 429)
            job_id = uuid.uuid4().hex
            self.jobs[job_id] = {"id": job_id, "userId": user_id, "groupId": group_id, "kind": kind, "status": "queued", "progress": 0, "message": "Queued for processing", "createdAt": time.time()}
            # Finished jobs contain only metadata; retain a bounded polling history.
            old = [key for key, value in self.jobs.items() if value["status"] in {"done", "error"}]
            for key in old[:-128]: self.jobs.pop(key, None)
        self.executor.submit(self.work, job_id, user_id, group_id, context, matrix, cuts, expected, kind)
        return dict(self.jobs[job_id])

    def work(self, job_id, user_id, group_id, context, matrix, cuts, expected, kind, automatic_alignment=None):
        paths = []
        try:
            self.update_job(job_id, status="working", progress=10, message="Loading full Seg" if kind=="save" else "Loading full Seg and GT")
            self.check_version(group_id, context["sourceVersion"])
            source = load_triangle_mesh(context["prediction"]["path"])
            original_faces = len(source.faces)
            source = crop_mesh(source, cuts)
            source.apply_transform(matrix)
            if kind == "refine":
                target = load_triangle_mesh(context["groundTruth"]["path"])
                self.update_job(job_id, progress=45, message="Running fine alignment near current pose")
                import open3d as o3d
                a, _ = sample_surface(source, 15000, 42); b, _ = sample_surface(target, 20000, 43)
                pa = o3d.geometry.PointCloud(o3d.utility.Vector3dVector(a)); pb = o3d.geometry.PointCloud(o3d.utility.Vector3dVector(b))
                diagonal = max(float(np.linalg.norm(target.bounds[1]-target.bounds[0])), 1e-9)
                registration = o3d.pipelines.registration.registration_icp(pa, pb, diagonal*.03, np.eye(4),
                    o3d.pipelines.registration.TransformationEstimationPointToPoint(False),
                    o3d.pipelines.registration.ICPConvergenceCriteria(max_iteration=50))
                delta = registration.transformation
                angle = np.arccos(np.clip((np.trace(delta[:3,:3])-1)/2, -1, 1))
                if registration.fitness <= .05 or angle > np.deg2rad(25) or np.linalg.norm(delta[:3,3]) > diagonal*.25:
                    raise CorrectionError("Current pose is too far from GT. Roughly align manually first, then retry local fine alignment.", 422)
                self.check_version(group_id, context["sourceVersion"])
                self.update_job(job_id, status="done", progress=100, message="Fine alignment complete (undoable)", result={"matrix": validate_matrix(delta@matrix).tolist(), "fitness": registration.fitness, "rmse": registration.inlier_rmse})
                return
            self.update_job(job_id, progress=45, message="Saving corrected revision; evaluation will run in the background")
            metrics = {}
            self.check_version(group_id, context["sourceVersion"])
            original_seg = archive_seg(context["prediction"]["path"], self.root / "original-seg")
            revision = uuid.uuid4().hex
            ply, glb = self.files(user_id, group_id, revision)
            ply.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            self.update_job(job_id, progress=78, message="Generating corrected PLY and preview")
            for path, content in ((ply, source.export(file_type="ply")), (glb, trimesh.Scene(source).export(file_type="glb"))):
                temporary = path.with_suffix(path.suffix+".tmp")
                paths.append(temporary)
                temporary.write_bytes(content); temporary.chmod(0o600); os.replace(temporary,path); paths.append(path)
            self.check_version(group_id, context["sourceVersion"])
            statistics = {"originalFaces": original_faces, "faces": len(source.faces), "vertices": len(source.vertices), "deletedFaces": original_faces-len(source.faces), "plyBytes": ply.stat().st_size, "glbBytes": glb.stat().st_size, "originalSeg":original_seg}
            if automatic_alignment is not None:
                statistics["automaticAlignment"] = {
                    key: value for key, value in automatic_alignment.items()
                    if key != "expectedReview"
                }
            with self.database() as c:
                self.ensure_schema(c)
                c.execute("BEGIN IMMEDIATE")
                previous = c.execute("SELECT id FROM mesh_corrections WHERE group_id=? ORDER BY created_at DESC,id DESC LIMIT 1", (group_id,)).fetchone()
                if expected != (previous[0] if previous else None):
                    raise CorrectionError("Another window saved a newer revision. Please reopen.",409,"revision_changed")
                if automatic_alignment is not None and "expectedReview" in automatic_alignment:
                    review = c.execute(
                        "SELECT status,pair_version,updated_at,correction_id FROM shared_alignment_reviews WHERE group_id=?",
                        (group_id,),
                    ).fetchone()
                    current_review = list(review) if review else None
                    if current_review != automatic_alignment["expectedReview"]:
                        raise CorrectionError("Review verdict was updated; batch replacement skipped",409,"revision_changed")
                c.execute("INSERT INTO mesh_corrections VALUES(?,?,?,?,?,?,?,?,?)", (revision,user_id,group_id,context["sourceVersion"],json.dumps(matrix.tolist()),json.dumps(cuts),json.dumps(metrics),json.dumps(statistics),datetime.now(timezone.utc).isoformat()))
                if hasattr(self,"evaluations"):
                    self.evaluations.enqueue_in_transaction(c,revision)
                row = c.execute("SELECT * FROM mesh_corrections WHERE id=?",(revision,)).fetchone()
            paths = []
            if hasattr(self,"evaluations"): self.evaluations.wake()
            self.update_job(job_id,status="done",progress=100,message="Shared correction revision saved",result=self.record_json(row))
        except Exception as error:
            for path in paths:
                try: path.unlink(missing_ok=True)
                except OSError: pass
            if not isinstance(error, CorrectionError): self.app.logger.exception("Mesh correction failed")
            self.update_job(job_id,status="error",message=str(error) if isinstance(error,CorrectionError) else "Mesh processing failed. Please retry.",code=getattr(error,"code","processing_failed"))

    def register(self):
        app = self.app
        @app.after_request
        def correction_cache(response):
            if "mesh-correction" in request.path or request.path == "/api/mesh-evaluation-queue":
                response.headers["Cache-Control"] = "private, no-store"
            return response
        @app.errorhandler(CorrectionError)
        def correction_error(error):
            return jsonify(error=str(error),code=error.code),error.status

        @app.get("/api/groups/<group_id>/mesh-corrections")
        def correction_context(group_id):
            user_id = g.account["id"]
            if request.args.get("userId"):
                try: user_id = int(request.args["userId"])
                except ValueError: raise CorrectionError("Invalid user")
                if user_id != g.account["id"] and g.account["role"] != "admin": raise CorrectionError("Not authorized to view other users' corrections",403)
            context = self.context(group_id)
            latest = self.latest(user_id,group_id) if request.args.get("userId") else self.latest_shared(group_id)
            if latest: latest["stale"] = latest["sourceVersion"] != context.get("sourceVersion")
            return jsonify(**context,latest=latest,readOnly=bool(request.args.get("userId") and user_id != g.account["id"]),userId=user_id,shared=not bool(request.args.get("userId")))

        @app.post("/api/groups/<group_id>/mesh-corrections")
        def save_correction(group_id):
            if request.content_length and request.content_length > MAX_EDIT_BYTES: raise CorrectionError("Edit payload is too large",413)
            data = request.get_json(silent=True)
            if not isinstance(data,dict): raise CorrectionError("Request body must be a JSON object")
            return jsonify(self.submit(g.account["id"],group_id,data,"save")),202

        @app.post("/api/groups/<group_id>/mesh-corrections/refine")
        def refine_correction(group_id):
            if request.content_length and request.content_length > MAX_EDIT_BYTES: raise CorrectionError("Edit payload is too large",413)
            data = request.get_json(silent=True)
            if not isinstance(data,dict): raise CorrectionError("Request body must be a JSON object")
            return jsonify(self.submit(g.account["id"],group_id,data,"refine")),202

        @app.get("/api/mesh-correction-jobs/<job_id>")
        def correction_job(job_id):
            with self.lock: job = dict(self.jobs.get(job_id,{}))
            if not job and hasattr(self,"evaluations"): job=self.evaluations.job(job_id,include_result=True)
            if not job or (job.get("kind")!="evaluate" and job["userId"]!=g.account["id"] and g.account["role"]!="admin"): raise CorrectionError("Processing job not found; the service may have restarted. Please reopen the editor.",404)
            return jsonify(job)

        @app.get("/api/mesh-corrections/<correction_id>")
        def correction_metadata(correction_id):
            return jsonify(self.record_json(self.get_record(correction_id)))

        @app.get("/api/mesh-corrections/<correction_id>/model")
        def correction_model(correction_id):
            row=self.get_record(correction_id); _,path=self.files(row["user_id"],row["group_id"],row["id"])
            if not path.is_file(): raise CorrectionError("Corrected preview file was moved or deleted",404)
            return send_file(path,mimetype="model/gltf-binary",conditional=True,max_age=3600)

        @app.get("/api/mesh-corrections/<correction_id>/download")
        def correction_download(correction_id):
            row=self.get_record(correction_id); path,_=self.files(row["user_id"],row["group_id"],row["id"])
            if not path.is_file(): raise CorrectionError("Corrected mesh file was moved or deleted",404)
            name=re.sub(r"[^\w.-]","_",row["group_id"])+"_corrected.ply"
            return send_file(path,mimetype="application/octet-stream",as_attachment=True,download_name=name,conditional=True,max_age=0)

        @app.get("/api/mesh-corrections/<correction_id>/original-seg")
        def correction_original_seg(correction_id):
            row=self.get_record(correction_id); snapshot=json.loads(row["statistics_json"]).get("originalSeg")
            if not snapshot or not re.fullmatch(r"[a-f0-9]{64}\.(ply|obj|glb|gltf|stl|off)",snapshot.get("key","")):
                raise CorrectionError("This older correction revision has no original Seg snapshot; original experiment files can still be downloaded from the main page.",404)
            path=self.root/"original-seg"/snapshot["key"]
            if not path.is_file():raise CorrectionError("Original Seg snapshot was moved or deleted",404)
            return send_file(path,mimetype="application/octet-stream",as_attachment=True,download_name=snapshot["name"],conditional=True,max_age=0)
        return self
