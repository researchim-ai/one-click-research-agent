export const MEMORY_PRESSURE_BLOCKED = '[GPU_MEMORY_PRESSURE_BLOCKED]'
export const MEMORY_RECOVERY_NOT_READY = '[GPU_MEMORY_RECOVERY_NOT_READY]'

export function gpuMemoryRecoveryText(message: string, language: 'ru' | 'en'): string {
  const ru = language === 'ru'
  if (message.includes(MEMORY_PRESSURE_BLOCKED)) {
    const observed = message.match(/free VRAM (\d+) MiB/)
    const detail = observed ? (ru ? ` Тогда оставалось ${observed[1]} МиБ.` : ` Only ${observed[1]} MiB remained then.`) : ''
    return ru
      ? `Предыдущий запуск остановился из-за ошибки памяти.${detail} При обычном повторе запуска состояние GPU будет проверено заново.`
      : `A previous run stopped with a memory failure.${detail} A normal retry will check the GPU again.`
  }
  if (message.includes(MEMORY_RECOVERY_NOT_READY)) {
    const observed = message.match(/GPU (\d+): free VRAM (\d+) MiB/)
    if (observed) return ru
      ? `GPU ${observed[1]} сообщила о ${observed[2]} МиБ свободной памяти. Повторите запуск для новой проверки состояния; при необходимости освободите память или уменьшите контекст. Веса модели сохраняются.`
      : `GPU ${observed[1]} reported ${observed[2]} MiB of free memory. Retry to recheck its state; free memory or reduce context if necessary. Model files are preserved.`
    return ru
      ? 'Выбранная GPU пока не готова к запуску: не удалось подтвердить свободную видеопамять и нормальную температуру. Проверьте доступность драйвера и занятость GPU, затем повторите запуск. Веса модели сохраняются.'
      : 'The selected GPU is not ready: free memory and a normal temperature could not be confirmed. Check the driver and GPU usage, then try again. Model files are preserved.'
  }
  return message
}
