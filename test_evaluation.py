"""Evaluation discovery, incremental refresh, metrics and lossless previews."""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
import trimesh

import app as meshscope
from test_account_support import initialize_account, login_client


class EvaluationTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(prefix="meshscope-evaluation-test-")
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.config = dict(meshscope.DEFAULT_CONFIG,
                           sources=[{"name": "test", "path": str(self.root / "exp")}],
                           gt_roots=[], cache_dir=str(self.root / "cache"),
                           auto_cache=False, max_points=2, max_faces=1)
        self.addCleanup(patch.stopall)
        patch.dict(meshscope.app.config,{"MESHSCOPE_EVALUATION_AUTOSTART":False}).start()
        patch.object(meshscope, "load_config", return_value=self.config).start()
        patch.object(meshscope, "_assets", {}).start()
        patch.object(meshscope, "_groups", {}).start()
        patch.object(meshscope, "_index_cache", None).start()
        patch.object(meshscope, "REVIEW_DB_PATH", self.root / "accounts.sqlite3").start()
        self.test_account = initialize_account(meshscope)
        self.client = login_client(meshscope)
        self.frame = self.root / "exp" / "not-in-any-list" / "colmap" / "openmvs" / "source_20" / "frames_100"
        self.frame.mkdir(parents=True)

    def write_points(self, path, color=(255, 0, 0, 255)):
        path.parent.mkdir(parents=True, exist_ok=True)
        points = np.arange(30, dtype=np.float32).reshape(10, 3) + [100, -200, 300]
        cloud = trimesh.points.PointCloud(points, colors=np.tile(color, (10, 1)))
        cloud.export(path)
        return cloud

    def make_evaluation(self, frame=None):
        directory = (frame or self.frame) / "evaluation"
        self.write_points(directory / "aligned_predict_red.ply")
        self.write_points(directory / "aligned_gt_green.ply", (0, 255, 0, 255))
        (directory / "metrics.json").write_text(json.dumps({
            "geometric": {"CD_L2": 3.25, "F-Score": 0.8},
            "alignment": {"scale": 12, "aligned_predict_point_cloud": "/etc/passwd"},
        }))
        return directory

    def group(self):
        index = meshscope.scan_sources()
        return next(item for item in index["groups"] if item["path"] == str(self.frame))

    def test_scan_discovers_evaluation_only_and_both_hierarchies(self):
        self.make_evaluation()
        other = self.root / "exp" / "another-case" / "vggt" / "2dgs" / "frames_200"
        self.make_evaluation(other)
        index = meshscope.scan_sources()
        self.assertEqual(index["stats"]["groups"], 2)
        self.assertEqual(index["stats"]["evaluations"], 2)
        self.assertEqual(index["stats"]["meshes"], 4)
        group = self.group()
        self.assertEqual(group["sourceGroup"], "source_20")
        self.assertTrue(group["evaluation"]["metricsAvailable"])
        self.assertEqual({a["kind"] for a in group["assets"]}, {"eval_pred", "eval_gt"})
        self.assertTrue(all(a["lossless"] for a in group["assets"]))

    def test_refresh_finds_new_files_and_changed_metrics_without_rescan(self):
        self.write_points(self.frame / "reconstruction" / "mesh.ply")
        group = self.group()
        self.assertFalse(group["evaluation"]["available"])
        result = self.client.get(f'/api/groups/{group["id"]}/evaluation')
        self.assertEqual(result.status_code, 200)
        self.assertIsNone(result.json["metrics"])
        directory = self.make_evaluation()
        result = self.client.get(f'/api/groups/{group["id"]}/evaluation')
        self.assertEqual(len(result.json["assets"]), 2)
        self.assertEqual(result.json["metrics"]["geometric"]["CD_L2"], 3.25)
        self.assertIn("no-store", result.headers["Cache-Control"])
        self.assertEqual(meshscope._index_cache["stats"]["evaluations"], 1)
        self.assertEqual(meshscope._index_cache["stats"]["meshes"], 3)
        (directory / "metrics.json").write_text('{"geometric":{"CD_L2":1.0}}')
        result = self.client.get(f'/api/groups/{group["id"]}/evaluation')
        self.assertEqual(result.json["metrics"]["geometric"]["CD_L2"], 1.0)
        (directory / "aligned_gt_green.ply").unlink()
        result = self.client.get(f'/api/groups/{group["id"]}/evaluation')
        self.assertIsNone(result.json["groundTruthId"])
        self.assertEqual(len(result.json["assets"]), 1)
        self.assertEqual(meshscope._index_cache["stats"]["meshes"], 2)

    def test_partial_metrics_errors_and_nonfinite_numbers(self):
        directory = self.frame / "evaluation"
        directory.mkdir()
        group = self.group()
        url = f'/api/groups/{group["id"]}/evaluation'
        self.assertIsNone(self.client.get(url).json["metricsError"])
        metrics = directory / "metrics.json"
        for contents in ('{"geometric":', '[]', '\ufeffnot-json'):
            metrics.write_text(contents)
            response = self.client.get(url)
            self.assertEqual(response.status_code, 200)
            self.assertIsNone(response.json["metrics"])
            self.assertIn("Unable to read", response.json["metricsError"])
        metrics.write_text('\ufeff{"nested":{"nan":NaN,"inf":Infinity,"minus":-Infinity}}')
        response = self.client.get(url)
        self.assertEqual(response.json["metrics"]["nested"],
                         {"nan": "NaN", "inf": "Infinity", "minus": "-Infinity"})
        self.assertIsNone(response.json["metricsError"])

    def test_registered_downloads_and_json_paths_are_informational(self):
        directory = self.make_evaluation()
        group = self.group()
        result = self.client.get(f'/api/groups/{group["id"]}/evaluation')
        self.assertEqual(len(result.json["assets"]), 2)
        self.assertFalse(any(a["path"] == "/etc/passwd" for a in meshscope._assets.values()))
        urls = [(f'/api/groups/{group["id"]}/evaluation/metrics', directory / "metrics.json")]
        urls += [(f'/api/assets/{a["id"]}/download', Path(a["path"])) for a in result.json["assets"]]
        for url, path in urls:
            response = self.client.get(url)
            self.addCleanup(response.close)
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.data, path.read_bytes())
            self.assertTrue(response.headers["Content-Disposition"].startswith("attachment;"))
        for suffix in ("evaluation", "evaluation/metrics"):
            self.assertEqual(self.client.get(f'/api/groups/unknown/{suffix}').status_code, 404)

    def test_lossless_points_preserve_count_coordinates_colors(self):
        self.make_evaluation()
        for asset in self.group()["assets"]:
            metadata = meshscope.build_cache(asset, self.config)
            self.assertFalse(metadata["simplified"])
            self.assertEqual(metadata["cachePolicy"], meshscope.EVALUATION_CACHE_POLICY_VERSION)
            self.assertEqual(metadata["originalPoints"], 10)
            self.assertEqual(metadata["cachedPoints"], 10)
            _, output, _ = meshscope.cache_paths(asset, self.config)
            original = trimesh.load(asset["path"], process=False)
            converted = meshscope.flatten_scene(trimesh.load(output, process=False))[0]
            np.testing.assert_allclose(converted.vertices, original.vertices, rtol=0, atol=1e-5)
            np.testing.assert_array_equal(converted.visual.vertex_colors, original.visual.vertex_colors)

    def test_lossless_faces_and_policy_separation(self):
        directory = self.make_evaluation()
        mesh = trimesh.creation.icosphere(subdivisions=3)
        mesh.export(directory / "aligned_predict_red.ply")
        asset = next(a for a in self.group()["assets"] if a["kind"] == "eval_pred")
        metadata = meshscope.build_cache(asset, self.config)
        self.assertGreater(len(mesh.faces), self.config["max_faces"])
        self.assertEqual(metadata["cachedFaces"], len(mesh.faces))
        self.assertEqual(metadata["cachedVertices"], len(mesh.vertices))
        self.assertFalse(metadata["simplified"])
        self.assertNotEqual(meshscope.cache_key(asset, self.config),
                            meshscope.cache_key(dict(asset, kind="raw"), self.config))
        self.assertEqual(meshscope.target_face_count(dict(asset, kind="post"), self.config, 5000), 5000)
        self.assertEqual(meshscope.target_face_count(dict(asset, kind="raw", method="openmvs"), self.config, 5000), 5000)

    def test_alternate_filenames_and_empty_files(self):
        directory = self.make_evaluation()
        (directory / "aligned_predict_red.ply").rename(directory / "aligned_prediction.ply")
        (directory / "aligned_gt_green.ply").write_bytes(b"")
        group = self.group()
        self.assertEqual(len(group["assets"]), 1)
        self.assertEqual(group["assets"][0]["name"], "aligned_prediction.ply")
        self.assertIsNone(group["evaluation"]["groundTruthId"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
