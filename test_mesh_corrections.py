"""Real geometry, immutable export, ownership, revision and source conflicts."""
import hashlib
import io
import json
import os
import time
import unittest
from unittest.mock import patch

import numpy as np
import trimesh

import app as meshscope
from mesh_corrections import CorrectionError, crop_mesh, geometric_check, validate_cuts, validate_matrix
from test_evaluation import EvaluationTests
from test_account_support import login_client, PASSWORD


class GeometryTests(unittest.TestCase):
    def test_fragment_cut_composes_with_boxes_and_rejects_invalid_masks(self):
        mesh = trimesh.creation.box()
        fragment = dict(kind="fragments", faceCount=12, bits="CgE=")  # faces 1, 3, 8
        box = dict(planes=[[1,0,0,0],[-1,0,0,1],[0,1,0,1],[0,-1,0,1],[0,0,1,1],[0,0,-1,1]])
        keep = mesh.triangles_center[:, 0] < 0
        keep[[1, 3, 8]] = False
        for cuts in ([box, fragment], [fragment, box]):
            cropped = crop_mesh(mesh, validate_cuts(cuts))
            np.testing.assert_allclose(cropped.triangles, mesh.triangles[keep])
        self.assertEqual(len(validate_cuts([fragment] + [box]*64)), 65)
        for cuts in ([fragment]*2, [box]*65, [dict(fragment,faceCount=True)],
                     [dict(fragment,faceCount=10_000_001)], [dict(fragment,bits=None)]):
            with self.assertRaises(CorrectionError):
                validate_cuts(cuts)
        for invalid in ("", "#!!!", "AQ==", "AAAA", "AAA=", "ABA="):
            with self.assertRaises(CorrectionError):
                validate_cuts([dict(fragment,bits=invalid)])
        for bad in (dict(fragment,faceCount=11), dict(fragment,bits="/w8=")):
            with self.assertRaises(CorrectionError):
                crop_mesh(mesh, validate_cuts([bad]))

    def test_only_positive_uniform_affine_transforms(self):
        np.testing.assert_equal(validate_matrix(np.eye(4)), np.eye(4))
        for bad in ([], np.diag([1, 2, 1, 1]), np.diag([-1, 1, 1, 1]), np.zeros((4,4)), np.eye(4)*float('nan')):
            with self.assertRaises(CorrectionError): validate_matrix(bad)
        matrix=np.eye(4); matrix[:3,:3]*=2; matrix[:3,3]=[1,2,3]
        validate_matrix(matrix)

    def test_source_space_crop_preserves_source_and_colors(self):
        mesh=trimesh.creation.box(); mesh.visual.vertex_colors=[220,30,50,255]
        before=mesh.export(file_type='ply')
        planes=[[1,0,0,0],[ -1,0,0,1],[0,1,0,1],[0,-1,0,1],[0,0,1,1],[0,0,-1,1]]
        cut=validate_cuts([{'planes':planes}]); cropped=crop_mesh(mesh,cut)
        self.assertGreater(len(cropped.faces),0); self.assertLess(len(cropped.faces),len(mesh.faces))
        self.assertTrue(np.all(cropped.triangles_center[:,0]<0))
        self.assertTrue(np.all(cropped.visual.vertex_colors==[220,30,50,255]))
        self.assertEqual(mesh.export(file_type='ply'),before)
        with self.assertRaises(CorrectionError): validate_cuts([{'planes':[[0,0,0,1]]*6}])
        with self.assertRaises(CorrectionError): crop_mesh(mesh,validate_cuts([{'planes':[[1,0,0,2],[-1,0,0,2],[0,1,0,2],[0,-1,0,2],[0,0,1,2],[0,0,-1,2]]}]))

    def test_deterministic_geometric_check_responds_to_alignment(self):
        mesh=trimesh.creation.box(); near=geometric_check(mesh,mesh,count=3000)
        self.assertEqual(near,geometric_check(mesh,mesh,count=3000))
        shifted=mesh.copy();shifted.apply_translation([5,0,0])
        far=geometric_check(shifted,mesh,count=3000)
        self.assertGreater(far['geometric']['CD_L2'],near['geometric']['CD_L2']+1)
        self.assertEqual(far['geometric']['F-Score'],0)
        self.assertTrue(np.isfinite(list(near['geometric'].values())).all())


