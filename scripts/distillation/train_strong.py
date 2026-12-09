"""Local BF16 LoRA: audited layers/loss, equal-budget LR sweep, full epochs.
Selection uses validation only. Blind agent tasks are reserved for the coordinator.
"""
import argparse,hashlib,importlib.metadata as metadata,inspect,json,math,os,pathlib,subprocess,time
from training_plan import epoch_batches,learning_rate,target_count,input_budget,scale_lr_for_budget
from lora_recipe import configure_lora,assistant_loss
p=argparse.ArgumentParser()
for key in ['model','data','output']:p.add_argument('--'+key,type=pathlib.Path,required=True)
p.add_argument('--epochs',type=int,default=2);p.add_argument('--accumulation',type=int,default=4);p.add_argument('--rank',type=int,default=16);p.add_argument('--alpha',type=int,default=32)
p.add_argument('--lr',type=float,default=3e-5,help='Control LR included in the sweep; not an assumed optimum')
p.add_argument('--lr-grid',default='3e-5,1e-4,3e-4,1e-3');p.add_argument('--sweep-steps',type=int,default=12);p.add_argument('--seed',type=int,default=8122027)
p.add_argument('--fixed-lr',action='store_true',help='Train an explicit candidate; select checkpoints by external task evaluation, not NLL')
p.add_argument('--warmup-fraction',type=float,default=0.)
p.add_argument('--max-seconds',type=int,default=5400);p.add_argument('--checkpoint-every',type=int,default=10)
a=p.parse_args()
if a.output.exists():raise ValueError('Fresh output required')
if not 1<=a.epochs<=10 or not 1<=a.accumulation<=16 or a.rank not in [8,16,32] or a.alpha<=0 or a.sweep_steps<2:raise ValueError('Invalid training settings')
if not 0<=a.warmup_fraction<1:raise ValueError('Invalid warmup fraction')
rates=sorted(set([a.lr]+[float(x) for x in a.lr_grid.split(',')]))
if not all(math.isfinite(x) and 0<x<=.003 for x in rates):raise ValueError('Invalid LR grid')
rows={s:[json.loads(l) for l in (a.data/(s+'.jsonl')).read_text().splitlines()] for s in ['train','validation']}
if len(rows['train'])<40 or len({r['family'] for r in rows['train']})<3:raise ValueError('Need diverse verified data')
if {r['family'] for r in rows['train']} & {r['family'] for r in rows['validation']}:raise ValueError('Family leakage')
validation=rows['validation'];k=min(12,len(validation))
if k<2:raise ValueError('Need held-out validation')
validation=[validation[round(i*(len(validation)-1)/(k-1))] for i in range(k)]
plan=list(epoch_batches(rows['train'],a.epochs,a.accumulation,a.seed));short_plan=plan[:min(a.sweep_steps,len(plan))]
a.output.mkdir(parents=True)
import torch
from transformers import AutoConfig,AutoTokenizer,Qwen3_5ForCausalLM
from transformers.models.qwen3_5.modeling_qwen3_5 import torch_chunk_gated_delta_rule
fn=torch_chunk_gated_delta_rule;accelerated=False
for _ in range(10):
    try:implementation=inspect.getclosurevars(fn).nonlocals.get('implementation')
    except TypeError:implementation=None
    if implementation and implementation.__module__.startswith('fla.'):accelerated=True
    if not hasattr(fn,'__wrapped__'):break
    fn=fn.__wrapped__
if not accelerated:raise RuntimeError('FLA kernel not active; refusing silent slow fallback')
def gpu_info():
    text=subprocess.check_output(['nvidia-smi','--query-gpu=index,memory.free,temperature.gpu','--format=csv,noheader,nounits'],text=True)
    return [dict(zip(['index','free_mib','temperature'],map(int,line.split(',')))) for line in text.strip().splitlines() if int(line.split(',')[0]) in [0,1]]
def check_resources():
    info=gpu_info()
    if len(info)!=2 or any(x['free_mib']<1600 or x['temperature']>=82 for x in info):raise RuntimeError('Resource guard: preserve other jobs; do not retry failed hardware profiles')
    return info
