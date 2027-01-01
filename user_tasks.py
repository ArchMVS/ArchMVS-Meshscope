"""Local accounts, server-side sessions, and independent labeling assignments."""
import hashlib
import re
import secrets
import sqlite3
import time
import threading
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote, urlsplit

from flask import g, jsonify, redirect, request, send_file
from werkzeug.security import check_password_hash, generate_password_hash

COOKIE = "meshscope_session"
SESSION_TTL = 7 * 24 * 3600
SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
 id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL,
 password_hash TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('admin','user')),
 active INTEGER NOT NULL DEFAULT 1, must_change_password INTEGER NOT NULL DEFAULT 1,
 created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS auth_sessions (
 token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id),
 csrf TEXT NOT NULL, expires_at REAL NOT NULL);
CREATE TABLE IF NOT EXISTS login_attempts (username TEXT NOT NULL, address TEXT NOT NULL, attempted_at REAL NOT NULL);
CREATE INDEX IF NOT EXISTS login_attempt_time ON login_attempts(attempted_at);
CREATE TABLE IF NOT EXISTS label_assignments (
 user_id INTEGER NOT NULL REFERENCES users(id), group_id TEXT NOT NULL,
 assigned_by INTEGER NOT NULL REFERENCES users(id), assigned_at TEXT NOT NULL,
 PRIMARY KEY(user_id,group_id));
CREATE TABLE IF NOT EXISTS user_alignment_reviews (
 user_id INTEGER NOT NULL REFERENCES users(id), group_id TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('unchecked','ok','problem')),
 pair_version TEXT NOT NULL, updated_at TEXT NOT NULL, correction_id TEXT,
 PRIMARY KEY(user_id,group_id));
CREATE TABLE IF NOT EXISTS alignment_reviews (
 group_id TEXT PRIMARY KEY, status TEXT NOT NULL, pair_version TEXT NOT NULL, updated_at TEXT NOT NULL);
