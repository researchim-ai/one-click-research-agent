import json, pathlib, tempfile, unittest
from prepare import encode_record, normalize_messages, prepare
class Tokenizer:
    def apply_chat_template(self,messages,tools,tokenize,add_generation_prompt):
        return 'abc' if add_generation_prompt else 'abcde'
    def __call__(self,text,**kwargs):
        return {'input_ids':[11,12,13,91,92], 'offset_mapping':[(0,1),(1,2),(2,3),(3,4),(4,5)]}
def row(family='a',episode='one'):
    return {'episode_id':episode,'family':family,'messages':[{'role':'user','content':'private input'},{'role':'assistant','content':'answer'}]}
class Tests(unittest.TestCase):
    def test_leading_system_contracts_merge_in_order_without_mutation(self):
        source=[{'role':'system','content':'Policy'},{'role':'system','content':'Project contract'},{'role':'user','content':'Task'}]
        result=normalize_messages(source)
        self.assertEqual(result,[{'role':'system','content':'Policy\n\nProject contract'},{'role':'user','content':'Task'}])
        self.assertEqual(len(source),3)
    def test_system_after_conversation_is_not_silently_reordered(self):
        with self.assertRaisesRegex(ValueError,'Noninitial system'):
            normalize_messages([{'role':'user','content':'Task'},{'role':'system','content':'Later constraint'}])
    def test_only_final_assistant_has_loss(self):
        result=encode_record(Tokenizer(),row(),8)
        self.assertEqual(result['labels'],[-100,-100,-100,91,92])
    def test_boundary_merging_never_trains_prompt_characters(self):
        class Merged(Tokenizer):
            def __call__(self,text,**kwargs):return {'input_ids':[11,91,92],'offset_mapping':[(0,1),(1,4),(4,5)]}
        self.assertEqual(encode_record(Merged(),row(),8)['labels'],[-100,-100,92])
    def test_oversize_is_skipped_not_truncated(self):self.assertIsNone(encode_record(Tokenizer(),row(),4))
    def test_prefix_mismatch_fails_closed(self):
        class Bad(Tokenizer):
            def apply_chat_template(self,*args,**kwargs):return 'z' if kwargs['add_generation_prompt'] else 'abcde'
        with self.assertRaisesRegex(ValueError,'prefix mismatch'):encode_record(Bad(),row(),8)
    def test_json_tool_args_decoded_without_mutating_source(self):
        source=[{'role':'assistant','tool_calls':[{'function':{'name':'read_file','arguments':'{"path":"a"}'}}]}]
        result=normalize_messages(source)
        self.assertEqual(result[0]['tool_calls'][0]['function']['arguments'],{'path':'a'})
        self.assertIsInstance(source[0]['tool_calls'][0]['function']['arguments'],str)
    def test_family_leak_rejected_even_with_different_episodes(self):
        with tempfile.TemporaryDirectory() as d:
            root=pathlib.Path(d)
            (root/'train.jsonl').write_text(json.dumps(row('same','a'))+'\n')
            (root/'validation.jsonl').write_text(json.dumps(row('same','b'))+'\n')
            with self.assertRaisesRegex(ValueError,'leakage'):prepare(root,root/'out',Tokenizer(),8)
    def test_empty_split_fails(self):
        with tempfile.TemporaryDirectory() as d:
            root=pathlib.Path(d);(root/'train.jsonl').write_text(json.dumps(row())+'\n')
            with self.assertRaisesRegex(ValueError,'No complete'):prepare(root,root/'out',Tokenizer(),1)
    def test_quality_provenance_survives_tokenization(self):
        source={**row(),'category':'recovery','provenance':{'phase':'teacher_correction'},'split':'train'}
        result=encode_record(Tokenizer(),source,8)
        self.assertEqual(result['category'],'recovery');self.assertEqual(result['provenance'],source['provenance'])
    def test_private_reviewer_reasoning_is_context_not_a_training_target(self):
        class ReasoningTokenizer:
            def apply_chat_template(self,messages,tools,tokenize,add_generation_prompt):
                prefix='policy<think>\n'
                return prefix if add_generation_prompt else prefix+messages[-1]['reasoning_content']+'</think>\n'+messages[-1]['content']
            def __call__(self,text,**kwargs):return {'input_ids':[ord(c) for c in text],'offset_mapping':[(i,i+1) for i in range(len(text))]}
        source=row();source['messages'][-1].update(reasoning_content='private review',content='actual action');source['mask_reasoning']=True
        encoded=encode_record(ReasoningTokenizer(),source,100)
        text=ReasoningTokenizer().apply_chat_template(source['messages'],[],False,False)
        start=text.index('private review');end=text.index('</think>')
        self.assertTrue(all(x==-100 for x in encoded['labels'][start:end]))
        self.assertEqual(encoded['labels'][end:],[ord(c) for c in text[end:]])
    def test_oversize_turn_rejects_the_whole_episode_instead_of_teaching_a_partial_workflow(self):
        class Sized(Tokenizer):
            def apply_chat_template(self,messages,tools,tokenize,add_generation_prompt):return 'abc' if add_generation_prompt else 'abc'+messages[-1]['content']
            def __call__(self,text,**kwargs):return {'input_ids':[ord(c) for c in text],'offset_mapping':[(i,i+1) for i in range(len(text))]}
        with tempfile.TemporaryDirectory() as d:
            root=pathlib.Path(d);small=row('train','one');small['messages'][-1]['content']='ok'
            large=json.loads(json.dumps(small));large['messages'][-1]['content']='x'*30
            other=json.loads(json.dumps(small));other['episode_id']='two'
            valid=row('val','three');valid['messages'][-1]['content']='ok'
            (root/'train.jsonl').write_text(''.join(json.dumps(r)+'\n' for r in [small,large,other]))
            (root/'validation.jsonl').write_text(json.dumps(valid)+'\n')
            stats=prepare(root,root/'out',Sized(),8)
            self.assertEqual(stats['train']['dropped_oversize_episodes'],['one'])
            kept=[json.loads(l) for l in (root/'out/train.jsonl').read_text().splitlines()]
            self.assertEqual([r['episode_id'] for r in kept],['two'])
    def test_training_targets_cannot_be_student_actions_or_reassigned_blind_cases(self):
        for extra,error in [({'split':'test'},'split mismatch'),({'provenance':{'phase':'student'}},'Student mistake')]:
            with tempfile.TemporaryDirectory() as d:
                root=pathlib.Path(d);(root/'train.jsonl').write_text(json.dumps({**row(),**extra})+'\n')
                with self.assertRaisesRegex(ValueError,error):prepare(root,root/'out',Tokenizer(),8)
    def test_oracle_guided_validation_is_rejected_independently_of_curator(self):
        with tempfile.TemporaryDirectory() as d:
            root=pathlib.Path(d);(root/'train.jsonl').write_text(json.dumps(row('train','a'))+'\n')
            (root/'validation.jsonl').write_text(json.dumps({**row('validation','b'),'provenance':{'oracleFeedback':True}})+'\n')
            with self.assertRaisesRegex(ValueError,'Oracle feedback'):prepare(root,root/'out',Tokenizer(),8)
