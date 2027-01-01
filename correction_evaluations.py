"""Persistent background evaluation queue. ArchMVS auto alignment stays untouched."""
from datetime import datetime, timezone
import io
import json
import os
import re
import shutil
import threading
import time
import uuid
import zipfile

from flask import g, jsonify, send_file
from archmvs_adapter import ArchMVSEvaluator, EvaluationBusy, EvaluationUnavailable
from mesh_corrections import CorrectionError

SCHEMA = '''CREATE TABLE IF NOT EXISTS mesh_correction_evaluations (
 id TEXT PRIMARY KEY,correction_id TEXT NOT NULL REFERENCES mesh_corrections(id),
 metrics_json TEXT NOT NULL,created_at TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS correction_evaluations_revision ON mesh_correction_evaluations(correction_id,created_at);
 CREATE TABLE IF NOT EXISTS mesh_correction_evaluation_jobs (
 id TEXT PRIMARY KEY,correction_id TEXT NOT NULL REFERENCES mesh_corrections(id),
 status TEXT NOT NULL CHECK(status IN ('queued','working','done','error')),
 progress INTEGER NOT NULL DEFAULT 0,message TEXT NOT NULL,code TEXT,
 created_at REAL NOT NULL,updated_at REAL NOT NULL,next_attempt_at REAL NOT NULL DEFAULT 0,
 worker_pid INTEGER,worker_token TEXT,lease_until REAL NOT NULL DEFAULT 0,
 attempts INTEGER NOT NULL DEFAULT 0,result_evaluation_id TEXT);
 CREATE UNIQUE INDEX IF NOT EXISTS one_active_correction_evaluation
 ON mesh_correction_evaluation_jobs(correction_id) WHERE status IN ('queued','working');
 CREATE INDEX IF NOT EXISTS correction_evaluation_dispatch
 ON mesh_correction_evaluation_jobs(status,next_attempt_at,created_at);'''


