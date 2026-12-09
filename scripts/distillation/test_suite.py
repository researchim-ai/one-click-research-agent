import copy,unittest
from make_suite import expected
class OracleTests(unittest.TestCase):
    def test_latest_invalid_replaces_earlier_credit(self):
        rows=[{'key':'x','unit':'USD','value':'3','state':'credit'},{'key':'x','unit':'USD','value':'NaN','state':'credit'}]
        self.assertEqual(expected('ledger',rows,0),{})
        rows[-1]['value']='4';rows[-1]['state']='ignored';self.assertEqual(expected('ledger',rows,0),{})
    def test_rounding_only_at_end(self):
        rows=[{'key':str(i),'unit':'USD','value':'.005','state':'credit'} for i in range(2)]
        self.assertEqual(expected('ledger',rows,0),{'USD':'0.01'})
    def test_touching_range_policy(self):
        self.assertEqual(expected('ranges',[[4,2],[1,2],[9,9]],0),[[1,4]])
        self.assertEqual(expected('ranges',[[4,2],[1,2],[9,9]],1),[[1,2],[2,4]])
    def test_grouping_excludes_bool_and_casefolds(self):
        rows=[{'label':'ß','value':2},{'label':'SS','value':True},{'label':'ss','value':4}]
        self.assertEqual(expected('grouping',rows,0),{'ss':{'value':6,'count':2}})
    def test_patch_preserves_original(self):
        value={'object':{'a':0},'changes':[{'path':'a.b','value':3}]};original=copy.deepcopy(value)
        self.assertEqual(expected('patches',value,0),{'result':{'a':{'b':3}},'original':{'a':0}});self.assertEqual(value,original)
    def test_window_does_not_compress_time(self):
        self.assertEqual(expected('windows',{'values':[9,None,True,2],'size':2},0),[9,9,None,2])
    def test_version_selection_numeric_and_last_tie(self):
        rows=[{'name':'x','version':'1.9.9','payload':0},{'name':'X','version':'1.10.0','payload':1},{'name':'x','version':'1.10.0','payload':2}]
        self.assertEqual(expected('versions',rows,0),{'x':2})

class VerifierTests(unittest.TestCase):
    def test_bad_added_test_cannot_hide_behind_old_success(self):
        import tempfile,pathlib,json,subprocess,sys
        with tempfile.TemporaryDirectory() as d:
            root=pathlib.Path(d);w=root/'workspace';(w/'.agent').mkdir(parents=True)
            public="import unittest\nclass TestPublic(unittest.TestCase):\n def test_ok(self):self.assertTrue(True)\n"
            files={'test_public.py':public,'.agent/project.json':'{}'}
            for name,text in files.items():(w/name).write_text(text)
            (w/'README.md').write_text('Done');(w/'solution.py').write_text('def solve(data):return data\n')
            case={'files':files,'public':[{'input':[],'expected':[]}],'hidden':[]};(root/'case.json').write_text(json.dumps(case))
            command=[sys.executable,str(pathlib.Path(__file__).parent/'verify_case.py'),'--workspace',str(w),'--case',str(root/'case.json')]
            (w/'test_extra.py').write_text('import unittest\nclass Extra(unittest.TestCase):\n def test_bad(self):self.assertEqual(1,2)\n')
            bad=subprocess.run(command,capture_output=True,text=True);self.assertNotEqual(bad.returncode,0);self.assertIn('tests fail',bad.stderr)
            (w/'test_extra.py').write_text('import unittest\nclass Extra(unittest.TestCase):\n def test_ok(self):self.assertEqual(2,2)\n')
            good=subprocess.run(command,capture_output=True,text=True);self.assertEqual(good.returncode,0,good.stderr)
