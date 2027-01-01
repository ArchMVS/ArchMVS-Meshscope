"""Run the original MVS alignment for a fixed snapshot of unchecked groups."""

import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor, as_completed
import fcntl
import json
import os
from pathlib import Path
import threading
import time
import uuid

import numpy as np

import app as meshscope
from alignment_adapter import AlignmentRunner
from mesh_corrections import CorrectionError, crop_mesh, load_triangle_mesh, validate_matrix


def write_json(path, value):
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False))
    temporary.replace(path)


class BatchAlignment:
    def __init__(self, directory, workers):
        self.directory = directory
        self.workers = workers
        self.items = json.loads((directory / "input.json").read_text())
        self.batch_id = directory.name
        self.lock = threading.RLock()
        self.states = {}
        self.corrections = meshscope.mesh_corrections
        self.runner = AlignmentRunner()
        self.results = directory / "results"
        self.results.mkdir(mode=0o700, exist_ok=True)
        with self.corrections.database() as connection:
            self.actor = connection.execute(
                "SELECT id FROM users WHERE role='admin' AND active=1 ORDER BY id LIMIT 1"
            ).fetchone()[0]
        for item in self.items:
            path = self.results / (item["groupId"] + ".json")
            self.states[item["groupId"]] = json.loads(path.read_text()) if path.exists() else {
                "groupId": item["groupId"], "status": "pending",
            }

    def update(self, group_id, **values):
        with self.lock:
            self.states[group_id].update(values, updatedAt=time.time())
            write_json(self.results / (group_id + ".json"), self.states[group_id])
            self.summary()

    def summary(self):
        counts = Counter(state["status"] for state in self.states.values())
        write_json(self.directory / "progress.json", {
            "batchId": self.batch_id,
            "total": len(self.items),
            "counts": dict(counts),
            "updatedAt": time.time(),
            "pid": os.getpid(),
        })

    def review_stamp(self, group_id):
        with self.corrections.database() as connection:
            row = connection.execute(
                "SELECT status,pair_version,updated_at,correction_id "
                "FROM shared_alignment_reviews WHERE group_id=?", (group_id,)
            ).fetchone()
        return list(row) if row else None

    def is_unchecked(self, group_id):
        records = meshscope.shared_results.reviews(group_id)
        return not records or records[0]["status"] == "unchecked" or records[0].get("stale")

    def check_input(self, item):
        group_id = item["groupId"]
        context = self.corrections.check_version(group_id, item["sourceVersion"])
        latest = self.corrections.latest_shared(group_id)
        metadata = latest["statistics"].get("automaticAlignment", {}) if latest else {}
        if metadata.get("batchId") == self.batch_id:
            return context, latest
        if (latest["id"] if latest else None) != item["expectedRevision"]:
            raise CorrectionError("A new correction revision was saved during execution", 409, "revision_changed")
        if not self.is_unchecked(group_id):
            raise CorrectionError("Review was completed during execution", 409, "review_changed")
        return context, None

    def run_one(self, item):
        group_id = item["groupId"]
        matrix_file = self.results / (group_id + ".alignment.json")
        for attempt in range(1, 4):
            try:
                context, existing = self.check_input(item)
                if existing:
                    self.update(group_id, status="done", revisionId=existing["id"], progress=100)
                    return
                review_stamp = self.review_stamp(group_id)
                self.update(group_id, status="working", attempt=attempt, progress=1, message="Loading mesh")
                if matrix_file.exists():
                    alignment = json.loads(matrix_file.read_text())
                else:
                    source = crop_mesh(load_triangle_mesh(context["prediction"]["path"]), item["cuts"])
                    initial = validate_matrix(item["matrix"])
                    source.apply_transform(initial)
                    result = self.runner.run(
                        source, context["groundTruth"]["path"], self.corrections.root,
                        uuid.uuid4().hex, 1.0,
                        lambda value, message: self.update(
                            group_id, progress=value, message=message
                        ),
                        threading.Event(),
                    )
                    if result["engine"] != "archmvs-original" or result["strength"] != 1.0:
                        raise RuntimeError("Result is not from the original method at strength 1")
                    if len(result["candidates"]) != 1:
                        raise RuntimeError("Original method did not return a unique result")
                    candidate = result["candidates"][0]
                    aligned = validate_matrix(validate_matrix(candidate["delta"]) @ initial)
                    alignment = {
                        "matrix": aligned.tolist(),
                        "diagnostics": candidate["diagnostics"],
                        "originalHashes": result["originalHashes"],
                        "sourceVersion": item["sourceVersion"],
                    }
                    write_json(matrix_file, alignment)
                    del source
                if alignment["sourceVersion"] != item["sourceVersion"]:
                    raise RuntimeError("Cached result mesh version mismatch")
                context, existing = self.check_input(item)
                if existing:
                    self.update(group_id, status="done", revisionId=existing["id"], progress=100)
                    return
                job_id = uuid.uuid4().hex
                with self.corrections.lock:
                    self.corrections.jobs[job_id] = {
                        "id": job_id, "userId": self.actor, "groupId": group_id,
                        "kind": "save", "status": "queued",
                    }
                self.update(group_id, progress=96, message="Saving shared automatic alignment result")
                self.corrections.work(
                    job_id, self.actor, group_id, context, np.asarray(alignment["matrix"]),
                    item["cuts"], item["expectedRevision"], "save",
                    automatic_alignment={
                        "batchId": self.batch_id,
                        "strength": 1.0,
                        "engine": "archmvs-original",
                        "diagnostics": alignment["diagnostics"],
                        "originalHashes": alignment["originalHashes"],
                        "expectedReview": review_stamp,
                    },
                )
                job = self.corrections.jobs[job_id]
                if job["status"] != "done":
                    raise CorrectionError(job["message"], code=job.get("code", "save_failed"))
                record = job["result"]
                self.update(
                    group_id, status="done", progress=100, message="Replaced; evaluation queued in background",
                    revisionId=record["id"], diagnostics=alignment["diagnostics"],
                    evaluationJobId=record.get("evaluationJob", {}).get("id"),
                )
                return
            except CorrectionError as error:
                if error.code in {"source_changed", "revision_changed", "review_changed"}:
                    self.update(group_id, status="skipped", message=str(error), code=error.code)
                    return
                self.update(group_id, status="retrying", message=str(error), attempt=attempt)
            except Exception as error:
                self.update(group_id, status="retrying", message=str(error), attempt=attempt)
            time.sleep(2)
        self.update(group_id, status="error", message=self.states[group_id].get("message"))

    def run(self):
        meshscope.app.config["MESHSCOPE_EVALUATION_AUTOSTART"] = False
        meshscope.scan_sources()
        self.summary()
        with ThreadPoolExecutor(max_workers=self.workers) as executor:
            futures = [executor.submit(self.run_one, item) for item in self.items]
            for future in as_completed(futures):
                future.result()
        with self.lock:
            self.summary()
            print(json.dumps(Counter(state["status"] for state in self.states.values())), flush=True)
            return int(any(state["status"] == "error" for state in self.states.values()))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--directory", required=True, type=Path)
    parser.add_argument("--workers", type=int, default=6)
    arguments = parser.parse_args()
    os.umask(0o077)
    with (arguments.directory / "runner.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return BatchAlignment(arguments.directory, arguments.workers).run()


if __name__ == "__main__":
    raise SystemExit(main())
