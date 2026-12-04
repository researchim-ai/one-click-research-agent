// @vitest-environment jsdom
import { it, expect, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot } from 'react-dom/client'
import { LlamaUpdateSection } from '../src/components/SettingsPanel'

it('shows installed and available versions and updates only after the user presses the button',async()=>{
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT=true
  let tag='b10061'
  const updateLlama=vi.fn(async()=>{tag='b12900';return {previousTag:'b10061',tag,updated:true,restarted:false,wasRunning:false}})
  ;(window as any).api={
    getLlamaInfo:vi.fn(async()=>({tag,latestTag:'b12900',updateAvailable:tag!=='b12900',installed:true,variant:'ubuntu-cuda-12.8-x64',backend:'cuda',cpuFallbackDespiteGpu:false})),
    updateLlama,onBuildStatus:()=>()=>{},
  }
  const container=document.createElement('div');document.body.appendChild(container);const root=createRoot(container)
  const flush=async(fn:()=>unknown)=>{await act(async()=>{fn();await new Promise(r=>setTimeout(r,0))})}
  try {
    await flush(()=>root.render(createElement(LlamaUpdateSection,{appLanguage:'ru'})))
    expect(container.textContent).toContain('b10061');expect(container.textContent).toContain('b12900')
    expect(container.textContent).toContain('только по вашей команде')
    expect(updateLlama).not.toHaveBeenCalled()
    await flush(()=>(container.querySelector('button') as HTMLButtonElement).click())
    expect(updateLlama).toHaveBeenCalledOnce()
    expect(container.textContent).toContain('Обновлено b10061 → b12900')
  }finally{await act(async()=>root.unmount());container.remove();delete (window as any).api}
})
