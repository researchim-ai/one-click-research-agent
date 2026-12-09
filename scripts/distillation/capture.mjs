/** Request callbacks retain this scope, never a mutable global episode buffer. */
export function captureScope(id,phase='initial',initial=[]) {
 const controller=new AbortController(),requests=[...initial]
 let active=true
 return {id,phase,requests,signal:controller.signal,
  get active(){return active},
  commit(request){if(!active)return false;requests.push({...request,capture_case_id:id});return true},
  close(){active=false;controller.abort(new Error('Episode capture closed'))},
 }
}
