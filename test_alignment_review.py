"""Persistent alignment verdicts are scoped to the exact registered PLY pair."""
import json
import os
import unittest
from unittest.mock import patch

import app as meshscope
from test_evaluation import EvaluationTests
from test_account_support import login_client


class AlignmentReviewTests(unittest.TestCase):
    write_points = EvaluationTests.write_points
    make_evaluation = EvaluationTests.make_evaluation
    group = EvaluationTests.group

    def setUp(self):
        EvaluationTests.setUp(self)
        self.db = meshscope.REVIEW_DB_PATH
        self.directory = self.make_evaluation()
        self.entry = self.group()
        self.url = f'/api/groups/{self.entry["id"]}/alignment-review'
        self.version = self.entry["evaluation"]["pairVersion"]

    def save(self, status="ok", version=None):
        return self.client.put(self.url, json={"status": status, "pairVersion": version or self.version})

    def test_empty_records_and_current_version(self):
        response = self.client.get("/api/alignment-reviews")
        self.assertEqual(response.json, {"reviews": [], "assignedGroupIds": [], "scope":"shared"})
        self.assertIn("no-store", response.headers["Cache-Control"])
        self.assertEqual(len(self.version), 64)
        live = self.client.get(f'/api/groups/{self.entry["id"]}/evaluation').json
        self.assertEqual(live["pairVersion"], self.version)

    def test_verdicts_persist_across_connections_and_rescan(self):
        for status in ("ok", "problem", "unchecked"):
            response = self.save(status)
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json["status"], status)
            self.assertEqual(response.json["pairVersion"], self.version)
            self.assertIn("+00:00", response.json["updatedAt"])
            records = login_client(meshscope).get("/api/alignment-reviews").json["reviews"]
            self.assertEqual(records, [response.json])
        meshscope.scan_sources(force=True)
        self.assertEqual(self.client.get("/api/alignment-reviews").json["reviews"][0]["groupId"], self.entry["id"])

    def test_rejects_bad_status_payload_and_unknown_group(self):
        for value in (None, [], "ok", {}, {"status": []}, {"status": "other"}, {"status": "ok"}, {"status": "ok", "pairVersion": []}):
            response = self.client.put(self.url, data=json.dumps(value), content_type="application/json")
            self.assertEqual(response.status_code, 400, value)
        response = self.client.put("/api/groups/unknown/alignment-review", json={"status": "ok", "pairVersion": self.version})
        self.assertEqual(response.status_code, 404)
        self.assertEqual(self.client.get("/api/alignment-reviews").json["reviews"], [])

    def test_updated_pair_rejects_old_verdict_and_preserves_previous(self):
        old_record = self.save().json
        prediction = self.directory / "aligned_predict_red.ply"
        stat = prediction.stat()
        os.utime(prediction, ns=(stat.st_atime_ns, stat.st_mtime_ns + 10_000_000))
        # Checking the queue itself notices updates even while the index is cached.
        stale = self.client.get("/api/alignment-reviews").json["reviews"][0]
        self.assertTrue(stale["stale"])
        self.assertNotEqual(stale["currentPairVersion"], self.version)
        response = self.save("problem")
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.json["code"], "pair_changed")
        stored = self.client.get("/api/alignment-reviews").json["reviews"][0]
        self.assertEqual(stored["status"], old_record["status"])
        self.assertEqual(stored["pairVersion"], old_record["pairVersion"])
        live = self.client.get(f'/api/groups/{self.entry["id"]}/evaluation').json
        self.assertNotEqual(live["pairVersion"], self.version)
        self.assertEqual(self.save("problem", live["pairVersion"]).status_code, 200)

    def test_missing_pair_cannot_be_marked(self):
        (self.directory / "aligned_gt_green.ply").unlink()
        self.assertEqual(self.save().status_code, 409)
        live = self.client.get(f'/api/groups/{self.entry["id"]}/evaluation').json
        self.assertIsNone(live["pairVersion"])

    def test_metrics_are_independent_of_verdict(self):
        (self.directory / "metrics.json").unlink()
        self.assertEqual(self.save().status_code, 200)
        (self.directory / "metrics.json").write_text('{"geometric":')
        live = self.client.get(f'/api/groups/{self.entry["id"]}/evaluation').json
        self.assertEqual(live["pairVersion"], self.version)
        self.assertIsNotNone(live["metricsError"])
        self.assertEqual(self.save("problem").status_code, 200)

    def test_storage_failure_returns_retryable_error(self):
        blocker = self.root / "not-a-directory"
        blocker.write_text("blocked")
        with patch.object(meshscope, "REVIEW_DB_PATH", blocker / "review.sqlite3"):
            self.assertEqual(self.save().status_code, 503)
            self.assertEqual(self.client.get("/api/alignment-reviews").status_code, 503)
        self.assertEqual(self.client.get("/api/alignment-reviews").json["reviews"], [])


if __name__ == "__main__":
    unittest.main()
