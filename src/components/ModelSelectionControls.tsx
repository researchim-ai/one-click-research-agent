import type { PagingStatus } from '../../electron/types'
import {useId, useLayoutEffect, useRef, useState} from 'react'
import {createPortal} from 'react-dom'

export function ModelSelectionControls({language,problem,unknownMemory,unavailableModel,invalidContext}:{
  language:'ru'|'en';problem?:boolean;unknownMemory?:boolean;unavailableModel?:boolean;invalidContext?:boolean
}) {
  const ru=language==='ru'
  return <div className="space-y-2 mb-4 text-xs text-zinc-400">
    <p>{ru?'По умолчанию — контекст 128К, если хватает памяти. Модель и контекст можно изменить ниже.':'The default context is 128K when memory permits. You can change the model and context below.'}</p>
    {unknownMemory&&<p>{ru?'Тип памяти GPU не подтверждён: RAM и видеопамять консервативно считаются одним пулом.':'GPU memory type is unconfirmed: RAM and GPU memory are conservatively budgeted as one pool.'}</p>}
    {unavailableModel?<p role="alert" className="text-amber-300">{ru?'Ранее выбранная модель больше не входит в каталог. Выберите доступную модель.':'The previously selected model is no longer in the catalog. Choose an available model.'}</p>:invalidContext?<p role="alert" className="text-amber-300">{ru?'Выбранный контекст выходит за пределы модели. Выберите размер из доступного списка.':'The selected context is outside the model limits. Choose a size from the available list.'}</p>:problem&&<p role="alert" className="text-amber-300">{ru?'Расчёт памяти приблизительный и не подтвердил размещение этого профиля. Запуск разрешён — движок попробует разместить модель в GPU и RAM.':'The approximate memory estimate could not confirm this profile. Launch is allowed; the engine will attempt GPU/RAM placement.'}</p>}
  </div>
}

export function Qwen4MemoryControl({language,enabled,onChange,pagingStatus,compact,availableRamMb,context}:{
  availableRamMb?:number;context?:number
  compact?:boolean
  language:'ru'|'en';enabled:boolean;onChange:(enabled:boolean)=>void;pagingStatus?:PagingStatus
}) {
  const ru=language==='ru'
  if(compact) {
    const ram = availableRamMb != null && Number.isFinite(availableRamMb) && availableRamMb >= 0
      ? (availableRamMb / 1024).toLocaleString(ru?'ru':'en',{maximumFractionDigits:1}) : null
    const low = ram !== null && availableRamMb! < 8192
    return <p className="my-3 border-l-2 border-blue-500 pl-3 text-xs leading-5 text-zinc-300">
      <strong className="block text-zinc-100">{ru?'SSD / NVMe · автоматический режим':'SSD / NVMe · automatic'}</strong>
      {ram !== null && (ru ? `Доступно ${ram} ГиБ ОЗУ. ` : `${ram} GiB RAM available. `)}
      {low ? (ru ? 'При нехватке ОЗУ сервер повторно читает веса с диска. Закройте лишние приложения, чтобы ускорить обработку.'
        : 'Low RAM forces repeated disk reads. Close unused apps for faster processing.')
        : (ru?'Сервер использует свободную видеопамять с запасом для экрана. Храните модель на NVMe для ускорения загрузки весов.'
        :'The server uses available VRAM with display headroom. Store the model on NVMe for faster weight loading.')}
      {low && context != null && context > 32768 && (ru
        ? ' Если задаче хватает 16–32К, меньшее окно может ускорить ответы.'
        : ' If the task fits in 16–32K, a smaller window may improve response speed.')}
    </p>
  }
  if (pagingStatus !== 'ready') {
    const reason = pagingStatus === 'unsupported'
      ? (ru ? 'Движок не подтвердил поддержку отложенной загрузки и автоподбора памяти.' : 'The engine could not confirm lazy loading and GPU fitting support.')
      : pagingStatus === 'pending' || !pagingStatus
        ? (ru ? 'Поддержка SSD будет проверена после установки движка.' : 'SSD support will be checked after engine installation.')
        : pagingStatus === 'no-device'
          ? (ru ? 'Не обнаружена доступная видеокарта CUDA.' : 'No CUDA device is available.')
          : (ru ? `Установлен движок ${pagingStatus.toUpperCase()} без CUDA.` : `The installed ${pagingStatus.toUpperCase()} engine lacks CUDA.`)
    return <div role="status" className="my-3 rounded-lg border border-zinc-700/60 p-3 text-sm">
      <label className="flex items-center gap-3 text-zinc-400">
        <input type="checkbox" disabled checked={false} readOnly/>
        {ru?'Экономить видеопамять · SSD / NVMe':'Save GPU memory · SSD / NVMe'}
      </label>
      <p className={enabled?'mt-1 text-xs text-amber-300':'mt-1 text-xs text-zinc-400'}>
        {reason} {enabled && (ru
          ? 'При запуске без поддержки SSD размещение будет автоматическим, без ограничения видеопамяти.'
          : 'Without SSD support, launch uses automatic placement without a VRAM cap.')}
      </p>
    </div>
  }
  return <div className="my-3 rounded-lg border border-zinc-700/60 p-3 text-sm">
    <div className="flex items-center gap-1">
      <label className="flex cursor-pointer items-center gap-3 font-medium">
        <input type="checkbox" className="accent-blue-500" checked={enabled} onChange={event=>onChange(event.target.checked)}/>
        {ru?'Экономить видеопамять · SSD / NVMe':'Save GPU memory · SSD / NVMe'}
      </label>
      <MemoryHelp ru={ru}/>
    </div>
    <p className="mt-1 text-xs leading-5 text-zinc-400">{enabled
      ? (ru ? 'Цель — около 6,25 ГиБ VRAM. Генерация может замедлиться.' : 'Targets about 6.25 GiB of VRAM. Generation may slow down.')
      : (ru ? 'CUDA · Для скорости оставьте выключенным. Сервер уже подгружает веса с диска по мере необходимости.' : 'CUDA · Leave off for speed. The server already reads weights from disk on demand.')}</p>
  </div>
}

