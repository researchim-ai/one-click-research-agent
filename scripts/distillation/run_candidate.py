"""One fixed SFT candidate with independently checked data and matched agent runs.
No application changes, publishing, LR search, hidden feedback or foreign-job kills.
"""
import argparse,hashlib,json,os,pathlib,shutil,signal,subprocess,sys,time

def load(path):return json.loads(path.read_text(encoding='utf-8'))
def write(path,value):path.write_text(json.dumps(value,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
def sha(path):
    h=hashlib.sha256()
    with path.open('rb') as f:
        for chunk in iter(lambda:f.read(8*1024*1024),b''):h.update(chunk)
    return h.hexdigest()

def main():
    def interrupt(signum,frame):raise KeyboardInterrupt('Candidate interrupted')
    signal.signal(signal.SIGTERM,interrupt)
    p=argparse.ArgumentParser()
    for key in ['root','assets','binary','teacher','student','validation-suite','evaluation-suite']:p.add_argument('--'+key,type=pathlib.Path,required=True)
    p.add_argument('--source',type=pathlib.Path,action='append',required=True)
    p.add_argument('--wait-collection',type=pathlib.Path)
    a=p.parse_args();repo=pathlib.Path(__file__).resolve().parents[2]
    root=a.root.resolve();root.mkdir(parents=True,exist_ok=False)
    assets=a.assets.resolve();python=assets/'venv/bin/python';base=assets/'base-model'
    def status(state,**details):write(root/'status.json',{'state':state,'at':time.time(),**details});print(state,details,flush=True)
    def run(stage,args,timeout=7200,env=None):
        status('running',stage=stage)
        if shutil.disk_usage(root).free<3*1024**3:raise RuntimeError('Less than 3 GiB disk headroom; existing files are preserved')
        with (root/(stage+'.log')).open('w') as log:
            child=subprocess.Popen([str(x) for x in args],cwd=repo,stdout=log,stderr=subprocess.STDOUT,env={**os.environ,**(env or {})})
            try:code=child.wait(timeout=timeout)
            except BaseException:
                child.terminate()
                try:child.wait(timeout=10)
                except subprocess.TimeoutExpired:child.kill();child.wait()
                raise
        if code:raise RuntimeError(stage+' failed; inspect '+str(root/(stage+'.log')))
    def wait_gpu(indices):
        status('waiting_for_free_gpus',indices=indices);quiet=None;deadline=time.monotonic()+7200
        while time.monotonic()<deadline:
            raw=subprocess.check_output(['nvidia-smi','--query-gpu=index,memory.free,temperature.gpu','--format=csv,noheader,nounits'],text=True)
            rows=[dict(zip(['index','free_mib','temperature'],map(int,line.split(',')))) for line in raw.strip().splitlines()]
            selected=[x for x in rows if x['index'] in indices]
            good=len(selected)==len(indices) and all(x['free_mib']>=22000 and x['temperature']<78 for x in selected)
            quiet=(quiet or time.monotonic()) if good else None
            write(root/'waiting.json',{'gpu':rows,'quiet_seconds':0 if quiet is None else time.monotonic()-quiet})
            if quiet and time.monotonic()-quiet>=60:return
            time.sleep(10)
        raise TimeoutError('Other work remains active; no processes were stopped')
    try:
        # Freeze evaluation inputs before gradients or outcome-based selection.
        suites={}
        for name,source,split in [('validation',a.validation_suite,'validation'),('evaluation',a.evaluation_suite,'test')]:
            suite=load(source)
            if not suite['cases'] or any(c['split']!=split for c in suite['cases']):raise ValueError('Wrong '+name+' split')
            target=root/(name+'-suite.json');write(target,suite);suites[name]=target
        if a.wait_collection:
            status('waiting_for_collection',source=str(a.wait_collection));deadline=time.monotonic()+3600
            while time.monotonic()<deadline:
                current=load(a.wait_collection/'status.json')
                if current['state'] in ['collected','collected_partial']:break
                if current['state']=='stopped':raise RuntimeError('Prior collection stopped: '+current.get('reason','unknown'))
                time.sleep(10)
            else:raise TimeoutError('Prior collection has not completed')
        run('validation-collection',[sys.executable,'scripts/distillation/collect_teacher.py','--root',root/'validation','--cases',suites['validation'],'--binary',a.binary.resolve(),'--teacher',a.teacher.resolve(),'--split','validation','--minutes','25'])
        sources=[x.resolve() for x in a.source]+[root/'validation/teacher']
        run('curation',['node','scripts/distillation/curate.mjs',*[arg for source in sources for arg in ['--source',source]],'--output',root/'curated','--category','all'])
        run('data-audit',[sys.executable,'scripts/distillation/audit_dataset.py','--data',root/'curated'])
        run('tokenize',[python,'scripts/distillation/prepare.py','--source',root/'curated','--output',root/'tokenized','--model',base,'--max-length','16384'])
        stats=load(root/'tokenized/preparation.json')
        if stats['train']['examples']<40 or len(stats['train']['families'])<3 or stats['validation']['examples']<2:raise ValueError('Insufficient verified complete data for even a small controlled pilot')
        # Retention intentionally tests new ordinary instructions of the same
        # capability. Tool-project evaluation must use other task families.
        if set(stats['train']['families']) & {c['family'] for c in load(suites['evaluation'])['cases'] if c.get('kind')!='direct-answer'}:raise ValueError('Evaluation project family overlaps training')
        # Recheck the exact frozen base rather than trusting its directory name.
        status('verifying_base')
        for entry in load(assets/'base-lock.json')['files']:
            file=base/entry['name']
            if file.stat().st_size!=entry['size'] or sha(file)!=entry['sha256']:raise ValueError('Base checkpoint integrity mismatch: '+entry['name'])
        write(root/'experiment.json',{'recipe':{'rank':32,'alpha':32,'lr':1e-4,'accumulation':8,'warmup_fraction':.05,'epochs':2,'context':16384},'preparation':stats,'suite_sha256':{k:sha(v) for k,v in suites.items()},'scope':'Small development pilot; not a release benchmark or live web research','app_model_replaced':False})
        wait_gpu([0,1])
        run('train',[python,'scripts/distillation/train_strong.py','--model',base,'--data',root/'tokenized','--output',root/'training','--rank','32','--alpha','32','--epochs','2','--accumulation','8','--fixed-lr','--lr','0.0001','--warmup-fraction','0.05','--max-seconds','3600'],env={'CUDA_VISIBLE_DEVICES':'0,1','PYTORCH_CUDA_ALLOC_CONF':'expandable_segments:True','TOKENIZERS_PARALLELISM':'false'})
        if load(root/'training/receipt.json')['status']!='trained_pending_agent_evaluation':raise RuntimeError('Training incomplete; no export/evaluation promotion')
        adapter=root/'adapter-f16.gguf'
        run('export',[python,assets/'llama-converter-b13026/convert_lora_to_gguf.py','--base',base,'--outtype','f16','--outfile',adapter,root/'training/adapter'],timeout=300,env={'CUDA_VISIBLE_DEVICES':''})
        run('export-audit',[python,'scripts/distillation/audit_adapter.py','--adapter',root/'training/adapter','--gguf',adapter,'--converter',assets/'llama-converter-b13026','--base',base,'--output',root/'export-audit.json'],timeout=300,env={'CUDA_VISIBLE_DEVICES':''})
        results=[];baseline_provenance=None
        for variant in ['baseline','adapter']:
            wait_gpu([1]);out=root/variant
            args=['node','scripts/distillation/collect.mjs','--output',out,'--binary',a.binary.resolve(),'--model',a.student.resolve(),'--gpu','1','--ctx','16384','--minutes','45','--case-timeout','600000','--margin','4096','--batch','512','--ubatch','128','--cases',suites['evaluation'],'--splits','test']
            if variant=='adapter':args+=['--lora',adapter]
            run('evaluate-'+variant,args)
            collection=load(out/'collection.json');provenance=load(out/'provenance.json')
            if collection.get('fault') or len(collection['outcomes'])!=len(load(suites['evaluation'])['cases']):raise RuntimeError('Incomplete or infrastructure-faulted evaluation')
            matched={k:provenance[k] for k in ['engineSha256','backendSha256','collectorSha256','suiteSha256','context','studentContext','seed']}
            if baseline_provenance is not None and matched!=baseline_provenance:raise RuntimeError('Harness changed between baseline and adapter; comparison invalid')
            baseline_provenance=matched
            for case in collection['outcomes']:
                result=load(out/case['id']/'run/result.json')
                if result.get('errors') or 'LLM request failed' in result['response']:raise RuntimeError('Inference/runtime infrastructure failed; comparison invalid')
            results.append({'variant':variant,'completed_and_checked':sum(c['accepted'] for c in collection['outcomes']),'tasks':len(collection['outcomes']),'outcomes':collection['outcomes']})
            write(root/'evaluation.json',{'complete':len(results)==2,'scope':'Same-harness development comparison, no hidden counterexamples; no automatic app replacement','provenance':matched,'results':results})
        status('evaluated',results=str(root/'evaluation.json'),app_model_replaced=False)
    except BaseException as error:status('stopped',reason=str(error));raise

if __name__=='__main__':main()