if __name__=='__main__':unittest.main()

class PlanTests(unittest.TestCase):
    def test_every_example_is_seen_in_each_epoch(self):
        from training_plan import epoch_batches
        rows=[{'id':i} for i in range(11)]
        plan=list(epoch_batches(rows,3,4,812))
        for epoch in range(3):self.assertEqual(sorted(r['id'] for e,b in plan if e==epoch for r in b),list(range(11)))
        self.assertEqual(len(plan),9)
    def test_schedule_has_warmup_and_decay(self):
        from training_plan import learning_rate
        values=[learning_rate(i,20,1.,warmup_fraction=.1,schedule='cosine') for i in range(20)]
        self.assertEqual(values[:2],[.5,1.]);self.assertAlmostEqual(values[-1],.1)
        self.assertTrue(all(0<x<=1 for x in values))

class ScalingTests(unittest.TestCase):
    def test_linear_decay_and_input_token_scaling(self):
        from training_plan import learning_rate,scale_lr_for_budget,input_budget
        for actual,expected in zip([learning_rate(i,5,1.) for i in range(6)],[1.,.8,.6,.4,.2,0.]):self.assertAlmostEqual(actual,expected)
        self.assertAlmostEqual(scale_lr_for_budget(.0004,100,1600),.0002)
        self.assertEqual(input_budget([(0,[{'input_ids':[1,2,3]}]),(1,[{'input_ids':[1,2,3]}])]),6)
