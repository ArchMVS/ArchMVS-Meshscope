"""Run inside mvs-cui. Read ArchMVS functions/config; NEVER invoke alignment."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import random
import sys
import time


def write_json(path, value):
    temporary = path.with_suffix('.tmp')
    temporary.write_text(json.dumps(value, indent=2, ensure_ascii=False, allow_nan=False))
    os.replace(temporary, path)


def finite_json(value):
    import math
    if isinstance(value, dict): return {k: finite_json(v) for k,v in value.items()}
    if isinstance(value, (list,tuple)): return [finite_json(v) for v in value]
    if isinstance(value, float) and not math.isfinite(value): return None
    if hasattr(value, 'item'): return finite_json(value.item())
    return value


def evaluate(request):
    root = Path(request['archmvsRoot']).resolve()
    output = Path(request['output']).resolve(); output.mkdir(mode=0o700, parents=True, exist_ok=True)
    progress = lambda percent,message: write_json(output/'progress.json', {'progress':percent,'message':message})
    sys.path.insert(0,str(root))
    os.environ.setdefault('MPLBACKEND','Agg')
    import numpy as np
    import torch
    import open3d as o3d
    import yaml
    from utils.mesh_io import read_mesh
    from eval3d.eval_geo import evaluate_geo
    from eval3d.eval_texture import generate_camera_params, evaluate_texture
    if not torch.cuda.is_available(): raise RuntimeError('ArchMVS GPU evaluation environment is unavailable')
    config_path = root/'config/eval/default.yaml'
    defaults = yaml.safe_load(config_path.read_text())
    # These are precisely the original evaluated settings, not editor quick checks.
    parameters = {name:defaults[name] for name in ('f_threshold','num_cameras','raster_bin_size','max_faces_per_bin')}
    fingerprints = {name:hashlib.sha256((root/name).read_bytes()).hexdigest() for name in (
        'eval3d/eval_geo.py','eval3d/eval_texture.py','eval3d/evalmesh.py','eval3d/meshalign.py','main.py','utils/mesh_io.py','config/eval/default.yaml')}
    random.seed(0);np.random.seed(0);torch.manual_seed(0);o3d.utility.random.seed(0)
    started=time.monotonic();progress(12,'ArchMVS: loading saved corrected mesh and GT')
    source=read_mesh(request['source']); target=read_mesh(request['target'],defaults.get('gt_texture_path'))
    before=np.asarray(source.vertices).copy()
    progress(28,'ArchMVS: computing CD-L2, F-score, and NC')
    geometric=evaluate_geo(source,target,f_threshold=parameters['f_threshold'])
    # Exactly mirror EvalMesh's GT-only camera placement. No align_meshes call.
    render_diag=float(np.linalg.norm(target.get_max_bound()-target.get_min_bound()))
    radius=max(render_diag*2.,1e-6)
    cameras=generate_camera_params(num_cameras=parameters['num_cameras'],image_size=256,
        radius=radius,center=target.get_center(),znear=1e-4,zfar=max(radius*4.,1000.))
    progress(50,'ArchMVS: rendering and computing PSNR, LPIPS, and SSIM (may take a few minutes)')
    texture={}; texture_error=None
    try:
        with torch.no_grad():
            texture=evaluate_texture(source,target,cameras,save_dir=str(output/'rendered_image'),prefix='manual',
                raster_bin_size=parameters['raster_bin_size'],max_faces_per_bin=parameters['max_faces_per_bin'])
    except Exception as error:
        # Preserve valid geometry results exactly as the original pipeline does
        # for unavailable texture; infrastructure/OOM failures are also explicit.
        texture_error=f'{type(error).__name__}: {str(error)[:500]}'
        print('Texture evaluation unavailable:',texture_error,flush=True)
    if not np.array_equal(before,np.asarray(source.vertices)):
        raise RuntimeError('Evaluation unexpectedly modified mesh coordinates; result rejected')
    # Refuse publishing if the shared original code/config changed mid-evaluation.
    for name,digest in fingerprints.items():
        if hashlib.sha256((root/name).read_bytes()).hexdigest()!=digest:
            raise RuntimeError('ArchMVS code or configuration changed; please re-run evaluation')
    result={'geometric':geometric,'texture':texture,'texture_status':'unavailable' if texture_error else 'success',
        'configuration':{'engine':'archmvs','pose':'manual-fixed','autoAlignment':False,'samples':30000,
            **parameters,'image_size':256,'mask_mode':'intersection','seed':0,'sourceFiles':fingerprints,
            'device':torch.cuda.get_device_name(0),'elapsedSeconds':round(time.monotonic()-started,3)}}
    if texture_error:result['texture_error']=texture_error
    write_json(output/'metrics.json',finite_json(result));progress(95,'ArchMVS evaluation complete; saving results')
    return result


if __name__=='__main__':
    parser=argparse.ArgumentParser();parser.add_argument('--request',required=True)
    args=parser.parse_args();request=json.loads(Path(args.request).read_text())
    evaluate(request)
