"""Compare plain vs pre-execution-reviewed rollouts before trusting the teacher.
Uses only free GPUs and stock llama.cpp. Does not start gradient training.
"""
import argparse,json,os,pathlib,subprocess,threading,time,urllib.request
p=argparse.ArgumentParser()
for key in ['root','cases','binary','student','teacher']:p.add_argument('--'+key,type=pathlib.Path,required=True)
p.add_argument('--collection-only',action='store_true',help='Collect reviewed training trajectories without another baseline pass')
a=p.parse_args();root=a.root.resolve();root.mkdir(exist_ok=False)
suite=json.loads(a.cases.read_text())
if not suite['cases'] or any(c['split']!='train' for c in suite['cases']):raise ValueError('Training qualification cases only')
(root/'suite.json').write_text(json.dumps(suite,ensure_ascii=False,indent=2)+'\n')
def status(state,**details):(root/'status.json').write_text(json.dumps({'state':state,'at':time.time(),**details},indent=2)+'\n')
def gpus():
    raw=subprocess.check_output(['nvidia-smi','--query-gpu=index,memory.free,temperature.gpu','--format=csv,noheader,nounits'],text=True)
    return [dict(zip(['index','free_mib','temperature'],map(int,l.split(',')))) for l in raw.strip().splitlines() if int(l.split(',')[0]) in [0,1]]
def wait_free():
    deadline=time.monotonic()+7200;quiet=None;status('waiting_for_free_gpus')
    while time.monotonic()<deadline:
        info=gpus();good=len(info)==2 and all(x['free_mib']>=22000 and x['temperature']<78 for x in info)
        quiet=(quiet or time.monotonic()) if good else None
        (root/'waiting.json').write_text(json.dumps(info,indent=2)+'\n')
        if quiet and time.monotonic()-quiet>=60:return
        time.sleep(10)
    raise TimeoutError('Other GPU work remains active; no jobs were stopped')
teacher=None;child=None;stop=threading.Event();fault=[]
def stop_owned():
    for proc in [child,teacher]:
        if proc and proc.poll() is None:proc.terminate()
def monitor():
    while not stop.wait(3):
        try:
            info=gpus()
            if len(info)!=2 or any(x['free_mib']<1600 or x['temperature']>=82 for x in info):raise RuntimeError(str(info))
            if teacher and teacher.poll() is not None:raise RuntimeError('Reviewer exited')
        except Exception as error:fault.append(str(error));stop_owned();return
def collect(variant,review=False):
    global child
    status('running',stage=variant)
    args=['node','scripts/distillation/collect.mjs','--output',str(root/variant),'--binary',str(a.binary.resolve()),'--model',str(a.student.resolve()),'--gpu','1','--ctx','16384','--minutes','25','--margin','4096','--batch','512','--ubatch','128','--cases',str(root/'suite.json'),'--splits','train']
    if review:args+=['--review-url','http://127.0.0.1:17899','--case-timeout','600000']
    with (root/(variant+'.log')).open('w') as log:
        child=subprocess.Popen(args,stdout=log,stderr=subprocess.STDOUT)
        try:code=child.wait(timeout=1600)
        except BaseException:
            child.terminate()
            try:child.wait(timeout=10)
            except subprocess.TimeoutExpired:child.kill();child.wait()
            raise
    if code or fault:raise RuntimeError('Collector failed: '+str(fault))
try:
    wait_free()
    if not a.collection_only:collect('baseline');wait_free()
    status('starting_reviewer')
    log=(root/'reviewer-server.log').open('w')
    teacher=subprocess.Popen([str(a.binary.resolve()),'--model',str(a.teacher.resolve()),'--host','127.0.0.1','--port','17899','--ctx-size','32768','--parallel','1','--jinja','--reasoning-budget','1024','--flash-attn','on','--cache-type-k','q8_0','--cache-type-v','q8_0','--n-gpu-layers','auto','--fit','on','--fit-target','4096','--batch-size','512','--ubatch-size','128','--seed','8122027'],stdout=log,stderr=subprocess.STDOUT,env={**os.environ,'CUDA_VISIBLE_DEVICES':'0','GGML_CUDA_DISABLE_GRAPHS':'1'})
    threading.Thread(target=monitor,daemon=True).start()
    for _ in range(120):
        if fault or teacher.poll() is not None:raise RuntimeError('Reviewer startup failed: '+str(fault))
        try:
            with urllib.request.urlopen('http://127.0.0.1:17899/health',timeout=1) as r:
                if r.status==200:break
        except Exception:time.sleep(1)
    else:raise TimeoutError('Reviewer startup')
    collect('reviewed',True)
    subprocess.run(['node','scripts/distillation/curate.mjs','--source',str(root/'reviewed'),'--output',str(root/'curated'),'--category','all'],check=True)
    results=[]
    for variant in (['reviewed'] if a.collection_only else ['baseline','reviewed']):
        data=json.loads((root/variant/'collection.json').read_text())
        if data.get('fault'):raise RuntimeError('Invalid comparison: '+str(data['fault']))
        for case in data['outcomes']:
            result=json.loads((root/variant/case['id']/'run/result.json').read_text())
            if 'LLM request failed' in result.get('response',''):raise RuntimeError('Invalid inference comparison: '+result['response'][:300])
        results.append({'variant':variant,'success':sum(x['accepted'] for x in data['outcomes']),'tasks':len(data['outcomes']),'outcomes':data['outcomes']})
    (root/'comparison.json').write_text(json.dumps({'method':'Pre-execution review followed by optional SFT, not reverse-KL on-policy distillation','scope':'Training collection only' if a.collection_only else 'Small training qualification; not a matched-compute comparison','budgets':{'max_iterations':24,'baseline_case_seconds':240,'reviewed_case_seconds':600},'results':results,'training_started':False},ensure_ascii=False,indent=2)+'\n')
    status('evaluated',success_counts={x['variant']:x['success'] for x in results})
except Exception as error:status('stopped',reason=str(error));raise
finally:
    stop.set();stop_owned()
    if teacher:
        try:teacher.wait(timeout=10)
        except subprocess.TimeoutExpired:teacher.kill();teacher.wait()
