"""Pure training controls, tested independently of CUDA."""
import math,random

def epoch_batches(rows,epochs,accumulation,seed):
    if not rows or epochs<1 or accumulation<1:raise ValueError('Nonempty data, positive epochs and accumulation required')
    rng=random.Random(seed)
    for epoch in range(epochs):
        indices=list(range(len(rows)));rng.shuffle(indices)
        for start in range(0,len(indices),accumulation):yield epoch,[rows[i] for i in indices[start:start+accumulation]]

def learning_rate(step,total,peak,warmup_fraction=0.,schedule='linear'):
    if total<1 or step<0 or peak<=0:raise ValueError('Invalid schedule')
    warmup=math.ceil(total*warmup_fraction)
    if step<warmup:return peak*(step+1)/warmup
    progress=min(1.,(step-warmup)/max(1,total-warmup-1))
    if schedule=='linear':return peak*max(0.,(total-step)/max(1,total-warmup))
    if schedule=='cosine':return peak*(.1+.9*.5*(1+math.cos(math.pi*progress)))
    if schedule=='constant':return peak
    raise ValueError('Unknown schedule')

def target_count(row):return sum(x!=-100 for x in row['labels'][1:])

def input_budget(plan):return sum(len(row['input_ids']) for _,batch in plan for row in batch)

def scale_lr_for_budget(lr,reference_tokens,target_tokens):
    if min(lr,reference_tokens,target_tokens)<=0:raise ValueError('Positive LR and token budgets required')
    return lr*(target_tokens/reference_tokens)**(-.25)
