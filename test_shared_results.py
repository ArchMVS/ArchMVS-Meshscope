import hashlib
import json
import os
import unittest
import uuid
from unittest.mock import patch
import numpy as np
import app as meshscope
from test_mesh_corrections import CorrectionApiTests
from test_account_support import PASSWORD,login_client


class SharedResultTests(unittest.TestCase):
    setUp=CorrectionApiTests.setUp
    drain=CorrectionApiTests.drain
    write_points=CorrectionApiTests.write_points
    make_evaluation=CorrectionApiTests.make_evaluation
    group=CorrectionApiTests.group
    submit=CorrectionApiTests.submit
    finish=CorrectionApiTests.finish

    def test_legacy_and_user_records_migrate_once_without_deleting_history(self):
        alice=meshscope.user_access.create_user('alice','Alice',PASSWORD,must_change=False)
        with meshscope.user_access.database() as c:
            c.execute('DELETE FROM shared_alignment_reviews');c.execute('DELETE FROM meshscope_migrations')
            c.execute('INSERT INTO alignment_reviews VALUES(?,?,?,?)',(self.gid,'ok',self.entry['evaluation']['pairVersion'],'2026-01-01'))
            c.execute('INSERT INTO user_alignment_reviews VALUES(?,?,?,?,?,?)',(alice['id'],self.gid,'problem',self.entry['evaluation']['pairVersion'],'2026-02-01',None))
        shared=self.client.get('/api/alignment-reviews').json
        self.assertEqual(shared['scope'],'shared');self.assertEqual(shared['reviews'][0]['status'],'problem')
        response=self.client.put(f'/api/groups/{self.gid}/alignment-review',json=dict(status='unchecked',pairVersion=self.entry['evaluation']['pairVersion']))
        self.assertEqual(response.status_code,200)
        for _ in range(2):self.assertEqual(self.client.get('/api/alignment-reviews').json['reviews'][0]['status'],'unchecked')
        with meshscope.user_access.database() as c:
            self.assertEqual(c.execute('SELECT count(*) FROM alignment_reviews').fetchone()[0],1)
            self.assertEqual(c.execute('SELECT count(*) FROM user_alignment_reviews').fetchone()[0],2)
            self.assertEqual(c.execute('SELECT count(*) FROM shared_alignment_reviews').fetchone()[0],1)

    def test_all_accounts_read_same_saved_mesh_and_stale_edit_cannot_overwrite(self):
        record=self.finish(self.submit())
        self.assertEqual(meshscope.app.test_client().get('/api/mesh-corrections/'+record['id']+'/model').status_code,401)
        bob=meshscope.user_access.create_user('bob','Bob',PASSWORD,must_change=False);client=login_client(meshscope,'bob')
        self.assertEqual(client.get(self.url).json['latest']['id'],record['id'])
        self.assertTrue(client.get(self.url).json['shared']);self.assertFalse(client.get(self.url).json['readOnly'])
        payload=dict(matrix=np.eye(4).tolist(),cuts=[],sourceVersion=self.context['sourceVersion'],expectedRevision=None)
        self.assertEqual(client.post(self.url,json=payload).status_code,409)
        response=client.post(self.url,json={**payload,'expectedRevision':record['id']})
        self.drain();saved=client.get('/api/mesh-correction-jobs/'+response.json['id']).json
        self.assertEqual(saved['status'],'done');revision=saved['result']['id']
        self.assertEqual(self.client.get(self.url).json['latest']['id'],revision)
        self.assertEqual(self.submit(expectedRevision=record['id']).status_code,409)
        for correction in [record['id'],revision]:
            response=client.get('/api/mesh-corrections/'+correction+'/download');self.addCleanup(response.close);self.assertEqual(response.status_code,200)
        evaluation=self.client.get(f'/api/groups/{self.gid}/evaluation').json
        self.assertEqual(evaluation['sharedCorrection']['id'],revision)
        self.assertEqual(evaluation['sharedReview']['status'],'manual')
        self.assertEqual(hashlib.sha256(self.source.read_bytes()).hexdigest(),self.source_hash)
        self.assertEqual(self.client.get('/api/alignment-reviews').json['reviews'],client.get('/api/alignment-reviews').json['reviews'])

    def test_dashboard_uses_latest_completed_metrics_and_pending_does_not_use_old_metrics(self):
        record=self.finish(self.submit())
        original=self.client.get('/api/evaluation/summary?results=original&refresh=1').json
        pending=self.client.get('/api/evaluation/summary?refresh=1').json
        self.assertEqual(pending['sharedResults']['pendingCorrectedMetrics'],1)
        self.assertEqual(pending['stats']['metricsFiles'],0)
        metrics={'geometric':{'CD_L2':.123,'F-Score':.95,'NC':.99},'texture':{'psnr':30,'lpips':.1,'ssim':.9}}
        with meshscope.user_access.database() as c:
            c.execute('INSERT INTO mesh_correction_evaluations VALUES(?,?,?,?)',(uuid.uuid4().hex,record['id'],json.dumps(metrics),'2026-11-15'))
        updated=self.client.get('/api/evaluation/summary').json
        self.assertNotEqual(pending['resultKey'],updated['resultKey'])
        self.assertEqual(updated['stats']['metricsFiles'],1)
        self.assertEqual(updated['sharedResults']['pendingCorrectedMetrics'],0)
        cd=next(series for series in updated['series'] if series['metricId']=='CD_L2')
        self.assertAlmostEqual(cd['points'][0]['value'],.123)
        overrides,_=meshscope.shared_results.metric_overrides();self.assertEqual(overrides[self.gid]['metrics'],metrics)
        original_again=self.client.get('/api/evaluation/summary?results=original').json
        self.assertEqual(original_again['stats'],original['stats'])
        next_record=self.finish(self.submit(expectedRevision=record['id']))
        newer=self.client.get('/api/evaluation/summary').json
        self.assertEqual(newer['stats']['metricsFiles'],0)
        self.assertEqual(newer['sharedResults']['pendingCorrectedMetrics'],1)
        self.assertNotEqual(next_record['id'],record['id'])

    def test_updated_source_disables_shared_correction_and_requires_review(self):
        self.finish(self.submit());stat=self.source.stat();os.utime(self.source,ns=(stat.st_atime_ns,stat.st_mtime_ns+1000000))
        data=self.client.get(f'/api/groups/{self.gid}/evaluation').json
        self.assertTrue(data['sharedCorrection']['stale']);self.assertTrue(data['sharedReview']['stale'])
        self.assertEqual(data['sharedReview']['status'],'unchecked')
        overrides,_=meshscope.shared_results.metric_overrides();self.assertNotIn(self.gid,overrides)


if __name__=='__main__':unittest.main()
