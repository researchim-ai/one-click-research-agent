"""Repeat frozen blind comparisons using an existing adapter, without retraining.
Infrastructure failures invalidate the comparison rather than score as task loss.
"""
import argparse,json,pathlib,subprocess,time
p=argparse.ArgumentParser()
for key in ['root','binary','student']:p.add_argument('--'+key,type=pathlib.Path,required=True)
p.add_argument('--name',default='comparison-v3');a=p.parse_args()
root=a.root.resolve();output=root/a.name
output.mkdir(exist_ok=False)
def status(state,**details):
    (output/'status.json').write_text(json.dumps({'state':state,'at':time.time(),**details},indent=2)+'\n')
def wait_gpu():
    deadline=time.monotonic()+7200;quiet=None;status('waiting_for_gpu')
    while time.monotonic()<deadline:
        raw=subprocess.check_output(['nvidia-smi','-i','1','--query-gpu=memory.free,temperature.gpu','--format=csv,noheader,nounits'],text=True)
        free,temp=map(int,raw.strip().split(','));good=free>=22000 and temp<78
        quiet=(quiet or time.monotonic()) if good else None
        if quiet and time.monotonic()-quiet>=60:return
        time.sleep(10)
    raise TimeoutError('GPU busy; other jobs were not stopped')
results=[]
try:
    for variant in ['baseline','adapter']:
        wait_gpu();status('running',variant=variant)
        target=output/variant
        args=['node','scripts/distillation/collect.mjs','--output',str(target),'--binary',str(a.binary.resolve()),'--model',str(a.student.resolve()),'--gpu','1','--ctx','16384','--minutes','35','--margin','4096','--batch','512','--ubatch','128','--cases',str(root/'suite-clear-full.json'),'--splits','test']
        if variant=='adapter':args+=['--lora',str(root/'adapter-f16.gguf')]
        with (output/(variant+'.log')).open('w') as log:
            subprocess.run(args,stdout=log,stderr=subprocess.STDOUT,check=True,timeout=2400)
        collection=json.loads((target/'collection.json').read_text())
        if collection.get('fault'):raise RuntimeError('Infrastructure fault: '+str(collection['fault']))
        for case in collection['outcomes']:
            result=json.loads((target/case['id']/'run/result.json').read_text())
            if 'LLM request failed' in result.get('response',''):
                raise RuntimeError('Invalid inference comparison: '+result['response'][:500])
        results.append({'variant':variant,'task_success':sum(x['accepted'] for x in collection['outcomes']),'tasks':len(collection['outcomes']),'outcomes':collection['outcomes']})
        (output/'results.json').write_text(json.dumps({'scope':'Frozen unseen tasks; no hidden feedback. Previous comparison invalidated by template HTTP 500.','results':results},ensure_ascii=False,indent=2)+'\n')
    status('evaluated')
except Exception as error:
    status('stopped',reason=str(error));raise
