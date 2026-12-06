import fs from 'node:fs'
import { StringDecoder } from 'node:string_decoder'
import { workspaceFile } from './workspace-files'

export interface ReadDataInput { path: string; format?: 'text' | 'jsonl' | 'csv'; offset?: number; limit?: number; tail?: boolean; contains?: string; columns?: string[] }
/** Bounded sampling, never shell interpolation or an implicit full-data analysis. */
export function readData(workspace: string, input: ReadDataInput): string {
  const file = workspaceFile(workspace, input.path), format = input.format ?? 'text', offset = input.offset ?? 1, limit = input.limit ?? 50
  if (!['text','jsonl','csv'].includes(format) || !Number.isInteger(offset) || offset < 1 || !Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error('Invalid data format, offset or limit (1–1000)')
  if (input.tail && (format !== 'text' || offset !== 1)) throw new Error('tail is only supported for text without offset')
  const fd = fs.openSync(file, 'r'), stat = fs.fstatSync(fd)
  try {
    if (!stat.isFile()) throw new Error('Expected a regular file')
    if (input.tail) {
      const start = Math.max(0, stat.size - 1024 * 1024), bytes = Buffer.alloc(stat.size - start)
      fs.readSync(fd, bytes, 0, bytes.length, start)
      let text = bytes.toString('utf8'); if (start) text = text.slice(text.indexOf('\n') + 1)
      const lines = text.split('\n'); if (lines.at(-1) === '') lines.pop()
      const matching = input.contains ? lines.filter(line => line.includes(input.contains!)) : lines
      const truncatedLines = matching.slice(-limit).some(v => v.length > 10000)
      let selected = matching.slice(-limit).map(v => v.slice(0, 10000))
      while (JSON.stringify(selected).length > 80000) selected.shift()
      return JSON.stringify({ path: input.path, format, bytes: stat.size, selection: 'tail', searchedLastBytes: bytes.length,
        limitedWindow: start > 0, lines: selected.map(v => v.slice(0, 10000)), truncatedLines }, null, 2)
    }
    const decoder = new StringDecoder('utf8'), buffer = Buffer.alloc(65536), rows: unknown[] = []
    let outputBytes = 0
    let record = '', quoted = false, scannedBytes = 0, seen = 0, matched = 0, header: string[] | undefined, stopped = false, limited = false, recordTruncated = false
    const csv = (text: string) => {
      const fields: string[] = []; let value = '', quote = false
      for (let i=0;i<text.length;i++) { const c=text[i]; if(c==='"') { if(quote && text[i+1]==='"'){value+='"';i++} else quote=!quote } else if(c===','&&!quote){fields.push(value);value=''} else value+=c }
      if(quote)throw new Error('Unclosed CSV quote'); fields.push(value); return fields
    }
    const consume = (raw: string) => {
      if(recordTruncated)throw new Error('Record exceeds 1 MiB; narrow or use text tail')
      raw=raw.replace(/\r$/, ''); if(seen===0)raw=raw.replace(/^\uFEFF/,'')
      if(format==='csv'&&!header){header=csv(raw);if(new Set(header).size!==header.length)throw new Error('Duplicate CSV column names');return}
      seen++
      if(input.contains&&!raw.includes(input.contains))return
      if(++matched<offset)return
      if(recordTruncated)throw new Error('Record exceeds 1 MiB; narrow or use text tail')
      let value: any=raw
      if(format==='jsonl'){try{value=JSON.parse(raw)}catch{value={parseError:'Invalid JSON',raw:raw.slice(0,1000)}}}
      if(format==='csv'){const values=csv(raw);value={};header!.forEach((key,i)=>Object.defineProperty(value,key,{value:values[i]??'',enumerable:true}));if(values.length!==header!.length)value={parseError:'CSV field count differs from header',values}}
      if(input.columns && format!=='text' && value && typeof value==='object'&&!value.parseError)value=Object.fromEntries(input.columns.filter(k=>Object.hasOwn(value,k)).map(k=>[k,value[k]]))
      const encoded=JSON.stringify(value); if(outputBytes + Math.min(encoded.length, 10000)>80000){limited=true;stopped=true;return};outputBytes+=Math.min(encoded.length,10000); rows.push(encoded.length>10000?{truncated:true,preview:encoded.slice(0,10000)}:value)
      if(rows.length>=limit)stopped=true
    }
    while(!stopped){const n=fs.readSync(fd,buffer,0,buffer.length,null);if(!n)break;scannedBytes+=n;if(scannedBytes>256*1024*1024){limited=true;break}
      const text=decoder.write(buffer.subarray(0,n))
      for(const c of text){if(format==='csv'&&c==='"')quoted=!quoted
        if(c==='\n'&&!quoted){consume(record);record='';recordTruncated=false;if(stopped)break}
        else if(record.length<1024*1024)record+=c;else recordTruncated=true}
    }
    if(!stopped&&!limited){record+=decoder.end();if(record)consume(record);if(quoted)throw new Error('Unclosed CSV record')}
    return JSON.stringify({path:input.path,format,bytes:stat.size,offset,columns:header,recordsInspected:seen,scanLimited:limited,
      completeScan:!limited&&!stopped,rows},null,2)
  }finally{fs.closeSync(fd)}
}
