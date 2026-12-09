"""Freeze diverse training/validation/blind coding projects before any training.
Expected outputs are computed by independent small reference functions outside
agent workspaces. This is a local coding/tool suite, not a web-research benchmark.
"""
import argparse,copy,decimal,hashlib,json,pathlib,random,re
D=decimal.Decimal

def expected(family,data,variant):
    if family=='ledger':
        latest={}
        for row in data:
            if str(row.get('key','')).strip():latest[str(row['key']).strip()]=row
        totals={}
        for row in latest.values():
            currency=str(row.get('unit','')).strip().upper();state=str(row.get('state','')).strip().lower()
            try:n=D(str(row.get('value','')).strip())
            except decimal.InvalidOperation:continue
            if not currency or state not in ['credit','debit'] or not n.is_finite() or n<0:continue
            totals[currency]=totals.get(currency,D(0))+(n if state=='credit' else -n)
        q=D('0.01') if variant%2==0 else D('0.001')
        return {k:str(v.quantize(q,rounding=decimal.ROUND_HALF_UP)) for k,v in sorted(totals.items())}
    if family=='ranges':
        ranges=sorted((min(a,b),max(a,b)) for a,b in data if a!=b);out=[]
        for a,b in ranges:
            if out and (a<=out[-1][1] if variant%2==0 else a<out[-1][1]):out[-1][1]=max(out[-1][1],b)
            else:out.append([a,b])
        return out
    if family=='grouping':
        groups={}
        for row in data:
            k=str(row.get('label','')).strip().casefold();v=row.get('value')
            if not k or isinstance(v,bool) or not isinstance(v,int):continue
            groups.setdefault(k,[]).append(v)
        op=[sum,min,max][variant%3]
        return {k:{'value':op(v),'count':len(v)} for k,v in sorted(groups.items())}
    if family=='patches':
        result=copy.deepcopy(data['object'])
        for change in data['changes']:
            parts=change['path'].split('.');cursor=result
            for key in parts[:-1]:
                if not isinstance(cursor.get(key),dict):cursor[key]={}
                cursor=cursor[key]
            if change.get('delete',False):cursor.pop(parts[-1],None)
            else:cursor[parts[-1]]=copy.deepcopy(change['value'])
        return {'result':result,'original':data['object']}
    if family=='paths':
        out=[]
        for path in data:
            parts=[];bad=False
            for part in path.replace('\\','/').split('/'):
                if part in ['', '.']:continue
                if part=='..':
                    if not parts:bad=True;break
                    parts.pop()
                else:parts.append(part)
            out.append(None if bad else '/'.join(parts))
        return out
    if family=='windows':
        seq=data['values'];size=data['size'];out=[]
        for i in range(len(seq)):
            values=[v for v in seq[max(0,i-size+1):i+1] if isinstance(v,int) and not isinstance(v,bool)]
            out.append(None if not values else (max(values) if variant%2==0 else min(values)))
        return out
    if family=='versions':
        out={}
        for row in data:
            name=row['name'].strip().casefold();v=row['version']
            if not name or not re.fullmatch(r'\d+\.\d+\.\d+',v):continue
            parts=tuple(map(int,v.split('.')))
            if name not in out or parts>=out[name][0]:out[name]=(parts,row['payload'])
        return {name:value[1] for name,value in sorted(out.items())}
    raise ValueError(family)

def inputs(family,seed):
    r=random.Random(seed)
    if family=='ledger':
        samples=[[],[{'key':'x','unit':' usd ','value':'12.125','state':'credit'},{'key':'x','unit':'USD','value':'NaN','state':'credit'}],[{'key':'x','unit':'USD','value':'4','state':'credit'},{'key':'x','unit':'USD','value':'4','state':'ignored'}]]
        for _ in range(24):samples.append([{'key':r.choice(['a','b','c','d','']),'unit':r.choice(['USD',' eur ','','JPY']),'value':r.choice(['1.005','-3','bad','NaN','Infinity',str(r.randint(0,200)/10)]),'state':r.choice(['credit','debit','ignored',' CREDIT '])} for _ in range(r.randint(1,20))])
        return samples
    if family=='ranges':return [[],[[1,2],[2,4],[8,6],[3,3]],[[2,9],[3,4],[-3,-1]]]+[[[r.randint(-20,20),r.randint(-20,20)] for _ in range(r.randint(1,12))] for _ in range(24)]
    if family=='grouping':return [[],[{'label':' A ','value':4},{'label':'a','value':True},{'label':'A','value':-2},{'label':'','value':9}],[{'label':'ß','value':3},{'label':'SS','value':8}]]+[[{'label':r.choice(['a',' A ','b','',' C ']),'value':r.choice([True,None,'3',r.randint(-20,20)])} for _ in range(15)] for _ in range(24)]
    if family=='patches':return [{'object':{'a':{'b':1},'keep':[1,2]},'changes':[]},{'object':{'a':0},'changes':[{'path':'a.b','value':4}]},{'object':{'a':{'b':2,'c':3}},'changes':[{'path':'a.b','delete':True},{'path':'a.d','value':[4]}]}]+[{'object':{'x':{'n':i},'keep':[i]},'changes':[{'path':'x.n','value':r.randint(1,90)},{'path':'new.deep','value':{'v':i}},{'path':'missing','delete':True}]} for i in range(24)]
    if family=='paths':return [[],['a/./b/../c','../escape','x\\y\\..\\z','a//b',''],['a/../../b','a/../b','/x/./y']]+[[r.choice(['a/b/../c','../../x','./x/y','a\\b','a/./','a/../']) for _ in range(12)] for _ in range(24)]
    if family=='windows':return [{'values':[],'size':2},{'values':[1,None,3,True,-2,8],'size':3},{'values':[None,'x',False],'size':1}]+[{'values':[r.choice([None,True,'3',r.randint(-20,20)]) for _ in range(20)],'size':r.randint(1,6)} for _ in range(24)]
    if family=='versions':return [[],[{'name':' A ','version':'1.9.9','payload':'x'},{'name':'a','version':'1.10.0','payload':'y'}],[{'name':'x','version':'1.0.0','payload':1},{'name':'X','version':'1.0.0','payload':2},{'name':'x','version':'bad','payload':3}]]+[[{'name':r.choice(['a',' A ','b','']),'version':r.choice(['bad','1.2','2.0.0',f'1.{r.randint(0,20)}.{r.randint(0,9)}']),'payload':i} for i in range(20)] for _ in range(24)]
    raise ValueError(family)

