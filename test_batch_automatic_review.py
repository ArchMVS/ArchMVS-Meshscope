import unittest
import uuid

import numpy as np
import app as meshscope
from test_mesh_corrections import CorrectionApiTests


class BatchAutomaticReviewTests(unittest.TestCase):
    setUp = CorrectionApiTests.setUp
    drain = CorrectionApiTests.drain
    write_points = CorrectionApiTests.write_points
    make_evaluation = CorrectionApiTests.make_evaluation
    group = CorrectionApiTests.group

    def save_automatic(self, expected_review=None):
        job_id = uuid.uuid4().hex
        with meshscope.mesh_corrections.lock:
            meshscope.mesh_corrections.jobs[job_id] = {
                "id": job_id, "userId": self.test_account["id"],
                "groupId": self.gid, "status": "queued", "kind": "save",
            }
        metadata = {"batchId": "test-batch", "strength": 1, "engine": "archmvs-original"}
        if expected_review is not None:
            metadata["expectedReview"] = expected_review["row"]
        meshscope.mesh_corrections.work(
            job_id, self.test_account["id"], self.gid, self.context,
            np.eye(4), [], None, "save", automatic_alignment=metadata,
        )
        return meshscope.mesh_corrections.jobs[job_id]

    def test_automatic_mesh_is_active_and_remains_unchecked_until_reviewed(self):
        job = self.save_automatic()
        self.assertEqual(job["status"], "done", job)
        record = job["result"]
        self.assertEqual(record["statistics"]["automaticAlignment"]["strength"], 1)
        evaluation = self.client.get(f"/api/groups/{self.gid}/evaluation").json
        self.assertEqual(evaluation["sharedCorrection"]["id"], record["id"])
        self.assertEqual(evaluation["sharedReview"]["status"], "unchecked")
        self.assertFalse(evaluation["sharedReview"]["stale"])
        review_url = f"/api/groups/{self.gid}/alignment-review"
        payload = {"pairVersion": evaluation["pairVersion"], "correctionId": record["id"]}
        saved = self.client.put(review_url, json={**payload, "status": "ok"})
        self.assertEqual(saved.status_code, 200, saved.json)
        self.assertEqual(saved.json["status"], "ok")
        reset = self.client.put(review_url, json={**payload, "status": "unchecked"})
        self.assertEqual(reset.json["status"], "unchecked")
        self.assertIsNotNone(self.client.get(self.url).json["latest"])

    def test_a_new_human_review_blocks_batch_replacement(self):
        saved = self.client.put(f"/api/groups/{self.gid}/alignment-review", json={
            "status": "ok", "pairVersion": self.entry["evaluation"]["pairVersion"],
        })
        self.assertEqual(saved.status_code, 200)
        job = self.save_automatic(expected_review={"row": None})
        self.assertEqual(job["status"], "error")
        self.assertEqual(job["code"], "revision_changed")
        self.assertIsNone(self.client.get(self.url).json["latest"])
        self.assertEqual(self.client.get("/api/alignment-reviews").json["reviews"][0]["status"], "ok")
