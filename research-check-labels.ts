const checks: Record<string, [string, string]> = {
  nonempty_evidence: ['Наличие доказательств', 'Nonempty evidence'],
  allowed_search_sources: ['Разрешённые источники поиска', 'Allowed search sources'],
  full_text_artifact_integrity: ['Доступность сохранённых текстов', 'Saved full-text integrity'],
  high_priority_availability: ['Доступность важных источников', 'Priority source availability'],
  unread_top_sources: ['Чтение ключевых источников', 'Key source reads'],
  evidence_to_corpus_linkage: ['Связь доказательств с источниками', 'Evidence source linkage'],
  date_range_compliance: ['Соблюдение периода поиска', 'Search date range'],
  noise_ratio: ['Качество отбора источников', 'Source selection quality'],
  source_coverage: ['Достаточность источников', 'Source coverage'],
  evidence_coverage: ['Покрытие доказательствами', 'Evidence coverage'],
  claim_support: ['Подтверждение утверждений', 'Claim support'],
  plan_progress: ['Выполнение плана', 'Plan progress'],
  recency: ['Актуальность источников', 'Source recency'],
  selected_corpus_minimum: ['Количество отобранных источников', 'Selected source count'],
  review_source_coverage: ['Обзорные публикации', 'Review sources'],
  topical_precision: ['Соответствие источников теме', 'Topical relevance'],
  full_text_coverage: ['Прочитанные полные тексты', 'Full-text reads'],
  evidence_traceability: ['Прослеживаемость доказательств', 'Evidence traceability'],
  evidence_quote_integrity: ['Точность цитат', 'Quote integrity'],
  plan_section_coverage: ['Покрытие разделов плана', 'Plan section coverage'],
  selected_evidence_coverage: ['Доказательства по выбранным источникам', 'Selected source evidence'],
  final_report_structure: ['Структура отчёта', 'Report structure'],
  report_citation_coverage: ['Ссылки в отчёте', 'Report citations'],
}

export function researchCheckLabel(id: string, language: 'ru' | 'en'): string {
  return checks[id]?.[language === 'ru' ? 0 : 1] ?? (language === 'ru' ? 'Дополнительная проверка' : 'Additional check')
}
