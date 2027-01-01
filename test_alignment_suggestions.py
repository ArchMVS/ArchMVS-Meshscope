import hashlib
import os
import threading
import time
import unittest
from unittest.mock import Mock,patch
import numpy as np
import app as meshscope
from alignment_search import validate_strength,search_parameters,displacement,run_search
from alignment_suggestions import local_refinement
from test_mesh_corrections import CorrectionApiTests
from test_account_support import PASSWORD,login_client


class ParameterTests(unittest.TestCase):
    def test_strength_validation_and_continuity(self):
        for value in [True,False,None,'0.5',-1,1.01,float('nan'),float('inf')]:
            with self.assertRaises(ValueError):validate_strength(value)
        for s in [0,.01,.5,.99,1]:self.assertEqual(validate_strength(s),s)
        left=search_parameters(.5-1e-8,1);right=search_parameters(.5+1e-8,1)
        for key in ['angle','shift','minimum','maximum']:self.assertAlmostEqual(left[key],right[key],places=5)
        self.assertEqual(search_parameters(.5,1)['angle'],60)
        self.assertAlmostEqual(search_parameters(.5,1)['minimum'],.8)
        self.assertAlmostEqual(search_parameters(.5,1)['maximum'],1.2)
        self.assertEqual(search_parameters(1,1)['minimum'],.35)
        self.assertIsNone(search_parameters(1,1)['shift'])

    def test_center_shift_does_not_depend_on_world_origin(self):
        rotation=np.array([[0,-1,0],[1,0,0],[0,0,1]])
        center=np.array([10000.,-20000.,5000.]);matrix=np.eye(4)
        matrix[:3,:3]=rotation;matrix[:3,3]=center-rotation@center
        angle,movement,scale=displacement(matrix,center)
        self.assertAlmostEqual(angle,90);self.assertAlmostEqual(movement,0);self.assertAlmostEqual(scale,1)

    def test_one_calls_the_actual_original_function_with_original_configuration(self):
        original=Mock();matrix=np.eye(4);matrix[0,3]=2
        original.align_meshes.return_value=(object(),matrix,{'score':.1})
        source,target=object(),object()
        result=run_search(source,target,1,original,{},lambda *_:None)
        original.align_meshes.assert_called_once_with(source,target,max_iter=100000,num_points=16000,seed=0,
            icp_with_scaling=True,min_normalized_scale=.35,max_normalized_scale=1.5,return_diagnostics=True)
        self.assertEqual(result['engine'],'archmvs-original')
        np.testing.assert_equal(result['candidates'][0]['delta'],matrix)

    def test_intermediate_sampling_and_multilevel_icp_recover_a_known_shift(self):
        import open3d as o3d
        from types import SimpleNamespace
        points=np.random.default_rng(0).uniform(-.5,.5,(1000,3))
        def mesh(vertices):
            return SimpleNamespace(vertices=vertices,get_max_bound=lambda:vertices.max(axis=0),get_min_bound=lambda:vertices.min(axis=0))
        source,target=mesh(points+[.02,0,0]),mesh(points)
        def normalized(m,*_):return o3d.geometry.PointCloud(o3d.utility.Vector3dVector(m.vertices)),None,np.eye(4),np.eye(4)
        def score(a,b,matrix,threshold):
            result=o3d.pipelines.registration.evaluate_registration(a,b,threshold,matrix)
            return SimpleNamespace(score=result.inlier_rmse,source_overlap=result.fitness,target_overlap=result.fitness)
        original=SimpleNamespace(normalize_mesh_and_sample_pcd=normalized,_similarity_scale=lambda m:float(np.cbrt(np.linalg.det(m[:3,:3]))),
            _scale_in_bounds=lambda m,low,high:low<=np.cbrt(np.linalg.det(m[:3,:3]))<=high,
            _pca_candidates=lambda *_:[],_fpfh_candidates=lambda *_,**__:[],_score_candidate=score)
        result=run_search(source,target,.5,original,{},lambda *_:None)
        self.assertTrue(result['improved']);self.assertEqual(result['engine'],'hybrid')
        self.assertEqual(len(result['parameters']['thresholds']),4)
        np.testing.assert_allclose(np.asarray(result['candidates'][0]['delta'])[:3,3],[-.02,0,0],atol=1e-5)


