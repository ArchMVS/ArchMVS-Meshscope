"""Private, cancellable CPU alignment jobs in the existing MVS container."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
from archmvs_adapter import ArchMVSEvaluator


class AlignmentCancelled(Exception):pass


class AlignmentRunner:
    def run(self,source,target,root,job_id,strength,progress,cancel):
        adapter=ArchMVSEvaluator();config=adapter.config()
        spool=Path(root)/'alignment-jobs';spool.mkdir(mode=0o700,parents=True,exist_ok=True)
        remote=Path('/tmp/meshscope-alignment-suggestions')/job_id
        def command(*args):return adapter.container_command(config,*args)
        def stop():
            # PID alone is insufficient: check this exact private runner path.
            code="import os,pathlib,signal,sys;p=pathlib.Path(sys.argv[1]);f=p/'runner.pid';pid=int(f.read_text()) if f.exists() else 0;cmd=pathlib.Path('/proc')/str(pid)/'cmdline';os.kill(pid,signal.SIGKILL) if pid>1 and cmd.exists() and str(p/'runner.py').encode() in cmd.read_bytes() else None"
            try:subprocess.run(command(config['python'],'-c',code,remote),capture_output=True,timeout=10)
            except (OSError,subprocess.TimeoutExpired):pass
        with tempfile.TemporaryDirectory(prefix=job_id+'-',dir=spool) as name:
            directory=Path(name);process=None
            try:
                if cancel.is_set():raise AlignmentCancelled()
                source_path=directory/'prediction.ply';source.export(source_path);source_path.chmod(0o600)
                progress(5,'Preparing isolated alignment job')
                adapter.upload(config,source_path,remote/'prediction.ply')
                adapter.upload(config,Path(__file__).with_name('alignment_search.py'),remote/'runner.py')
                request=dict(source=str(remote/'prediction.ply'),target=str(Path(target).resolve()),
                    output=str(remote/'result'),archmvsRoot=config['archmvs_root'],strength=strength)
                path=directory/'request.json';path.write_text(json.dumps(request));path.chmod(0o600)
                adapter.upload(config,path,remote/'request.json')
                if cancel.is_set():raise AlignmentCancelled()
                command_line=['docker','exec','--user',f'{os.getuid()}:{os.getgid()}','--workdir',config['archmvs_root']]
                for value in ['OPENBLAS_NUM_THREADS=4','OMP_NUM_THREADS=4','MKL_NUM_THREADS=4','PYTHONDONTWRITEBYTECODE=1']:
                    command_line+=['--env',value]
                # Publish the PID before NumPy/Open3D imports, so early cancel
                # can also stop a runner that is still importing its modules.
                launcher="import os,pathlib,runpy,sys;os.umask(0o077);runner=pathlib.Path(sys.argv[1]);(runner.parent/'runner.pid').write_text(str(os.getpid()));sys.argv=[str(runner),'--request',sys.argv[2]];runpy.run_path(str(runner),run_name='__main__')"
                command_line += [config['container'],'timeout','--signal=TERM','--kill-after=5s','900s',config['python'],'-u','-c',launcher,str(remote/'runner.py'),str(remote/'request.json')]
                with (directory/'runner.log').open('w') as log:
                    process=subprocess.Popen(command_line,stdout=log,stderr=subprocess.STDOUT)
                    deadline=time.monotonic()+930;next_status=0
                    while process.poll() is None:
                        if cancel.is_set():raise AlignmentCancelled()
                        if time.monotonic()>deadline:raise RuntimeError('Automatic alignment timed out. Try lowering the strength or retrying.')
                        if time.monotonic()>=next_status:
                            status=subprocess.run(command('cat',remote/'result/progress.json'),capture_output=True,text=True,timeout=10)
                            if status.returncode==0:
                                try:
                                    state=json.loads(status.stdout);progress(state['progress'],state['message'])
                                except (ValueError,KeyError):pass
                            next_status=time.monotonic()+2
                        try:process.wait(timeout=.4)
                        except subprocess.TimeoutExpired:pass
                if cancel.is_set():raise AlignmentCancelled()
                if process.returncode!=0:
                    error=subprocess.run(command('cat',remote/'result/error.json'),capture_output=True,text=True,timeout=10)
                    if error.returncode==0:
                        try:raise RuntimeError('Automatic alignment failed: '+str(json.loads(error.stdout)['message'])[:300])
                        except (ValueError,KeyError):pass
                    raise RuntimeError('Automatic alignment did not complete. Adjust the strength and retry; your current edits are preserved.')
                result=subprocess.run(command('cat',remote/'result/result.json'),capture_output=True,text=True,timeout=10,check=True)
                data=json.loads(result.stdout)
                if data.get('strength')!=strength or data.get('engine') not in {'hybrid','archmvs-original'}:raise RuntimeError('Alignment result does not match the request')
                return data
            finally:
                # Also stop an orphan container process after timeout/cancellation.
                stop()
                if process and process.poll() is None:
                    process.kill();process.wait(timeout=10)
                code='import shutil,sys;shutil.rmtree(sys.argv[1],ignore_errors=True)'
                try:subprocess.run(command(config['python'],'-c',code,remote),capture_output=True,timeout=15)
                except (OSError,subprocess.TimeoutExpired):pass
