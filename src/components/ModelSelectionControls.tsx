import type { SelectionMode } from '../../model-selection'

export function ModelSelectionControls({modelMode,contextMode,onChange,language,problem,unknownMemory}:{
  modelMode:SelectionMode;contextMode:SelectionMode
  onChange:(model:SelectionMode,context:SelectionMode)=>void
  language:'ru'|'en';problem?:boolean;unknownMemory?:boolean
}) {
  const ru=language==='ru'
  return <div className="space-y-2 mb-4 text-xs text-zinc-400">
    <label className="flex items-center gap-2"><input type="checkbox" checked={modelMode==='auto'} onChange={e=>onChange(e.target.checked?'auto':'manual',contextMode)}/>{ru?'Подбирать модель автоматически':'Choose the model automatically'}</label>
    <label className="flex items-center gap-2"><input type="checkbox" checked={contextMode==='auto'} onChange={e=>onChange(modelMode,e.target.checked?'auto':'manual')}/>{ru?'Стартовый контекст автоматически (до 32К)':'Automatic starting context (up to 32K)'}</label>
    <p>{ru?'Рекомендация рассчитана по доступной памяти. Скорость на этом устройстве ещё не измерена. Выбор модели или контекста вручную отключает соответствующую автоматику.':'Memory-based estimate; speed on this device has not been measured. Selecting a model or context manually disables that automatic setting.'}</p>
    {unknownMemory&&<p>{ru?'Тип памяти GPU не подтверждён: RAM и видеопамять консервативно считаются одним пулом.':'GPU memory type is unconfirmed: RAM and GPU memory are conservatively budgeted as one pool.'}</p>}
    {problem&&<p role="alert" className="text-amber-300">{ru?'Выбранная модель или контекст не помещаются по текущей оценке памяти. Освободите память, измените выбор или включите автоподбор.':'The selected model or context exceeds the current memory estimate. Free memory, change the selection, or enable automatic selection.'}</p>}
  </div>
}