info=gpu_info()
if len(info)!=2 or any(x['free_mib']<22000 or x['temperature']>=78 for x in info):raise RuntimeError('Wait for both GPUs; other jobs are never stopped')
torch.manual_seed(a.seed)
base,loading=Qwen3_5ForCausalLM.from_pretrained(a.model,config=AutoConfig.from_pretrained(a.model,local_files_only=True).text_config,dtype=torch.bfloat16,device_map='balanced',max_memory={0:'20GiB',1:'20GiB'},attn_implementation='sdpa',key_mapping={r'^model\.language_model\.':'model.'},local_files_only=True,output_loading_info=True)
if loading.get('missing_keys') or loading.get('mismatched_keys') or any(str(x) in ['cpu','disk'] for x in base.hf_device_map.values()):raise RuntimeError('Incomplete weights or offload')
base.config.use_cache=False
model,audit=configure_lora(base,rank=a.rank,alpha=a.alpha,dropout=0.)
(a.output/'layer-audit.json').write_text(json.dumps(audit,indent=2)+'\n')
model.gradient_checkpointing_enable(gradient_checkpointing_kwargs={'use_reentrant':False});model.enable_input_require_grads()
input_device=model.get_input_embeddings().weight.device
parameters=[param for param in model.parameters() if param.requires_grad]
initial={name:param.detach().cpu().clone() for name,param in model.named_parameters() if param.requires_grad}

def reset():
    model.zero_grad(set_to_none=True)
    with torch.no_grad():
        for name,param in model.named_parameters():
            if param.requires_grad:param.copy_(initial[name].to(param.device))
    torch.manual_seed(a.seed)

def loss_for(row):
    return assistant_loss(model,torch.tensor([row['input_ids']],device=input_device),torch.tensor(row['labels'],device=input_device))

@torch.no_grad()
def evaluate():
    model.eval();numerator=0.;denominator=0
    for row in validation:
        count=target_count(row);numerator+=float(loss_for(row))*count;denominator+=count
    model.train();return numerator/denominator

def optimizer():
    # Explicit reference-compatible settings, not torch.optim defaults.
    return torch.optim.AdamW(parameters,lr=a.lr,betas=(.9,.95),eps=1e-12,weight_decay=0.)

def update(opt,batch,rate):
    check_resources()
    for group in opt.param_groups:group['lr']=rate
    opt.zero_grad(set_to_none=True);total_tokens=sum(target_count(row) for row in batch);weighted_loss=0.
    for row in batch:
        check_resources();count=target_count(row);loss=loss_for(row)
        if not torch.isfinite(loss):raise FloatingPointError('Nonfinite loss')
        (loss*(count/total_tokens)).backward();weighted_loss+=float(loss.detach())*count/total_tokens
    # Measure finite gradients; clipping is off to match the reference recipe.
    norm=torch.nn.utils.clip_grad_norm_(parameters,float('inf'))
    if not torch.isfinite(norm):raise FloatingPointError('Nonfinite gradient')
    opt.step()
    return weighted_loss,float(norm),total_tokens

def save(name):
    # lm_head LoRA A/B are included automatically. Its frozen 2 GB base matrix
    # need not be duplicated in every checkpoint; the pinned base provides it.
    target=a.output/name;model.save_pretrained(target,safe_serialization=True,save_embedding_layers=False);return str(target)

receipt={'status':'running','seed':a.seed,'rank':a.rank,'alpha':a.alpha,'dropout':0.,'optimizer':{'name':'AdamW','betas':[.9,.95],'eps':1e-12,'weight_decay':0.,'grad_clip':0.},'schedule':'linear_to_zero','epochs_planned':a.epochs,'optimizer_steps_planned':len(plan),'microsteps_planned':len(rows['train'])*a.epochs,'input_tokens_planned':input_budget(plan),'train_examples':len(rows['train']),'train_episodes':len({r['episode_id'] for r in rows['train']}),'train_families':sorted({r['family'] for r in rows['train']}),'validation_families':sorted({r['family'] for r in validation}),'versions':{n:metadata.version(n) for n in ['torch','transformers','peft','fla-core']},'data_sha256':{s:hashlib.sha256((a.data/(s+'.jsonl')).read_bytes()).hexdigest() for s in rows},'started_at':time.time(),'optimizer_steps':0,'microsteps':0,'supervised_tokens_seen':0,'kernel':'fla','seen_episodes':[],'lr_sweep':[],'references':['https://thinkingmachines.ai/blog/lora/','https://tinker-docs.thinkingmachines.ai/tinker/learning-rate-guidance/','https://tinker-docs.thinkingmachines.ai/tinker/optimizers/']}
def publish():
    (a.output/'receipt.json').write_text(json.dumps(receipt,indent=2)+'\n')
