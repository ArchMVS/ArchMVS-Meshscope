"""Host-side private Docker jobs. Never write into the shared ArchMVS repo."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import time


class EvaluationUnavailable(Exception): pass
class EvaluationBusy(EvaluationUnavailable): pass


class ArchMVSEvaluator:
    def __init__(self, config_path=None):
        self.config_path=Path(config_path or os.environ.get('MESHSCOPE_ARCHMVS_CONFIG',Path(__file__).with_name('archmvs_evaluation.json')))

    def config(self):
        if not self.config_path.is_file():raise EvaluationUnavailable('ArchMVS evaluation environment is not configured')
        return json.loads(self.config_path.read_text())

    def select_gpu(self,config):
        result=subprocess.run(['nvidia-smi','--query-gpu=uuid,memory.free,utilization.gpu','--format=csv,noheader,nounits'],capture_output=True,text=True,timeout=10,check=True)
        choices=[]
        for line in result.stdout.splitlines():
            uuid,free,util=[part.strip() for part in line.split(',')]
            if re.fullmatch(r'GPU-[a-fA-F0-9-]+',uuid) and float(free)>=config.get('min_gpu_free_mib',8192) and float(util)<=config.get('max_gpu_utilization',30):
                choices.append((float(free),uuid))
        if not choices:raise EvaluationBusy('GPU is busy or out of memory. Please retry later; the corrected revision is preserved.')
        return max(choices)[1]

    def container_command(self,config,*args,stdin=False):
        return ['docker','exec',*(['-i'] if stdin else []),'--user',f'{os.getuid()}:{os.getgid()}',config['container'],*map(str,args)]

    def upload(self,config,source,destination):
        # /data2 is NTFS and cannot enforce private Unix permissions. Transfer
        # directly into private container /tmp instead of shared-mount files.
        code="import os,pathlib,shutil,sys;os.umask(0o077);p=pathlib.Path(sys.argv[1]);p.parent.mkdir(mode=0o700,parents=True,exist_ok=True);f=p.open('wb');shutil.copyfileobj(sys.stdin.buffer,f);f.close()"
        with Path(source).open('rb') as incoming:
            subprocess.run(self.container_command(config,config['python'],'-c',code,destination,stdin=True),stdin=incoming,capture_output=True,timeout=120,check=True)

    def run(self, correction, target, destination, job_id, progress):
        config=self.config();spool=Path(config['spool_dir']);spool.mkdir(mode=0o700,parents=True,exist_ok=True)
        if not re.fullmatch('[a-f0-9]{32}',job_id):raise EvaluationUnavailable('Invalid job ID')
        with (spool/'evaluation.lock').open('a') as lock:
            os.chmod(lock.name,0o600)
            try:fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
            except BlockingIOError:raise EvaluationBusy('Original evaluation is processing another model. Please retry later.')
            gpu=self.select_gpu(config)
            directory=spool/job_id;directory.mkdir(mode=0o700)
            remote=Path('/tmp/meshscope-correction-evaluations')/job_id
            try:
                progress(3,'Preparing private evaluation job; original experiments remain read-only')
                source_digest=hashlib.sha256(Path(correction).read_bytes()).hexdigest()
                self.upload(config,correction,remote/'prediction.ply')
                self.upload(config,Path(__file__).with_name('archmvs_evaluate.py'),remote/'runner.py')
                request={'source':str(remote/'prediction.ply'),'target':str(Path(target).resolve()),'output':str(remote/'result'),'archmvsRoot':config['archmvs_root']}
                request_file=directory/'request.json';request_file.write_text(json.dumps(request));request_file.chmod(0o600)
                self.upload(config,request_file,remote/'request.json')
                timeout=int(config.get('timeout_seconds',3600))
                command=['docker','exec','--user',f'{os.getuid()}:{os.getgid()}','--workdir',config['archmvs_root']]
                for entry in (f'CUDA_VISIBLE_DEVICES={gpu}','OPENBLAS_NUM_THREADS=4','OMP_NUM_THREADS=4','MKL_NUM_THREADS=4','MPLBACKEND=Agg','PYTHONDONTWRITEBYTECODE=1'):
                    command+=['--env',entry]
                command += [config['container'],'timeout','--signal=TERM','--kill-after=10s',f'{timeout}s',config['python'],'-u',str(remote/'runner.py'),'--request',str(remote/'request.json')]
                progress(5,'ArchMVS: computing geometry, rendering, and texture metrics (can run in background)')
                with (directory/'runner.log').open('w') as log:
                    process=subprocess.Popen(command,stdout=log,stderr=subprocess.STDOUT)
                    deadline=time.monotonic()+timeout+30
                    next_status=0
                    while process.poll() is None:
                        if time.monotonic()>deadline:
                            process.kill();process.wait();raise EvaluationUnavailable('Original evaluation timed out. Please retry; the saved mesh is unaffected.')
                        if time.monotonic()>=next_status:
                            try:
                                status=subprocess.run(self.container_command(config,'cat',remote/'result/progress.json'),capture_output=True,text=True,timeout=10)
                                if status.returncode==0:
                                    state=json.loads(status.stdout);progress(state['progress'],state['message'])
                            except (OSError,subprocess.TimeoutExpired,ValueError,KeyError):pass
                            next_status=time.monotonic()+3
                        try:process.wait(timeout=1)
                        except subprocess.TimeoutExpired:pass
                if process.returncode!=0:
                    raise EvaluationUnavailable('ArchMVS evaluation failed or timed out. Please retry; the saved mesh is unaffected.')
                result_dir=directory/'result';result_dir.mkdir(mode=0o700)
                subprocess.run(['docker','cp',f'{config["container"]}:{remote}/result/.',str(result_dir)],capture_output=True,timeout=120,check=True)
                result=json.loads((result_dir/'metrics.json').read_text())
                if result.get('configuration',{}).get('autoAlignment') is not False or result.get('configuration',{}).get('engine')!='archmvs':
                    raise EvaluationUnavailable('Evaluation configuration mismatch; result rejected')
                if hashlib.sha256(Path(correction).read_bytes()).hexdigest()!=source_digest:
                    raise EvaluationUnavailable('Corrected mesh file changed; please re-run evaluation')
                result['configuration']['correctedMeshSha256']=source_digest
                (result_dir/'metrics.json').write_text(json.dumps(result,ensure_ascii=False,indent=2,allow_nan=False))
                destination=Path(destination);destination.parent.mkdir(mode=0o700,parents=True,exist_ok=True)
                shutil.copytree(result_dir,destination)
                for path in destination.rglob('*'):
                    path.chmod(0o700 if path.is_dir() else 0o600)
                destination.chmod(0o700);progress(95,'ArchMVS evaluation complete; saving results')
                return result
            finally:
                cleanup='import shutil,sys;shutil.rmtree(sys.argv[1],ignore_errors=True)'
                try:subprocess.run(self.container_command(config,config['python'],'-c',cleanup,remote),capture_output=True,timeout=20)
                except (OSError,subprocess.TimeoutExpired):pass
                # Logs remain private for troubleshooting; successful images are
                # already archived with the immutable correction revision.
                if (directory/'result/metrics.json').is_file():shutil.rmtree(directory)