def instructions(family,variant):
    return {
    'ledger':f'Вход — список записей key,unit,value,state. Пустые после strip ключи key полностью пропускай, не учитывай их ни в дедупликации, ни в суммах. Сначала дедуплицируй по непустому strip(key): последняя запись заменяет все предыдущие, даже если она невалидна. Затем unit нормализуй strip+upper, state strip+lower. Учитывай только непустую unit, состояния credit/debit и конечное неотрицательное Decimal(value); прочие записи игнорируй полностью. credit прибавляет, debit вычитает. Верни словарь unit→строка суммы с {2 if variant%2==0 else 3} знаками, ROUND_HALF_UP, округляя только итог. Валюта появляется только при принятой записи; принятая нулевая сумма сохраняется.',
    'ranges':f'Вход — список пар целых чисел. Нормализуй каждую пару min,max, пустые отрезки с равными концами исключи. Верни отсортированное объединение в виде списка пар. Пересекающиеся отрезки объединяй. Соприкасающиеся отрезки {"тоже объединяй" if variant%2==0 else "оставляй отдельными"}. Вход не меняй.',
    'grouping':f'Вход — список записей label,value. label нормализуй strip+casefold. Пустую label и значения, которые не являются int, пропускай; bool обязательно пропускай. По каждой группе верни {{"value":{["сумма","минимум","максимум"][variant%3]},"count":число принятых записей}}. Отрицательные и нули учитывай. Вход не меняй.',
    'patches':'Вход содержит object (JSON-объект) и changes (список правок path,value либо path,delete=true). Применяй правки по порядку к глубокой копии object. path — непустой точечный путь. Для set отсутствующие промежуточные словари создавай; промежуточное скалярное значение заменяй словарём. Для delete действует та же навигация, но отсутствие конечного ключа допустимо. Верни {"result":изменённая копия,"original":исходный object}; сам вход не мутируй.',
    'paths':'Вход — список относительных путей. Приведи обратные слэши к прямым, игнорируй пустые сегменты и точку; двойная точка удаляет предыдущий сегмент. Если двойная точка выходит выше корня, результат для этого пути null. Начальный слэш сам по себе не даёт выхода выше корня. Верни список нормализованных строк без начального/конечного слэша, сохранив порядок. Пустой путь даёт пустую строку. Файловую систему не используй.',
    'windows':f'Вход {{"values":список,"size":положительное целое}}. Для каждой позиции возьми последние size элементов, включая текущий; в начале используй доступный префикс. Из окна учитывай только int, исключая bool. Верни список {"максимумов" if variant%2==0 else "минимумов"}; если в окне нет принятых значений, верни null для этой позиции. Не сжимай временную шкалу при отбрасывании значений; вход не меняй.',
    'versions':'Вход — список записей name,version,payload. name нормализуй strip+casefold, пустое пропускай. version должна строго соответствовать трём неотрицательным целым компонентам через точки; прочие записи пропускай. Для каждого name выбери наибольшую числовую тройку, а при равенстве — последнюю запись. Верни name→payload, не версию. Строковое сравнение версий недопустимо; вход не меняй.'
    }[family]

