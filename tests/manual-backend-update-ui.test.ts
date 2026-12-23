// @vitest-environment jsdom
import { it, expect, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot } from 'react-dom/client'
import { LlamaUpdateSection } from '../src/components/SettingsPanel'

it('shows installed and available versions and updates only after the user presses the button',async()=>{
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT=true
  const onUpdated=vi.fn(async()=>{})
  let tag='b10061'
  const updateLlama=vi.fn(async()=>{tag='b12900';return {previousTag:'b10061',tag,updated:true,restarted:false,wasRunning:false}})
  ;(window as any).api={
    getLlamaInfo:vi.fn(async()=>({tag,latestTag:'b12900',updateAvailable:tag!=='b12900',installed:true,variant:'ubuntu-cuda-12.8-x64',backend:'cuda',cpuFallbackDespiteGpu:false})),
    updateLlama,onBuildStatus:()=>()=>{},
  }
  const container=document.createElement('div');document.body.appendChild(container);const root=createRoot(container)
  const flush=async(fn:()=>unknown)=>{await act(async()=>{fn();await new Promise(r=>setTimeout(r,0))})}
  try {
    await flush(()=>root.render(createElement(LlamaUpdateSection,{appLanguage:'ru',onUpdated})))
    expect(container.textContent).toContain('b10061');expect(container.textContent).toContain('b12900')
    expect(container.textContent).toContain('только по вашей команде')
    expect(updateLlama).not.toHaveBeenCalled()
    await flush(()=>(container.querySelector('button') as HTMLButtonElement).click())
    expect(updateLlama).toHaveBeenCalledOnce()
    expect(onUpdated).toHaveBeenCalledOnce()
    expect(container.textContent).toContain('Обновлено b10061 → b12900')
  }finally{await act(async()=>root.unmount());container.remove();delete (window as any).api}
})

it('offers explicit Windows CUDA installation even if hardware detection missed the GPU',async()=>{
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT=true
  let backend='cpu'
  const tag='b13602'
  const updateLlama=vi.fn(async()=>{backend='cuda';return {tag,updated:false}})
  ;(window as any).api={
    getLlamaInfo:async()=>({tag,latestTag:tag,installed:true,variant:'win-'+backend+'-x64',backend,cpuFallbackDespiteGpu:false}),
    updateLlama,onBuildStatus:()=>()=>{},
  }
  const container=document.createElement('div')
  const root=createRoot(container)
  try {
    await act(async()=>root.render(createElement(LlamaUpdateSection,{appLanguage:'ru'})))
    expect(updateLlama).not.toHaveBeenCalled()
    await act(async()=>Array.from(container.querySelectorAll('button')).find(b=>b.textContent?.includes('Установить CUDA'))!.click())
    expect(updateLlama).toHaveBeenCalledWith('cuda')
    expect(container.textContent).toContain('Установлена сборка CUDA')
    expect(container.textContent).not.toContain('Установить CUDA')
  }finally{await act(async()=>root.unmount());delete (window as any).api}
})
