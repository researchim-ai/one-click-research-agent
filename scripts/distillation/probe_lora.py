"""Controlled stock-server LoRA 0/1/0 probe on identical token prefixes.
Only uses a free GPU; never kills other jobs or changes application settings.
"""
import argparse,json,os,pathlib,subprocess,threading,time,urllib.request
p=argparse.ArgumentParser()
for k in ['root','binary','model']:p.add_argument('--'+k,type=pathlib.Path,required=True)
a=p.parse_args();root=a.root.resolve();out=root/'runtime-probe';out.mkdir(exist_ok=False)
def gpu():return list(map(int,subprocess.check_output(['nvidia-smi','-i','1','--query-gpu=memory.free,temperature.gpu','--format=csv,noheader,nounits'],text=True).strip().split(',')))
free,temp=gpu()
if free<22000 or temp>=78:raise RuntimeError('GPU busy; wait without stopping other jobs')
def request(route,body=None):
    req=urllib.request.Request('http://127.0.0.1:17891'+route,data=None if body is None else json.dumps(body).encode(),headers={'Content-Type':'application/json'})
    with urllib.request.urlopen(req,timeout=120) as r:return json.load(r)
fault=[];stop=threading.Event()
log=(out/'server.log').open('w')
cmd=[str(a.binary.resolve()),'--model',str(a.model.resolve()),'--lora',str(root/'adapter-f16.gguf'),'--host','127.0.0.1','--port','17891','--ctx-size','16384','--parallel','1','--jinja','--n-gpu-layers','auto','--fit','on','--fit-target','4096','--batch-size','512','--ubatch-size','128','--flash-attn','on','--cache-type-k','q8_0','--cache-type-v','q8_0']
server=subprocess.Popen(cmd,stdout=log,stderr=subprocess.STDOUT,env={**os.environ,'CUDA_VISIBLE_DEVICES':'1','GGML_CUDA_DISABLE_GRAPHS':'1'})
def monitor():
    while not stop.wait(3):
        try:
            free,temp=gpu()
            if free<1600 or temp>=82:fault.append({'free_mib':free,'temperature':temp});server.terminate();return
        except Exception as e:fault.append(str(e));server.terminate();return
threading.Thread(target=monitor,daemon=True).start()
results=[]
try:
    for i in range(120):
        if server.poll() is not None:raise RuntimeError('Server exited: '+str(fault))
        try:
            if request('/health').get('status')=='ok':break
        except Exception:time.sleep(1)
    else:raise TimeoutError('Server startup')
    adapters=request('/lora-adapters');(out/'adapters.json').write_text(json.dumps(adapters,indent=2))
    assert len(adapters)==1 and adapters[0]['scale']==1
    rows=[json.loads(l) for l in (root/'tokenized/validation.jsonl').read_text().splitlines()]
    for i in [0,len(rows)//2,len(rows)-1]:
        row=rows[i];boundary=next(j for j,label in enumerate(row['labels']) if label!=-100);prefix=row['input_ids'][:boundary]
        for label,scale in [('off',0),('on',1),('off_repeat',0),('default',None)]:
            body={'prompt':prefix,'n_predict':32,'temperature':0,'seed':8122027,'n_probs':20,'cache_prompt':False,'stream':False,'return_tokens':True}
            if scale is not None:body['lora']=[{'id':0,'scale':scale}]
            result=request('/completion',body)
            if fault:raise RuntimeError(str(fault))
            results.append({'row':i,'mode':label,'prompt_tokens':len(prefix),'result':result})
            (out/'results.json').write_text(json.dumps({'adapters':adapters,'results':results,'fault':fault},ensure_ascii=False,indent=2)+'\n')
            print(json.dumps({'row':i,'mode':label,'text':result.get('content'),'tokens':result.get('tokens')},ensure_ascii=False),flush=True)
finally:
    stop.set();server.terminate()
    try:server.wait(timeout=10)
    except subprocess.TimeoutExpired:server.kill();server.wait()
    log.close()
