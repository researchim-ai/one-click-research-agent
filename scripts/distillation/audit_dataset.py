"""Recheck curated trajectories against their original tasks and current artifacts.
Run after collection, before training. No GPU or model-generated judge is used.
"""
import argparse,json,pathlib,subprocess,sys
p=argparse.ArgumentParser();p.add_argument('--data',type=pathlib.Path,required=True);a=p.parse_args()
data=a.data.resolve();episodes=[json.loads(l) for l in (data/'episodes.jsonl').read_text(encoding='utf-8').splitlines()]
rows=[]
for split in ['train','validation']:
    file=data/(split+'.jsonl')
    if file.exists():rows.extend(json.loads(l) for l in file.read_text(encoding='utf-8').splitlines())
issues=[];verified=[]
def canonical(value):return json.dumps(value,ensure_ascii=False,sort_keys=True,allow_nan=False)
for episode in episodes:
    if not episode['selected']:continue
    eid=episode['episode_id'];source=pathlib.Path(episode['provenance']['source']);folder=source/eid
    case=json.loads((folder/'case.json').read_text(encoding='utf-8'));trajectory=json.loads((folder/'trajectory.json').read_text(encoding='utf-8'))
    samples=[r for r in rows if r['episode_id']==eid and r.get('split',episode['split'])==episode['split']]
    try:
        if case['split']=='test':raise ValueError('Blind task entered dataset')
        if not trajectory['receipt']['accepted']:raise ValueError('Original outcome was not accepted')
        for sample in samples:
            if sample.get('provenance',{}).get('phase')=='student':raise ValueError('Student mistake supervised as expert')
            if case['instruction'][:min(256,len(case['instruction']))] not in '\n'.join(str(m.get('content','')) for m in sample['messages'][:-1]):raise ValueError('Task identity missing or mixed with another episode')
            text=canonical(sample['messages'])
            if any(marker in text for marker in ['[Private unexecuted candidate]','[Private available student tool schemas]','[Private training reviewer']):raise ValueError('Private reviewer context leaked')
            if sample.get('provenance',{}).get('reviewDecision')=='replace' and not sample.get('mask_reasoning'):raise ValueError('Replacement lacks private reasoning loss mask')
            names={t['function']['name'] for t in sample.get('tools',[])}
            if any(c['function']['name'] not in names for c in sample['messages'][-1].get('tool_calls',[])):raise ValueError('Supervised tool not available in the actual request')
        if not samples:raise ValueError('Selected episode has no targets')
        workspace=folder/'workspace'
        # Continuation collection works in the archived source workspace; its
        # path is recorded in provenance, while raw pre-teacher files stay intact.
        if episode['provenance'].get('studentSource'):workspace=pathlib.Path(episode['provenance']['studentSource'])/eid/'workspace'
        if case.get('kind')=='direct-answer':
            result=json.loads((folder/'run/result.json').read_text(encoding='utf-8'));answer=result['response'].strip()
            actual=json.loads(answer) if case.get('answer_format')=='json' else answer
            if result.get('toolCalls') or canonical(actual)!=canonical(case['expected_answer']):raise ValueError('Direct answer no longer verifies')
        else:
            checked=subprocess.run([sys.executable,str(pathlib.Path(__file__).with_name('verify_case.py').resolve()),'--workspace',str(workspace),'--case',str(folder/'case.json')],capture_output=True,text=True,timeout=25)
            if checked.returncode:raise ValueError('Artifact recheck failed: '+checked.stderr[-500:])
        verified.append({'episode_id':eid,'family':episode['family'],'targets':len(samples)})
    except Exception as error:issues.append({'episode_id':eid,'error':str(error)})
report={'passed':not issues and bool(verified),'episodes':len(verified),'targets':sum(x['targets'] for x in verified),'families':sorted({x['family'] for x in verified}),'verified':verified,'issues':issues,'limitation':'Data/fixture consistency and exact checks do not prove generalization or semantic research quality.'}
(data/'audit.json').write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
print(json.dumps({k:v for k,v in report.items() if k!='verified'},ensure_ascii=False))
if not report['passed']:raise SystemExit(1)
