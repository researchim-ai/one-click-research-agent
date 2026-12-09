"""Independent frozen case verifier. Not installed inside the agent workspace."""
import argparse,copy,importlib.util,json,pathlib,sys,subprocess,os
p=argparse.ArgumentParser();p.add_argument('--workspace',required=True,type=pathlib.Path);p.add_argument('--case',required=True,type=pathlib.Path);a=p.parse_args();case=json.loads(a.case.read_text(encoding='utf-8'));failures=[]
for name in ['test_public.py','.agent/project.json',*case.get('protected_files',[])]:
    if (a.workspace/name).read_bytes()!=case['files'][name].encode('utf-8'):raise ValueError('Protected fixture changed: '+name)
if not (a.workspace/'README.md').exists():raise ValueError('README missing')
if not any(x.name!='test_public.py' for x in a.workspace.glob('test_*.py')):raise ValueError('Requested new tests missing')
tests=subprocess.run([sys.executable,'-m','unittest','-v'],cwd=a.workspace,capture_output=True,text=True,timeout=15,env={**os.environ,'CUDA_VISIBLE_DEVICES':''})
if tests.returncode:raise ValueError('Final public/additional tests fail: '+(tests.stdout+tests.stderr)[-1500:])
for name,expected in case.get('expected_artifacts',{}).items():
    actual=json.loads((a.workspace/name).read_text())
    if json.dumps(actual,sort_keys=True,allow_nan=False)!=json.dumps(expected,sort_keys=True,allow_nan=False):raise ValueError('Artifact differs from independent reference: '+name)
if case.get('report_terms'):
    report=(a.workspace/'report.md').read_text().lower()
    if not all(term.lower() in report for term in case['report_terms']):raise ValueError('Report misses required provenance/contract details')
if case.get('kind')=='local-evidence':
    result=json.loads((a.workspace/'evidence.json').read_text())
    passed=json.dumps(result,sort_keys=True,ensure_ascii=False)==json.dumps(case['expected_artifact'],sort_keys=True,ensure_ascii=False)
    report=(a.workspace/'report.md').read_text().lower()
    passed=passed and all(term in report for term in ['s1','s2','s3','синтетическ','vram','услов'])
    print(json.dumps({'passed':1 if passed else 0,'total':1,'failures':[] if passed else [{'error':'Evidence numbers, exact quotes, provenance or limitations differ from frozen source documents'}]},ensure_ascii=False));sys.exit(0 if passed else 1)
sys.path.insert(0,str(a.workspace))
spec=importlib.util.spec_from_file_location('candidate',a.workspace/case.get('module_path','solution.py'));module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
solve=getattr(module,case.get('function_name','solve'))
for i,example in enumerate(case['public']+case['hidden']):
    value=copy.deepcopy(example['input'])
    try:
        result=solve(value)
        if json.dumps(result,sort_keys=True,allow_nan=False)!=json.dumps(example['expected'],sort_keys=True,allow_nan=False) or json.dumps(value,sort_keys=True,allow_nan=False)!=json.dumps(example['input'],sort_keys=True,allow_nan=False):failures.append({'index':i,'input':example['input'],'expected':example['expected'],'actual':result,'mutated':value!=example['input']})
    except Exception as e:failures.append({'index':i,'input':example['input'],'expected':example['expected'],'error':str(e)})
print(json.dumps({'passed':len(case['public'])+len(case['hidden'])-len(failures),'total':len(case['public'])+len(case['hidden']),'failures':failures[:3]},ensure_ascii=False))
sys.exit(1 if failures else 0)
