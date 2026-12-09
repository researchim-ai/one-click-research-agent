import copy,unittest,tempfile,pathlib
from unittest.mock import patch
class RecipeTests(unittest.TestCase):
    def make_model(self):
        try:
            from transformers import Qwen3_5ForCausalLM,Qwen3_5TextConfig
        except ImportError:self.skipTest('Requires the private Transformers 5 environment')
        import torch
        from lora_recipe import configure_lora
        torch.manual_seed(812)
        config=Qwen3_5TextConfig(vocab_size=128,hidden_size=64,intermediate_size=128,num_hidden_layers=4,num_attention_heads=4,num_key_value_heads=2,head_dim=16,linear_num_key_heads=2,linear_num_value_heads=4,linear_key_head_dim=16,linear_value_head_dim=16,linear_conv_kernel_dim=4,full_attention_interval=2,max_position_embeddings=128,tie_word_embeddings=False,attention_dropout=0.,pad_token_id=0,eos_token_id=1,rope_parameters={'rope_type':'default','rope_theta':10000.,'partial_rotary_factor':.5,'mrope_section':[2,1,1]})
        return configure_lora(Qwen3_5ForCausalLM(config),rank=2,alpha=32,dropout=0.)
    def test_all_linear_layers_and_head_are_adapted(self):
        model,audit=self.make_model()
        self.assertEqual(audit['mlp_modules'],12)
        self.assertGreater(audit['attention_modules'],0)
        self.assertEqual(audit['unembedding_modules'],1)
        self.assertEqual(audit['linear_modules'],audit['mlp_modules']+audit['attention_modules']+1)
        self.assertFalse(any(p.requires_grad and '.lora_' not in n for n,p in model.named_parameters()))
    def test_selected_token_loss_and_gradients_match_standard_peft_forward(self):
        import torch
        from lora_recipe import assistant_loss
        model,_=self.make_model();reference=copy.deepcopy(model)
        ids=torch.randint(2,128,(1,24));labels=ids[0].clone();labels[:13]=-100
        model.train();reference.train()
        import transformers.models.qwen3_5.modeling_qwen3_5 as module
        pure={}
        for name in ['causal_conv1d_fn','torch_chunk_gated_delta_rule']:
            fn=getattr(module,name)
            while hasattr(fn,'__wrapped__'):fn=fn.__wrapped__
            pure[name]=fn
        with patch.multiple(module,**pure):
            actual=assistant_loss(model,ids,labels)
            expected=reference(input_ids=ids,labels=labels.unsqueeze(0),use_cache=False).loss
        self.assertTrue(torch.allclose(actual,expected,atol=1e-6,rtol=1e-6),(actual,expected))
        actual.backward();expected.backward()
        ref=dict(reference.named_parameters());nonzero=0
        for name,param in model.named_parameters():
            if not param.requires_grad:self.assertIsNone(param.grad);continue
            self.assertIsNotNone(param.grad,name);self.assertIsNotNone(ref[name].grad,name)
            self.assertTrue(torch.allclose(param.grad,ref[name].grad,atol=2e-6,rtol=2e-4),name)
            nonzero+=int(bool(param.grad.abs().sum()>0))
        self.assertGreater(nonzero,0)
    def test_adapter_only_checkpoint_keeps_head_updates_and_reloads_same_outputs(self):
        import torch
        from safetensors import safe_open
        model,_=self.make_model()
        with torch.no_grad():
            for name,param in model.named_parameters():
                if '.lora_B.' in name:param.normal_(0,.005)
        model.eval()
        with tempfile.TemporaryDirectory() as temp:
            model.save_pretrained(temp,safe_serialization=True,save_embedding_layers=False)
            with safe_open(str(pathlib.Path(temp)/'adapter_model.safetensors'),framework='pt') as saved:
                self.assertTrue(any('lm_head.lora_A' in k for k in saved.keys()))
                self.assertTrue(any('lm_head.lora_B' in k for k in saved.keys()))
                self.assertTrue(all('.lora_' in k for k in saved.keys()))
            restored,_=self.make_model();restored.load_adapter(temp,adapter_name='reloaded');restored.set_adapter('reloaded');restored.eval()
            import transformers.models.qwen3_5.modeling_qwen3_5 as module
            pure={}
            for name in ['causal_conv1d_fn','torch_chunk_gated_delta_rule']:
                fn=getattr(module,name)
                while hasattr(fn,'__wrapped__'):fn=fn.__wrapped__
                pure[name]=fn
            ids=torch.randint(2,128,(1,12))
            with patch.multiple(module,**pure),torch.no_grad():
                expected=model(input_ids=ids,use_cache=False).logits
                actual=restored(input_ids=ids,use_cache=False).logits
            self.assertTrue(torch.allclose(expected,actual,atol=1e-6,rtol=1e-6))