class SuggestionApiTests(unittest.TestCase):
    setUp=CorrectionApiTests.setUp
    drain=CorrectionApiTests.drain
    write_points=CorrectionApiTests.write_points
    make_evaluation=CorrectionApiTests.make_evaluation
    group=CorrectionApiTests.group

    def create(self,strength=.5,**changes):
        data=dict(matrix=np.eye(4).tolist(),cuts=[],sourceVersion=self.context['sourceVersion'],strength=strength)
        data.update(changes)
        return self.client.post(f'/api/groups/{self.gid}/alignment-suggestions',json=data)

    def finish(self,response):
        self.assertEqual(response.status_code,202,response.json);job=response.json
        deadline=time.time()+20
        while job['status'] in {'queued','working'} and time.time()<deadline:
            time.sleep(.02);job=self.client.get('/api/alignment-suggestion-jobs/'+job['id']).json
        self.assertNotIn(job['status'],{'queued','working'},job)
        return job

    def result(self,*args):
        return dict(engine='hybrid',strength=args[4],candidates=[dict(delta=np.eye(4).tolist(),diagnostics={})])

    def test_zero_matches_legacy_icp_and_does_not_run_container(self):
        import open3d as o3d
        from mesh_corrections import load_triangle_mesh,sample_surface
        source=load_triangle_mesh(self.source);target=load_triangle_mesh(self.target)
        a,_=sample_surface(source,15000,42);b,_=sample_surface(target,20000,43)
        expected=o3d.pipelines.registration.registration_icp(
            o3d.geometry.PointCloud(o3d.utility.Vector3dVector(a)),o3d.geometry.PointCloud(o3d.utility.Vector3dVector(b)),
            np.sqrt(3)*.03,np.eye(4),o3d.pipelines.registration.TransformationEstimationPointToPoint(False),
            o3d.pipelines.registration.ICPConvergenceCriteria(max_iteration=50))
        with patch.object(meshscope.alignment_suggestions.runner,'run',side_effect=AssertionError('no Docker at zero')):
            job=self.finish(self.create(0))
        self.assertEqual(job['status'],'done',job)
        self.assertEqual(job['result']['engine'],'web-local')
        np.testing.assert_allclose(job['result']['candidates'][0]['matrix'],expected.transformation,atol=1e-12)

    def test_cropped_current_pose_is_used_without_saving_or_mutating_originals(self):
        matrix=np.eye(4);matrix[:3,3]=[2,3,4]
        with patch.object(meshscope.alignment_suggestions.runner,'run',side_effect=self.result) as run:
            job=self.finish(self.create(matrix=matrix.tolist()))
        self.assertEqual(job['status'],'done',job)
        np.testing.assert_allclose(run.call_args.args[0].centroid,[2,3,4])
        np.testing.assert_allclose(job['result']['candidates'][0]['matrix'],matrix)
        self.assertEqual(hashlib.sha256(self.source.read_bytes()).hexdigest(),self.source_hash)
        self.assertIsNone(self.client.get(self.url).json['latest'])
        self.assertEqual(self.client.get('/api/alignment-reviews').json['reviews'],[])
        with meshscope.user_access.database() as c:
            self.assertEqual(c.execute('SELECT count(*) FROM mesh_corrections').fetchone()[0],0)

    def test_cancel_ownership_and_late_completion_cannot_publish(self):
        entered,release=threading.Event(),threading.Event()
        def waiting(*args):entered.set();release.wait(5);return self.result(*args)
        with patch.object(meshscope.alignment_suggestions.runner,'run',side_effect=waiting):
            response=self.create();self.assertTrue(entered.wait(5));job_id=response.json['id']
            self.assertEqual(self.create().status_code,409)
            meshscope.user_access.create_user('other','Other',PASSWORD,must_change=False);other=login_client(meshscope,'other')
            url='/api/alignment-suggestion-jobs/'+job_id
            self.assertEqual(other.get(url).status_code,404);self.assertEqual(other.delete(url).status_code,404)
            self.assertEqual(self.client.delete(url).json['status'],'cancelled')
            release.set();meshscope.alignment_suggestions.executor.submit(lambda:None).result(10)
            job=self.client.get(url).json
        self.assertEqual(job['status'],'cancelled');self.assertNotIn('result',job)

    def test_source_change_rejects_old_result(self):
        def changing(*args):
            stat=self.source.stat();os.utime(self.source,ns=(stat.st_atime_ns,stat.st_mtime_ns+1000000));return self.result(*args)
        with patch.object(meshscope.alignment_suggestions.runner,'run',side_effect=changing):job=self.finish(self.create())
        self.assertEqual(job['status'],'error');self.assertEqual(job['code'],'source_changed');self.assertNotIn('result',job)

    def test_invalid_requests_and_no_improvement(self):
        for value in [None,True,-.01,1.01,'1']:self.assertEqual(self.create(value).status_code,400)
        with patch.object(meshscope.alignment_suggestions.runner,'run',return_value=dict(engine='hybrid',strength=.5,candidates=[],improved=False)):
            job=self.finish(self.create())
        self.assertEqual(job['status'],'done');self.assertEqual(job['result']['candidates'],[])
        self.assertIn('no-store',self.client.get('/api/alignment-suggestion-jobs/'+job['id']).headers['Cache-Control'])


if __name__=='__main__':unittest.main()
