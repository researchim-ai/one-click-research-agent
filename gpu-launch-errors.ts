export const MEMORY_PRESSURE_BLOCKED = '[GPU_MEMORY_PRESSURE_BLOCKED]'
export const MEMORY_RECOVERY_NOT_READY = '[GPU_MEMORY_RECOVERY_NOT_READY]'

export function gpuMemoryRecoveryText(message: string, language: 'ru' | 'en'): string {
  const ru = language === 'ru'
  if (message.includes(MEMORY_PRESSURE_BLOCKED)) {
    const observed = message.match(/free VRAM (\d+) MiB/)
    const detail = observed ? (ru ? ` Тогда оставалось ${observed[1]} МиБ.` : ` Only ${observed[1]} MiB remained then.`) : ''
    return ru
      ? `Предыдущий запуск остановился из-за низкого резерва видеопамяти.${detail} При обычном повторе запуска состояние GPU будет проверено заново.`
      : `A previous run stopped because free GPU memory was low.${detail} A normal retry will check the GPU again.`
  }
  if (message.includes(MEMORY_RECOVERY_NOT_READY)) {
    const observed = message.match(/GPU (\d+): free VRAM (\d+) MiB/)
    if (observed) return ru
      ? `На GPU ${observed[1]} сейчас свободно ${observed[2]} МиБ; для повторного запуска нужен резерв 2 ГиБ. Закройте другие программы, использующие GPU, или выберите другую карту/меньший контекст и повторите запуск. Веса модели сохраняются.`
      : `GPU ${observed[1]} currently has ${observed[2]} MiB free; retrying requires a 2 GiB reserve. Close other GPU applications, or select another GPU / a smaller context, and try again. Model files are preserved.`
    return ru
      ? 'Выбранная GPU пока не готова к запуску: не удалось подтвердить свободную видеопамять и нормальную температуру. Проверьте доступность драйвера и занятость GPU, затем повторите запуск. Веса модели сохраняются.'
      : 'The selected GPU is not ready: free memory and a normal temperature could not be confirmed. Check the driver and GPU usage, then try again. Model files are preserved.'
  }
  return message
}
