import { it, expect } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseDocument } from '../electron/document-parser'

function pdf() {
  const stream=(text:string)=>{const s=`BT /F1 14 Tf 50 700 Td (${text}) Tj ET`;return `<< /Length ${s.length} >>\nstream\n${s}\nendstream`}
  const objects=[
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R >> >> /Contents 4 0 R >>',
    stream('FIRST PAGE'),
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R >> >> /Contents 6 0 R >>',
    stream('SECOND PAGE'),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  let out='%PDF-1.4\n';const offsets=[0]
  objects.forEach((s,i)=>{offsets.push(out.length);out+=`${i+1} 0 obj\n${s}\nendobj\n`})
  const start=out.length
  return out+`xref\n0 8\n0000000000 65535 f \n`+offsets.slice(1).map(n=>String(n).padStart(10,'0')+' 00000 n \n').join('')+`trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`
}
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