class CorrectionEvaluations:
    def __init__(self, app, corrections):
        self.app, self.corrections = app, corrections
        self.runner = ArchMVSEvaluator()
        self.worker_lock = threading.Lock()
        self.worker = None
        self.wakeup = threading.Event()
        corrections.evaluations = self

    def ensure_schema(self, connection):
        connection.executescript(SCHEMA)

    def latest(self, correction_id):
        with self.corrections.database() as c:
            self.corrections.ensure_schema(c)
            row = c.execute('SELECT * FROM mesh_correction_evaluations WHERE correction_id=? ORDER BY created_at DESC,id DESC LIMIT 1', (correction_id,)).fetchone()
        if row is None:
            return None
        base = f'/api/mesh-corrections/{correction_id}/evaluations/{row["id"]}'
        return {'id': row['id'], 'createdAt': row['created_at'], 'metrics': json.loads(row['metrics_json']),
                'metricsUrl': base + '/metrics', 'downloadUrl': base + '/download'}

    def folder(self, row, evaluation_id):
        ply, _ = self.corrections.files(row['user_id'], row['group_id'], row['id'])
        return ply.parent / (row['id'] + '.evaluations') / evaluation_id

    def enqueue_in_transaction(self, c, correction_id):
        """Called in the same transaction that inserts the saved mesh revision."""
        existing = c.execute("SELECT id FROM mesh_correction_evaluation_jobs WHERE correction_id=? AND status IN ('queued','working')", (correction_id,)).fetchone()
        if existing:
            return existing['id']
        job_id, now = uuid.uuid4().hex, time.time()
        c.execute('INSERT INTO mesh_correction_evaluation_jobs(id,correction_id,status,message,created_at,updated_at) VALUES(?,?,?,?,?,?)',
                  (job_id, correction_id, 'queued', 'Queued for background ArchMVS evaluation', now, now))
        return job_id

    def job(self, job_id, include_result=False):
        with self.corrections.database() as c:
            self.corrections.ensure_schema(c)
            row = c.execute('SELECT j.*,m.user_id,m.group_id FROM mesh_correction_evaluation_jobs j JOIN mesh_corrections m ON m.id=j.correction_id WHERE j.id=?', (job_id,)).fetchone()
            if not row:
                return None
            position = c.execute("SELECT COUNT(*) FROM mesh_correction_evaluation_jobs WHERE status='queued' AND (created_at<? OR (created_at=? AND id<=?))", (row['created_at'], row['created_at'], row['id'])).fetchone()[0] if row['status'] == 'queued' else None
        result = {'id': row['id'], 'userId': row['user_id'], 'groupId': row['group_id'], 'correctionId': row['correction_id'],
                  'kind': 'evaluate', 'status': row['status'], 'progress': row['progress'], 'message': row['message'],
                  'code': row['code'], 'createdAt': row['created_at'], 'updatedAt': row['updated_at'], 'queuePosition': position}
        if include_result and row['status'] == 'done':
            with self.corrections.database() as c:
                saved = c.execute('SELECT * FROM mesh_corrections WHERE id=?', (row['correction_id'],)).fetchone()
            result['result'] = self.corrections.record_json(saved)
        return result

    def latest_job(self, correction_id):
        with self.corrections.database() as c:
            self.corrections.ensure_schema(c)
            row = c.execute('SELECT id FROM mesh_correction_evaluation_jobs WHERE correction_id=? ORDER BY created_at DESC,id DESC LIMIT 1', (correction_id,)).fetchone()
        return self.job(row['id']) if row else None

    def submit(self, row):
        self.corrections.check_version(row['group_id'], row['source_version'])
        with self.corrections.database() as c:
            self.corrections.ensure_schema(c)
            c.execute('BEGIN IMMEDIATE')
            job_id = self.enqueue_in_transaction(c, row['id'])
        self.wake()
        return self.job(job_id)

    def wake(self):
        self.wakeup.set()
        if not self.app.config.get('MESHSCOPE_EVALUATION_AUTOSTART', True):
            return
        with self.worker_lock:
            if self.worker and self.worker.is_alive():
                return
            database_path = str(self.corrections.users.database_path())
            self.worker = threading.Thread(target=self.dispatch, args=(database_path,), name='archmvs-evaluation-queue', daemon=True)
            self.worker.start()

    def dispatch(self, database_path):
        while str(self.corrections.users.database_path()) == database_path:
            try:
                if self.process_one():
                    continue
            except Exception:
                self.app.logger.exception('Cannot dispatch background mesh evaluation')
            self.wakeup.wait(5)
            self.wakeup.clear()

    @staticmethod
    def process_alive(pid):
        if not pid:
            return False
        try:
            os.kill(pid, 0)
            return True
        except ProcessLookupError:
            return False
        except PermissionError:
            return True

    def recover(self, c):
        now = time.time()
        for row in c.execute("SELECT id,worker_pid,lease_until FROM mesh_correction_evaluation_jobs WHERE status='working'").fetchall():
            if row['lease_until'] < now or not self.process_alive(row['worker_pid']):
                c.execute("UPDATE mesh_correction_evaluation_jobs SET status='queued',progress=0,message=?,worker_pid=NULL,worker_token=NULL,lease_until=0,updated_at=?,next_attempt_at=0 WHERE id=?",
                          ('Service recovered; queued to resume background evaluation', now, row['id']))

    def process_one(self):
        with self.corrections.database() as c:
            self.corrections.ensure_schema(c)
            c.execute('BEGIN IMMEDIATE')
            self.recover(c)
            row = c.execute("SELECT j.id AS job_id,m.* FROM mesh_correction_evaluation_jobs j JOIN mesh_corrections m ON m.id=j.correction_id WHERE j.status='queued' AND j.next_attempt_at<=? ORDER BY j.created_at,j.id LIMIT 1", (time.time(),)).fetchone()
            if row is None:
                return False
            job_id, token, now = row['job_id'], uuid.uuid4().hex, time.time()
            c.execute("UPDATE mesh_correction_evaluation_jobs SET status='working',worker_pid=?,worker_token=?,lease_until=?,attempts=attempts+1,updated_at=?,message=? WHERE id=?",
                      (os.getpid(), token, now + 180, now, 'Evaluating in background', job_id))
        return self.work(job_id, dict(row), token)

    def progress(self, job_id, token, progress, message):
        now = time.time()
        with self.corrections.database() as c:
            c.execute("UPDATE mesh_correction_evaluation_jobs SET progress=?,message=?,updated_at=?,lease_until=? WHERE id=? AND worker_token=? AND status='working'",
                      (progress, message, now, now + 180, job_id, token))

    def work(self, job_id, row, token):
        # A fresh attempt directory prevents a pre-restart container process
        # from writing into the resumed attempt's output files.
        evaluation_id = uuid.uuid4().hex
        destination = self.folder(row, evaluation_id)
        try:
            context = self.corrections.check_version(row['group_id'], row['source_version'])
            ply, _ = self.corrections.files(row['user_id'], row['group_id'], row['id'])
            if not ply.is_file():
                raise CorrectionError('Corrected mesh file was moved or deleted', 404)
            metrics = self.runner.run(ply, context['groundTruth']['path'], destination, evaluation_id,
                                      lambda value, message: self.progress(job_id, token, value, message))
            self.corrections.check_version(row['group_id'], row['source_version'])
            with self.corrections.database() as c:
                self.corrections.ensure_schema(c)
                c.execute('BEGIN IMMEDIATE')
                owned = c.execute("SELECT id FROM mesh_correction_evaluation_jobs WHERE id=? AND worker_token=? AND status='working'", (job_id, token)).fetchone()
                if not owned:
                    shutil.rmtree(destination, ignore_errors=True)
                    return True
                c.execute('INSERT INTO mesh_correction_evaluations VALUES(?,?,?,?)', (evaluation_id, row['id'], json.dumps(metrics, allow_nan=False), datetime.now(timezone.utc).isoformat()))
                c.execute("UPDATE mesh_correction_evaluation_jobs SET status='done',progress=100,message=?,code=NULL,result_evaluation_id=?,updated_at=?,lease_until=0 WHERE id=? AND worker_token=?",
                          ('Original ArchMVS evaluation complete' if not metrics.get('texture_error') else 'Geometry evaluation complete; texture evaluation unavailable (you may retry)', evaluation_id, time.time(), job_id, token))
            return True
        except EvaluationBusy:
            with self.corrections.database() as c:
                c.execute("UPDATE mesh_correction_evaluation_jobs SET status='queued',progress=0,message=?,next_attempt_at=?,updated_at=?,worker_pid=NULL,worker_token=NULL,lease_until=0 WHERE id=? AND worker_token=?",
                          ('Waiting for an available GPU; will retry automatically', time.time() + 15, time.time(), job_id, token))
            return False
        except Exception as error:
            shutil.rmtree(destination, ignore_errors=True)
            if not isinstance(error, (CorrectionError, EvaluationUnavailable)):
                self.app.logger.exception('Background ArchMVS evaluation failed')
            with self.corrections.database() as c:
                c.execute("UPDATE mesh_correction_evaluation_jobs SET status='error',message=?,code=?,updated_at=?,lease_until=0 WHERE id=? AND worker_token=?",
                          (str(error) if isinstance(error, (CorrectionError, EvaluationUnavailable)) else 'Background evaluation failed (you may retry); corrected revision is preserved', getattr(error, 'code', 'evaluation_failed'), time.time(), job_id, token))
            return True

    def result_row(self, correction_id, evaluation_id):
        row = self.corrections.get_record(correction_id)
        if not re.fullmatch('[a-f0-9]{32}', evaluation_id):
            raise CorrectionError('Evaluation revision not found', 404)
        with self.corrections.database() as c:
            self.corrections.ensure_schema(c)
            result = c.execute('SELECT * FROM mesh_correction_evaluations WHERE id=? AND correction_id=?', (evaluation_id, correction_id)).fetchone()
        if result is None:
            raise CorrectionError('Evaluation revision not found', 404)
        return row, result

    def register(self):
        @self.app.post('/api/mesh-corrections/<correction_id>/evaluate')
        def reevaluate_correction(correction_id):
            return jsonify(self.submit(self.corrections.get_record(correction_id))), 202

        @self.app.get('/api/mesh-evaluation-queue')
        def correction_evaluation_queue_summary():
            with self.corrections.database() as c:
                self.corrections.ensure_schema(c)
                rows = c.execute('SELECT status,COUNT(*) AS n FROM mesh_correction_evaluation_jobs GROUP BY status').fetchall()
            counts = {status: 0 for status in ('queued', 'working', 'done', 'error')}
            counts.update({row['status']: row['n'] for row in rows})
            return jsonify(counts)

        @self.app.get('/api/mesh-corrections/<correction_id>/evaluations/<evaluation_id>/metrics')
        def corrected_metrics(correction_id, evaluation_id):
            _, result = self.result_row(correction_id, evaluation_id)
            return jsonify(json.loads(result['metrics_json']))

        @self.app.get('/api/mesh-corrections/<correction_id>/evaluations/<evaluation_id>/download')
        def corrected_evaluation_download(correction_id, evaluation_id):
            row, result = self.result_row(correction_id, evaluation_id)
            folder = self.folder(row, evaluation_id)
            data = io.BytesIO()
            with zipfile.ZipFile(data, 'w', zipfile.ZIP_DEFLATED) as archive:
                archive.writestr('metrics.json', result['metrics_json'])
                if folder.is_dir():
                    for image in sorted(folder.glob('rendered_image/*/*.png')):
                        archive.write(image, str(image.relative_to(folder)))
            data.seek(0)
            return send_file(data, mimetype='application/zip', as_attachment=True, download_name=correction_id + '_archmvs_evaluation.zip', max_age=0)
        return self
