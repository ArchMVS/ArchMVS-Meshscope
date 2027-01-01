import os
import sqlite3
import unittest

import app as meshscope
from test_evaluation import EvaluationTests
from test_account_support import PASSWORD, login_client
from user_tasks import COOKIE, UserTasks, bootstrap
from werkzeug.security import check_password_hash


class UserTaskTests(unittest.TestCase):
    write_points = EvaluationTests.write_points
    make_evaluation = EvaluationTests.make_evaluation
    group = EvaluationTests.group

    def setUp(self):
        EvaluationTests.setUp(self)
        self.make_evaluation()
        self.entry = self.group()
        self.alice = meshscope.user_access.create_user("alice", "Alice", PASSWORD, must_change=False)
        self.bob = meshscope.user_access.create_user("bob", "Bob", PASSWORD, must_change=False)
        self.a = login_client(meshscope, "alice")
        self.b = login_client(meshscope, "bob")

    def save(self, client, status="ok"):
        return client.put(f'/api/groups/{self.entry["id"]}/alignment-review', json={"status": status, "pairVersion": self.entry["evaluation"]["pairVersion"], "userId": self.test_account["id"]})

    def assign(self, users=None, method="post"):
        return getattr(self.client, method)("/api/admin/assignments", json={"userIds": users or [self.alice["id"], self.bob["id"]], "groupIds": [self.entry["id"]]})

    def test_authentication_required_and_private_cookie(self):
        anonymous = meshscope.app.test_client()
        self.assertEqual(anonymous.get("/api/index").status_code, 401)
        self.assertEqual(anonymous.get("/api/health").status_code, 200)
        self.assertEqual(anonymous.get("/").status_code, 302)
        self.assertIsNone(anonymous.get("/api/auth/me").json["user"])
        self.assertIn("private", anonymous.get("/api/auth/me").headers["Cache-Control"])
        response = anonymous.post("/api/auth/login", json={"username": "alice", "password": PASSWORD})
        cookie = response.headers["Set-Cookie"]
        self.assertIn("HttpOnly", cookie)
        self.assertIn("SameSite=Lax", cookie)
        self.assertNotIn(PASSWORD, cookie)
        anonymous.set_cookie(COOKIE, "forged-session")
        self.assertEqual(anonymous.get("/api/index").status_code, 401)

    def test_normal_user_cannot_manage_accounts_or_tasks(self):
        self.assertEqual(self.a.get("/api/admin/users").status_code, 403)
        self.assertEqual(self.a.post("/api/admin/users", json={"username": "attacker"}).status_code, 403)
        self.assertEqual(self.a.post("/api/admin/assignments", json={"userIds": [self.bob["id"]], "groupIds": [self.entry["id"]]}).status_code, 403)
        self.assertEqual(self.a.get("/api/admin/legacy-reviews").status_code, 403)

    def test_user_verdicts_are_shared_and_assignment_is_not_a_write_restriction(self):
        self.assertEqual(self.save(self.a, "ok").status_code, 200)
        self.assertEqual(self.save(self.b, "problem").status_code, 200)
        own_a = self.a.get("/api/alignment-reviews?userId=" + str(self.bob["id"])).json
        own_b = self.b.get("/api/alignment-reviews").json
        self.assertEqual(own_a["reviews"][0]["status"], "problem")
        self.assertEqual(own_a["reviews"][0]["userId"], self.bob["id"])
        self.assertEqual(own_b["reviews"][0]["status"], "problem")
        self.assertEqual(self.client.get("/api/alignment-reviews").json["reviews"][0]["status"], "problem")

    def test_assignments_allow_overlap_and_idempotent_reassignment(self):
        self.assertEqual(self.assign().status_code, 200)
        self.assertEqual(self.assign().status_code, 200)
        self.assertEqual(self.a.get("/api/alignment-reviews").json["assignedGroupIds"], [self.entry["id"]])
        self.assertEqual(self.b.get("/api/alignment-reviews").json["assignedGroupIds"], [self.entry["id"]])
        with meshscope.user_access.database() as c:
            self.assertEqual(c.execute("SELECT count(*) FROM label_assignments").fetchone()[0], 2)

    def test_progress_and_stale_files_are_visible_to_administrator(self):
        self.assign(); self.save(self.a, "ok"); self.save(self.b, "problem")
        users = {user["username"]: user for user in self.client.get("/api/admin/users").json["users"]}
        self.assertEqual((users["alice"]["completed"], users["alice"]["ok"], users["bob"]["problem"]), (1, 0, 1))
        detail = self.client.get(f'/api/admin/users/{self.bob["id"]}/reviews?scope=assigned').json
        self.assertEqual(detail["items"][0]["status"], "problem")
        path = self.frame / "evaluation/aligned_predict_red.ply"
        stat = path.stat(); os.utime(path, ns=(stat.st_atime_ns, stat.st_mtime_ns + 100_000_000))
        users = {user["username"]: user for user in self.client.get("/api/admin/users").json["users"]}
        self.assertEqual((users["alice"]["completed"], users["alice"]["stale"]), (0, 1))

    def test_unassignment_keeps_verdicts_and_legacy_records_remain_separate(self):
        self.assign(); self.save(self.a)
        self.assertEqual(self.assign(method="delete").status_code, 200)
        data = self.a.get("/api/alignment-reviews").json
        self.assertEqual(data["assignedGroupIds"], [])
        self.assertEqual(len(data["reviews"]), 1)
        with meshscope.user_access.database() as c:
            c.execute("INSERT INTO alignment_reviews VALUES(?,?,?,?)", (self.entry["id"], "problem", self.entry["evaluation"]["pairVersion"], "2026-11-12T00:00:00+00:00"))
        legacy = self.client.get("/api/admin/legacy-reviews").json["items"]
        self.assertEqual(legacy[0]["status"], "problem")
        self.assertEqual(self.a.get("/api/alignment-reviews").json["reviews"][0]["status"], "ok")
        self.assertEqual(self.client.get("/api/admin/users").json["legacyCount"], 1)

    def test_csrf_and_cross_origin_writes_are_rejected(self):
        self.a.environ_base.pop("HTTP_X_CSRF_TOKEN")
        self.assertEqual(self.save(self.a).status_code, 403)
        self.assertEqual(self.a.get("/api/alignment-reviews").json["reviews"], [])
        self.assertEqual(self.client.post("/api/admin/assignments", json={"userIds": [self.alice["id"]], "groupIds": [self.entry["id"]]}, headers={"Origin": "https://outside.example"}).status_code, 403)
        self.assertEqual(self.client.post("/api/auth/login", json=[]).status_code, 400)

    def test_temporary_password_must_change_and_old_session_is_revoked(self):
        created = self.client.post("/api/admin/users", json={"username": "newuser", "displayName": "New User"})
        self.assertEqual(created.status_code, 201)
        password = created.json["temporaryPassword"]
        client = login_client(meshscope, "newuser", password)
        self.assertEqual(client.get("/api/index").json["code"], "password_change_required")
        old_cookie = client.get_cookie(COOKIE).value
        changed = client.post("/api/auth/password", json={"currentPassword": password, "newPassword": "Changed-password-2026"})
        self.assertEqual(changed.status_code, 200)
        self.assertFalse(changed.json["user"]["mustChangePassword"])
        client.environ_base["HTTP_X_CSRF_TOKEN"] = changed.json["csrfToken"]
        self.assertEqual(client.get("/api/index").status_code, 200)
        stolen = meshscope.app.test_client(); stolen.set_cookie(COOKIE, old_cookie)
        self.assertEqual(stolen.get("/api/index").status_code, 401)
        with meshscope.user_access.database() as c:
            row = c.execute("SELECT password_hash FROM users WHERE username='newuser'").fetchone()
            self.assertNotEqual(row[0], "Changed-password-2026")
            self.assertTrue(check_password_hash(row[0], "Changed-password-2026"))

    def test_disable_and_reset_revoke_existing_sessions(self):
        response = self.client.patch(f'/api/admin/users/{self.alice["id"]}', json={"active": False})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.a.get("/api/index").status_code, 401)
        reset = self.client.post(f'/api/admin/users/{self.bob["id"]}/reset-password', json={})
        self.assertEqual(reset.status_code, 200)
        self.assertEqual(self.b.get("/api/index").status_code, 401)
        new = login_client(meshscope, "bob", reset.json["temporaryPassword"])
        self.assertTrue(new.get("/api/auth/me").json["user"]["mustChangePassword"])

    def test_invalid_batch_does_not_partially_assign(self):
        response = self.client.post("/api/admin/assignments", json={"userIds": [self.alice["id"], 999999], "groupIds": [self.entry["id"]]})
        self.assertEqual(response.status_code, 400)
        self.assertEqual(self.a.get("/api/alignment-reviews").json["assignedGroupIds"], [])
        self.assertEqual(self.client.post("/api/admin/assignments", json={"userIds": [self.alice["id"]], "groupIds": ["not-registered"]}).status_code, 400)

    def test_logout_expiry_and_failed_login_limit(self):
        self.assertEqual(self.b.post("/api/auth/logout", json={}).status_code, 200)
        self.assertEqual(self.b.get("/api/index").status_code, 401)
        with meshscope.user_access.database() as c:
            c.execute("UPDATE auth_sessions SET expires_at=0 WHERE user_id=?", (self.alice["id"],))
        self.assertEqual(self.a.get("/api/index").status_code, 401)
        anonymous = meshscope.app.test_client()
        for _ in range(8):
            self.assertEqual(anonymous.post("/api/auth/login", json={"username": "nobody", "password": "wrong"}).status_code, 401)
        self.assertEqual(anonymous.post("/api/auth/login", json={"username": "nobody", "password": "wrong"}).status_code, 429)

    def test_bootstrap_preserves_legacy_data_and_credentials_are_private(self):
        database = self.root / "bootstrap.sqlite3"
        with sqlite3.connect(database) as c:
            c.execute("CREATE TABLE alignment_reviews(group_id TEXT PRIMARY KEY,status TEXT,pair_version TEXT,updated_at TEXT)")
            c.execute("INSERT INTO alignment_reviews VALUES('existing','ok','version','2026')")
        credentials = self.root / "admin-credentials.txt"
        self.assertTrue(bootstrap(database, credentials))
        self.assertEqual(credentials.stat().st_mode & 0o777, 0o600)
        self.assertFalse(bootstrap(database, credentials))
        with sqlite3.connect(database) as c:
            self.assertEqual(c.execute("SELECT count(*) FROM alignment_reviews").fetchone()[0], 1)
            self.assertEqual(c.execute("SELECT role,must_change_password FROM users").fetchone(), ("admin", 1))


if __name__ == "__main__":
    unittest.main()