seen=set();timer=time.monotonic()
receipt['warmup_fraction']=a.warmup_fraction
receipt['rate_selection']='explicit_candidate_requires_task_evaluation' if a.fixed_lr else 'legacy_validation_nll_sweep'
receipt['checkpoint_contents']='LoRA tensors only; frozen base comes from pinned checkpoint'
try:
    receipt['validation_token_nll_before']=evaluate();publish();print(json.dumps({'baseline':receipt['validation_token_nll_before'],'phase':'lr_sweep'}),flush=True)
    # Identical initial adapter, examples, tokens, schedule, optimizer and seed.
    for rate in ([] if a.fixed_lr else rates):
        reset();opt=optimizer();trial={'lr':rate,'optimizer_steps':0,'input_tokens':input_budget(short_plan),'supervised_tokens':0}
        try:
            for i,(_,batch) in enumerate(short_plan):
                loss,norm,tokens=update(opt,batch,learning_rate(i,len(short_plan),rate));trial['optimizer_steps']=i+1;trial['supervised_tokens']+=tokens
                print(json.dumps({'phase':'sweep','lr':rate,'step':i+1,'loss':loss,'grad_norm':norm,'elapsed_seconds':time.monotonic()-timer}),flush=True)
            trial['validation_token_nll']=evaluate();trial['status']='complete'
        except FloatingPointError as error:trial['status']='numerically_diverged';trial['error']=str(error)
        receipt['lr_sweep'].append(trial);publish();print(json.dumps({'phase':'sweep_result',**trial}),flush=True)
        del opt
    if a.fixed_lr:
        full_rate=a.lr;receipt['selected_full_lr']=full_rate
    else:
        eligible=[t for t in receipt['lr_sweep'] if t['status']=='complete' and math.isfinite(t['validation_token_nll'])]
        if not eligible:raise RuntimeError('No numerically stable LR candidate')
        selected=min(eligible,key=lambda x:x['validation_token_nll']);full_rate=scale_lr_for_budget(selected['lr'],input_budget(short_plan),input_budget(plan))
        receipt['selected_short_lr']=selected['lr'];receipt['selected_full_lr']=full_rate;receipt['budget_scale']='(full_input_tokens/sweep_input_tokens)^(-1/4)';receipt['best_at_grid_boundary']=selected['lr'] in [min(rates),max(rates)]
    # Selection is only a local candidate comparison, not proof of optimality.
    reset();opt=optimizer();train_start=time.monotonic();publish()
    for index,(epoch,batch) in enumerate(plan):
        if time.monotonic()-train_start>a.max_seconds:receipt['status']='budget_partial';break
        rate=learning_rate(index,len(plan),full_rate,warmup_fraction=a.warmup_fraction)
        loss,norm,tokens=update(opt,batch,rate)
        receipt['optimizer_steps']=index+1;receipt['microsteps']+=len(batch);receipt['supervised_tokens_seen']+=tokens;seen.update(r['episode_id'] for r in batch);receipt['seen_episodes']=sorted(seen)
        metrics={'phase':'full','step':index+1,'epoch':epoch+1,'microsteps':receipt['microsteps'],'target_tokens':receipt['supervised_tokens_seen'],'loss':loss,'lr':rate,'grad_norm':norm,'elapsed_seconds':time.monotonic()-train_start,'gpu':gpu_info()}
        with (a.output/'steps.jsonl').open('a') as f:f.write(json.dumps(metrics)+'\n')
        print(json.dumps(metrics),flush=True)
        if (index+1)%a.checkpoint_every==0:receipt['last_checkpoint']=save('checkpoints/step-'+str(index+1))
        if index+1==len(plan) or plan[index+1][0]!=epoch:receipt.setdefault('validation_by_epoch',[]).append({'epoch':epoch+1,'token_nll':evaluate()})
        publish()
    else:receipt['status']='trained_pending_agent_evaluation'
    receipt['validation_token_nll_after']=evaluate();receipt['adapter']=save('adapter');AutoTokenizer.from_pretrained(a.model,local_files_only=True).save_pretrained(a.output/'adapter')
except Exception as error:receipt['status']='failed';receipt['error']=str(error);raise
finally:receipt['ended_at']=time.time();receipt['peak_allocated_gib']=[torch.cuda.max_memory_allocated(i)/2**30 for i in range(2)];publish()
