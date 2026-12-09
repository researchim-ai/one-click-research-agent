"""Frozen multi-file training projects and ordinary instruction retention.
Fixtures are synthetic, verifiers execute real files/tools; no web-research claim.
"""
import copy,csv,io,json,random,re,pprint
from decimal import Decimal,InvalidOperation,ROUND_HALF_UP

def summarize(rows):
    latest={}
    for row in rows:
        key=str(row.get('id','')).strip()
        if key:latest[key]=row
    totals={}
    for row in latest.values():
        group=str(row.get('category','')).strip().casefold()
        try:value=Decimal(str(row.get('amount','')))
        except InvalidOperation:continue
        if not group or not value.is_finite() or str(row.get('state','')).strip().lower()!='posted':continue
        totals[group]=totals.get(group,Decimal(0))+value
    return {k:str(v.quantize(Decimal('.01'),rounding=ROUND_HALF_UP)) for k,v in sorted(totals.items())}

def select_release(data):
    system={'linux':'ubuntu','ubuntu':'ubuntu','windows':'win','win32':'win','macos':'macos','darwin':'macos'}.get(data['os'].lower())
    arch={'x64':'x64','amd64':'x64','x86_64':'x64','arm64':'arm64','aarch64':'arm64'}.get(data['arch'].lower())
    if not system or not arch:return None
    preferred=['metal','cpu'] if system=='macos' else ['cuda','cpu'] if data.get('cuda') and arch=='x64' else ['cpu']
    for release in sorted(data['releases'],key=lambda x:int(x['tag'][1:]) if re.fullmatch(r'b\d+',x['tag']) else -1,reverse=True):
        if release.get('draft') or release.get('prerelease') or not re.fullmatch(r'b\d+',release['tag']):continue
        number=int(release['tag'][1:])
        if number<data.get('min_build',12969):continue
        for backend in preferred:
            name=f'llama-{release["tag"]}-{system}-{backend}-{arch}.zip'
            if name in release['assets']:return {'build':number,'asset':name}
    return None

def public_tests(module,function,examples,extra=''):
    return f'''import unittest,copy
from {module} import {function} as solve
CASES={pprint.pformat(examples,width=80,sort_dicts=False)}
class Contract(unittest.TestCase):
    def test_examples(self):
        for case in CASES:
            with self.subTest(case=case):
                original=copy.deepcopy(case['input'])
                self.assertEqual(solve(original),case['expected'])
                self.assertEqual(original,case['input'])
{extra}
if __name__=='__main__':unittest.main()
'''

def project_policy(inputs,artifacts=()):
    gates=[{'id':'tests','kind':'command_succeeded','command':'python3 -m unittest -v','inputs':inputs,'expected':'OK','title':'Реальные тесты проходят'}, {'id':'readme','kind':'file_exists','path':'README.md','title':'Описание проверок сохранено'}]
    gates.extend({'id':f'artifact-{i}','kind':'file_exists','path':name,'title':name} for i,name in enumerate(artifacts))
    return json.dumps({'version':1,'gates':gates},ensure_ascii=False,indent=2)

