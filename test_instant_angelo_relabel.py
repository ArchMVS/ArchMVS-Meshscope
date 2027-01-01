"""Regression test for switching the Seg while retaining frame and review history."""

import json
import unittest
from pathlib import Path

import numpy as np
import trimesh

import app as meshscope
from test_mesh_corrections import CorrectionApiTests


class InstantAngeloRelabelTests(unittest.TestCase):
    write_points = CorrectionApiTests.write_points
    make_evaluation = CorrectionApiTests.make_evaluation
    group = CorrectionApiTests.group
    drain = CorrectionApiTests.drain
    submit = CorrectionApiTests.submit
    finish = CorrectionApiTests.finish

    def setUp(self):
        CorrectionApiTests.setUp(self)
        destination = self.root / "exp" / "case" / "colmap" / "instant_angelo" / "frames_100"
        destination.parent.mkdir(parents=True)
        self.frame.rename(destination)
        self.frame = destination
        self.directory = self.frame / "evaluation"
        self.source = self.frame / "segment3d/sam2_artifact/artifact_mesh.ply"
        self.target = self.frame / "reconstruction/gt.ply"
        self.seed = np.eye(4)
        self.seed[:3, 3] = [1, 2, 3]
        (self.directory / "metrics.json").write_text(json.dumps({
            "alignment": {"transformation": self.seed.tolist()},
            "geometric": {"CD_L2": 123},
        }))
        meshscope.scan_sources(force=True)
        self.entry = self.group()
        self.gid = self.entry["id"]
        self.url = f"/api/groups/{self.gid}/mesh-corrections"
        self.context = self.client.get(self.url).json

    def test_replacement_invalidates_old_label_and_correction_and_accepts_new_label(self):
        eval_url = f"/api/groups/{self.gid}/evaluation"
        review_url = f"/api/groups/{self.gid}/alignment-review"
        old_eval = self.client.get(eval_url).json
        old_pair = old_eval["pairVersion"]
        correction = self.finish(self.submit())
        self.assertEqual(self.client.put(review_url, json={
            "status": "ok", "pairVersion": old_pair, "correctionId": correction["id"],
        }).status_code, 200)

        obj = self.frame / "segment3d" / meshscope.INSTANT_ANGELO_RELABEL / "artifact_mesh.obj"
        obj.parent.mkdir()
        original = trimesh.creation.icosphere(subdivisions=1)
        original.export(obj)
        meshscope.scan_sources(force=True)
        self.assertEqual(self.group()["id"], self.gid)
        active = next(a for a in self.group()["assets"] if a["kind"] == "post" and a["isDefault"])
        self.assertEqual(Path(active["path"]), obj)
        self.assertEqual(self.client.get(self.url).json["prediction"]["id"], active["id"])
        self.assertTrue(self.client.get(self.url).json["latest"]["stale"])

        result = self.client.get(eval_url).json
        self.assertNotEqual(result["pairVersion"], old_pair)
        self.assertEqual(result["groundTruthId"], old_eval["groundTruthId"])
        self.assertIsNone(result["metrics"])
        self.assertFalse(result["metricsAvailable"])
        self.assertEqual(result["sharedReview"]["status"], "unchecked")
        self.assertTrue(result["sharedCorrection"]["stale"])
        prediction = next(a for a in result["assets"] if a["kind"] == "eval_pred")
        self.assertEqual(Path(prediction["path"]), obj)
        metadata = meshscope.build_cache(prediction, self.config)
        _, model, _ = meshscope.cache_paths(prediction, self.config)
        cached = trimesh.load(model, force="scene")
        np.testing.assert_allclose(cached.bounds, original.bounds + self.seed[:3, 3], atol=1e-6)
        self.assertEqual(metadata["cachedFaces"], len(original.faces))

        original_dashboard = self.client.get("/api/evaluation/summary?results=original").json
        shared_dashboard = self.client.get("/api/evaluation/summary").json
        self.assertEqual(original_dashboard["stats"]["metricsFiles"], 1)
        self.assertEqual(shared_dashboard["stats"]["metricsFiles"], 0)
        self.assertEqual(shared_dashboard["sharedResults"]["pendingRelabelMetrics"], 1)
        self.assertEqual(self.client.put(review_url, json={"status": "ok", "pairVersion": old_pair}).status_code, 409)
        new_result = self.client.put(review_url, json={"status": "ok", "pairVersion": result["pairVersion"]})
        self.assertEqual(new_result.status_code, 200)
        self.assertEqual(new_result.json["status"], "ok")
        self.assertEqual(self.client.get(eval_url).json["sharedReview"]["status"], "ok")
