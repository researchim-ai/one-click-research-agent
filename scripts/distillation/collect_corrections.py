"""Collect teacher corrections on genuine student training states.
No validation/blind tasks, hidden-answer feedback, or automatic gradient training.
"""
import argparse,json,pathlib,subprocess,time
p=argparse.ArgumentParser()
for key in ['root','cases','binary','student','teacher']:p.add_argument('--'+key,type=pathlib.Path,required=True)
a=p.parse_args();root=a.root.resolve();root.mkdir(exist_ok=False)
suite=json.loads(a.cases.read_text())
if not suite['cases'] or any(c['split']!='train' for c in suite['cases']):raise ValueError('Only training cases can receive expert corrections')
(root/'suite.json').write_text(json.dumps(suite,ensure_ascii=False,indent=2)+'\n')
def status(state,**details):
    (root/'status.json').write_text(json.dumps({'state':state,'at':time.time(),**details},indent=2)+'\n')
def wait_gpu():
    deadline=time.monotonic()+7200;quiet=None;status('waiting_for_gpu')
    while time.monotonic()<deadline:
        raw=subprocess.check_output(['nvidia-smi','-i','1','--query-gpu=memory.free,temperature.gpu','--format=csv,noheader,nounits'],text=True)
        free,temp=map(int,raw.strip().split(','));good=free>=22000 and temp<78
        quiet=(quiet or time.monotonic()) if good else None
        if quiet and time.monotonic()-quiet>=60:return
        time.sleep(10)
    raise TimeoutError('Other GPU work is still active; no jobs were stopped')
def run(stage,args):
    status('running',stage=stage)
    with (root/(stage+'.log')).open('w') as log:
        subprocess.run(args,stdout=log,stderr=subprocess.STDOUT,check=True,timeout=2400)
def collect(stage,model,extra=()):
    wait_gpu()
    run(stage,['node','scripts/distillation/collect.mjs','--output',str(root/stage),'--binary',str(a.binary.resolve()),'--model',str(model.resolve()),'--gpu','1','--ctx','16384','--minutes','35','--margin','4096','--batch','512','--ubatch','128','--cases',str(root/'suite.json'),'--splits','train',*extra])
try:
    collect('student',a.student)
    collection=json.loads((root/'student/collection.json').read_text())
    if collection.get('fault'):raise RuntimeError('Student infrastructure fault; not a behavioral correction example')
    if all(x['accepted'] for x in collection['outcomes']):
        status('no_recovery_needed',reason='Student already solved the selected tasks; preserve successful student behavior')
    else:
        collect('teacher',a.teacher,['--student-source',str(root/'student')])
        run('curate',['node','scripts/distillation/curate.mjs','--source',str(root/'teacher'),'--output',str(root/'curated'),'--category','recovery'])
        counts=json.loads((root/'curated/curation.json').read_text())['counts']
        status('collected' if counts['selected_episodes'] else 'rejected_by_quality',counts=counts,note='This small run checks collection correctness, not model improvement or dataset sufficiency.')
except Exception as error:
    status('stopped',reason=str(error));raise
