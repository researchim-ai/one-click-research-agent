"""Local BF16 LoRA pilot, frozen base, assistant-only supervised loss.
Uses two otherwise free NVIDIA GPUs and never stops another process.
A lower validation NLL alone is NOT an end-to-end agent quality result.
"""
import argparse, json, pathlib, random, time, subprocess, os, hashlib
p=argparse.ArgumentParser();p.add_argument('--model',required=True);p.add_argument('--data',required=True,type=pathlib.Path);p.add_argument('--output',required=True,type=pathlib.Path);p.add_argument('--steps',type=int,default=24);p.add_argument('--lr',type=float,default=5e-5);p.add_argument('--seed',type=int,default=8122026);p.add_argument('--max-seconds',type=int,default=600);p.add_argument('--eval-examples',type=int,default=8);a=p.parse_args()
if not 1<=a.steps<=100000 or not 1<=a.max_seconds<=86400 or not 2<=a.eval_examples<=128 or not 0<a.lr<=0.01:raise ValueError('Invalid training budget, evaluation count or learning rate')
stats=json.loads((a.data/'preparation.json').read_text())
if stats['train']['examples']<8 or any(stats['train']['tool_targets'].get(name,0)<1 for name in ['update_task','verify_task']):raise RuntimeError('No sufficient complete planning/verification examples; expand the preparation context before training')
if a.output.exists():raise ValueError('Use a new output directory; do not overwrite adapters')
a.output.mkdir(parents=True)
import torch
from transformers import AutoConfig, AutoTokenizer, Qwen3_5ForCausalLM
from peft import LoraConfig, get_peft_model
random.seed(a.seed);torch.manual_seed(a.seed)
if not torch.cuda.is_available() or torch.cuda.device_count()!=2:raise RuntimeError('Expose exactly two GPUs via CUDA_VISIBLE_DEVICES')
def gpu_info():
    raw=subprocess.check_output(['nvidia-smi','--query-gpu=index,memory.free,temperature.gpu','--format=csv,noheader,nounits'],text=True)
    wanted=[int(x) for x in os.environ.get('CUDA_VISIBLE_DEVICES','0,1').split(',')]
    return [dict(zip(['index','free_mib','temperature'],map(int,line.split(',')))) for line in raw.strip().splitlines() if int(line.split(',')[0]) in wanted]
info=gpu_info()
if len(info)!=2 or any(g['free_mib']<22000 or g['temperature']>=78 for g in info):raise RuntimeError('Wait until BOTH GPUs are free and cool; other training is not preempted')
config=AutoConfig.from_pretrained(a.model,local_files_only=True).text_config
# Official multimodal checkpoint -> its exact text submodel; no quantized base.
model,loading=Qwen3_5ForCausalLM.from_pretrained(a.model,config=config,dtype=torch.bfloat16,device_map='balanced',max_memory={0:'20GiB',1:'20GiB'},attn_implementation='sdpa',local_files_only=True,key_mapping={r'^model\.language_model\.':'model.'},output_loading_info=True)
if loading.get('missing_keys') or loading.get('mismatched_keys'):raise RuntimeError('Incomplete base weights: '+str(loading)[:2000])
if any(str(device) in ['cpu','disk'] for device in model.hf_device_map.values()):raise RuntimeError('CPU/disk offload is excluded from this training pilot')
model.config.use_cache=False
model=get_peft_model(model,LoraConfig(r=8,lora_alpha=16,lora_dropout=0.05,target_modules='all-linear',bias='none',task_type='CAUSAL_LM'))
model.gradient_checkpointing_enable(gradient_checkpointing_kwargs={'use_reentrant':False});model.enable_input_require_grads()
train=[json.loads(line) for line in (a.data/'train.jsonl').read_text().splitlines()]
validation=[json.loads(line) for line in (a.data/'validation.jsonl').read_text().splitlines()]
if not train or not validation:raise RuntimeError('Need train and held-out examples')
random.shuffle(train)
if len(validation)>a.eval_examples:
    validation=[validation[round(i*(len(validation)-1)/(a.eval_examples-1))] for i in range(a.eval_examples)]