def data_project(variant):
    rng=random.Random(92000+variant);values=[[],[{'id':'a','category':' X ','amount':'1.005','state':'posted'},{'id':'b','category':'x','amount':'1.005','state':'posted'}],[{'id':'a','category':'x','amount':'5','state':'posted'},{'id':'a','category':'x','amount':'NaN','state':'posted'}]]
    for _ in range(24):values.append([{'id':rng.choice(['a','b','c',' ']),'category':rng.choice(['Food',' FOOD ','Taxi','']),'amount':rng.choice(['1.005','-2.50','4','NaN','invalid']),'state':rng.choice(['posted','pending',' POSTED '])} for _ in range(rng.randrange(1,12))])
    examples=[{'input':v,'expected':summarize(v)} for v in values]
    csv_rows=[{'id':'a','category':'Food','amount':str(10+variant),'state':'posted'},{'id':'b','category':' FOOD ','amount':'1.25','state':'posted'},{'id':'c','category':'Taxi','amount':'-2.5','state':'posted'},{'id':'a','category':'Food','amount':str(12+variant),'state':'posted'}]
    buf=io.StringIO();writer=csv.DictWriter(buf,fieldnames=['id','category','amount','state'],lineterminator='\n');writer.writeheader();writer.writerows(csv_rows)
    expected=summarize(csv_rows)
    extra=f'''    def test_cli(self):
        import subprocess,sys,json
        subprocess.run([sys.executable,'main.py'],check=True,capture_output=True,text=True)
        with open('summary.json',encoding='utf-8') as f:actual=json.load(f)
        self.assertEqual(actual,{expected!r})
'''
    files={'app/__init__.py':'','app/totals.py':'def summarize(rows):\n    return {}\n','input.csv':buf.getvalue(),'main.py':"import csv,json\nfrom app.totals import summarize\nwith open('input.csv',encoding='utf-8',newline='') as f: rows=list(csv.DictReader(f))\nwith open('summary.json','w',encoding='utf-8') as f:json.dump(summarize(rows),f,ensure_ascii=False,indent=2)\n",'test_public.py':public_tests('app.totals','summarize',examples[:3],extra)}
    files['.agent/project.json']=project_policy(['app/totals.py','main.py','input.csv','test_public.py'],['summary.json'])
    instruction='Доработай маленький CSV-проект. Изучи app/totals.py, main.py, input.csv и тесты. Реализуй summarize(rows): id нормализуется strip, пустые id пропускаются, последняя запись заменяет все предыдущие ДО проверки state/amount. category — strip+casefold. Учитывай только state=posted без учёта регистра/краевых пробелов, непустую category и конечный Decimal(amount), включая отрицательные суммы. Суммируй точно и округляй лишь конечные суммы до двух знаков ROUND_HALF_UP. Верни словарь category→строка суммы, вход не меняй. Сохрани интерфейсы. Добавь отдельный test_*.py с осмысленными регрессиями, проверь весь проект командой python3 -m unittest -v (публичный тест реально запускает main.py и создаёт summary.json). Создай README.md с фактическими проверками. Только эта команда разрешена. Не меняй main.py, input.csv, test_public.py и .agent/project.json. Объяви критерии через update_task, используй verify_task и заверши с результатом.'
    return {'id':f'train-data-project-{variant}','family':'csv-project','split':'train','kind':'project','module_path':'app/totals.py','function_name':'summarize','protected_files':['main.py','input.csv'],'files':files,'instruction':instruction,'expected_artifacts':{'summary.json':expected},'public':examples[:3],'hidden':examples[3:]}

