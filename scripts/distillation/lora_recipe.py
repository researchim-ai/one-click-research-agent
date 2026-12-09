"""Explicit vanilla-LoRA configuration and the exact masked causal objective.
Uses fixed alpha across ranks; includes MLP, attention and the unembedding head.
"""
def configure_lora(base,rank=16,alpha=32,dropout=0.):
    import torch
    from peft import LoraConfig,get_peft_model
    targets=[name for name,module in base.named_modules() if isinstance(module,torch.nn.Linear)]
    if 'lm_head' not in targets:raise ValueError('Expected explicit unembedding target')
    model=get_peft_model(base,LoraConfig(r=rank,lora_alpha=alpha,lora_dropout=dropout,target_modules=targets,bias='none',task_type='CAUSAL_LM',use_rslora=False,init_lora_weights=True))
    wrapped=model.get_base_model()
    missing=[name for name in targets if not hasattr(wrapped.get_submodule(name),'lora_A')]
    if missing:raise ValueError('Unadapted linear layers: '+str(missing))
    unexpected=[name for name,param in model.named_parameters() if param.requires_grad and '.lora_' not in name]
    if unexpected:raise ValueError('Unexpected trainable base parameters: '+str(unexpected))
    audit={'rank':rank,'alpha':alpha,'scaling':alpha/rank,'dropout':dropout,'linear_modules':len(targets),'trainable_parameters':sum(x.numel() for x in model.parameters() if x.requires_grad),'mlp_modules':sum('.mlp.' in name for name in targets),'attention_modules':sum('.self_attn.' in name or '.linear_attn.' in name for name in targets),'unembedding_modules':sum(name=='lm_head' for name in targets),'targets':targets}
    return model,audit

def assistant_loss(model,ids,labels):
    import torch
    if ids.ndim!=2 or ids.shape[0]!=1 or labels.ndim!=1:raise ValueError('One unpadded example expected')
    positions=torch.where(labels[1:]!=-100)[0]
    if not len(positions):raise ValueError('No supervised next-token targets')
    base=model.get_base_model();hidden=base.model(input_ids=ids,use_cache=False).last_hidden_state[0]
    selected=hidden.index_select(0,positions.to(hidden.device))
    head=base.lm_head
    projection=head.get_base_layer() if hasattr(head,'get_base_layer') else head
    logits=head(selected.to(projection.weight.device))
    return torch.nn.functional.cross_entropy(logits.float(),labels[positions+1].to(logits.device))
