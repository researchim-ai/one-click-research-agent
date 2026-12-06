import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { workspaceFile, textHash } from './workspace-files'
import { writeFileAtomic } from './atomic-file'
interface Edit { path: string; expected_sha256?: string; old_string?: string; new_string?: string; content?: string }
interface Change { path: string; before: string | null; after: string; mode?: number }
interface Patch { id: string; status: 'preview'|'applied'|'restored'; changes: Change[] }
export class PatchStore {
  private patches = new Map<string,Patch>()
  constructor(private workspace:string,private protect:(file:string)=>string|null){}
  execute(input:{action:'preview'|'apply'|'restore';edits?:Edit[];patch_id?:string}):string{
    if(input.action==='preview'){
      if(!input.edits?.length||input.edits.length>20)throw new Error('Provide 1–20 edits')
      const seen=new Set<string>(),changes=input.edits.map(edit=>{
        const file=workspaceFile(this.workspace,edit.path),denied=this.protect(file);if(denied)throw new Error(denied)
        const key=process.platform==='win32'?file.toLowerCase():file;if(seen.has(key))throw new Error('Duplicate patch target');seen.add(key)
        const exists=fs.existsSync(file);if(exists&&(!fs.statSync(file).isFile()||fs.statSync(file).size>2*1024*1024))throw new Error('Patch targets must be text files <=2 MiB')
        const bytes=exists?fs.readFileSync(file):null,before=bytes?.toString('utf8')??null
        if(bytes && (!Buffer.from(before!,'utf8').equals(bytes)||bytes.includes(0)))throw new Error('Binary files cannot be patched')
        if(edit.expected_sha256&&textHash(before??'')!==edit.expected_sha256)throw new Error('SHA256 precondition failed: '+edit.path)
        let after:string
        if(edit.content!==undefined){if(edit.old_string!==undefined||edit.new_string!==undefined)throw new Error('Use content or replacement, not both');after=edit.content}
        else{if(before===null||!edit.old_string||typeof edit.new_string!=='string')throw new Error('Replacement requires existing file, nonempty old_string and new_string')
          if(before.split(edit.old_string).length!==2)throw new Error('old_string must match exactly once: '+edit.path)
          after=before.replace(edit.old_string,()=>edit.new_string!)}
        if(Buffer.byteLength(after)>2*1024*1024)throw new Error('Patch output exceeds 2 MiB')
        return{path:edit.path,before,after,mode:exists?fs.statSync(file).mode:undefined}
      })
      const patch:Patch={id:randomUUID(),status:'preview',changes};this.patches.set(patch.id,patch)
      return JSON.stringify({patch_id:patch.id,status:patch.status,changes:changes.map(c=>({path:c.path,create:c.before===null,before_sha256:c.before===null?null:textHash(c.before),after_sha256:textHash(c.after),before_preview:c.before?.slice(0,2000),after_preview:c.after.slice(0,2000),preview_truncated:(c.before?.length??0)>2000||c.after.length>2000})),note:'Preview only; no files changed. Apply this patch_id after reviewing.'},null,2)
    }
    const patch=this.patches.get(input.patch_id??'');if(!patch)throw new Error('Unknown patch_id; preview again in this run')
    const restore=input.action==='restore';if((restore&&patch.status!=='applied')||(!restore&&patch.status!=='preview'))throw new Error('Patch state does not allow this action')
    const plans=patch.changes.map(c=>{
      const file=workspaceFile(this.workspace,c.path),denied=this.protect(file);if(denied)throw new Error(denied)
      if(fs.existsSync(file)&&fs.statSync(file).size>2*1024*1024)throw new Error('File changed since preview: '+c.path+'; no changes made')
      const expected=restore?c.after:c.before,current=fs.existsSync(file)?fs.readFileSync(file,'utf8'):null
      if(current!==expected)throw new Error('File changed since '+(restore?'apply':'preview')+': '+c.path+'; no changes made')
      if(!fs.existsSync(path.dirname(file)))throw new Error('Create parent directory first: '+c.path)
      return{file,c,current,next:restore?c.before:c.after}
    })
    // Validate the entire batch before writing. Roll back only our already-written
    // targets on a runtime failure. This is not a crash-atomic filesystem transaction.
    const written:typeof plans=[]
    try{for(const p of plans){const current=fs.existsSync(p.file)?fs.readFileSync(p.file,'utf8'):null;if(current!==p.current)throw new Error('Concurrent edit detected: '+p.c.path);if(p.next===null)fs.unlinkSync(p.file);else{writeFileAtomic(p.file,p.next)}written.push(p);if(p.next!==null&&p.c.mode!==undefined)fs.chmodSync(p.file,p.c.mode)}}
    catch(e){const failures:string[]=[];for(const p of written.reverse())try{if((fs.existsSync(p.file)?fs.readFileSync(p.file,'utf8'):null)!==p.next)throw new Error('Concurrent edit during rollback');if(p.current===null)fs.unlinkSync(p.file);else{writeFileAtomic(p.file,p.current);if(p.c.mode!==undefined)fs.chmodSync(p.file,p.c.mode)}}catch{failures.push(p.c.path)}
      if(failures.length)throw new Error('Patch rollback incomplete; inspect: '+failures.join(', '));throw e}
    patch.status=restore?'restored':'applied'
    return JSON.stringify({patch_id:patch.id,status:patch.status,files:patch.changes.map(c=>c.path)})
  }
}
