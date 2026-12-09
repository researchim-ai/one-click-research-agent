"""Independent numerical check of every exported vanilla Qwen3.5 LoRA pair.
Does not import or reuse the converter's tensor transformations.
"""
import argparse,json,pathlib,re,sys
p=argparse.ArgumentParser()
for k in ['adapter','gguf','converter','base','output']:p.add_argument('--'+k,type=pathlib.Path,required=True)
a=p.parse_args();sys.path.insert(0,str(a.converter/'gguf-py'))
import numpy as np
from safetensors import safe_open
from gguf import GGUFReader
reader=GGUFReader(str(a.gguf));tensors={t.name:t.data for t in reader.tensors}
config=json.loads((a.adapter/'adapter_config.json').read_text());h=json.loads((a.base/'config.json').read_text())['text_config']
alpha=float(reader.fields['adapter.lora.alpha'].contents())
assert alpha==config['lora_alpha']
mapping={'linear_attn.in_proj_a':'ssm_alpha','linear_attn.in_proj_b':'ssm_beta','linear_attn.in_proj_qkv':'attn_qkv','linear_attn.in_proj_z':'attn_gate','linear_attn.out_proj':'ssm_out','self_attn.q_proj':'attn_q','self_attn.k_proj':'attn_k','self_attn.v_proj':'attn_v','self_attn.o_proj':'attn_output','mlp.down_proj':'ffn_down','mlp.gate_proj':'ffn_gate','mlp.up_proj':'ffn_up'}
def perm(n,dim):return np.arange(n).reshape(h['linear_num_key_heads'],h['linear_num_value_heads']//h['linear_num_key_heads'],dim).transpose(1,0,2).reshape(-1)
rows=[];used=set();rng=np.random.default_rng(8122027)
with safe_open(str(a.adapter/'adapter_model.safetensors'),framework='np') as f:
    for key in f.keys():
        if not key.endswith('.lora_A.weight'):continue
        stem=key.removeprefix('base_model.model.').removesuffix('.lora_A.weight')
        if stem=='lm_head':name='output.weight'
        else:
            match=re.fullmatch(r'model.layers.(\d+).(.+)',stem)
            if not match:raise ValueError(stem)
            name=f'blk.{match[1]}.{mapping[match[2]]}.weight'
        A=f.get_tensor(key).astype(np.float32);B=f.get_tensor(key.replace('.lora_A.','.lora_B.')).astype(np.float32)
        # Independently express HF -> GGML grouped-to-tiled V-head layout.
        if 'linear_attn.in_proj_qkv' in stem:
            qk=2*h['linear_num_key_heads']*h['linear_key_head_dim'];B=np.concatenate([B[:qk],B[qk:][perm(B.shape[0]-qk,h['linear_value_head_dim'])]])
        elif 'linear_attn.in_proj_z' in stem:B=B[perm(B.shape[0],h['linear_value_head_dim'])]
        elif any(x in stem for x in ['linear_attn.in_proj_a','linear_attn.in_proj_b']):B=B[perm(B.shape[0],1)]
        elif 'linear_attn.out_proj' in stem:A=A[:,perm(A.shape[1],h['linear_value_head_dim'])]
        ga=tensors[name+'.lora_a'].astype(np.float32);gb=tensors[name+'.lora_b'].astype(np.float32)
        assert ga.shape==A.shape and gb.shape==B.shape and A.shape[0]==config['r']
        # Compare actual scaled updates on four independent input vectors.
        x=rng.standard_normal((A.shape[1],4),dtype=np.float32)
        expected=(alpha/config['r'])*(B@(A@x));actual=(alpha/ga.shape[0])*(gb@(ga@x))
        relative=float(np.linalg.norm(expected-actual)/max(np.linalg.norm(expected),1e-12))
        passed=relative<.003 and np.isfinite(actual).all() and np.linalg.norm(actual)>0
        rows.append({'name':name,'relative_update_error':relative,'passed':bool(passed)})
        used.update([name+'.lora_a',name+'.lora_b'])
assert used==set(tensors),'Unexpected or missing exported tensors'
report={'passed':all(x['passed'] for x in rows),'modules':len(rows),'alpha':alpha,'rank':config['r'],'max_relative_update_error':max(x['relative_update_error'] for x in rows),'checks':rows}
a.output.write_text(json.dumps(report,indent=2)+'\n');print(json.dumps({k:v for k,v in report.items() if k!='checks'}))
if not report['passed']:raise SystemExit(1)