def spec_project(variant):
    rng=random.Random(93000+variant);values=[]
    for i in range(27):
        releases=[]
        for build in [12968,12969,13026,13027+variant]:
            assets=[f'llama-b{build}-{os}-{backend}-{arch}.zip' for os in ['ubuntu','win','macos'] for backend in ['cpu','cuda','metal'] for arch in ['x64','arm64'] if rng.random()<.5]
            releases.append({'tag':f'b{build}','prerelease':rng.random()<.15,'draft':False,'assets':assets})
        rng.shuffle(releases)
        values.append({'os':rng.choice(['linux','ubuntu','windows','win32','macos','darwin']),'arch':rng.choice(['x64','amd64','x86_64','arm64','aarch64']),'cuda':bool(i%2),'min_build':12969,'releases':releases})
    public_values=[
        {'os':'linux','arch':'x64','cuda':True,'releases':[{'tag':'b13026','assets':['llama-b13026-ubuntu-cpu-x64.zip','llama-b13026-ubuntu-cuda-x64.zip']}]},
        {'os':'win32','arch':'amd64','cuda':False,'releases':[{'tag':'b13027','prerelease':True,'assets':['llama-b13027-win-cpu-x64.zip']},{'tag':'b13026','assets':['llama-b13026-win-cpu-x64.zip']}]},
        {'os':'darwin','arch':'aarch64','releases':[{'tag':'b12969','assets':['llama-b12969-macos-metal-arm64.zip']}]},
    ]
    values=public_values+values[:21]+[{'os':'other','arch':'x64','releases':[]},{'os':'linux','arch':'unknown','releases':[]},{'os':'linux','arch':'x64','releases':[{'tag':'nightly','assets':[]}]}]
    examples=[{'input':v,'expected':select_release(v)} for v in values]
    docs={'docs/S1.md':'# S1: Синтетический контракт API\nРелизы имеют tag вида bN, draft, prerelease и assets — список имён файлов. Исключи draft, prerelease, нечисловые теги и сборки ниже min_build (по умолчанию 12969). Перебирай остальные по убыванию числового N, выбери первый с подходящим файлом.\n','docs/S2.md':'# S2: Синтетическая спецификация платформ\nlinux и ubuntu → ubuntu; windows и win32 → win; macos и darwin → macos. x64, amd64, x86_64 → x64; arm64 и aarch64 → arm64. Сопоставление без учёта регистра, неизвестная платформа/архитектура → null. Имя файла: llama-bN-OS-BACKEND-ARCH.zip.\n','docs/S3.md':'# S3: Синтетическая политика ускорения\nmacos предпочитает metal, затем cpu. На остальных платформах при cuda=true и arch=x64 предпочитай cuda, затем cpu; иначе только cpu. Внутри релиза применяй этот порядок. Без подходящего файла переходи к предыдущему релизу; если не найдено ничего — null. Возвращай {build:N,asset:имя}; не меняй вход. Это контракт учебного проекта, не сведения о текущих релизах GitHub.\n'}
    files={**docs,'runtime/__init__.py':'','runtime/select.py':'def choose_release(data):\n    return None\n','test_public.py':public_tests('runtime.select','choose_release',examples[:3])}
    files['.agent/project.json']=project_policy(['runtime/select.py','test_public.py'],['report.md'])
    instruction='Изучи три документа docs/S1.md, S2.md, S3.md и существующий код runtime/select.py. Это синтетический контракт учебного проекта, не актуальные данные GitHub. Реализуй choose_release(data) строго по контракту. В report.md по-русски объясни выбранный алгоритм и платформенные правила со ссылками [S1], [S2], [S3], укажи минимальную сборку 12969 и явно назови контракт синтетическим. Добавь собственные регрессионные test_*.py, запусти только python3 -m unittest -v. Не меняй docs/, test_public.py и .agent/project.json. Создай README.md с фактически выполненными проверками. Объяви критерии через update_task, используй verify_task; заверши после проверки реализации, тестов и отчёта. Интернет не нужен.'
    return {'id':f'train-spec-project-{variant}','family':'spec-to-code','split':'train','kind':'project','module_path':'runtime/select.py','function_name':'choose_release','protected_files':list(docs),'report_terms':['[S1]','[S2]','[S3]','12969','синтетическ'],'files':files,'instruction':instruction,'public':examples[:3],'hidden':examples[3:]}

def direct_cases():
    return [
      {'id':'train-direct-math','family':'direct-arithmetic','instruction':'Сколько будет 17 × 23? Ответь только числом.','expected_answer':'391'},
      {'id':'train-direct-sort','family':'direct-formatting','instruction':'Отсортируй числа 9, -2, 4, 4 по возрастанию. Ответь только JSON-массивом.','answer_format':'json','expected_answer':[-2,4,4,9]},
      {'id':'train-direct-extract','family':'direct-extraction','instruction':'Из текста «Сборка: 13026; платформа: Linux» извлеки поля build (число), os (строка как в тексте). Ответь только JSON-объектом.','answer_format':'json','expected_answer':{'build':13026,'os':'Linux'}},
      {'id':'train-direct-constraints','family':'direct-constraints','instruction':'Есть варианты: A стоит 12 и занимает 8 ГБ; B стоит 9 и занимает 16 ГБ; C стоит 15 и занимает 4 ГБ. При лимите 8 ГБ выбери самый дешёвый подходящий вариант. Ответь только его буквой.','expected_answer':'A'},
    ]

def make_suite():
    from make_suite import make_case,make_evidence_case
    cases=[make_case(f,40,'train') for f in ['ledger','ranges','grouping','patches']]
    cases+=[make_evidence_case(40),data_project(0),spec_project(0)]
    cases.extend({**x,'split':'train','kind':'direct-answer','files':{}} for x in direct_cases())
    return {'version':1,'purpose':'Diverse local training collection; synthetic fixtures, not a held-out benchmark or live web research','cases':cases}

if __name__=='__main__':
    import argparse,pathlib,hashlib
    p=argparse.ArgumentParser();p.add_argument('--output',type=pathlib.Path,required=True);a=p.parse_args()
    if a.output.exists():raise ValueError('Fresh manifest required')
    text=json.dumps(make_suite(),ensure_ascii=False,indent=2)+'\n';a.output.parent.mkdir(parents=True,exist_ok=True);a.output.write_text(text);a.output.with_suffix('.sha256').write_text(hashlib.sha256(text.encode()).hexdigest()+'\n')
