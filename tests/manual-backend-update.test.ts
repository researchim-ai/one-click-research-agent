import { it, expect, vi } from 'vitest'
import { ManualBackendUpdater } from '../electron/manual-backend-update'

function fixture(running=false) {
  const deps={hasActiveTasks:vi.fn(()=>false),isRunning:vi.fn(()=>running),stop:vi.fn(async()=>{}),
    install:vi.fn(async()=>({previousTag:'b10061',tag:'b12900',updated:true})),restart:vi.fn(async()=>true)}
  return {deps,updater:new ManualBackendUpdater(deps)}
}

it('does nothing until the explicit update action and never starts a stopped server', async()=>{
  const {deps,updater}=fixture()
  expect(deps.install).not.toHaveBeenCalled();expect(deps.restart).not.toHaveBeenCalled()
  expect(await updater.run()).toMatchObject({tag:'b12900',wasRunning:false,restarted:false})
  expect(deps.install).toHaveBeenCalledOnce();expect(deps.stop).not.toHaveBeenCalled();expect(deps.restart).not.toHaveBeenCalled()
})

it('stops and restores a running server around the user-requested update',async()=>{
  const {deps,updater}=fixture(true)
  expect(await updater.run()).toMatchObject({wasRunning:true,restarted:true})
  expect(deps.stop.mock.invocationCallOrder[0]).toBeLessThan(deps.install.mock.invocationCallOrder[0])
  expect(deps.install.mock.invocationCallOrder[0]).toBeLessThan(deps.restart.mock.invocationCallOrder[0])
})

it.each([false,true])('preserves the prior running state on download failure (running=%s)',async running=>{
  const {deps,updater}=fixture(running)
  deps.install.mockRejectedValueOnce(Error('download failed'))
  await expect(updater.run()).rejects.toThrow('download failed')
  expect(deps.restart).toHaveBeenCalledTimes(running?1:0)
  expect(updater.busy).toBe(false)
})

it('refuses an update during an agent task without stopping the server',async()=>{
  const {deps,updater}=fixture(true);deps.hasActiveTasks.mockReturnValue(true)
  await expect(updater.run()).rejects.toThrow('Остановите задачи')
  expect(deps.stop).not.toHaveBeenCalled();expect(deps.install).not.toHaveBeenCalled()
})

it('prevents a second update until the first has completed',async()=>{
  const {deps,updater}=fixture()
  let release!:()=>void
  deps.install.mockImplementationOnce(()=>new Promise(resolve=>{release=()=>resolve({previousTag:'b10061',tag:'b12900',updated:true})}))
  const pending=updater.run()
  expect(updater.busy).toBe(true)
  await expect(updater.run()).rejects.toThrow('уже выполняется')
  release();await pending
  expect(deps.install).toHaveBeenCalledOnce();expect(updater.busy).toBe(false)
})

it('does not install after an uncertain stop and reports an unsuccessful restart accurately',async()=>{
  const {deps,updater}=fixture(true)
  deps.stop.mockRejectedValueOnce(Error('stop failed'))
  await expect(updater.run()).rejects.toThrow('stop failed')
  expect(deps.install).not.toHaveBeenCalled();expect(deps.restart).not.toHaveBeenCalled()
  deps.restart.mockResolvedValue(false)
  expect(await updater.run()).toMatchObject({wasRunning:true,restarted:false})
})
