"""Standalone alignment search. Original ArchMVS files are imported read-only."""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import sys

import numpy as np


def validate_strength(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or not 0 <= value <= 1:
        raise ValueError("Alignment strength must be a number between 0 and 1")
    return float(value)


def search_parameters(strength, baseline_scale, minimum=.35, maximum=1.5):
    s = validate_strength(strength)
    if s == 1:
        return dict(angle=180., shift=None, minimum=minimum, maximum=maximum, candidates=8, iterations=80)
    if s <= .5:
        t = s * 2
        low, high = baseline_scale * .8**t, baseline_scale * 1.2**t
        angle, shift = 25 + 35*t, .25 + .25*t
    else:
        t = (s-.5)*2
        low = math.exp((1-t)*math.log(baseline_scale*.8)+t*math.log(minimum))
        high = math.exp((1-t)*math.log(baseline_scale*1.2)+t*math.log(maximum))
        angle, shift = 60 + 120*t, .5/(1-t)
    return dict(angle=angle, shift=shift, minimum=low, maximum=high,
                candidates=1+round(7*s), iterations=round(50+30*s))


def displacement(transform, center):
    """Measure movement of the Seg center, independent of the coordinate origin."""
    linear = transform[:3, :3]
    scale = float(np.cbrt(np.linalg.det(linear)))
    if not np.isfinite(transform).all() or scale <= 0:
        return float('inf'), float('inf'), scale
    rotation = linear / scale
    angle = float(np.degrees(np.arccos(np.clip((np.trace(rotation)-1)/2, -1, 1))))
    movement = float(np.linalg.norm(linear @ center + transform[:3, 3] - center))
    return angle, movement, scale


def run_search(source_mesh, target_mesh, strength, original, config, progress):
    import open3d as o3d
    s = validate_strength(strength)
    if not 0 < s <= 1:
        raise ValueError("Strength 0 is handled by the existing local ICP")
    kwargs = dict(max_iter=int(config.get('align_max_iter',100000)),
        num_points=int(config.get('align_num_points',16000)), seed=int(config.get('align_seed',0)),
        icp_with_scaling=bool(config.get('align_icp_with_scaling',True)),
        min_normalized_scale=float(config.get('align_min_normalized_scale',.35)),
        max_normalized_scale=float(config.get('align_max_normalized_scale',1.5)))
    if s == 1:
        progress(25,"Strength 1: running original MVS automatic alignment")
        _, matrix, diagnostics = original.align_meshes(source_mesh,target_mesh,**kwargs,return_diagnostics=True)
        return dict(engine="archmvs-original",strength=s,improved=True,
            candidates=[dict(delta=matrix.tolist(),diagnostics=diagnostics)],parameters=kwargs)

    progress(20,"Sampling and generating alignment candidates")
    seed = kwargs['seed']
    a,_,ns,_ = original.normalize_mesh_and_sample_pcd(source_mesh,round((1-s)*15000+s*kwargs['num_points']),seed)
    b,_,_,nt_inverse = original.normalize_mesh_and_sample_pcd(target_mesh,round((1-s)*20000+s*kwargs['num_points']),seed+1)
    nt = np.linalg.inv(nt_inverse)
    baseline = nt @ np.linalg.inv(ns)
    baseline_scale = original._similarity_scale(baseline)
    parameters = search_parameters(s,baseline_scale,kwargs['min_normalized_scale'],kwargs['max_normalized_scale'])
    center = np.median(np.asarray(source_mesh.vertices),axis=0)
    diagonal = max(float(np.linalg.norm(target_mesh.get_max_bound()-target_mesh.get_min_bound())),1e-9)
    normalized_diagonal = diagonal * original._similarity_scale(nt)

    def allowed(transform):
        if not original._scale_in_bounds(transform,parameters['minimum'],parameters['maximum']):return False
        delta = nt_inverse @ transform @ ns
        angle,movement,_ = displacement(delta,center)
        return angle <= parameters['angle']+1e-6 and movement <= diagonal*parameters['shift']+1e-6

    candidates=[baseline]
    # Nearby starts preserve a useful manual pose even if global features fail.
    for axis in np.eye(3):
        for sign in (-1,1):
            for degrees in (15*s,60*s):
                rotation=o3d.geometry.get_rotation_matrix_from_axis_angle(axis*np.deg2rad(sign*degrees))
                delta=np.eye(4);delta[:3,:3]=rotation;delta[:3,3]=center-rotation@center
                candidates.append(nt@delta@np.linalg.inv(ns))
    candidates.extend(original._pca_candidates(a,b))
    progress(30,"Searching additional poses via FPFH / RANSAC")
    candidates.extend(original._fpfh_candidates(a,b,max_iter=round((1-s)*20000+s*kwargs['max_iter']),voxel_sizes=(.10,.07,.05)[:1+round(2*s)]))
    candidates=[c for c in candidates if allowed(c)]
    coarse_threshold=(1-s)*.03*normalized_diagonal+s*.14
    final_threshold=(1-s)*.03*normalized_diagonal+s*.07
    def scored(matrix,threshold):
        score=original._score_candidate(a,b,matrix,threshold)
        angle,movement,scale=displacement(nt_inverse@matrix@ns,center)
        penalty=(1-s)*.015*((angle/max(parameters['angle'],1))**2+(movement/(diagonal*parameters['shift']))**2+math.log(max(scale,1e-12))**2)
        return dict(score=score.score+penalty,rawScore=score.score,sourceOverlap=score.source_overlap,
                    targetOverlap=score.target_overlap,angleDegrees=angle,centerShift=movement,scale=scale,matrix=matrix)
    ranked=sorted((scored(c,coarse_threshold) for c in candidates),key=lambda v:v['score'])
    # Always refine the current pose, even if coarse global hypotheses rank ahead.
    starts=[baseline]
    for item in ranked:
        if not any(np.allclose(item['matrix'],other,atol=1e-8,rtol=1e-8) for other in starts):starts.append(item['matrix'])
        if len(starts)>=parameters['candidates']:break
    estimator=o3d.pipelines.registration.TransformationEstimationPointToPoint(kwargs['icp_with_scaling'])
    tolerance=10**(-6-s)
    criteria=o3d.pipelines.registration.ICPConvergenceCriteria(max_iteration=parameters['iterations'],relative_fitness=tolerance,relative_rmse=tolerance)
    thresholds=[(1-s)*.03*normalized_diagonal+s*t for t in (.18,.10,.055,.03)]
    results=[]
    for index,initial in enumerate(starts):
        progress(48+int(40*index/len(starts)),f"Multi-stage ICP: candidate {index+1} / {len(starts)}")
        transform=initial.copy()
        for threshold in thresholds:
            result=o3d.pipelines.registration.registration_icp(a,b,threshold,transform,estimator,criteria=criteria)
            if allowed(result.transformation):transform=result.transformation
        if allowed(transform):results.append(scored(transform,final_threshold))
    before=scored(baseline,final_threshold)
    best=[]
    for candidate in sorted(results,key=lambda v:v['score']):
        if candidate['score'] >= before['score']-1e-5:continue
        delta=nt_inverse@candidate.pop('matrix')@ns
        if any(np.allclose(delta,np.asarray(other['delta']),atol=1e-3,rtol=1e-3) for other in best):continue
        best.append(dict(delta=delta.tolist(),diagnostics=candidate))
        if len(best)==3:break
    parameters.update(thresholds=thresholds,samplingSource=len(a.points),samplingTarget=len(b.points))
    return dict(engine="hybrid",strength=s,improved=bool(best),candidates=best,
                baseline={k:v for k,v in before.items() if k!='matrix'},parameters=parameters)


def main():
    parser=argparse.ArgumentParser();parser.add_argument('--request',required=True);args=parser.parse_args()
    request=json.loads(Path(args.request).read_text());folder=Path(request['output']);folder.mkdir(mode=0o700,parents=True,exist_ok=True)
    (folder.parent/'runner.pid').write_text(str(os.getpid()))
    def write(name,data):
        temporary=folder/(name+'.tmp');temporary.write_text(json.dumps(data,ensure_ascii=False,allow_nan=False));temporary.replace(folder/name)
    def progress(value,message):write('progress.json',dict(progress=value,message=message))
    try:
        root=Path(request['archmvsRoot']);sys.path.insert(0,str(root))
        files=['eval3d/meshalign.py','config/eval/default.yaml']
        hashes={f:hashlib.sha256((root/f).read_bytes()).hexdigest() for f in files}
        import yaml
        from eval3d import meshalign
        from utils.mesh_io import read_mesh
        config=yaml.safe_load((root/'config/eval/default.yaml').read_text())
        progress(10,'Loading current Seg and fixed GT')
        result=run_search(read_mesh(request['source']),read_mesh(request['target']),request['strength'],meshalign,config,progress)
        assert hashes=={f:hashlib.sha256((root/f).read_bytes()).hexdigest() for f in files},'Original alignment code changed; please retry'
        result['originalHashes']=hashes;write('result.json',result);progress(95,'Suggestions generated; ready for preview')
    except Exception as error:
        write('error.json',dict(message=str(error)));raise


if __name__=='__main__':main()
