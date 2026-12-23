export function toolFailed(result?: string, failed?: boolean): boolean {
  if (failed === true) return true
  if (!result) return false
  const exit = result.match(/^Exit code:\s*(-?\d+)/i)
  return /^Error\b|^\[Denied|^File not found:/i.test(result) || (!!exit && Number(exit[1]) !== 0)
}
const labels: Record<string, [string, string]> = {
  start_job: ['Запуск задания', 'Starting job'], job_status: ['Проверка задания', 'Checking job'], list_jobs: ['Просмотр заданий', 'Listing jobs'], wait_job: ['Ожидание результата', 'Awaiting result'], cancel_job: ['Остановка задания', 'Canceling job'], compare_jobs: ['Сравнение экспериментов', 'Comparing experiments'],
  read_data: ['Просмотр данных', 'Inspecting data'], apply_patch: ['Пакет изменений', 'Batch changes'], project_memory: ['Память проекта', 'Project knowledge'], browser_action: ['Работа со страницей', 'Browsing page'],
  execute_command: ['Выполнение команды', 'Running command'], read_file: ['Чтение файла', 'Reading file'],
  write_file: ['Запись файла', 'Writing file'], edit_file: ['Изменение файла', 'Editing file'], append_file: ['Дополнение файла', 'Appending file'],
  list_directory: ['Просмотр папки', 'Browsing folder'], find_files: ['Поиск в проекте', 'Searching project'],
  create_directory: ['Создание папки', 'Creating folder'], delete_file: ['Удаление файла', 'Deleting file'],
  update_task: ['Обновление плана', 'Updating plan'], verify_task: ['Проверка результата', 'Verifying result'],
  record_experiment: ['Обновление эксперимента', 'Updating experiment'], discover_tools: ['Выбор инструментов', 'Selecting tools'],
  plan_research: ['Планирование исследования', 'Planning research'], record_evidence: ['Сохранение свидетельств', 'Recording evidence'],
  run_quality_gates: ['Проверка исследования', 'Checking research'], generate_evidence_report: ['Подготовка отчёта', 'Preparing report'],
  reflect: ['Анализ результатов', 'Reviewing results'], save_finding: ['Сохранение находки', 'Saving finding'], recall_findings: ['Поиск сохранённых находок', 'Recalling findings'],
  generate_report: ['Подготовка отчёта', 'Preparing report'], export_report: ['Экспорт отчёта', 'Exporting report'],
  download_arxiv_html: ['Загрузка статьи', 'Downloading article'], download_arxiv_pdf: ['Загрузка PDF', 'Downloading PDF'],
  parse_document: ['Разбор документа', 'Parsing document'], verify_sources: ['Проверка источников', 'Verifying sources'], smart_search: ['Поиск источников', 'Searching sources'],
  list_corpus: ['Просмотр источников', 'Browsing sources'], queue_full_text: ['Подготовка полных текстов', 'Queuing full texts'],
  audit_research_run: ['Аудит исследования', 'Auditing research'], screen_corpus: ['Отбор источников', 'Screening sources'],
  list_selected_corpus: ['Просмотр выбранных источников', 'Browsing selected sources'], reject_corpus_items: ['Исключение источников', 'Excluding sources'],
  assign_corpus_to_plan: ['Связь источников с планом', 'Mapping sources to plan'], select_full_text_batch: ['Выбор текстов для чтения', 'Selecting texts to read'],
  full_text_status: ['Проверка доступности текстов', 'Checking full texts'], get_references: ['Просмотр библиографии', 'Reading references'], get_citations: ['Поиск цитирующих работ', 'Finding citing papers'],
  list_evidence: ['Просмотр свидетельств', 'Browsing evidence'], evidence_matrix: ['Сопоставление свидетельств', 'Comparing evidence'],
  extract_evidence_from_corpus_item: ['Извлечение свидетельств', 'Extracting evidence'], extract_evidence_batch: ['Извлечение свидетельств', 'Extracting evidence'],
  evidence_coverage_by_plan: ['Проверка покрытия плана', 'Checking plan coverage'], repair_evidence_quotes: ['Проверка цитат', 'Checking quotes'], verify_claims: ['Проверка утверждений', 'Verifying claims'],
  gate_report: ['Результаты проверок', 'Reviewing checks'], list_research_skills: ['Выбор методов исследования', 'Selecting research methods'], load_research_skill: ['Загрузка метода исследования', 'Loading research method'],
  list_domain_connectors: ['Просмотр подключений', 'Browsing connectors'], scout_ideas: ['Поиск идей', 'Exploring ideas'], prioritize_ideas: ['Сравнение идей', 'Prioritizing ideas'], save_idea: ['Сохранение идеи', 'Saving idea'],
  update_plan_status: ['Обновление плана', 'Updating plan'], spawn_sub_researcher: ['Дополнительное исследование', 'Delegating research'], screenshot_page: ['Снимок страницы', 'Capturing page'],
  fetch_url: ['Чтение страницы', 'Reading page'], read_corpus_item: ['Чтение источника', 'Reading source'],
  read_full_text_batch: ['Чтение источников', 'Reading sources'], build_corpus: ['Сбор источников', 'Collecting sources'],
}
export function toolTitle(name: string, args: Record<string, unknown>, language: 'ru' | 'en'): string {
  if (['execute_command','start_job'].includes(name) && typeof args.description === 'string') {
    const title = args.description.replace(/\s+/g, ' ').trim().slice(0, 100)
    if (title && (language === 'en' || /[а-яё]/i.test(title))) return title
  }
  return (labels[name] ?? (name.startsWith('search_') ? ['Поиск источников', 'Searching sources'] : ['Работа с инструментом', 'Using tool']))[language === 'ru' ? 0 : 1]
}
export function toolSubject(name: string, args: Record<string, unknown>): string {
  if (name === 'execute_command') return ''
  // Show the specific item. The shared run directory is in the expanded arguments.
  const value = args.path ?? args.plan_item_id ?? args.claim_id ?? args.corpus_id ?? args.id
  return typeof value === 'string' ? value.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '' : ''
}
