"""Wait -> richer verified teacher data -> complete-epoch SFT -> blind tasks.
Other GPU jobs are never stopped. An actual runtime/GPU fault stops this run.
"""
import argparse,hashlib,json,os,pathlib,subprocess,sys,time
p=argparse.ArgumentParser();p.add_argument('--root',required=True,type=pathlib.Path);p.add_argument('--binary');p.add_argument('--teacher');p.add_argument('--student');a=p.parse_args()
repo=pathlib.Path(__file__).resolve().parents[2];root=a.root.resolve();parent=root.parent;python=parent/'venv/bin/python';base=parent/'base-model';binary='/home/user/.one-click-agent/llama-bin/install-b13026-ubuntu-cuda-12.8-x64-.staging-phl6xe/llama-b13026/llama-server';teacher='/home/user/.one-click-agent/models/Qwen4-35B-A3B-UD-Q3_K_XL-00001-of-00002.gguf';student='/home/user/.one-click-agent/models/Qwen3.5-9B-UD-Q3_K_XL.gguf'
root.mkdir(parents=True,exist_ok=True)
binary=a.binary or binary;teacher=a.teacher or teacher;student=a.student or student
for required in [python,base,pathlib.Path(binary),pathlib.Path(teacher),pathlib.Path(student)]:
 if not required.exists():raise FileNotFoundError(required)
if not (root/'suite-clear-full.json').exists():subprocess.run([sys.executable,'scripts/distillation/make_suite.py','--output',str(root/'suite-clear-full.json')],cwd=repo,check=True)
if not (root/'suite-clear-remaining.json').exists():(root/'suite-clear-remaining.json').write_bytes((root/'suite-clear-full.json').read_bytes())
def status(state,**kw):
 data={'state':state,'at':time.time(),**kw};(root/'status.json').write_text(json.dumps(data,indent=2)+'\n');print(json.dumps(data),flush=True)
def wait_gpu(indices):
 status('waiting_for_gpu',indices=indices);quiet=None;deadline=time.monotonic()+7200
 while True:
  raw=subprocess.check_output(['nvidia-smi','--query-gpu=index,memory.free,temperature.gpu','--format=csv,noheader,nounits'],text=True);g=[dict(zip(['index','free_mib','temperature'],map(int,line.split(',')))) for line in raw.strip().splitlines()];selected=[x for x in g if x['index'] in indices]
  good=len(selected)==len(indices) and all(x['free_mib']>=22000 and x['temperature']<78 for x in selected)
  quiet=(quiet or time.monotonic()) if good else None
  (root/'waiting.json').write_text(json.dumps({'at':time.time(),'gpu':g,'quiet_seconds':0 if quiet is None else time.monotonic()-quiet},indent=2)+'\n')
  if quiet and time.monotonic()-quiet>=60:return
  if time.monotonic()>deadline:raise TimeoutError('Other GPU work is still active; no processes were stopped')
  time.sleep(10)
def run(stage,args,env=None,timeout=7200):
 status('running',stage=stage)
 with (root/(stage+'.log')).open('a') as log:
  child=subprocess.Popen(args,cwd=repo,stdout=log,stderr=subprocess.STDOUT,env={**os.environ,**(env or {})})
  try:code=child.wait(timeout=timeout)
  except BaseException:
   child.terminate()
   try:child.wait(timeout=10)
   except subprocess.TimeoutExpired:child.kill();child.wait()
   raise
 if code:raise RuntimeError(stage+' failed; inspect '+str(root/(stage+'.log')))
def collect(output,model,splits,lora=None):
 args=['node','scripts/distillation/collect.mjs','--output',str(output),'--binary',binary,'--model',model,'--gpu','1','--ctx','16384','--minutes','120','--margin','4096','--batch','512','--ubatch','128','--cases',str(root/('suite-clear-remaining.json' if splits=='train,validation' else 'suite-clear-full.json')),'--splits',splits]
 if lora:args+=['--lora',str(lora)]
 return args
try:
 if not (root/'teacher-clear/collection.json').exists():
  wait_gpu([1]);run('collect-clear',collect(root/'teacher-clear',teacher,'train,validation'))
 else:
  previous=json.loads((root/'teacher-clear/collection.json').read_text())
  if previous.get('fault'):raise RuntimeError('Interrupted collection preserved; do not retry an identical failed profile automatically')
 # Only accepted rows were exported by the production collector. The first
 # episode completed independently before the earlier foreign-memory collision.
 merged=root/'combined';merged.mkdir(exist_ok=True)
 sources=[parent/'curated-v2',root/'teacher',root/'teacher-bounded',root/'teacher-clear'];counts={}
 for split in ['train','validation']:
  records=[];seen=set()
  for source in sources:
   file=source/(split+'.jsonl')
   if not file.exists():continue
   for line in file.read_text().splitlines():
    row=json.loads(line);key=hashlib.sha256(json.dumps(row,sort_keys=True).encode()).hexdigest()
    if key not in seen:seen.add(key);records.append(row)
  (merged/(split+'.jsonl')).write_text(''.join(json.dumps(r,ensure_ascii=False)+'\n' for r in records));counts[split]=len(records)
 (merged/'sources.json').write_text(json.dumps({'sources':[str(x) for x in sources],'counts':counts,'note':'The first accepted episode from the interrupted collection is retained; the failed memory-pressure episode was never exported.'},indent=2)+'\n')
 run('prepare',[str(python),'scripts/distillation/prepare.py','--source',str(merged),'--output',str(root/'tokenized'),'--model',str(base),'--max-length','16384'])
 wait_gpu([0,1]);run('train',[str(python),'scripts/distillation/train_strong.py','--model',str(base),'--data',str(root/'tokenized'),'--output',str(root/'training'),'--epochs','2','--rank','16','--accumulation','4','--lr','0.00003','--max-seconds','5400'],{'CUDA_VISIBLE_DEVICES':'0,1','PYTORCH_CUDA_ALLOC_CONF':'expandable_segments:True','TOKENIZERS_PARALLELISM':'false'})
 training=json.loads((root/'training/receipt.json').read_text())
 if training['status']!='trained_pending_agent_evaluation':raise RuntimeError('Training is partial; do not promote it as finished')
 run('convert',[str(python),str(parent/'llama-converter-b13026/convert_lora_to_gguf.py'),'--base',str(base),'--outtype','f16','--outfile',str(root/'adapter-f16.gguf'),str(root/'training/adapter')],{'CUDA_VISIBLE_DEVICES':''},timeout=300)
 results=[]
 for name in ['baseline','adapter']:
  wait_gpu([1]);run('blind-'+name,collect(root/('blind-'+name),student,'test',root/'adapter-f16.gguf' if name=='adapter' else None))
  outcomes=json.loads((root/('blind-'+name)/'collection.json').read_text())['outcomes'];results.append({'variant':name,'task_success':sum(c['accepted'] for c in outcomes),'tasks':len(outcomes),'outcomes':outcomes})
  (root/'blind-evaluation.json').write_text(json.dumps({'scope':'Four frozen unseen projects in two held-out families, same stock backend and seed; no counterexample feedback in blind runs. Not a statistical benchmark or live web-research evaluation.','results':results,'training':training,'app_model_replaced':False},ensure_ascii=False,indent=2)+'\n')
 status('evaluated',result=str(root/'blind-evaluation.json'))
except Exception as error:status('stopped',reason=str(error));sys.exit(1)
