import json
import tempfile
import unittest
from pathlib import Path

from flask import Flask

from feature_dashboard import register_feature_dashboard


class DashboardTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name) / "results"
        self.root.mkdir()
        self.case_id = "TN36W47④"
        self.directory = self.root / "cases" / self.case_id
        (self.directory / "previews").mkdir(parents=True)
        self.put(self.root / "manifest.json", {"cases": [{"case": self.case_id, "source_name": self.case_id,
                  "category": "Jar", "frame_root": "/experiment/frames_60", "source_group": None}]})
        self.put(self.directory / "status.json", {"status": "processing", "masks_done": 1})
        self.put(self.directory / "frames.json", [{"frame_index": 0, "name": "0.png", "image_size": [8, 8]}])
        (self.directory / "previews/0000_overlay.webp").write_bytes(b"preview fixture")
        app = Flask(__name__)
        register_feature_dashboard(app, self.root)
        self.client = app.test_client()

    def put(self, path, value):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(value))

    def tearDown(self):
        self.temp.cleanup()

    def test_partial_case_exposes_preview_but_no_fabricated_metrics(self):
        response = self.client.get("/api/features60")
        self.assertEqual(response.status_code, 200)
        case = response.json["cases"][0]
        self.assertIsNone(case["metrics"])
        self.assertIn("/assets/overlay?v=", case["thumbnail"])
        self.assertEqual(case["status"]["masks_done"], 1)
        detail = self.client.get(f"/api/features60/cases/{self.case_id}").json
        self.assertIsNone(detail["summary"])
        self.assertEqual(len(detail["frames"]), 1)

    def test_frame_details_and_whitelisted_download(self):
        self.put(self.directory / "prompts/0000.json", {"positive_points": [[1, 2]], "negative_points": [[4, 5]]})
        response = self.client.get(f"/api/features60/cases/{self.case_id}/frames/0")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json["prompt"]["positive_points"], [[1, 2]])
        response = self.client.get(f"/api/features60/cases/{self.case_id}/frames/0/assets/overlay")
        self.assertEqual(response.data, b"preview fixture")
        response.close()
        self.assertEqual(self.client.get(f"/api/features60/cases/{self.case_id}/frames/60").status_code, 404)
        self.assertEqual(self.client.get(f"/api/features60/cases/{self.case_id}/frames/0/assets/keys.env").status_code, 404)
        self.assertEqual(self.client.get(f"/api/features60/cases/{self.case_id}/download/keys").status_code, 404)

    def test_explicitly_skipped_frame_is_visible_without_fabricated_result(self):
        self.put(self.directory / "frames.json", [{"frame_index": 49, "name": "49.png", "image_size": [8, 8],
                                                  "excluded": True, "exclusion_reason": "User requested skip"}])
        detail = self.client.get(f"/api/features60/cases/{self.case_id}").json
        self.assertTrue(detail["frames"][0]["excluded"])
        frame = self.client.get(f"/api/features60/cases/{self.case_id}/frames/49").json
        self.assertTrue(frame["excluded"])
        self.assertEqual(frame["exclusion_reason"], "User requested skip")
        self.assertIsNone(frame["inference"])
        self.assertIsNone(frame["counts"])

    def test_symlink_cannot_escape_result_root(self):
        outside = Path(self.temp.name) / "private.txt"
        outside.write_text("private fixture")
        target = self.directory / "previews/0000_overlay.webp"
        target.unlink()
        target.symlink_to(outside)
        response = self.client.get(f"/api/features60/cases/{self.case_id}/frames/0/assets/overlay")
        self.assertEqual(response.status_code, 404)

    def test_own_authentication_middleware_still_applies(self):
        app = Flask("auth_fixture")
        from flask import abort
        @app.before_request
        def require_login():
            abort(401)
        register_feature_dashboard(app, self.root)
        self.assertEqual(app.test_client().get("/api/features60").status_code, 401)


if __name__ == "__main__":
    unittest.main()
