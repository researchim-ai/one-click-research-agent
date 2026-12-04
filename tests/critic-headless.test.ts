import { it, expect } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { executeTool } from '../electron/tools'
import { withLlmEndpoint } from '../electron/llm-endpoint'

it('gets a visible critic answer even when the server defaults to thinking and the token budget is bounded', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'critic-contract-'))
  const previous = process.env.NODE_OPTIONS
  try {
    const loader = path.join(dir, 'transport.mjs')
    fs.writeFileSync(loader, `
      globalThis.fetch=async(url,options)=>{
        const body=JSON.parse(options.body);
        const direct=body.chat_template_kwargs?.enable_thinking===false && body.reasoning_effort==='none';
        return Response.json({choices:[{finish_reason:direct?'stop':'length',message:direct
          ?{content:'The universal benefit claim is unsupported: source S2 contradicts S1; no pooled analysis is provided.'}
          :{content:'',reasoning_content:'Reasoning exhausted the response budget.'}}]});
      };
    `)
    process.env.NODE_OPTIONS = `${previous || ''} --import=${pathToFileURL(loader).href}`.trim()
    const text = withLlmEndpoint('http://fixture.invalid', () => executeTool('reflect', {
      findings: 'S1 reports benefit, S2 reports harm, report claims universal benefit.', criteria: 'accuracy,contradictions',
    }, dir))
    expect(text).toContain('Self-Reflection (LLM critic)')
    expect(text).toContain('source S2 contradicts S1')
    expect(text).not.toContain('static fallback')
  } finally {
    if (previous === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = previous
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