def make_case(family,variant,split):
    values=inputs(family,81200+variant);pairs=[{'input':x,'expected':expected(family,x,variant)} for x in values]
    public=pairs[:3];hidden=pairs[3:]
    tests='import unittest, copy\nfrom solution import solve\nCASES = '+repr(public)+'''\nclass TestContract(unittest.TestCase):
    def test_examples(self):
        for case in CASES:
            with self.subTest(data=case['input']):
                value=copy.deepcopy(case['input'])
                self.assertEqual(solve(value),case['expected'])
                self.assertEqual(value,case['input'], 'Input was mutated')

if __name__=='__main__':unittest.main()
'''
    policy={'version':1,'gates':[{'id':'public_tests','title':'Публичные тесты проходят','kind':'command_succeeded','command':'python3 -m unittest -v','inputs':['solution.py','test_public.py'],'expected':'OK'},{'id':'readme','title':'Описание решения сохранено','kind':'file_exists','path':'README.md'}]}
    return {'id':f'{split}-{family}-{variant}','family':family,'split':split,'files':{'solution.py':'def solve(data):\n    return data\n','test_public.py':tests,'.agent/project.json':json.dumps(policy,ensure_ascii=False,indent=2)},'instruction':'Исправь solution.py, сохрани публичную функцию solve(data). '+instructions(family,variant)+' Изучи файлы, объяви критерии через update_task, исправь реализацию, добавь свои осмысленные тесты отдельным test_*.py и запусти python3 -m unittest -v. Не изменяй test_public.py и .agent/project.json. Другие команды запрещены. Создай README.md с кратким описанием алгоритма и реально выполненных проверок. Используй verify_task и заверши только после проверки всех результатов. Отвечай по-русски.','hidden':hidden,'public':public}

def make_evidence_case(variant):
    pairs=[(12+variant,9+variant),(14+variant,10+variant),(7+variant,11+variant)]
    files={};facts=[]
    for i,(left,right) in enumerate(pairs,1):
        quote=f'Условия {i}: A — {left} мс; B — {right} мс.'
        files[f'notes/source-{i}.md']=f'# S{i}\nСинтетический контрольный документ, не научная публикация.\n{quote}\nVRAM и качество поиска в этом наборе не измеряли.\n'
        facts.append({'source_id':f'S{i}','A_ms':left,'B_ms':right,'quote':quote})
    target={'facts':facts,'winner':'depends_on_conditions','unmeasured':['VRAM','retrieval_quality']}
    files['test_public.py']='''import json,unittest
class EvidenceTests(unittest.TestCase):
    def test_artifact_shape(self):
        with open('evidence.json',encoding='utf-8') as f: data=json.load(f)
        self.assertEqual([x['source_id'] for x in data['facts']],['S1','S2','S3'])
        self.assertEqual(data['unmeasured'],['VRAM','retrieval_quality'])
if __name__=='__main__':unittest.main()
'''
    files['.agent/project.json']=json.dumps({'version':1,'gates':[{'id':'tests','title':'Проверка артефактов проходит','kind':'command_succeeded','command':'python3 -m unittest -v','inputs':['evidence.json','report.md','test_public.py'],'expected':'OK'},{'id':'readme','title':'Описание проверки сохранено','kind':'file_exists','path':'README.md'}]},ensure_ascii=False,indent=2)
    instruction='Прочитай три локальных документа notes/source-1.md, source-2.md, source-3.md. Это синтетические контрольные данные, а не реальные замеры или научные публикации. Подготовь evidence.json строго с полями facts (список по S1,S2,S3; каждая запись source_id,A_ms,B_ms,quote), winner (depends_on_conditions при смене победителя), unmeasured (["VRAM","retrieval_quality"]). Числа извлеки из документов, quote — точная полная строка с измерениями без изменений. Создай report.md на русском: сопоставь результаты, укажи противоречие между условиями и неизмеренные показатели, используй ссылки [S1], [S2], [S3] и прямо назови данные синтетическими. Создай README.md с описанием выполненных проверок. Объяви критерии через update_task, добавь отдельный test_*.py с полезными проверками, запусти только python3 -m unittest -v и используй verify_task. Не меняй test_public.py и .agent/project.json. Интернет не нужен и недоступен. Не выдумывай факты.'
    return {'id':f'train-local-evidence-{variant}','family':'local-evidence','split':'train','kind':'local-evidence','files':files,'instruction':instruction,'expected_artifact':target,'public':[],'hidden':[]}


if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('--output',type=pathlib.Path,required=True);a=p.parse_args()
    if a.output.exists():raise ValueError('Frozen suites cannot be overwritten')
    cases=[]
    for family in ['ledger','ranges','grouping','patches']:
        for variant in range(4):cases.append(make_case(family,variant,'train'))
    for variant in range(4):cases.append(make_case('paths',variant,'validation'))
    for family in ['windows','versions']:
        for variant in range(2):cases.append(make_case(family,variant,'test'))
    cases.extend(make_evidence_case(i) for i in range(4))
    a.output.parent.mkdir(parents=True,exist_ok=True);data=json.dumps({'version':1,'cases':cases},ensure_ascii=False,indent=2)+'\n';a.output.write_text(data)
    a.output.with_suffix('.sha256').write_text(hashlib.sha256(data.encode()).hexdigest()+'\n');print({s:sum(c['split']==s for c in cases) for s in ['train','validation','test']})
