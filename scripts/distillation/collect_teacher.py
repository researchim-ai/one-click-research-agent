"""Collect expert demonstrations on one free GPU, then curate/audit receipts.
No parallel teacher/student allocation and no automatic gradient training.
"""
import argparse,json,pathlib,signal,subprocess,time
def interrupt(signum,frame):raise KeyboardInterrupt('Collection interrupted')
signal.signal(signal.SIGTERM,interrupt)
p=argparse.ArgumentParser()
for key in ['root','cases','binary','teacher']:p.add_argument('--'+key,type=pathlib.Path,required=True)
p.add_argument('--minutes',type=int,default=45)
p.add_argument('--split',choices=['train','validation'],default='train');a=p.parse_args()
root=a.root.resolve();root.mkdir(exist_ok=False)
suite=json.loads(a.cases.read_text(encoding='utf-8'))
if not suite['cases'] or any(c['split']!=a.split for c in suite['cases']):raise ValueError('Require nonempty cases matching the declared split; blind tests are forbidden')
(root/'suite.json').write_text(json.dumps(suite,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
def status(state,**details):(root/'status.json').write_text(json.dumps({'state':state,'at':time.time(),**details},ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
try:
    status('waiting_for_free_gpu',gpu=1);quiet=None;deadline=time.monotonic()+7200
    while time.monotonic()<deadline:
        raw=subprocess.check_output(['nvidia-smi','-i','1','--query-gpu=memory.free,temperature.gpu','--format=csv,noheader,nounits'],text=True)
        free,temp=map(int,raw.strip().split(','));good=free>=22000 and temp<78
        quiet=(quiet or time.monotonic()) if good else None
        (root/'waiting.json').write_text(json.dumps({'free_mib':free,'temperature':temp,'quiet_seconds':0 if quiet is None else time.monotonic()-quiet},indent=2)+'\n')
        if quiet and time.monotonic()-quiet>=60:break
        time.sleep(10)
    else:raise TimeoutError('Other GPU work remains active; no jobs were stopped')
    status('collecting')
    args=['node','scripts/distillation/collect.mjs','--output',str(root/'teacher'),'--binary',str(a.binary.resolve()),'--model',str(a.teacher.resolve()),'--gpu','1','--ctx','32768','--minutes',str(a.minutes),'--case-timeout','600000','--margin','4096','--batch','512','--ubatch','128','--cases',str(root/'suite.json'),'--splits',a.split]
    with (root/'collect.log').open('w') as log:
        child=subprocess.Popen(args,stdout=log,stderr=subprocess.STDOUT)
        try:code=child.wait(timeout=a.minutes*60+120)
        except BaseException:
            child.terminate()
            try:child.wait(timeout=10)
            except subprocess.TimeoutExpired:child.kill();child.wait()
            raise
    if not (root/'teacher/collection.json').exists():raise RuntimeError('No completed collection receipts; inspect collect.log')
    # A later interruption does not discard an independently completed earlier
    # episode. Each selected receipt must still pass every admission criterion.
    status('curating',collector_exit=code)
    subprocess.run(['node','scripts/distillation/curate.mjs','--source',str(root/'teacher'),'--output',str(root/'curated'),'--category','all'],check=True)
    counts=json.loads((root/'curated/curation.json').read_text())['counts']
    if counts['selected_episodes']:
        status('auditing',counts=counts)
        subprocess.run(['python3','scripts/distillation/audit_dataset.py','--data',str(root/'curated')],check=True)
    status('collected_partial' if code else 'collected',counts=counts,training_started=False)
except BaseException as error:status('stopped',reason=str(error));raise
