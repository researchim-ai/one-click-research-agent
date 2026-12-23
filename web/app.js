const $ = s=>document.querySelector(s)
const all = s=>Array.from(document.querySelectorAll(s))
const repo = 'https://github.com/researchim-ai/one-click-research-agent'
const paths = {
  download:'M12 3v12m-5-5 5 5 5-5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4',
  globe:'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M2 12h20M12 2c-5.5 4-5.5 16 0 20 5.5-4 5.5-16 0-20',
  external:'M6 18 18 6M6 6h12v12',chevron:'m6 9 6 6 6-6',right:'M5 12h14m-6-6 6 6-6 6',left:'M19 12H5m6-6-6 6 6 6',up:'M12 19V5m-6 6 6-6 6 6',
  menu:'M3 6h18M3 12h18M3 18h18',close:'M5 5l14 14M19 5 5 19',
  expand:'M9 4H4v5m11-5h5v5M4 15v5h5m6 0h5v-5',
  play:'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M10 8l6 4-6 4z',
  chat:'M20 3H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h2v3l5-3h9a2 2 0 0 0 2-2V5a2 2 0 0 0-2-2ZM7 9h10M7 13h6',
  search:'M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0M16 16l5.5 5.5',
  code:'M7 6l-6 6 6 6m10-12 6 6-6 6M14 3l-4 18',
  file:'M14 2H5v20h14V7l-5-5v6h5M9 12h6m-6 4h6',
  book:'M12 6Q8 3 2 4v15q6-1 10 2 4-3 10-2V4q-6-1-10 2v15',
  flask:'M8 3h8m-6 0v7L4 19q-1 2 1 2h14q2 0 1-2l-6-9V3M7 15h10',
  shield:'M12 2 3 6q0 12 9 16 9-4 9-16ZM8 12l3 3 5-6',
  linux:'M6 15c0-4 2-5 2-9a4 4 0 1 1 8 0c0 3 4 6 3 10M8 8l4 2 4-2M10.5 6h.1m3 0h.1M6 14l-4 4 1 3 6 1 1-2-4-6zm12 0 4 4-1 3-6 1-1-2 4-6zM10 20h4'
}
const solid={
  windows:'M1 4l9-1.3V11H1zm10.5-1.5L23 1v10H11.5zM1 12.5h9v8.3l-9-1.3zm10.5 0H23V23l-11.5-1.8z',
  apple:'M17 0c.2 2.8-2.2 5.5-5 5.5C11.8 2.9 14.2.3 17 0Zm4.7 17.4c-.5 1.5-2.7 6.1-5.2 6.1-1.5 0-2.3-1-4.3-1s-2.9 1-4.3 1C5 23.5 2 17.3 2 12.8 2 8.7 4.7 6 8.1 6c1.7 0 3 1.1 4.2 1.1 1.1 0 3-1.3 4.9-1.2 1.8.1 3.6.8 4.7 2.4-4.2 2.5-3.7 7.2-.2 9.1Z',
  github:'M12 .5a12 12 0 0 0-3.8 23.4c.6.1.8-.2.8-.6V21c-3.4.7-4.1-1.4-4.1-1.4-.5-1.4-1.3-1.8-1.3-1.8-1.1-.7.1-.7.1-.7 1.2.1 1.8 1.2 1.8 1.2 1.1 1.9 2.8 1.4 3.5 1.1.1-.8.4-1.4.8-1.7-2.7-.3-5.5-1.3-5.5-6a4.7 4.7 0 0 1 1.2-3.2c-.1-.3-.5-1.5.1-3.2 0 0 1-.3 3.3 1.2a11 11 0 0 1 6.2 0C17.4 5 18.4 5.3 18.4 5.3c.6 1.7.2 2.9.1 3.2a4.7 4.7 0 0 1 1.2 3.2c0 4.7-2.8 5.7-5.5 6 .5.4.8 1.1.8 2.2v3.4c0 .4.2.7.8.6A12 12 0 0 0 12 .5Z'
}
function svg(key){
  return `<svg aria-hidden="true" viewBox="0 0 24 24" fill="${solid[key]?'currentColor':'none'}" stroke="${solid[key]?'none':'currentColor'}" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="${solid[key]||paths[key]}"/></svg>`
}
all('i[data-icon]').forEach(i=>i.innerHTML=svg(i.dataset.icon))

