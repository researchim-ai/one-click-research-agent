export function ModelSelectionControls({language,problem,unknownMemory,unavailableModel}:{
  language:'ru'|'en';problem?:boolean;unknownMemory?:boolean;unavailableModel?:boolean
}) {
  const ru=language==='ru'
  return <div className="space-y-2 mb-4 text-xs text-zinc-400">
    <p>{ru?'По умолчанию — контекст 128К, если хватает памяти. Модель и контекст можно изменить ниже.':'The default context is 128K when memory permits. You can change the model and context below.'}</p>
    {unknownMemory&&<p>{ru?'Тип памяти GPU не подтверждён: RAM и видеопамять консервативно считаются одним пулом.':'GPU memory type is unconfirmed: RAM and GPU memory are conservatively budgeted as one pool.'}</p>}
    {unavailableModel?<p role="alert" className="text-amber-300">{ru?'Ранее выбранная модель больше не входит в каталог. Выберите доступную модель.':'The previously selected model is no longer in the catalog. Choose an available model.'}</p>:problem&&<p role="alert" className="text-amber-300">{ru?'Для выбранной модели и контекста недостаточно доступной памяти. Выберите другое квантование или уменьшите контекст.':'There is not enough available memory for this model and context. Choose another quantization or reduce the context.'}</p>}
  </div>
}
