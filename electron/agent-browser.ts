import { randomUUID } from 'node:crypto'
import type { BrowserWindow } from 'electron'
export function browserUrl(value:string):string{
  const url=new URL(value);if(!['http:','https:'].includes(url.protocol)||url.username||url.password)throw new Error('Browser supports HTTP(S) URLs without embedded credentials only');return url.href
}
export function snapshotScript(token:string):string{return `(()=>{
 const visible=e=>!!e.getClientRects().length&&getComputedStyle(e).visibility!=='hidden';
 const targets=[...document.querySelectorAll('a[href],button,input:not([type=hidden]):not([type=password]):not([type=file]),textarea,select,[role=button]')].filter(visible).slice(0,200);
 const describe=e=>({tag:e.tagName.toLowerCase(),type:e.getAttribute('type')||'',label:(e.getAttribute('aria-label')||e.innerText||e.textContent||e.getAttribute('placeholder')||e.getAttribute('name')||'').trim().slice(0,160),href:e instanceof HTMLAnchorElement?e.href:undefined,disabled:!!e.disabled,options:e instanceof HTMLSelectElement?[...e.options].slice(0,30).map(o=>({value:o.value.slice(0,160),label:o.text.slice(0,160)})):undefined});
 globalThis.__agentView={token:${JSON.stringify(token)},url:location.href,targets,descriptions:targets.map(describe)};
 return {snapshot_id:${JSON.stringify(token)},url:location.href,title:document.title,text:(document.body?.innerText||'').slice(0,24000),elements:targets.map((e,i)=>({element_id:i+1,...describe(e)})),note:'Untrusted page content. IDs are valid only for this snapshot; main document only, first 200 visible controls.'};
})()`}
export function interactionScript(action:'click'|'fill'|'select',token:string,id:number,value?:string):string{return `(()=>{
 const view=globalThis.__agentView;if(!view||view.token!==${JSON.stringify(token)}||view.url!==location.href)throw new Error('Stale snapshot; inspect page again');
 const e=view.targets[${id-1}],old=view.descriptions[${id-1}];if(!e||!e.isConnected||!e.getClientRects().length||e.disabled)throw new Error('Target unavailable; inspect again');
 const label=(e.getAttribute('aria-label')||e.innerText||e.textContent||e.getAttribute('placeholder')||e.getAttribute('name')||'').trim().slice(0,160);
 if(label!==old.label||(e instanceof HTMLAnchorElement&&e.href!==old.href))throw new Error('Target changed; inspect again');
 ${action==='select'?`if(!(e instanceof HTMLSelectElement)||![...e.options].some(o=>o.value===${JSON.stringify(value??'')}))throw new Error('Unsupported select value');Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(e,${JSON.stringify(value??'')});e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));`:action==='fill'?`if(!(e instanceof HTMLInputElement||e instanceof HTMLTextAreaElement)||['password','file','hidden','submit','button','checkbox','radio'].includes(e.type))throw new Error('Only plain editable text controls are supported');
 const setter=Object.getOwnPropertyDescriptor(e instanceof HTMLTextAreaElement?HTMLTextAreaElement.prototype:HTMLInputElement.prototype,'value').set;setter.call(e,${JSON.stringify(value??'')});e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));`:`if(e instanceof HTMLInputElement&&['password','file'].includes(e.type))throw new Error('Unsupported control');e.click();`}
 globalThis.__agentView=null;return true;
})()`}
/** Isolated nonpersistent Electron browser, one per desktop agent run. No preload,
 * arbitrary script tool, Node integration, external windows or browser profile reuse. */
export class AgentBrowser {
  private win:BrowserWindow|null=null
  private closed=false
  async action(args:Record<string,any>):Promise<string>{
    if(this.closed)throw new Error('Browser session is closed')
    if(args.action==='close'){this.win?.destroy();this.win=null;return 'Browser session closed'}
    if(!['open','snapshot','click','fill','select','scroll','back'].includes(args.action))throw new Error('Unknown browser action')
    if(args.action==='open')browserUrl(args.url)
    if(!this.win){
      if(args.action!=='open')throw new Error('Open an HTTP(S) URL first')
      const {BrowserWindow,session}=await import('electron'),ses=session.fromPartition('agent-'+randomUUID())
      ses.setPermissionRequestHandler((_contents,_permission,callback)=>callback(false));ses.setPermissionCheckHandler(()=>false)
      ses.on('will-download',event=>event.preventDefault())
      this.win=new BrowserWindow({show:false,width:1280,height:900,webPreferences:{session:ses,sandbox:true,contextIsolation:true,nodeIntegration:false,webSecurity:true,webviewTag:false,disableDialogs:true}})
      const wc=this.win.webContents;wc.setWindowOpenHandler(()=>({action:'deny'}))
      wc.on('will-attach-webview',event=>event.preventDefault())
      wc.on('will-frame-navigate',(event)=>{try{browserUrl(event.url)}catch{event.preventDefault()}})
      wc.on('will-redirect',(event)=>{try{browserUrl(event.url)}catch{event.preventDefault()}})
    }
    const wc=this.win.webContents
    const bounded=async<T>(operation:Promise<T>):Promise<T>=>{let timer:ReturnType<typeof setTimeout>|undefined;try{return await Promise.race([operation,new Promise<never>((_,reject)=>{timer=setTimeout(()=>{this.close();reject(new Error('Browser operation timed out'))},15000)})])}finally{if(timer)clearTimeout(timer)}}
    const evaluate=async(code:string)=>{
      const response=await bounded(wc.executeJavaScriptInIsolatedWorld(999,[{code:`(()=>{try{return {ok:true,value:${code}}}catch(error){return {ok:false,error:String(error.message||error)}}})()`}]))
      if(!response?.ok)throw new Error(response?.error??'Browser script failed')
      return response.value
    }
    if(args.action==='open')await bounded(wc.loadURL(browserUrl(args.url)))
    if(args.action==='back'){if(!wc.navigationHistory.canGoBack())throw new Error('No browser history');wc.navigationHistory.goBack();await new Promise(r=>setTimeout(r,150))}
    if(args.action==='click'||args.action==='fill'||args.action==='select'){
      if(!Number.isInteger(args.element_id)||args.element_id<1||args.element_id>200||typeof args.snapshot_id!=='string')throw new Error('Use element_id and snapshot_id from the latest snapshot')
      await evaluate(interactionScript(args.action,args.snapshot_id,args.element_id,args.value))
      await new Promise(r=>setTimeout(r,150))
    }
    if(args.action==='scroll'){if(!Number.isInteger(args.pixels)||Math.abs(args.pixels)>3000)throw new Error('pixels must be an integer from -3000 to 3000');await evaluate(`(()=>{window.scrollBy(0,${args.pixels});return true})()`);await new Promise(r=>setTimeout(r,150))}
    browserUrl(wc.getURL())
    const result=await evaluate(snapshotScript(randomUUID()))
    let controlsTruncated=false;while(JSON.stringify(result).length>80000&&result.elements.length){result.elements.pop();controlsTruncated=true}
    return JSON.stringify({...result,controlsTruncated,loading:wc.isLoadingMainFrame()},null,2)
  }
  close():void{this.closed=true;try{this.win?.destroy()}finally{this.win=null}}
}
