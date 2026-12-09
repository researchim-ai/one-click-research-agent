"""Render exact model chat templates; learn ONLY the last teacher response.
No truncation, no random split of turns from one episode, no tool-output loss.
"""
import argparse, json, pathlib

def normalize_messages(messages):
    messages=json.loads(json.dumps(messages))
    # Qwen accepts one initial system message. The harness supplies its project
    # contract as a second consecutive system message; preserve both in order.
    leading=0
    while leading<len(messages) and messages[leading].get('role')=='system':leading+=1
    if any(m.get('role')=='system' for m in messages[leading:]):
        raise ValueError('Noninitial system message: explicit chronology handling required')
    if leading>1:
        messages=[{'role':'system','content':'\n\n'.join(m.get('content') or '' for m in messages[:leading])}]+messages[leading:]
    for message in messages:
        if message.get('content') is None: message['content']=''
        for call in message.get('tool_calls',[]):
            args=call['function'].get('arguments',{})
            if isinstance(args,str): call['function']['arguments']=json.loads(args)
    return messages

def encode_record(tokenizer, record, max_length):
    messages=normalize_messages(record['messages'])
    if len(messages)<2 or messages[-1]['role']!='assistant': raise ValueError('Last message must be teacher assistant')
    tools=record.get('tools',[])
    prefix=tokenizer.apply_chat_template(messages[:-1],tools=tools,tokenize=False,add_generation_prompt=True)
    rendered=tokenizer.apply_chat_template(messages,tools=tools,tokenize=False,add_generation_prompt=False)
    if not rendered.startswith(prefix): raise ValueError('Chat template prefix mismatch; refusing an ambiguous loss mask')
    encoded=tokenizer(rendered,add_special_tokens=False,return_offsets_mapping=True)
    tokens=encoded['input_ids'];offsets=encoded['offset_mapping']
    if len(tokens)!=len(offsets):raise ValueError('Invalid tokenizer offsets')
    if len(tokens)>max_length: return None
    # BPE may merge the prompt's final newline with the first answer newline.
    # Mask any token crossing the boundary: never train on prompt characters.
    labels=[token if begin>=len(prefix) and end>begin else -100 for token,(begin,end) in zip(tokens,offsets)]
    if record.get('mask_reasoning') and messages[-1].get('reasoning_content'):
        # A reviewed replacement was authored in private critic context. Its
        # reasoning is not a student's demonstration. Mask only that span;
        # retain the closing delimiter and actual native action/answer targets.
        boundary=rendered.find('</think>',len(prefix))
        if boundary<0:raise ValueError('Cannot locate private reviewer reasoning boundary')
        labels=[-100 if begin<boundary and end>len(prefix) else label for label,(begin,end) in zip(labels,offsets)]
    if all(token==-100 for token in labels): raise ValueError('No assistant target tokens')
    result={'input_ids':tokens,'labels':labels, 'episode_id':record['episode_id'],'family':record['family']}
    for key in ['category','provenance','split']:
        if key in record:result[key]=record[key]
    return result

def prepare(source, destination, tokenizer, max_length, oversize_policy='episode'):
    if oversize_policy not in ['episode','turn']:raise ValueError('Invalid oversize policy')
    destination.mkdir(parents=True,exist_ok=True)
    seen={}; stats={}
    for split in ['train','validation']:
        pairs=[]; skipped=0; tool_targets={}; oversize_episodes=set(); raw=source/(split+'.jsonl')
        if not raw.exists():raise ValueError('No verified '+split+' episodes were collected')
        for line in raw.read_text().splitlines():
            row=json.loads(line);family=row['family'];episode=row['episode_id']
            if row.get('split',split)!=split:raise ValueError('Recorded split mismatch: '+episode)
            if row.get('provenance',{}).get('phase')=='student':raise ValueError('Student mistake cannot be a supervised teacher target')
            if split=='validation' and row.get('provenance',{}).get('oracleFeedback'):raise ValueError('Oracle feedback is forbidden in validation')
            for key in ['episode:'+episode,'family:'+family]:
                if key in seen and seen[key]!=split: raise ValueError('Train/validation leakage: '+key)
                seen[key]=split
            result=encode_record(tokenizer,row,max_length)
            if result:
                pairs.append((result,row))
            else:skipped+=1;oversize_episodes.add(episode)
        if oversize_policy=='episode':pairs=[(result,row) for result,row in pairs if row['episode_id'] not in oversize_episodes]
        records=[result for result,_ in pairs]
        for _,row in pairs:
            for call in row['messages'][-1].get('tool_calls',[]):
                name=call.get('function',call).get('name','unknown');tool_targets[name]=tool_targets.get(name,0)+1
        if not records: raise ValueError('No complete '+split+' examples fit; increase memory/context rather than truncate silently')
        (destination/(split+'.jsonl')).write_text(''.join(json.dumps(row)+'\n' for row in records))
        stats[split]={'tool_targets':tool_targets,'examples':len(records),'skipped_oversize':skipped,'oversize_policy':oversize_policy,'dropped_oversize_episodes':sorted(oversize_episodes) if oversize_policy=='episode' else [],'episodes':len({r['episode_id'] for r in records}),'families':sorted({r['family'] for r in records}),'max_tokens':max(len(r['input_ids']) for r in records),'target_tokens':sum(sum(t!=-100 for t in r['labels']) for r in records)}
    (destination/'preparation.json').write_text(json.dumps(stats,indent=2)+'\n')
    return stats

if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('--source',required=True,type=pathlib.Path);p.add_argument('--output',required=True,type=pathlib.Path);p.add_argument('--model',required=True);p.add_argument('--max-length',type=int,default=8192);p.add_argument('--oversize-policy',choices=['episode','turn'],default='episode');a=p.parse_args()
    from transformers import AutoTokenizer
    tokenizer=AutoTokenizer.from_pretrained(a.model,local_files_only=True)
    if len(tokenizer)<100000: raise ValueError('Qwen tokenizer files are incomplete; wait for the full pinned snapshot')
    print(json.dumps(prepare(a.source,a.output,tokenizer,a.max_length,a.oversize_policy),indent=2))