"""


def now_iso():
    return datetime.now(timezone.utc).isoformat()


def user_json(row):
    return {"id": row["id"], "username": row["username"], "displayName": row["display_name"],
            "role": row["role"], "active": bool(row["active"]),
            "mustChangePassword": bool(row["must_change_password"]), "createdAt": row["created_at"]}


def review_json(row):
    return {"groupId": row["group_id"], "userId": row["user_id"], "status": row["status"],
            "pairVersion": row["pair_version"], "updatedAt": row["updated_at"], "correctionId": row["correction_id"]}


class UserTasks:
    def __init__(self, app, database_path, scan_sources, get_groups, pair_version):
        self.app, self.database_path = app, database_path
        self.scan_sources, self.get_groups, self.pair_version = scan_sources, get_groups, pair_version
        self.schema_lock = threading.RLock()

    @contextmanager
    def database(self):
        path = Path(self.database_path())
        path.parent.mkdir(parents=True, exist_ok=True)
        connection = sqlite3.connect(str(path), timeout=15)
        connection.row_factory = sqlite3.Row
        try:
            connection.execute("PRAGMA foreign_keys=ON")
            with self.schema_lock:
                connection.executescript(SCHEMA)
                if "correction_id" not in {row[1] for row in connection.execute("PRAGMA table_info(user_alignment_reviews)")}:
                    connection.execute("ALTER TABLE user_alignment_reviews ADD COLUMN correction_id TEXT")
                    connection.commit()
                if hasattr(self,"shared"):self.shared.ensure_schema(connection)
            with connection:
                yield connection
        finally:
            connection.close()

    def create_user(self, username, display_name, password, role="user", must_change=True):
        if not isinstance(username, str):
            raise ValueError("Please enter a valid username")
        username = str(username).strip().lower()
        if not re.fullmatch(r"[a-z0-9][a-z0-9_.-]{2,47}", username):
            raise ValueError("Username must be 3-48 characters using letters, digits, dots, hyphens, or underscores")
        display_name = str(display_name or username).strip()
        if not display_name or len(display_name) > 80:
            raise ValueError("Display name must be 1-80 characters")
        if not isinstance(password, str) or len(password) < 10 or len(password) > 256:
            raise ValueError("Password must be 10-256 characters")
        with self.database() as c:
            cursor = c.execute("INSERT INTO users(username,display_name,password_hash,role,must_change_password,created_at) VALUES(?,?,?,?,?,?)",
                               (username, display_name, generate_password_hash(password), role, int(must_change), now_iso()))
            return user_json(c.execute("SELECT * FROM users WHERE id=?", (cursor.lastrowid,)).fetchone())

    def load_session(self):
        token = request.cookies.get(COOKIE, "")
        if not token or len(token) > 128:
            return None
        digest = hashlib.sha256(token.encode()).hexdigest()
        with self.database() as c:
            row = c.execute("SELECT u.*,s.csrf,s.token_hash FROM auth_sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>? AND u.active=1",
                            (digest, time.time())).fetchone()
        return dict(row) if row else None

    def protect(self):
        if request.path.startswith("/static/") or request.path == "/api/health":
            return None
        try:
            g.account = self.load_session()
        except (OSError, sqlite3.Error):
            return jsonify(error="Account records are temporarily unavailable. Please retry later."), 503
        if request.method not in {"GET", "HEAD", "OPTIONS"}:
            origin = request.headers.get("Origin")
            if origin and urlsplit(origin).netloc != request.host:
                return jsonify(error="Request origin mismatch. Please reopen the page from this site."), 403
            if request.path.startswith(("/api/auth/", "/api/admin/")) and not isinstance(request.get_json(silent=True), dict):
                return jsonify(error="Request body must be a JSON object"), 400
        public = {"/login", "/api/auth/login", "/api/auth/me"}
        if request.path in public:
            return None
        if not g.account:
            if request.path.startswith("/api/"):
                return jsonify(error="Please refresh the page and sign in; existing annotations are preserved.", code="auth_required"), 401
            return redirect("/login?next=" + quote(request.full_path.rstrip("?"), safe=""))
        if request.path.startswith("/api/admin/") and g.account["role"] != "admin":
            return jsonify(error="Administrator account required"), 403
        if g.account["must_change_password"] and request.path not in {"/api/auth/password", "/api/auth/logout"}:
            if not request.path.startswith("/api/"):
                return redirect("/login?password=1&next=" + quote(request.full_path.rstrip("?"), safe=""))
            return jsonify(error="Please change your temporary password first", code="password_change_required"), 403
        if request.method not in {"GET", "HEAD", "OPTIONS"}:
            supplied = request.headers.get("X-CSRF-Token", "")
            if not secrets.compare_digest(supplied, g.account["csrf"]):
                return jsonify(error="Session credentials were updated. Please refresh the page and retry.", code="csrf_invalid"), 403
        return None

    def issue_session(self, user_id):
        token, csrf = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
        with self.database() as c:
            c.execute("DELETE FROM auth_sessions WHERE expires_at<?", (time.time(),))
            c.execute("INSERT INTO auth_sessions VALUES(?,?,?,?)", (hashlib.sha256(token.encode()).hexdigest(), user_id, csrf, time.time() + SESSION_TTL))
            user = user_json(c.execute("SELECT * FROM users WHERE id=?", (user_id,)).fetchone())
        response = jsonify(user=user, csrfToken=csrf)
        response.set_cookie(COOKIE, token, max_age=SESSION_TTL, httponly=True, samesite="Lax", secure=request.is_secure)
        return response

    def decorate(self, records):
        from mesh_corrections import CorrectionError
        if records:
            self.scan_sources()
        groups = self.get_groups()
        correction_versions = {}
        if any(record.get("correctionId") for record in records) and hasattr(self,"corrections"):
            with self.database() as c:
                self.corrections.ensure_schema(c)
                correction_versions = {row["id"]: row["source_version"] for row in c.execute("SELECT id,source_version FROM mesh_corrections")}
        for record in records:
            group = groups.get(record["groupId"])
            version = self.pair_version(group["assets"], stat_files=True) if group else None
            record.update(currentPairVersion=version, stale=version != record["pairVersion"])
            if record.get("correctionId"):
                try:
                    context = self.corrections.context(record["groupId"])
                    record["stale"] |= correction_versions.get(record["correctionId"]) != context.get("sourceVersion")
                except CorrectionError:
                    record["stale"] = True
        return records

    def own_reviews(self, user_id):
        with self.database() as c:
            records = [review_json(row) for row in c.execute("SELECT * FROM user_alignment_reviews WHERE user_id=?", (user_id,))]
            assignments = [row[0] for row in c.execute("SELECT group_id FROM label_assignments WHERE user_id=?", (user_id,))]
        return {"reviews": self.with_manual_status(user_id, self.decorate(records)), "assignedGroupIds": assignments}

    def with_manual_status(self, user_id, records):
        """Present immutable saved corrections as completed work; keep verdict rows intact."""
        from mesh_corrections import CorrectionError
        by_id = {record["groupId"]: record for record in records}
        corrections = self.corrections.latest_for_user(user_id) if hasattr(self, "corrections") else {}
        if corrections:
            self.scan_sources()
        for group_id, correction in corrections.items():
            group = self.get_groups().get(group_id)
            version = self.pair_version(group["assets"], stat_files=True) if group else None
            record = by_id.setdefault(group_id, {"userId": user_id, "groupId": group_id,
                "status": "unchecked", "pairVersion": version, "currentPairVersion": version})
            verdict = record["status"] if not record.get("stale") and record.get("correctionId") == correction["id"] else None
            try:
                context = self.corrections.context(group_id)
                stale = not context.get("available") or correction["sourceVersion"] != context.get("sourceVersion")
            except CorrectionError:
                stale = True
            record.update(status="unchecked" if stale else "manual", stale=stale,
                verdictStatus=verdict, correctionId=correction["id"], latestCorrectionId=correction["id"],
                currentPairVersion=version, pairVersion=version,
                updatedAt=max(record.get("updatedAt") or "", correction["createdAt"]))
        return list(by_id.values())

    def save_review(self, user_id, group_id, status, version, correction_id=None):
        updated = now_iso()
        with self.database() as c:
            c.execute("INSERT INTO user_alignment_reviews(user_id,group_id,status,pair_version,updated_at,correction_id) VALUES(?,?,?,?,?,?) ON CONFLICT(user_id,group_id) DO UPDATE SET status=excluded.status,pair_version=excluded.pair_version,updated_at=excluded.updated_at,correction_id=excluded.correction_id",
                      (user_id, group_id, status, version, updated, correction_id))
            if hasattr(self,"shared"):
                c.execute("INSERT INTO shared_alignment_reviews VALUES(?,?,?,?,?,?) ON CONFLICT(group_id) DO UPDATE SET status=excluded.status,pair_version=excluded.pair_version,updated_at=excluded.updated_at,user_id=excluded.user_id,correction_id=excluded.correction_id",
                    (group_id,status,version,updated,user_id,correction_id))
        if hasattr(self,"shared"):return self.shared.reviews(group_id)[0]
        result = {"userId": user_id, "groupId": group_id, "status": status, "pairVersion": version,
                "currentPairVersion": version, "stale": False, "updatedAt": updated, "correctionId": correction_id}
        return next(record for record in self.with_manual_status(user_id, [result]) if record["groupId"] == group_id)

    def group_info(self, group_id):
        group = self.get_groups().get(group_id)
        fields = ("id", "sourceId", "sourceName", "case", "poseSource", "method", "sourceGroup", "frameCount", "frameLabel")
        return {key: group.get(key) for key in fields} if group else {"id": group_id, "case": "Experiment removed", "missing": True}

    def user_items(self, user_id, assigned_only=False, shared_records=None):
        if hasattr(self,"shared"):return self.shared.user_items(user_id,assigned_only,shared_records)
        data = self.own_reviews(user_id)
        by_id = {record["groupId"]: record for record in data["reviews"]}
        ids = data["assignedGroupIds"] if assigned_only else sorted(set(by_id) | set(data["assignedGroupIds"]))
        assigned = set(data["assignedGroupIds"])
        return [{"group": self.group_info(group_id), "assigned": group_id in assigned,
                 **by_id.get(group_id, {"groupId": group_id, "status": "unchecked", "updatedAt": None, "stale": False}),
                 "correctionUserId": user_id} for group_id in ids]

    def register(self):
        app = self.app
        app.before_request(self.protect)

        @app.after_request
        def private_responses(response):
            if request.path.startswith(("/api/auth/", "/api/admin/")) or request.path in {"/login", "/api/alignment-reviews"}:
                response.headers["Cache-Control"] = "no-store"
            if request.path.startswith("/api/") and request.path != "/api/health":
                response.cache_control.private = True
                response.cache_control.public = False
                response.vary.add("Cookie")
            return response

        @app.get("/login")
        def login_page():
            return send_file(Path(app.static_folder) / "login.html")

        @app.get("/api/auth/me")
        def me():
            return jsonify(user=user_json(g.account) if g.account else None, csrfToken=g.account["csrf"] if g.account else None)

        @app.post("/api/auth/login")
        def login():
            data = request.get_json(silent=True)
            if not isinstance(data, dict) or not isinstance(data.get("username"), str) or not isinstance(data.get("password"), str):
                return jsonify(error="Please enter username and password"), 400
            username, password = data["username"].strip().lower()[:48], data["password"]
            if len(password) > 256:
                return jsonify(error="Invalid username or password"), 401
            address = request.remote_addr or "unknown"
            with self.database() as c:
                c.execute("DELETE FROM login_attempts WHERE attempted_at<?", (time.time() - 900,))
                attempts = c.execute("SELECT count(*) FROM login_attempts WHERE username=? AND address=?", (username, address)).fetchone()[0]
                if attempts >= 8:
                    return jsonify(error="Too many login attempts. Please retry in 15 minutes."), 429
                row = c.execute("SELECT * FROM users WHERE username=?", (username,)).fetchone()
                if not row or not row["active"] or not check_password_hash(row["password_hash"], password):
                    c.execute("INSERT INTO login_attempts VALUES(?,?,?)", (username, address, time.time()))
                    return jsonify(error="Invalid username or password"), 401
                c.execute("DELETE FROM login_attempts WHERE username=? AND address=?", (username, address))
                if g.account:
                    c.execute("DELETE FROM auth_sessions WHERE token_hash=?", (g.account["token_hash"],))
            return self.issue_session(row["id"])

        @app.post("/api/auth/logout")
        def logout():
            with self.database() as c:
                c.execute("DELETE FROM auth_sessions WHERE token_hash=?", (g.account["token_hash"],))
            response = jsonify(ok=True)
            response.delete_cookie(COOKIE)
            return response

        @app.post("/api/auth/password")
        def password():
            data = request.get_json(silent=True) or {}
            new = data.get("newPassword")
            if not isinstance(new, str) or not 10 <= len(new) <= 256:
                return jsonify(error="New password must be 10-256 characters"), 400
            with self.database() as c:
                row = c.execute("SELECT * FROM users WHERE id=?", (g.account["id"],)).fetchone()
                old = data.get("currentPassword")
                if not isinstance(old, str) or not check_password_hash(row["password_hash"], old):
                    return jsonify(error="Current password is incorrect"), 400
                if new == old:
                    return jsonify(error="New password cannot match the temporary or current password"), 400
                c.execute("UPDATE users SET password_hash=?,must_change_password=0 WHERE id=?", (generate_password_hash(new), row["id"]))
                c.execute("DELETE FROM auth_sessions WHERE user_id=?", (row["id"],))
            return self.issue_session(row["id"])

        @app.get("/api/admin/users")
        def users():
            self.scan_sources()
            with self.database() as c:
                rows = c.execute("SELECT * FROM users ORDER BY role,username").fetchall()
                legacy_count = c.execute("SELECT count(*) FROM alignment_reviews").fetchone()[0]
            result = []
            shared_records=self.shared.reviews() if hasattr(self,"shared") else None
            for row in rows:
                items = self.user_items(row["id"],shared_records=shared_records)
                tasks = [item for item in items if item["assigned"]]
                done = lambda values: [item for item in values if item["status"] != "unchecked" and not item.get("stale")]
                result.append({**user_json(row), "assigned": len(tasks), "completed": len(done(tasks)),
                               "reviewed": len(done(items)), "ok": sum(item["status"] == "ok" for item in done(tasks)),
                               "problem": sum(item["status"] == "problem" for item in done(tasks)),
                               "manual": sum(item["status"] == "manual" for item in done(tasks)),
                               "stale": sum(bool(item.get("stale")) for item in tasks),
                               "corrected": sum(bool(item.get("latestCorrectionId")) for item in items)})
            return jsonify(users=result, legacyCount=legacy_count)

        @app.post("/api/admin/users")
        def create():
            data = request.get_json(silent=True) or {}
            temporary = secrets.token_urlsafe(15)
            try:
                user = self.create_user(data.get("username", ""), data.get("displayName", ""), temporary)
            except (ValueError, sqlite3.IntegrityError) as exc:
                return jsonify(error="Username already exists" if isinstance(exc, sqlite3.IntegrityError) else str(exc)), 400
            return jsonify(user=user, temporaryPassword=temporary), 201

        @app.patch("/api/admin/users/<int:user_id>")
        def update_user(user_id):
            data = request.get_json(silent=True) or {}
            if type(data.get("active")) is not bool:
                return jsonify(error="Please specify an active or inactive status"), 400
            with self.database() as c:
                row = c.execute("SELECT * FROM users WHERE id=?", (user_id,)).fetchone()
                if not row:
                    return jsonify(error="User not found"), 404
                if row["role"] == "admin":
                    return jsonify(error="Cannot deactivate an administrator here"), 400
                c.execute("UPDATE users SET active=? WHERE id=?", (int(data["active"]), user_id))
                if not data["active"]:
                    c.execute("DELETE FROM auth_sessions WHERE user_id=?", (user_id,))
            return jsonify(ok=True)

        @app.post("/api/admin/users/<int:user_id>/reset-password")
        def reset(user_id):
            temporary = secrets.token_urlsafe(15)
            with self.database() as c:
                row = c.execute("SELECT * FROM users WHERE id=?", (user_id,)).fetchone()
                if not row:
                    return jsonify(error="User not found"), 404
                if user_id == g.account["id"]:
                    return jsonify(error="Please change your password from your personal account settings"), 400
                c.execute("UPDATE users SET password_hash=?,must_change_password=1 WHERE id=?", (generate_password_hash(temporary), user_id))
                c.execute("DELETE FROM auth_sessions WHERE user_id=?", (user_id,))
            return jsonify(username=row["username"], temporaryPassword=temporary)

        @app.route("/api/admin/assignments", methods=["POST", "DELETE"])
        def assignments():
            data = request.get_json(silent=True) or {}
            user_ids, group_ids = data.get("userIds"), data.get("groupIds")
            if not isinstance(user_ids, list) or not user_ids or len(user_ids) > 100 or any(type(uid) is not int for uid in user_ids):
                return jsonify(error="Please select users to assign"), 400
            if not isinstance(group_ids, list) or not group_ids or len(group_ids) > 10000 or any(not isinstance(gid, str) for gid in group_ids):
                return jsonify(error="Please select experiments to assign"), 400
            self.scan_sources()
            groups = self.get_groups()
            if request.method == "POST" and any(gid not in groups or not groups[gid].get("evaluation", {}).get("pairVersion") for gid in group_ids):
                return jsonify(error="Includes experiments that do not exist or lack a complete alignment pair. Please rescan."), 400
            with self.database() as c:
                for uid in set(user_ids):
                    row = c.execute("SELECT * FROM users WHERE id=? AND active=1", (uid,)).fetchone()
                    if not row:
                        return jsonify(error="Selected user does not exist or is inactive"), 400
                values = [(uid, gid) for uid in set(user_ids) for gid in set(group_ids)]
                if request.method == "POST":
                    c.executemany("INSERT OR IGNORE INTO label_assignments VALUES(?,?,?,?)", [(uid, gid, g.account["id"], now_iso()) for uid, gid in values])
                else:
                    c.executemany("DELETE FROM label_assignments WHERE user_id=? AND group_id=?", values)
            return jsonify(ok=True, count=len(values))

        @app.get("/api/admin/users/<int:user_id>/reviews")
        def reviews(user_id):
            self.scan_sources()
            with self.database() as c:
                row = c.execute("SELECT * FROM users WHERE id=?", (user_id,)).fetchone()
            if not row:
                return jsonify(error="User not found"), 404
            return jsonify(user=user_json(row), items=self.user_items(user_id, request.args.get("scope") == "assigned"))

        @app.get("/api/admin/legacy-reviews")
        def legacy():
            self.scan_sources()
            with self.database() as c:
                rows = c.execute("SELECT * FROM alignment_reviews ORDER BY updated_at DESC").fetchall()
            records = [{"groupId": row["group_id"], "status": row["status"], "pairVersion": row["pair_version"], "updatedAt": row["updated_at"]} for row in rows]
            return jsonify(items=[{**record, "group": self.group_info(record["groupId"])} for record in self.decorate(records)])

        @app.errorhandler(sqlite3.Error)
        def database_error(error):
            app.logger.exception("Account or task database unavailable")
            return jsonify(error="Account or task records are temporarily unavailable. Please retry later."), 503

        return self


def bootstrap(database_path, credential_path):
    service = UserTasks(None, lambda: Path(database_path), lambda: None, lambda: {}, None)
    with service.database() as c:
        if c.execute("SELECT count(*) FROM users").fetchone()[0]:
            return False
    path = Path(credential_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists():
        raise FileExistsError("Credential file already exists; refusing to overwrite it")
    temporary = secrets.token_urlsafe(18)
    import os
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "w") as handle:
        service.create_user("admin", "Administrator", temporary, role="admin")
        handle.write("MeshScope Administrator First-Time Login\nUsername: admin\nTemporary Password: " + temporary + "\nYou must change your password after your first login.\n")
    return True


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser()
    parser.add_argument("--database", required=True)
    parser.add_argument("--credentials", required=True)
    arguments = parser.parse_args()
    print("Administrator initialized" if bootstrap(arguments.database, arguments.credentials) else "Existing accounts preserved")
