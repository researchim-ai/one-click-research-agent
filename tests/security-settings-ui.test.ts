// @vitest-environment jsdom
import { it, expect, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot } from 'react-dom/client'
import { SettingsPanel } from '../src/components/SettingsPanel'

it.each(['ru','en'] as const)('switches modes, saves both flags and reopens the settings in %s', async language=>{
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
  const cfg={appLanguage:language, approvalForCommands:false, approvalForFileOps:false}
  const saveConfig=vi.fn(async patch=>Object.assign(cfg,patch))
  const empty=async()=>[]
  ;(window as any).api={getConfig:async()=>({...cfg}),saveConfig,detectResources:async()=>({gpus:[]}),
    getTools:empty,listPrompts:empty,getModelFamilies:empty,getModelVariants:empty,getWebSearchStatus:async()=>null}
  const container=document.createElement('div')
  document.body.appendChild(container)
  const root=createRoot(container)
  const render=async(open:boolean)=>act(async()=>root.render(createElement(SettingsPanel,{open,initialTab:'agent',language,onClose:()=>{}})))
  const radios=()=>Array.from(container.querySelectorAll<HTMLInputElement>('input[name="agentSafety"]'))
  try {
    await render(true)
    expect(radios().map(r=>r.checked)).toEqual([true,false])
    for(const strict of [true,false]){
      await act(async()=>radios()[Number(strict)].click())
      const save=Array.from(container.querySelectorAll('button')).find(b=>b.textContent===(language==='ru'?'Сохранить настройки агента':'Save agent settings'))
      expect(save).toBeDefined()
      await act(async()=>save!.click())
      expect(saveConfig).toHaveBeenLastCalledWith(expect.objectContaining({approvalForCommands:strict,approvalForFileOps:strict}))
      await render(false)
      await render(true)
      expect(radios().map(r=>r.checked)).toEqual([!strict,strict])
    }
  } finally {await act(async()=>root.unmount());container.remove();delete (window as any).api;vi.unstubAllGlobals()}
})