const slides = [
  ['setup-current','shield','Запуск','Setup','Выберите модель, настройте поиск и запустите локальный сервер.','Choose a model, configure search and start the local server.'],
  ['workspace-agent','chat','Агент','Agent','Откройте проект и опишите задачу. Результат появится рядом с диалогом.','Open a project and describe your task. See the result alongside the conversation.'],
  ['deep-research-progress','search','Исследование','Research','Уточните план исследования и следите за отбором источников.','Refine your research plan and follow the selection of sources.'],
  ['research-report','file','Отчёт','Report','Изучите выводы, проверьте ссылки и откройте материалы исследования.','Review the findings, check citations and explore the research files.'],
  ['workspace-editor','code','Редактор','Editor','Перейдите в редактор, чтобы проверить изменения в коде и продолжить работу с агентом.','Switch to the editor to review code changes and continue working with the agent.']
]
let en=false, selected=1, current=0
const tr=(ru,eng)=>en?eng:ru
const tour=$('#tour'), download=$('#download')
function select(index){
  selected=index
  const slide=slides[index]
  $('#shot').src='assets/'+slide[0]+'.png'
  $('#shot').alt=slide[en?5:4]
  all('.tabs button').forEach((el,i)=>el.setAttribute('aria-pressed',String(i===index-1)))
}
function show(index){
  current=(index+slides.length)%slides.length
  zoom(false)
  const slide=slides[current]
  $('#slide').src='assets/'+slide[0]+'.png'
  $('#slide').alt=slide[en?3:2]
  $('#step').textContent=slide[en?3:2]
  $('.caption p').textContent=slide[en?5:4]
  $('.controls span').textContent=(current+1)+' / '+slides.length
  if(!tour.open)tour.showModal()
}
$('#expand').onclick=$('[data-zoom]').onclick=()=>show(selected)
$('[data-tour]').onclick=()=>show(0)
$('#prev').onclick=()=>show(current-1)
$('#next').onclick=()=>show(current+1)
tour.onkeydown=e=>{
  if(e.key==='ArrowRight')show(current+1)
  if(e.key==='ArrowLeft')show(current-1)
}
all('dialog').forEach(d=>{
  d.querySelector('.close').onclick=()=>d.close()
  d.onclick=e=>{
    const rect=d.getBoundingClientRect()
    if(e.target===d && (e.clientX<rect.left || e.clientX>rect.right || e.clientY<rect.top || e.clientY>rect.bottom))d.close()
  }
})
const platforms=[['windows','Windows'],['apple','macOS'],['linux','Linux']]
let platform=/Win/.test(navigator.platform)?0:/Mac/.test(navigator.platform)?1:2
// Keep a verified fallback if GitHub is unreachable or rate limited.
let version='0.1.14'
const types=[
  [['x64-setup.exe','x64 · Установщик','x64 · Installer'],['x64-portable.exe','x64 · Portable'],['arm64-setup.exe','ARM64 · Установщик','ARM64 · Installer']],
  [['arm64.dmg','Apple Silicon · DMG'],['arm64.zip','Apple Silicon · ZIP']],
  [['x86_64.AppImage','x64 · AppImage'],['amd64.deb','x64 · DEB'],['x64.tar.gz','x64 · TAR.GZ'],['arm64.AppImage','ARM64 · AppImage'],['arm64.deb','ARM64 · DEB'],['arm64.tar.gz','ARM64 · TAR.GZ']]
]
let available=null
function renderDownloads(){
  all('[data-version]').forEach(label=>label.textContent='v'+version)
  $('.version').href=repo+'/releases/tag/v'+version
  all('.systems button').forEach((b,i)=>b.setAttribute('aria-pressed',String(i===platform)))
  $('.files').replaceChildren()
  for (const [suffix,ru,eng] of types[platform]){
    const name='one-click-research-agent-'+version+'-'+suffix
    if(available&&!available.has(name))continue
    const a=document.createElement('a')
    a.href=repo+'/releases/download/v'+version+'/'+name
    a.textContent=tr(ru,eng||ru)
    a.insertAdjacentHTML('beforeend','<i>'+svg('download')+'</i>')
    $('.files').append(a)
  }
  if(!$('.files').childElementCount)$('.files').textContent=tr('Для этой системы откройте список релизов.','Check all releases for this platform.')
}
platforms.forEach(([icon,name],i)=>{
  const button=document.createElement('button')
  button.innerHTML='<i>'+svg(icon)+'</i>'+name
  button.onclick=()=>{platform=i;renderDownloads()}
  $('.systems').append(button)
})
all('[data-download]').forEach(b=>b.onclick=()=>download.showModal())
function mobile(open){
  $('#nav').classList.toggle('open',open)
  $('#menu').setAttribute('aria-expanded',String(open))
  $('#menu i').innerHTML=svg(open?'close':'menu')
}
$('#menu').onclick=()=>mobile(!$('#nav').classList.contains('open'))
document.addEventListener('click',e=>{if(!e.composedPath().includes($('#menu')) && $('#nav').classList.contains('open'))mobile(false)})
document.addEventListener('keydown',e=>{if(e.key==='Escape')mobile(false)})
function translate(){
  document.documentElement.lang=en?'en':'ru'
  document.title='One-Click Research Agent — '+tr('локальный ИИ-агент для исследований','local AI agent for research')
  all('[data-en]').forEach(el=>{
    el.dataset.ru??=el.textContent
    el.textContent=tr(el.dataset.ru,el.dataset.en)
  })
  $('#lang span').textContent=en?'EN':'RU'
  $('#lang').setAttribute('aria-label',tr('Язык','Language'))
  $('#magnify').setAttribute('aria-label',tr('Изменить масштаб','Toggle zoom'))
  $('[data-doc]').href=repo+(en?'/blob/main/README_EN.md':'#readme')
  for(const [selector,ru,eng] of [['#menu','Меню','Menu'],['#workspace','Интерфейс','Interface'],['#expand','Развернуть','Expand'],['.close','Закрыть','Close'],['#prev','Назад','Back'],['#next','Далее','Next']]){
    all(selector).forEach(el=>el.setAttribute('aria-label',tr(ru,eng)))
  }
  $('.tabs').replaceChildren()
  slides.slice(1).forEach((slide,i)=>{
    const button=document.createElement('button')
    button.innerHTML='<i>'+svg(slide[1])+'</i>'+slide[en?3:2]
    button.onclick=()=>select(i+1)
    $('.tabs').append(button)
  })
  select(selected)
  renderDownloads()
}
function zoom(active){
  const view=$('.view')
  view.classList.toggle('zoom',active)
  $('#magnify').setAttribute('aria-pressed',String(active))
  view.scrollLeft=view.scrollTop=0
}
$('#magnify').onclick=()=>zoom(!$('.view').classList.contains('zoom'))
function languages(open){
  $('#languages').hidden=!open
  $('#lang').setAttribute('aria-expanded',String(open))
}
$('#lang').onclick=()=>languages($('#languages').hidden)
all('#languages button').forEach(button=>button.onclick=()=>{
  en=button.lang==='en'
  try {localStorage.setItem('language',button.lang)}catch{}
  translate()
  languages(false)
  $('#lang').focus()
})
document.addEventListener('keydown',e=>{if(e.key==='Escape')languages(false)})
document.addEventListener('click',e=>{if(!e.target.closest('.locale'))languages(false)})
document.addEventListener('focusin',e=>{if(!e.target.closest('.locale'))languages(false)})
try {en=localStorage.getItem('language')==='en'}catch{}
translate()
fetch('https://api.github.com/repos/researchim-ai/one-click-research-agent/releases/latest',{referrerPolicy:'no-referrer'})
  .then(r=>r.ok?r.json():null).then(release=>{
    if(!/^v\d+\.\d+\.\d+$/.test(release?.tag_name))return
    const next=release.tag_name.slice(1)
    const assets=new Set(release.assets.map(a=>a.name))
    if(!types.flat().some(([suffix])=>assets.has('one-click-research-agent-'+next+'-'+suffix)))return
    available=assets
    version=next
    renderDownloads()
  }).catch(()=>{})