function MemoryHelp({ru}:{ru:boolean}) {
  const id = useId()
  const anchor = useRef<HTMLButtonElement>(null)
  const tip = useRef<HTMLDivElement>(null)
  const [mode,setMode] = useState<'closed'|'preview'|'pinned'>('closed')
  const open = mode !== 'closed'
  const preview = () => setMode(current=>current==='closed'?'preview':current)
  useLayoutEffect(()=>{
    if(!open)return
    const button=anchor.current!, panel=tip.current!
    const place=()=>{
      const rect=button.getBoundingClientRect()
      const below=window.innerHeight-rect.bottom
      const above=rect.top>below
      panel.style.left=Math.max(8,Math.min(rect.left+rect.width/2-panel.offsetWidth/2,window.innerWidth-panel.offsetWidth-8))+'px'
      panel.style.top=above?'auto':rect.bottom+'px'
      panel.style.bottom=above?window.innerHeight-rect.top+'px':'auto'
      panel.style.maxHeight=Math.max(0,(above?rect.top:below)-8)+'px'
    }
    const dismiss=(e:PointerEvent)=>{
      if(!button.contains(e.target as Node)&&!panel.contains(e.target as Node))setMode('closed')
    }
    const escape=(e:KeyboardEvent)=>{
      if(e.key==='Escape'){e.stopPropagation();setMode('closed')}
    }
    place()
    window.addEventListener('resize',place)
    window.addEventListener('scroll',place,true)
    window.addEventListener('pointerdown',dismiss,true)
    window.addEventListener('keydown',escape,true)
    return ()=>{
      window.removeEventListener('resize',place)
      window.removeEventListener('scroll',place,true)
      window.removeEventListener('pointerdown',dismiss,true)
      window.removeEventListener('keydown',escape,true)
    }
  },[open])
  return <span className="inline-flex" onMouseEnter={preview} onMouseLeave={()=>setMode(current=>current==='preview'?'closed':current)}>
    <button type="button" ref={anchor} aria-label={ru?'Как работает экономия видеопамяти?':'How does GPU memory saving work?'}
      aria-describedby={open?id:undefined} aria-expanded={open}
      onFocus={preview} onBlur={()=>setMode('closed')}
      onClick={()=>setMode(current=>current==='pinned'?'closed':'pinned')}
      className="grid size-6 place-items-center rounded-full text-zinc-400 hover:text-zinc-100 focus-visible:outline-blue-400">
      <span aria-hidden="true" className="grid size-4 place-items-center rounded-full border border-current text-[11px] font-semibold leading-none">?</span>
    </button>
    {open && createPortal(<div id={id} role="tooltip" ref={tip}
      className="fixed z-[9999] w-[340px] max-w-[calc(100vw-16px)] overflow-y-auto py-1">
      <div className="space-y-2 rounded-xl border border-zinc-700 bg-zinc-900 p-4 text-xs leading-relaxed text-zinc-300 shadow-xl">
        <strong className="text-sm text-zinc-100">{ru?'Когда включать этот режим':'When to use this mode'}</strong>
        <p>{ru?'Включите, если хотите оставить больше видеопамяти для других программ. Для Qwen4 A3B сервер постарается занять около 6,25 ГиБ VRAM суммарно на всех выбранных GPU. Фактический расход может быть выше.':'Enable this to leave more GPU memory for other apps. For Qwen4 A3B the server targets about 6.25 GiB of VRAM across all selected GPUs. Actual usage can be higher.'}</p>
        <p>{ru?'Сервер читает часть весов по мере необходимости с диска, где лежит модель. Для лучшей скорости храните её на NVMe SSD. Приложение само файлы не переносит.':'The server reads some weights on demand from the drive holding the model. Store it on an NVMe SSD for best performance. The app does not move your files.'}</p>
        <p>{ru?'Система может занять больше оперативной памяти под кэш. Если важнее скорость ответа, оставьте режим выключенным. Сервер сам подберёт размещение весов.':'The system may use more RAM for caching. If speed matters most, leave this off for automatic weight placement.'}</p>
      </div>
    </div>,document.body)}
  </span>
}
