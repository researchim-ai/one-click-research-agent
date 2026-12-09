"""Reload the saved adapter through PEFT and compare exact validation prefixes.
No training or model replacement; waits/fails if other GPU work is present.
"""
import argparse,json,pathlib,subprocess,time
p=argparse.ArgumentParser();p.add_argument('--root',type=pathlib.Path,required=True);a=p.parse_args()
root=a.root.resolve();base_dir=root.parent/'base-model';out=root/'peft-inference-probe';out.mkdir(exist_ok=False)
def guard(minimum):
    raw=subprocess.check_output(['nvidia-smi','--query-gpu=index,memory.free,temperature.gpu','--format=csv,noheader,nounits'],text=True)
    rows=[list(map(int,l.split(','))) for l in raw.strip().splitlines() if int(l.split(',')[0]) in [0,1]]
    if len(rows)!=2 or any(free<minimum or temp>=82 for _,free,temp in rows):raise RuntimeError('GPU resources unavailable; other processes were not stopped')
guard(22000)
import torch
from transformers import AutoConfig,AutoTokenizer,Qwen3_5ForCausalLM
from peft import PeftModel
torch.set_grad_enabled(False)
base,info=Qwen3_5ForCausalLM.from_pretrained(base_dir,config=AutoConfig.from_pretrained(base_dir,local_files_only=True).text_config,dtype=torch.bfloat16,device_map='balanced',max_memory={0:'20GiB',1:'20GiB'},attn_implementation='sdpa',key_mapping={r'^model\.language_model\.':'model.'},local_files_only=True,output_loading_info=True)
assert not info.get('missing_keys') and not info.get('mismatched_keys')
model=PeftModel.from_pretrained(base,str(root/'training/adapter'),is_trainable=False).eval()
tokenizer=AutoTokenizer.from_pretrained(base_dir,local_files_only=True)
device=model.get_input_embeddings().weight.device
rows=[json.loads(l) for l in (root/'tokenized/validation.jsonl').read_text().splitlines()]
results=[]
def check_row(i):
    guard(1600);row=rows[i];positions=[j for j,t in enumerate(row['labels']) if t!=-100 and j>0]
    ids=torch.tensor([row['input_ids']],device=device)
    # One full teacher-forced context forward, then project only target positions.
    module=model.get_base_model();hidden=module.model(input_ids=ids,use_cache=False).last_hidden_state[0]
    head=module.lm_head;weight=head.get_base_layer().weight if hasattr(head,'get_base_layer') else head.weight
    selected=hidden[torch.tensor([j-1 for j in positions],device=hidden.device)].to(weight.device)
    logits=head(selected).float();targets=torch.tensor([row['labels'][j] for j in positions],device=logits.device)
    nll=float(torch.nn.functional.cross_entropy(logits,targets));probs=logits[0].log_softmax(-1)
    values,indices=probs.topk(20)
    return {'row':i,'nll':nll,'target_tokens':len(positions),'first_target_position':positions[0],'top20':[{'id':int(idx),'logprob':float(v),'text':tokenizer.decode([int(idx)])} for idx,v in zip(indices,values)]}
for i in [0,len(rows)//2,len(rows)-1]:
    with model.disable_adapter():result=check_row(i);result['mode']='off';results.append(result)
    result=check_row(i);result['mode']='on';results.append(result)
    (out/'results.json').write_text(json.dumps({'base':'pinned original BF16','adapter_loader':'PeftModel.from_pretrained','results':results},ensure_ascii=False,indent=2)+'\n')
    print(json.dumps(results[-2:],ensure_ascii=False),flush=True)