optimizer=torch.optim.AdamW([p for p in model.parameters() if p.requires_grad],lr=a.lr)
input_device=model.get_input_embeddings().weight.device

def loss_for(row):
    ids=torch.tensor([row['input_ids']],device=input_device)
    labels=torch.tensor(row['labels'],device=input_device)
    target_positions=torch.where(labels[1:]!=-100)[0] # logit t predicts token t+1
    if not len(target_positions):raise RuntimeError('Empty assistant loss mask')
    # Keep the vocabulary projection off the long prompt. Explicitly move
    # indices to the actual hidden-state device in this two-GPU model split.
    base_model=model.get_base_model()
    hidden=base_model.model(input_ids=ids,use_cache=False).last_hidden_state[0]
    selected=hidden.index_select(0,target_positions.to(hidden.device))
    logits=base_model.lm_head(selected)
    targets=labels[target_positions+1].to(logits.device)
    return torch.nn.functional.cross_entropy(logits.float(),targets)

@torch.no_grad()
def evaluate():
    model.eval();values=[float(loss_for(row)) for row in validation];model.train();return sum(values)/len(values)

receipt={'seed':a.seed,'steps':a.steps,'base':str(pathlib.Path(a.model).resolve()),'dtype':'bfloat16','rank':8,'lr':a.lr,'device_map':{k:str(v) for k,v in model.hf_device_map.items()},'train_examples':len(train),'validation_examples':len(validation),'validation_episodes':sorted({r['episode_id'] for r in validation}),'scope':'Supervised local smoke pilot; NLL change is not proof of agent task generalization.','started_at':time.time(),'data_sha256':{split:hashlib.sha256((a.data/(split+'.jsonl')).read_bytes()).hexdigest() for split in ['train','validation']}}
try:
    receipt['validation_nll_before']=evaluate();print(json.dumps({'validation_nll_before':receipt['validation_nll_before']}),flush=True)
    train_started=time.monotonic();receipt['actual_steps']=0
    for step in range(a.steps):
        if step and time.monotonic()-train_started>=a.max_seconds:
            receipt['time_budget_reached']=True;break
        info=gpu_info()
        if any(g['free_mib']<1400 or g['temperature']>=82 for g in info):raise RuntimeError('Resource guard: pausing pilot, preserving other processes')
        optimizer.zero_grad(set_to_none=True);loss=loss_for(train[step%len(train)])
        if not torch.isfinite(loss):raise RuntimeError('Non-finite training loss')
        loss.backward();norm=torch.nn.utils.clip_grad_norm_([p for p in model.parameters() if p.requires_grad],1.0)
        if not torch.isfinite(norm) or float(norm)==0:raise RuntimeError('No finite nonzero adapter gradients')
        optimizer.step()
        receipt['actual_steps']=step+1
        metrics={'step':step+1,'loss':float(loss.detach()),'gpu':gpu_info()};print(json.dumps(metrics),flush=True)
        with (a.output/'steps.jsonl').open('a') as f:f.write(json.dumps(metrics)+'\n')
    receipt['validation_nll_after']=evaluate();model.save_pretrained(a.output/'adapter',safe_serialization=True);AutoTokenizer.from_pretrained(a.model,local_files_only=True).save_pretrained(a.output/'adapter');receipt['status']='trained_pending_agent_evaluation'
except Exception as error:
    receipt['status']='failed';receipt['error']=str(error);raise
finally:
    receipt['ended_at']=time.time();receipt['peak_allocated_gib']=[torch.cuda.max_memory_allocated(i)/2**30 for i in range(2)];(a.output/'receipt.json').write_text(json.dumps(receipt,indent=2)+'\n')
