"""Isolated alignment suggestions; never save a correction or change eval code."""
from concurrent.futures import ThreadPoolExecutor
import threading
import time
import uuid
import numpy as np
from flask import g,jsonify,request
from alignment_adapter import AlignmentRunner,AlignmentCancelled
from alignment_search import validate_strength
from mesh_corrections import MAX_EDIT_BYTES,CorrectionError,validate_matrix,validate_cuts,load_triangle_mesh,crop_mesh,sample_surface


def local_refinement(source,target):
    # Preserve the existing web ICP sampling, estimator, criteria and guards.
    import open3d as o3d
    a,_=sample_surface(source,15000,42);b,_=sample_surface(target,20000,43)
    pa=o3d.geometry.PointCloud(o3d.utility.Vector3dVector(a));pb=o3d.geometry.PointCloud(o3d.utility.Vector3dVector(b))
    diagonal=max(float(np.linalg.norm(target.bounds[1]-target.bounds[0])),1e-9)
    registration=o3d.pipelines.registration.registration_icp(pa,pb,diagonal*.03,np.eye(4),
        o3d.pipelines.registration.TransformationEstimationPointToPoint(False),
        o3d.pipelines.registration.ICPConvergenceCriteria(max_iteration=50))
    delta=registration.transformation
    angle=np.arccos(np.clip((np.trace(delta[:3,:3])-1)/2,-1,1))
    if registration.fitness<=.05 or angle>np.deg2rad(25) or np.linalg.norm(delta[:3,3])>diagonal*.25:
        raise CorrectionError('Current pose is too far from GT. Increase strength or roughly align manually first.',422)
    return dict(engine='web-local',strength=0.,improved=True,
        candidates=[dict(delta=delta.tolist(),diagnostics=dict(fitness=registration.fitness,rmse=registration.inlier_rmse))])


class AlignmentSuggestions:
    def __init__(self,app,corrections):
        self.app,self.corrections=app,corrections
        self.runner=AlignmentRunner();self.executor=ThreadPoolExecutor(max_workers=1,thread_name_prefix='mesh-alignment')
        self.lock=threading.RLock();self.jobs={};self.cancellations={}

    def update(self,job_id,**values):
        with self.lock:
            if self.jobs[job_id]['status']!='cancelled':self.jobs[job_id].update(values)

    def submit(self,user_id,group_id,data):
        try:strength=validate_strength(data.get('strength'))
        except ValueError as error:raise CorrectionError(str(error))
        matrix=validate_matrix(data.get('matrix'));cuts=validate_cuts(data.get('cuts',[]))
        context=self.corrections.check_version(group_id,data.get('sourceVersion'))
        with self.lock:
            active=[j for j in self.jobs.values() if j['status'] in {'queued','working'}]
            if any(j['userId']==user_id for j in active):raise CorrectionError('Please cancel the active automatic alignment job first',409)
            if len(active)>=8:raise CorrectionError('Automatic alignment queue is temporarily full. Please retry later.',429)
            job_id=uuid.uuid4().hex;cancel=threading.Event()
            root=self.corrections.root
            self.jobs[job_id]=dict(id=job_id,userId=user_id,groupId=group_id,status='queued',progress=0,
                strength=strength,message='Queued for automatic alignment',createdAt=time.time(),sourceVersion=context['sourceVersion'])
            self.cancellations[job_id]=cancel
            old=[k for k,v in self.jobs.items() if v['status'] not in {'queued','working'}]
            for key in old[:-128]:self.jobs.pop(key,None);self.cancellations.pop(key,None)
            result=dict(self.jobs[job_id])
        self.executor.submit(self.work,job_id,context,matrix,cuts,strength,root,cancel)
        return result

    def work(self,job_id,context,matrix,cuts,strength,root,cancel):
        try:
            if cancel.is_set():raise AlignmentCancelled()
            self.update(job_id,status='working',progress=2,message='Loading currently edited Seg')
            self.corrections.check_version(context['groupId'],context['sourceVersion'])
            source=crop_mesh(load_triangle_mesh(context['prediction']['path']),cuts);source.apply_transform(matrix)
            if cancel.is_set():raise AlignmentCancelled()
            if strength==0:
                self.update(job_id,progress=30,message='Strength 0: running existing local ICP')
                result=local_refinement(source,load_triangle_mesh(context['groundTruth']['path']))
            else:
                result=self.runner.run(source,context['groundTruth']['path'],root,job_id,strength,
                    lambda value,message:self.update(job_id,progress=value,message=message),cancel)
            if cancel.is_set():raise AlignmentCancelled()
            self.corrections.check_version(context['groupId'],context['sourceVersion'])
            if not isinstance(result.get('candidates'),list) or len(result['candidates'])>3:raise RuntimeError('Invalid alignment suggestion')
            for item in result['candidates']:
                item['matrix']=validate_matrix(validate_matrix(item.pop('delta'))@matrix).tolist()
            self.update(job_id,status='done',progress=100,message='Alignment suggestions ready' if result['candidates'] else 'No reliable improvement found; current pose preserved',result=result)
        except AlignmentCancelled:self.update(job_id,status='cancelled',message='Automatic alignment cancelled')
        except Exception as error:
            self.app.logger.exception('Alignment suggestion failed')
            self.update(job_id,status='error',progress=100,message=str(error),code=getattr(error,'code','alignment_failed'))

    def register(self):
        app=self.app
        @app.after_request
        def private_alignment(response):
            if '/alignment-suggestions' in request.path or request.path.startswith('/api/alignment-suggestion-jobs/'):
                response.headers['Cache-Control']='private, no-store'
            return response
        @app.post('/api/groups/<group_id>/alignment-suggestions')
        def create_alignment_suggestion(group_id):
            if request.content_length and request.content_length>MAX_EDIT_BYTES:raise CorrectionError('Edit payload is too large',413)
            data=request.get_json(silent=True)
            if not isinstance(data,dict):raise CorrectionError('Request body must be a JSON object')
            return jsonify(self.submit(g.account['id'],group_id,data)),202
        @app.route('/api/alignment-suggestion-jobs/<job_id>',methods=['GET','DELETE'])
        def alignment_suggestion_job(job_id):
            with self.lock:
                job=self.jobs.get(job_id)
                if not job or (job['userId']!=g.account['id'] and g.account['role']!='admin'):raise CorrectionError('Automatic alignment job not found; please resubmit after a service restart',404)
                if request.method=='DELETE' and job['status'] in {'queued','working'}:
                    self.cancellations[job_id].set();job.update(status='cancelled',message='Automatic alignment cancelled')
                result=dict(job)
            return jsonify(result)
        return self

    def shutdown(self):
        with self.lock:
            for event in self.cancellations.values():event.set()
        self.executor.shutdown(wait=False,cancel_futures=True)
