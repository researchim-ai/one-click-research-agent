"""Wait for resources, then collect/prepare/train one bounded, isolated pilot.
No process is killed except this pilot's own children. No automatic app switch.
"""
import argparse, json, os, pathlib, subprocess, sys, time, hashlib
p=argparse.ArgumentParser();p.add_argument('--root',required=True,type=pathlib.Path);p.add_argument('--binary',required=True);p.add_argument('--teacher',required=True);p.add_argument('--wait-minutes',type=int,default=120);p.add_argument('--resume',action='store_true');a=p.parse_args()
repo=pathlib.Path(__file__).resolve().parents[2];root=a.root.resolve();python=root/'venv/bin/python';base=root/'base-model';deadline=time.monotonic()+a.wait_minutes*60
root.mkdir(parents=True,exist_ok=True)
def status(state,**details):
    data={'state':state,'at':time.time(),**details};(root/'pilot-status.json').write_text(json.dumps(data,indent=2)+'\n');print(json.dumps(data),flush=True)
def resources():
    text=subprocess.check_output(['nvidia-smi','--query-gpu=index,memory.free,temperature.gpu','--format=csv,noheader,nounits'],text=True)
    return [dict(zip(['index','free_mib','temperature'],map(int,line.split(',')))) for line in text.strip().splitlines()]
def wait_ready(stage,indices):
    status('waiting_for_gpu',stage=stage,indices=indices)
    while True:
        info=resources();selected=[x for x in info if x['index'] in indices]
        if len(selected)==len(indices) and all(x['free_mib']>=22000 and x['temperature']<78 for x in selected):return
        if time.monotonic()>deadline:raise TimeoutError('Resources stayed busy; no other processes were stopped')
        (root/'waiting-resources.json').write_text(json.dumps({'at':time.time(),'stage':stage,'gpu':info},indent=2)+'\n');time.sleep(15)
def run(stage,args,env=None):
    status('running',stage=stage)
    with (root/(stage+'.log')).open('a') as log:
        process=subprocess.Popen(args,cwd=repo,env={**os.environ,**(env or {})},stdout=log,stderr=subprocess.STDOUT)
        try:code=process.wait(timeout=1800)
        except BaseException:
            process.terminate()
            try:process.wait(timeout=10)
            except subprocess.TimeoutExpired:process.kill();process.wait()
            raise
    if code:raise RuntimeError(f'{stage} exited with code {code}; see {root/(stage+".log")}')
try:
    if not a.resume:
        wait_ready('collect',[1])
        run('collect',['node','scripts/distillation/collect.mjs','--output',str(root/'teacher'),'--binary',a.binary,'--model',a.teacher,'--gpu','1'])
    else:
        collection=json.loads((root/'teacher/collection.json').read_text())
        if collection['teacher']!=a.teacher or collection.get('fault') or not all(c['accepted'] for c in collection['outcomes']):raise RuntimeError('Cannot resume unverified or different-teacher collection')
    status('waiting_for_weights')
    lock=json.loads((root/'base-lock.json').read_text())
    while not all((base/f['name']).exists() and (base/f['name']).stat().st_size==f['size'] for f in lock['files']) or not (base/'tokenizer.json').exists():
        if time.monotonic()>deadline:raise TimeoutError('Pinned weights have not finished downloading; incomplete files preserved for resume')
        time.sleep(15)
    status('verifying_weights')
    for item in lock['files']:
        digest=hashlib.sha256()
        with (base/item['name']).open('rb') as handle:
            for block in iter(lambda:handle.read(8*1024*1024),b''):digest.update(block)
        if not item['sha256'] or digest.hexdigest()!=item['sha256']:raise RuntimeError('Base weight checksum mismatch: '+item['name'])
    run('prepare',[str(python),'scripts/distillation/prepare.py','--source',str(root/'teacher'),'--output',str(root/'tokenized-12k'),'--model',str(base),'--max-length','12288'])
    stats=json.loads((root/'tokenized-12k/preparation.json').read_text())
    if stats['train']['examples']<8 or any(stats['train']['tool_targets'].get(name,0)<1 for name in ['update_task','verify_task']):raise RuntimeError('Insufficient verified protocol examples fit the context; refusing a misleading training run')
    wait_ready('train',[0,1])
    run('train',[str(python),'scripts/distillation/train.py','--model',str(base),'--data',str(root/'tokenized-12k'),'--output',str(root/'lora-pilot'),'--steps','24'],{'CUDA_VISIBLE_DEVICES':'0,1','PYTORCH_CUDA_ALLOC_CONF':'expandable_segments:True','TOKENIZERS_PARALLELISM':'false'})
    status('trained_pending_agent_evaluation',receipt=str(root/'lora-pilot/receipt.json'),note='No application model was replaced; compare actual agent tasks before export/release.')
except Exception as error:
    status('stopped',reason=str(error));sys.exit(1)