class CorrectionApiTests(unittest.TestCase):
    write_points=EvaluationTests.write_points
    make_evaluation=EvaluationTests.make_evaluation
    group=EvaluationTests.group

    def setUp(self):
        EvaluationTests.setUp(self)
        self.directory=self.make_evaluation()
        self.source=self.frame/'segment3d/sam2_artifact/artifact_mesh.ply'
        self.source.parent.mkdir(parents=True)
        self.target=self.frame/'reconstruction/gt.ply';self.target.parent.mkdir(parents=True)
        mesh=trimesh.creation.box();mesh.visual.vertex_colors=[180,20,10,255]
        mesh.export(self.source);mesh.export(self.target)
        (self.directory/'metrics.json').write_text(json.dumps({'alignment':{'transformation':np.eye(4).tolist()}}))
        meshscope.scan_sources(force=True)
        self.entry=self.group();self.gid=self.entry['id'];self.url=f'/api/groups/{self.gid}/mesh-corrections'
        self.context=self.client.get(self.url).json
        self.assertTrue(self.context['available'],self.context)
        self.source_hash=hashlib.sha256(self.source.read_bytes()).hexdigest()
        self.addCleanup(self.drain)

    def drain(self):
        deadline=time.time()+20
        while time.time()<deadline:
            with meshscope.mesh_corrections.lock:
                active=any(j['status'] in {'working','queued'} for j in meshscope.mesh_corrections.jobs.values())
            if not active:return
            time.sleep(.02)
        self.fail('correction worker did not finish')

    def submit(self,**changes):
        payload={'matrix':np.eye(4).tolist(),'cuts':[],'sourceVersion':self.context['sourceVersion'],'expectedRevision':None}
        payload.update(changes)
        return self.client.post(self.url,json=payload)

    def finish(self,response):
        self.assertEqual(response.status_code,202,response.json)
        job=response.json
        deadline=time.time()+20
        while job['status'] not in {'done','error'} and time.time()<deadline:
            time.sleep(.02);job=self.client.get('/api/mesh-correction-jobs/'+job['id']).json
        self.assertEqual(job['status'],'done',job)
        return job['result']

    def test_export_roundtrip_and_independent_users_admin_access(self):
        matrix=np.eye(4);matrix[:3,3]=[.1,.2,.3]
        record=self.finish(self.submit(matrix=matrix.tolist()))
        response=self.client.get(record['downloadUrl']);self.addCleanup(response.close)
        self.assertEqual(response.status_code,200)
        corrected=trimesh.load(io.BytesIO(response.data),file_type='ply',process=False)
        original=trimesh.load(self.source,process=False)
        np.testing.assert_allclose(corrected.vertices,original.vertices+[.1,.2,.3],atol=1e-6)
        self.assertEqual(record['statistics']['faces'],len(original.faces))
        self.assertEqual(hashlib.sha256(self.source.read_bytes()).hexdigest(),self.source_hash)
        self.assertEqual(self.client.get('/api/alignment-reviews').json['reviews'][0]['status'],'manual')
        self.assertEqual(self.client.get(self.url).json['latest']['id'],record['id'])
        other=meshscope.user_access.create_user('other','Other',PASSWORD,must_change=False)
        regular=login_client(meshscope,'other')
        for suffix in ('','/model','/download'):
            response=regular.get('/api/mesh-corrections/'+record['id']+suffix);self.addCleanup(response.close);self.assertEqual(response.status_code,200)
        self.assertEqual(regular.get(self.url+'?userId='+str(self.test_account['id'])).status_code,403)
        self.assertEqual(regular.get(self.url).json['latest']['id'],record['id'])
        # Save the second user's own revision: administrator can inspect read-only.
        payload={'matrix':np.eye(4).tolist(),'cuts':[],'sourceVersion':self.context['sourceVersion'],'expectedRevision':record['id']}
        response=regular.post(self.url,json=payload)
        self.drain();job=regular.get('/api/mesh-correction-jobs/'+response.json['id']).json
        self.assertEqual(job['status'],'done',job)
        read=self.client.get(self.url+'?userId='+str(other['id'])).json
        self.assertTrue(read['readOnly']);self.assertEqual(read['latest']['id'],job['result']['id'])
        download=self.client.get(job['result']['downloadUrl']);self.addCleanup(download.close)
        self.assertEqual(download.status_code,200)
        self.assertEqual(meshscope.user_access.user_items(other['id'])[0]['status'],'manual')
        self.assertEqual(meshscope.user_access.user_items(other['id'])[0]['updatedAt'],job['result']['createdAt'])

    def test_fragment_deletion_is_versioned_and_exported_without_changing_source(self):
        body = trimesh.load(self.source, process=False)
        islands = trimesh.Trimesh(vertices=[[2,0,0],[2,1,0],[2,0,1],[3,0,0],[3,1,0],[3,0,1]],
                                  faces=[[0,1,2],[3,4,5]], process=False)
        trimesh.util.concatenate([body, islands]).export(self.source)
        before = self.source.read_bytes(), self.target.read_bytes()
        meshscope.scan_sources(force=True)
        self.context = self.client.get(self.url).json
        cuts = [dict(kind="fragments", faceCount=14, bits="ADA=")]  # faces 12, 13
        saved = self.finish(self.submit(cuts=cuts))
        self.assertEqual(saved["statistics"]["deletedFaces"], 2)
        self.assertEqual(self.client.get(self.url).json["latest"]["cuts"], cuts)
        for field, fmt in (("downloadUrl","ply"), ("modelUrl","glb")):
            with self.client.get(saved[field]) as response:
                self.assertEqual(response.status_code, 200)
                result = trimesh.load(io.BytesIO(response.data), file_type=fmt, force="mesh", process=False)
                np.testing.assert_allclose(result.triangles, body.triangles)
        self.assertEqual(before, (self.source.read_bytes(), self.target.read_bytes()))

    def test_versions_and_source_changes_reject_stale_edits(self):
        record=self.finish(self.submit())
        stale=self.submit();self.assertEqual(stale.status_code,409);self.assertEqual(stale.json['code'],'revision_changed')
        stat=self.source.stat();os.utime(self.source,ns=(stat.st_atime_ns,stat.st_mtime_ns+1_000_000))
        context=self.client.get(self.url).json;self.assertTrue(context['latest']['stale'])
        changed=self.submit(expectedRevision=record['id'])
        self.assertEqual(changed.status_code,409);self.assertEqual(changed.json['code'],'source_changed')
        # Immutable previous export is retained even when source changes.
        download=self.client.get(record['downloadUrl']);self.addCleanup(download.close)
        self.assertEqual(download.status_code,200)

    def test_source_change_during_processing_does_not_publish(self):
        from mesh_corrections import archive_seg as original_check
        def changing(*args,**kwargs):
            result=original_check(*args,**kwargs)
            stat=self.source.stat();os.utime(self.source,ns=(stat.st_atime_ns,stat.st_mtime_ns+1000000))
            return result
        with patch('mesh_corrections.archive_seg',side_effect=changing):
            response=self.submit();self.drain()
            job=self.client.get('/api/mesh-correction-jobs/'+response.json['id']).json
        self.assertEqual(job['status'],'error');self.assertEqual(job['code'],'source_changed')
        self.assertIsNone(self.client.get(self.url).json['latest'])
        self.assertEqual(list(meshscope.mesh_corrections.root.glob('user_*/*/*.ply')),[])

    def test_saved_labels_link_current_owned_revision(self):
        record=self.finish(self.submit())
        url=f'/api/groups/{self.gid}/alignment-review'
        payload={'status':'ok','pairVersion':self.entry['evaluation']['pairVersion'],'correctionId':record['id']}
        marked=self.client.put(url,json=payload)
        self.assertEqual(marked.status_code,200,marked.json);self.assertEqual(marked.json['correctionId'],record['id'])
        meshscope.user_access.create_user('other','Other',PASSWORD,must_change=False)
        other=login_client(meshscope,'other')
        self.assertEqual(other.put(url,json=payload).status_code,200)
        self.assertEqual(other.get('/api/alignment-reviews').json['reviews'][0]['status'],'manual')
        stat=self.source.stat();os.utime(self.source,ns=(stat.st_atime_ns,stat.st_mtime_ns+1_000_000))
        self.assertTrue(self.client.get('/api/alignment-reviews').json['reviews'][0]['stale'])
        self.assertEqual(self.client.put(url,json=payload).status_code,409)

    def test_manual_correction_is_completed_without_a_verdict_and_survives_reset(self):
        record=self.finish(self.submit())
        with meshscope.user_access.database() as c:
            c.execute("INSERT INTO label_assignments VALUES(?,?,?,?)", (self.test_account['id'],self.gid,self.test_account['id'],'2026-11-13'))
            self.assertEqual(c.execute("SELECT count(*) FROM user_alignment_reviews").fetchone()[0],0)
        review=self.client.get('/api/alignment-reviews').json['reviews'][0]
        self.assertEqual((review['status'],review['correctionId']),('manual',record['id']))
        users=self.client.get('/api/admin/users').json['users']
        mine=next(u for u in users if u['id']==self.test_account['id'])
        self.assertEqual((mine['completed'],mine['manual'],mine['reviewed']),(1,1,1))
        detail=self.client.get(f"/api/admin/users/{self.test_account['id']}/reviews?scope=assigned").json['items'][0]
        self.assertEqual(detail['status'],'manual')
        url=f'/api/groups/{self.gid}/alignment-review'
        payload={'pairVersion':self.entry['evaluation']['pairVersion'],'correctionId':record['id']}
        response=self.client.put(url,json={**payload,'status':'ok'})
        self.assertEqual((response.json['status'],response.json['verdictStatus']),('manual','ok'))
        response=self.client.put(url,json={**payload,'status':'unchecked'})
        self.assertEqual(response.json['status'],'manual')
        with meshscope.user_access.database() as c:
            self.assertEqual(c.execute("SELECT status FROM user_alignment_reviews").fetchone()[0],'unchecked')
        stat=self.source.stat();os.utime(self.source,ns=(stat.st_atime_ns,stat.st_mtime_ns+1_000_000))
        review=self.client.get('/api/alignment-reviews').json['reviews'][0]
        self.assertTrue(review['stale']);self.assertEqual(review['status'],'unchecked')
        mine=next(u for u in self.client.get('/api/admin/users').json['users'] if u['id']==self.test_account['id'])
        self.assertEqual((mine['completed'],mine['stale']),(0,1))

    def test_failed_export_leaves_no_revision_or_label(self):
        with patch('mesh_corrections.archive_seg',side_effect=CorrectionError('Test: save failed',503)):
            response=self.submit();self.drain()
            job=self.client.get('/api/mesh-correction-jobs/'+response.json['id']).json
        self.assertEqual(job['status'],'error')
        self.assertIsNone(self.client.get(self.url).json['latest'])
        self.assertEqual(self.client.get('/api/alignment-reviews').json['reviews'],[])


if __name__=='__main__':unittest.main()
