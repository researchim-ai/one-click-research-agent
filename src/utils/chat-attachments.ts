import type { ChatAttachment, ChatAttachmentResult } from '../../electron/chat-attachments'

export function attachmentError(code: ChatAttachmentResult['error'], language: 'ru' | 'en'): string {
  const ru = language === 'ru'
  switch (code) {
    case 'outside_workspace': return ru ? 'Файл находится за пределами проекта. Добавьте копию в рабочую папку.' : 'File is outside the project. Add a copy to the workspace.'
    case 'not_file': return ru ? 'Выберите обычный файл.' : 'Select a regular file.'
    case 'unsupported': return ru ? 'Формат или кодировка не поддерживается. Используйте текст UTF-8, PDF или DOCX.' : 'Format or encoding is not supported. Use UTF-8 text, PDF or DOCX.'
    case 'too_large': return ru ? 'Файл больше 32 МиБ. Разделите его на части.' : 'File exceeds 32 MiB. Split it into smaller parts.'
    default: return ru ? 'Не удалось получить доступ к файлу. Проверьте путь и права чтения.' : 'Cannot access the file. Check its path and read permissions.'
  }
}

export function attachmentPrompt(files: ChatAttachment[], language: 'ru' | 'en'): string {
  if (!files.length) return ''
  const manifest = JSON.stringify(files, null, 2)
  return language === 'ru'
    ? `Материалы проекта (ссылки, содержимое ещё не прочитано):\n${manifest}\nПрочитай нужные материалы инструментами перед выводами. Для read_file начни с offset=1, limit=120 и продолжай по мере необходимости; PDF/DOCX разбирай parse_document (при необходимости найди его через discover_tools). Не считай добавленный файл прочитанным; явно сообщай о неполном чтении, ошибках и недостающих данных. Для сравнения всех материалов учти каждый файл.\n\n`
    : `Project materials (references; contents have not been read):\n${manifest}\nRead relevant materials with tools before drawing conclusions. For read_file start with offset=1, limit=120 and continue as needed; use parse_document for PDF/DOCX (discover it with discover_tools if needed). An attached file is not a read file; report incomplete reading, errors and missing data explicitly. Account for every file when asked to compare all materials.\n\n`
}
