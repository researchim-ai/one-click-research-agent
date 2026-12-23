import { it, expect } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseDocument } from '../electron/document-parser'

import { pdf } from './fixture-pdf'

it('parses actual PDF pages without native Promise.try and reports malformed documents without crashing',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'oca-real-pdf-'))
  const descriptor=Object.getOwnPropertyDescriptor(Promise,'try')
  delete (Promise as any).try
  try {
    const file=path.join(dir,'pages.pdf');fs.writeFileSync(file,pdf())
    const first=await parseDocument(file,1)
    expect(first.pages).toBe(2);expect(first.text).toContain('FIRST PAGE');expect(first.text).not.toContain('SECOND PAGE')
    expect((await parseDocument(file)).text).toContain('SECOND PAGE')
    expect(await (Promise as any).try((a:number,b:number)=>a+b,2,3)).toBe(5)
    await expect((Promise as any).try(()=>{throw new Error('caught callback')})).rejects.toThrow('caught callback')
    fs.writeFileSync(file,'Not a PDF')
    await expect(parseDocument(file)).rejects.toThrow()
    await new Promise(resolve=>setTimeout(resolve,20))
  } finally {
    if(descriptor)Object.defineProperty(Promise,'try',descriptor);else delete (Promise as any).try
    fs.rmSync(dir,{recursive:true,force:true})
  }
},20000)
