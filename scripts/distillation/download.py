"""Download the original student checkpoint at a pinned, auditable revision."""
import argparse,json,pathlib,shutil
from huggingface_hub import HfApi,snapshot_download
MODEL='Qwen/Qwen3.5-9B'
REVISION='c202236235762e1c871ad0ccb60c8ee5ba337b9a'
p=argparse.ArgumentParser();p.add_argument('--root',required=True,type=pathlib.Path);a=p.parse_args();a.root.mkdir(parents=True,exist_ok=True)
info=HfApi().model_info(MODEL,revision=REVISION,files_metadata=True)
files=[{'name':f.rfilename,'size':f.size,'sha256':getattr(f.lfs,'sha256',None)} for f in info.siblings if f.rfilename.endswith('.safetensors')]
lock={'repo':MODEL,'revision':info.sha,'files':files};lock_path=a.root/'base-lock.json'
if lock_path.exists() and json.loads(lock_path.read_text())!=lock:raise ValueError('Existing base lock differs; use a new root')
remaining=sum(f['size'] for f in files if not (a.root/'base-model'/f['name']).exists())
if shutil.disk_usage(a.root).free<remaining+8*1024**3:raise RuntimeError('Insufficient disk space for pinned weights and working reserve')
lock_path.write_text(json.dumps(lock,indent=2)+'\n')
snapshot_download(MODEL,revision=REVISION,local_dir=a.root/'base-model',allow_patterns=['*.json','*.jinja','*.safetensors','vocab.json','merges.txt'],max_workers=4)
print(json.dumps({'model':MODEL,'revision':REVISION,'status':'downloaded_pending_sha256_verification'}))
