"""Durable queue, nonblocking save, ownership, recovery and immutable exports."""
import hashlib
import io
import json
import os
import sqlite3
import threading
import time
import unittest
from unittest.mock import patch
import zipfile

import app as meshscope
from archmvs_adapter import EvaluationBusy, EvaluationUnavailable
from correction_evaluations import CorrectionEvaluations
from mesh_source_archive import archive_seg
from test_mesh_corrections import CorrectionApiTests
from test_account_support import PASSWORD, login_client

METRICS={'geometric':{'CD_L2':1.25,'F-Score':.8,'NC':.95},'texture':{'psnr':24.,'lpips':.12,'ssim':.85},
 'texture_status':'success','configuration':{'engine':'archmvs','autoAlignment':False,'pose':'manual-fixed','f_threshold':2,'num_cameras':15}}


class NativeEvaluationTests(unittest.TestCase):
    setUp=CorrectionApiTests.setUp
    drain=CorrectionApiTests.drain
    write_points=CorrectionApiTests.write_points
    make_evaluation=CorrectionApiTests.make_evaluation
    group=CorrectionApiTests.group
    submit=CorrectionApiTests.submit

    def finish(self,response):
        if response.json.get('kind')!='evaluate':return CorrectionApiTests.finish(self,response)
        job=response.json;deadline=time.time()+20
        while job['status'] not in {'done','error'} and time.time()<deadline:
            if job['status']=='queued':meshscope.correction_evaluations.process_one()
            else:time.sleep(.01)
            job=self.client.get('/api/mesh-correction-jobs/'+job['id']).json
        self.assertEqual(job['status'],'done',job)
        return job['result']

    def fake_run(self,source,target,destination,job_id,progress):
        destination.mkdir(parents=True);(destination/'metrics.json').write_text(json.dumps(METRICS))
        renders=destination/'rendered_image/source';renders.mkdir(parents=True)
        (renders/'manual_000.png').write_bytes(b'test-render')
        return METRICS

    def native(self,record):return self.client.post('/api/mesh-corrections/'+record['id']+'/evaluate',json={})

    def runner(self,side_effect=None):
        patch.object(meshscope.correction_evaluations.runner,'run',side_effect=side_effect or self.fake_run).start()

    def test_original_seg_is_immutable_deduplicated_snapshot(self):
        record=self.finish(self.submit());original=self.source.read_bytes()
        snapshot=record['statistics']['originalSeg']
        self.assertEqual(snapshot['sha256'],hashlib.sha256(original).hexdigest())
        self.assertEqual(snapshot,archive_seg(self.source,meshscope.mesh_corrections.root/'original-seg'))
        self.assertEqual(len(list((meshscope.mesh_corrections.root/'original-seg').glob('*.ply'))),1)
        self.source.write_bytes(b'new externally regenerated source')
        response=self.client.get(record['originalSegUrl']);self.addCleanup(response.close)
        self.assertEqual(response.data,original)
        meshscope.user_access.create_user('other','Other',PASSWORD,must_change=False)
        response=login_client(meshscope,'other').get(record['originalSegUrl']);self.addCleanup(response.close);self.assertEqual(response.status_code,200)

    def test_save_enqueues_without_running_either_evaluator(self):
        with patch.object(meshscope.correction_evaluations.runner,'run',side_effect=AssertionError('GPU eval must not run during save')) as native, patch('mesh_corrections.geometric_check',side_effect=AssertionError('quick eval must not run during save')) as quick:
            record=self.finish(self.submit())
        native.assert_not_called();quick.assert_not_called()
        self.assertEqual(record['metrics'],{})
        self.assertEqual(record['evaluationJob']['status'],'queued')
        self.assertEqual(self.client.get('/api/mesh-evaluation-queue').json['queued'],1)
        # Repeated requests attach to the same task rather than duplicate work.
        self.assertEqual(self.native(record).json['id'],record['evaluationJob']['id'])

    def test_native_metrics_download_and_geometry_remain_unchanged(self):
        record=self.finish(self.submit());quick=record['metrics']
        corrected,_=meshscope.mesh_corrections.files(record['userId'],self.gid,record['id'])
        before=hashlib.sha256(corrected.read_bytes()).hexdigest()
        original_metrics=(self.directory/'metrics.json').read_bytes()
        self.runner();evaluated=self.finish(self.native(record))
        self.assertEqual(evaluated['metrics'],METRICS);self.assertEqual(evaluated['quickMetrics'],quick)
        reloaded=login_client(meshscope).get('/api/mesh-corrections/'+record['id']).json
        self.assertEqual(reloaded['evaluation'],evaluated['evaluation'])
        self.assertEqual(reloaded['evaluationJob']['status'],'done')
        self.assertEqual(hashlib.sha256(corrected.read_bytes()).hexdigest(),before)
        self.assertEqual((self.directory/'metrics.json').read_bytes(),original_metrics)
        self.assertEqual(hashlib.sha256(self.source.read_bytes()).hexdigest(),self.source_hash)
        response=self.client.get(evaluated['evaluation']['downloadUrl']);self.addCleanup(response.close)
        with zipfile.ZipFile(io.BytesIO(response.data)) as z:
            self.assertEqual(json.loads(z.read('metrics.json')),METRICS)
            self.assertIn('rendered_image/source/manual_000.png',z.namelist())
        self.assertEqual(self.client.get(evaluated['evaluation']['metricsUrl']).json,METRICS)
        meshscope.user_access.create_user('other','Other',PASSWORD,must_change=False);other=login_client(meshscope,'other')
        self.assertEqual(other.get(evaluated['evaluation']['metricsUrl']).status_code,200)
        response=other.get(evaluated['evaluation']['downloadUrl']);self.addCleanup(response.close);self.assertEqual(response.status_code,200)
        self.assertEqual(other.get('/api/mesh-correction-jobs/'+record['evaluationJob']['id']).status_code,200)
        self.assertEqual(other.post('/api/mesh-corrections/'+record['id']+'/evaluate',json={}).status_code,202)
        self.assertEqual(other.get('/api/mesh-evaluation-queue').json,{'queued':1,'working':0,'done':1,'error':0})
        self.assertEqual(self.client.get('/api/alignment-reviews').json['reviews'][0]['status'],'manual')

    def test_failure_keeps_saved_revision_and_previous_metrics(self):
        record=self.finish(self.submit());self.runner();evaluated=self.finish(self.native(record))
        with patch.object(meshscope.correction_evaluations.runner,'run',side_effect=EvaluationUnavailable('Test: evaluation unavailable')):
            response=self.native(record);meshscope.correction_evaluations.process_one()
            job=self.client.get('/api/mesh-correction-jobs/'+response.json['id']).json
        self.assertEqual(job['status'],'error')
        current=self.client.get('/api/mesh-corrections/'+record['id']).json
        self.assertEqual(current['evaluation'],evaluated['evaluation']);self.assertEqual(current['metrics'],METRICS)
        self.assertEqual(self.native(record).json['status'],'queued')

    def test_source_change_discards_evaluation_without_touching_old_eval(self):
        record=self.finish(self.submit())
        def changed(*args):
            result=self.fake_run(*args)
            stat=self.target.stat();os.utime(self.target,ns=(stat.st_atime_ns,stat.st_mtime_ns+1_000_000))
            return result
        self.runner(changed);response=self.native(record);meshscope.correction_evaluations.process_one()
        job=self.client.get('/api/mesh-correction-jobs/'+response.json['id']).json
        self.assertEqual(job['status'],'error');self.assertEqual(job['code'],'source_changed')
        self.assertNotIn('evaluation',self.client.get('/api/mesh-corrections/'+record['id']).json)

    def test_continuous_saves_queue_multiple_revisions_for_same_user(self):
        record=self.finish(self.submit());entered=threading.Event();release=threading.Event()
        self.addCleanup(release.set)
        def waiting(*args):
            entered.set();release.wait(10);return self.fake_run(*args)
        self.runner(waiting)
        worker=threading.Thread(target=meshscope.correction_evaluations.process_one)
        self.addCleanup(lambda:worker.join(15))
        worker.start();self.assertTrue(entered.wait(5))
        duplicate=self.native(record);self.assertEqual(duplicate.json['id'],record['evaluationJob']['id'])
        next_record=self.finish(self.submit(expectedRevision=record['id']))
        self.assertNotEqual(next_record['id'],record['id'])
        counts=self.client.get('/api/mesh-evaluation-queue').json
        self.assertEqual((counts['working'],counts['queued']),(1,1))
        release.set();worker.join(10)
        self.finish(self.native(next_record))
        self.assertEqual(self.client.get(self.url).json['latest']['id'],next_record['id'])
        self.assertEqual(self.client.get('/api/alignment-reviews').json['reviews'][0]['status'],'manual')

    def test_queue_survives_new_scheduler_and_recovers_interrupted_work(self):
        first=self.finish(self.submit());second=self.finish(self.submit(expectedRevision=first['id']))
        with meshscope.mesh_corrections.database() as c:
            c.execute("UPDATE mesh_correction_evaluation_jobs SET status='working',worker_pid=2147483647,worker_token='old-worker',lease_until=? WHERE id=?",(time.time()+180,first['evaluationJob']['id']))
        old=meshscope.mesh_corrections.evaluations
        with patch.object(meshscope.mesh_corrections,'evaluations',old):
            restarted=CorrectionEvaluations(meshscope.app,meshscope.mesh_corrections)
            restarted.runner.run=self.fake_run
            self.assertTrue(restarted.process_one());self.assertTrue(restarted.process_one())
            self.assertEqual(restarted.job(first['evaluationJob']['id'])['status'],'done')
            self.assertEqual(restarted.job(second['evaluationJob']['id'])['status'],'done')

    def test_busy_gpu_requeues_automatically_and_still_accepts_saves(self):
        first=self.finish(self.submit());self.runner(lambda *args:(_ for _ in ()).throw(EvaluationBusy('GPU busy')))
        self.assertFalse(meshscope.correction_evaluations.process_one())
        self.assertEqual(self.client.get('/api/mesh-corrections/'+first['id']).json['evaluationJob']['status'],'queued')
        second=self.finish(self.submit(expectedRevision=first['id']))
        with meshscope.mesh_corrections.database() as c:c.execute('UPDATE mesh_correction_evaluation_jobs SET next_attempt_at=0')
        with patch.object(meshscope.correction_evaluations.runner,'run',side_effect=self.fake_run):
            self.assertTrue(meshscope.correction_evaluations.process_one())
        self.assertEqual(self.client.get('/api/mesh-corrections/'+second['id']).json['evaluationJob']['status'],'queued')

    def test_queue_insert_failure_rolls_back_saved_revision(self):
        with patch.object(meshscope.correction_evaluations,'enqueue_in_transaction',side_effect=sqlite3.OperationalError('test disk failure')):
            response=self.submit();self.drain()
        job=self.client.get('/api/mesh-correction-jobs/'+response.json['id']).json
        self.assertEqual(job['status'],'error')
        self.assertIsNone(self.client.get(self.url).json['latest'])
        self.assertEqual(self.client.get('/api/mesh-evaluation-queue').json['queued'],0)
        self.assertEqual(list(meshscope.mesh_corrections.root.glob('user_*/*/*.ply')),[])


if __name__=='__main__':unittest.main()
