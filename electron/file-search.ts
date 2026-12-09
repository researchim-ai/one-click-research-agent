import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
/** Bounded dynamic programming: glob input is never shell code or a RegExp. */
export function matchesFileGlob(pattern: string, value: string): boolean {
  pattern = pattern.replace(/\\/g, '/'); value = value.replace(/\\/g, '/')
  if (!pattern.includes('/')) value = value.split('/').pop()!
  if (process.platform === 'win32') { pattern = pattern.toLowerCase(); value = value.toLowerCase() }
  if (pattern.length > 500 || value.length > 2000) return false
  const memo = new Map<string, boolean>()
  const match = (i: number, j: number): boolean => {
    const key = `${i}:${j}`, cached = memo.get(key); if (cached !== undefined) return cached
    let result: boolean
    if (i === pattern.length) result = j === value.length
    else if (pattern.slice(i, i + 3) === '**/') result = match(i + 3, j) || (j < value.length && match(i, j + 1))
    else if (pattern.slice(i, i + 2) === '**') result = match(i + 2, j) || (j < value.length && match(i, j + 1))
    else if (pattern[i] === '*') result = match(i + 1, j) || (j < value.length && value[j] !== '/' && match(i, j + 1))
    else result = j < value.length && (pattern[i] === '?' ? value[j] !== '/' : pattern[i] === value[j]) && match(i + 1, j + 1)
    memo.set(key, result); return result
  }
  return match(0, 0)
}
export function findFileNames(root: string, workspace: string, pattern: string, ignored: ReadonlySet<string>): string {
  if (!pattern || pattern.length > 500) return 'Error: filename pattern must contain 1–500 characters'
  const matches: string[] = [], stack = [{ target: root, depth: 0 }]
  let visited = 0, limited = false, unreadable = 0
  while (stack.length) {
    if (++visited > 20000 || matches.length >= 200) { limited = true; break }
    const { target, depth } = stack.pop()!
    let stat: fs.Stats
    try { stat = fs.lstatSync(target) } catch { unreadable++; continue }
    if (stat.isSymbolicLink()) continue
    if (stat.isDirectory()) {
      if (depth >= 30) { limited = true; continue }
      let children: fs.Dirent[]
      try { children = fs.readdirSync(target, { withFileTypes: true }) } catch { unreadable++; continue }
      for (const child of children.sort((a,b) => b.name.localeCompare(a.name))) {
        if (ignored.has(child.name) || child.name === '.git' || child.isSymbolicLink()) continue
        stack.push({ target: path.join(target, child.name), depth: depth + 1 })
      }
    } else if (stat.isFile() && matchesFileGlob(pattern, path.relative(root, target))) matches.push(path.relative(workspace, target))
  }
  const note = (limited ? '\nSearch limit reached; narrow the search path or pattern.' : '') + (unreadable ? `\nSkipped ${unreadable} unreadable entries.` : '')
  return (matches.length ? `Found ${matches.length} file(s) matching '${pattern}':\n${matches.join('\n')}` : `No files matching '${pattern}'`) + note
}

/** Missing ripgrep must not disable content search on a fresh Windows install.
 * Isolate regex execution in a time-bounded Node child, including pathological
 * expressions; a JS RegExp in the agent process could block cancellation. */
export function findFileContentsFallback(target:string,pattern:string,timeoutMs=5000):string {
  if(pattern.length>500)return 'Error: content search pattern exceeds 500 characters.'
  const script=String.raw`
const fs=require('node:fs'),path=require('node:path');
const root=process.argv[1],pattern=process.argv[2];
let regex;try{regex=new RegExp(pattern,'u')}catch(e){console.error('Invalid content regex: '+e.message);process.exit(2)}
const pending=[{file:root,depth:0}],matches=[];let visited=0,limited=false;
while(pending.length&&matches.length<1000&&visited++<12000){
 const {file,depth}=pending.pop();let st;try{st=fs.lstatSync(file)}catch{continue}
 if(st.isSymbolicLink())continue;
 if(st.isDirectory()){
  if(depth>=30){limited=true;continue}
  for(const name of fs.readdirSync(file).sort().reverse())if(!name.startsWith('.')&&!['node_modules','dist','release','__pycache__'].includes(name))pending.push({file:path.join(file,name),depth:depth+1});
 }else if(st.isFile()){
  if(st.size>5*1024*1024){limited=true;continue}
  let body;try{body=fs.readFileSync(file,'utf8')}catch{continue}
  if(body.includes('\0'))continue;
  let count=0;const lines=body.split(/\r?\n/);
  for(let i=0;i<lines.length&&count<100&&matches.length<1000;i++)if(regex.test(lines[i])){matches.push(file+':'+(i+1)+':'+lines[i].slice(0,2000));count++}
 }
}
process.stdout.write(JSON.stringify({matches,limited:limited||pending.length>0}));
`
  try {
    const raw=execFileSync(process.execPath,['-e',script,target,pattern],{encoding:'utf8',timeout:timeoutMs,maxBuffer:5*1024*1024,windowsHide:true,env:{...process.env,ELECTRON_RUN_AS_NODE:'1'}})
    const {matches,limited}=JSON.parse(raw) as {matches:string[];limited:boolean}
    return (matches.length?`Found ${matches.length} matches for '${pattern}':\n${matches.join('\n')}`:`No matches for '${pattern}'`)+(limited?'\nSearch limit reached; narrow the search path or pattern.':'')
  } catch(error:any) {
    return `Error: built-in content search ${error.code==='ETIMEDOUT'?'timed out; narrow the path or simplify the regex':String(error.stderr||error.message).slice(0,1000)}`
  }
}
