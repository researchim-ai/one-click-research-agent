// @vitest-environment jsdom
import { it,expect,vi } from 'vitest'
import { browserUrl,snapshotScript,interactionScript } from '../electron/agent-browser'
it('inspects actual DOM controls, fills/clicks by current IDs, and refuses stale or changed targets',()=>{
 const rect=vi.spyOn(Element.prototype,'getClientRects').mockReturnValue([{width:10,height:10}] as any)
 try{
  document.body.innerHTML='<input aria-label="Query"><button onclick="this.textContent=\'Done\'">Run</button><input type=password><input type=file>'
  document.querySelector('button')!.onclick = function(){ this.textContent='Done' }
  const run=(source:string)=>Function('return '+source)()
  const first=run(snapshotScript('one'));expect(first.elements).toHaveLength(2);expect(first.elements[0].label).toBe('Query')
  run(interactionScript('fill','one',1,'literal " text'));expect((document.querySelector('input')as HTMLInputElement).value).toBe('literal " text')
  expect(()=>run(interactionScript('click','one',2))).toThrow('Stale snapshot')
  run(snapshotScript('two'));document.querySelector('button')!.textContent='Different action'
  expect(()=>run(interactionScript('click','two',2))).toThrow('Target changed')
  run(snapshotScript('three'));run(interactionScript('click','three',2));expect(document.querySelector('button')!.textContent).toBe('Done')
 }finally{rect.mockRestore();document.body.innerHTML=''}
})
it('rejects file/data/javascript URLs and embedded credentials',()=>{
 for(const url of ['file:///etc/passwd','javascript:alert(1)','data:text/html,test','https://user:secret@example.com'])expect(()=>browserUrl(url)).toThrow()
 expect(browserUrl('http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080/')
})
