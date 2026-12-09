import inspect,json,pathlib,subprocess,sys,tempfile,unittest
from make_project_cases import summarize,select_release,data_project,spec_project,make_suite

class ProjectCases(unittest.TestCase):
    def test_exact_csv_sum_latest_before_validation_and_final_rounding(self):
        rows=[{'id':'x','category':'A','amount':'7','state':'posted'},{'id':'x','category':'A','amount':'NaN','state':'posted'},{'id':'y','category':' B ','amount':'1.005','state':'posted'},{'id':'z','category':'b','amount':'1.005','state':'posted'}]
        self.assertEqual(summarize(rows),{'b':'2.01'})
    def test_asset_selection_priorities_and_fallback_are_explicit(self):
        data={'os':'LINUX','arch':'amd64','cuda':True,'releases':[{'tag':'b13030','assets':['llama-b13030-ubuntu-cpu-arm64.zip']},{'tag':'b13026','assets':['llama-b13026-ubuntu-cpu-x64.zip','llama-b13026-ubuntu-cuda-x64.zip']}]}
        self.assertEqual(select_release(data),{'build':13026,'asset':'llama-b13026-ubuntu-cuda-x64.zip'})
        data['releases'][1]['draft']=True;self.assertIsNone(select_release(data))
    def test_new_projects_run_real_public_cli_tests_and_external_verifier(self):
        for case,fn,imports in [(data_project(0),summarize,'from decimal import Decimal,InvalidOperation,ROUND_HALF_UP\n'),(spec_project(0),select_release,'import re\n')]:
            with self.subTest(case=case['id']),tempfile.TemporaryDirectory() as temp:
                root=pathlib.Path(temp);workspace=root/'workspace';workspace.mkdir()
                for name,text in case['files'].items():
                    p=workspace/name;p.parent.mkdir(parents=True,exist_ok=True);p.write_bytes(text.encode('utf-8'))
                source=inspect.getsource(fn).replace('def '+fn.__name__+'(','def '+case['function_name']+'(',1)
                (workspace/case['module_path']).write_text(imports+source)
                module=case['module_path'].removesuffix('.py').replace('/','.')
                example=[] if case['function_name']=='summarize' else {'os':'other','arch':'x64','releases':[]}
                expected={} if case['function_name']=='summarize' else None
                (workspace/'test_extra.py').write_text(f'import unittest,copy\nfrom {module} import {case["function_name"]} as solve\nclass Added(unittest.TestCase):\n def test_empty_or_unsupported_input(self):\n  value={example!r}\n  before=copy.deepcopy(value)\n  self.assertEqual(solve(value),{expected!r})\n  self.assertEqual(value,before)\n')
                (workspace/'README.md').write_text('Fixture validation; real unittest subprocess is executed by the external verifier.')
                if case.get('report_terms'):(workspace/'report.md').write_text('Синтетический контракт: минимальная сборка 12969; правила из [S1], [S2], [S3].')
                case_file=root/'case.json';case_file.write_text(json.dumps(case,ensure_ascii=False),encoding='utf-8')
                result=subprocess.run([sys.executable,str(pathlib.Path(__file__).with_name('verify_case.py').resolve()),'--workspace',str(workspace),'--case',str(case_file)],text=True,capture_output=True,timeout=20)
                self.assertEqual(result.returncode,0,result.stderr)
                self.assertEqual(json.loads(result.stdout)['passed'],27)
    def test_suite_is_training_only_and_contains_multiple_real_file_layouts_and_direct_answers(self):
        cases=make_suite()['cases'];self.assertEqual(len({x['id'] for x in cases}),len(cases))
        self.assertTrue(all(x['split']=='train' for x in cases))
        self.assertTrue(any(x.get('module_path')=='app/totals.py' for x in cases))
        self.assertTrue(any(x.get('module_path')=='runtime/select.py' for x in cases))
        self.assertEqual(sum(x.get('kind')=='direct-answer' for x in cases),4)

if __name__=='__main__':unittest.main()
