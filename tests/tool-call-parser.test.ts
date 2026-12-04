import { describe, it, expect } from 'vitest'
import { extractTextToolCalls, coerceRecoveredToolValue } from '../electron/tool-call-parser'

describe('coerceRecoveredToolValue', () => {
  it('parses integers', () => {
    expect(coerceRecoveredToolValue('12')).toBe(12)
    expect(coerceRecoveredToolValue('-3')).toBe(-3)
  })
  it('parses booleans', () => {
    expect(coerceRecoveredToolValue('true')).toBe(true)
    expect(coerceRecoveredToolValue('False')).toBe(false)
  })
  it('parses JSON arrays and objects', () => {
    expect(coerceRecoveredToolValue('["a", "b"]')).toEqual(['a', 'b'])
    expect(coerceRecoveredToolValue('{"k": 1}')).toEqual({ k: 1 })
  })
  it('keeps plain strings', () => {
    expect(coerceRecoveredToolValue('hello world')).toBe('hello world')
  })
})

describe('extractTextToolCalls (XML)', () => {
  it('parses a single XML tool call with typed params', () => {
    const xml = '<tool_call><function=screen_corpus><parameter=output_dir>.research/x</parameter><parameter=max_selected>12</parameter><parameter=sub_questions>["q1","q2"]</parameter></function></tool_call>'
    const calls = extractTextToolCalls(xml)
    expect(calls).toHaveLength(1)
    expect(calls[0].name).toBe('screen_corpus')
    expect(calls[0].args.output_dir).toBe('.research/x')
    expect(calls[0].args.max_selected).toBe(12)
    expect(calls[0].args.sub_questions).toEqual(['q1', 'q2'])
  })

  it('parses multiple XML tool calls', () => {
    const xml = '<tool_call><function=a></function></tool_call> mid <tool_call><function=b></function></tool_call>'
    expect(extractTextToolCalls(xml).map((c) => c.name)).toEqual(['a', 'b'])
  })
})

describe('extractTextToolCalls (JSON)', () => {
  it('parses a JSON tool call', () => {
    const json = 'noise {"name": "run_quality_gates", "arguments": {"min_selected": 12}} tail'
    const calls = extractTextToolCalls(json)
    expect(calls[0].name).toBe('run_quality_gates')
    expect(calls[0].args.min_selected).toBe(12)
  })
})

describe('extractTextToolCalls (reasoning-channel recovery payloads)', () => {
  // The runtime recovers the LAST committed tool call emitted inside the reasoning
  // channel when the model produced no visible content or native tool call. These
  // payloads mirror what Qwen3 actually wrote in the bug report.
  it('parses the exact evidence_coverage_by_plan call the model wrote inside reasoning', () => {
    const reasoning = 'Состояние: 16 доказательств. Проверю покрытие по планам.' +
      '<tool_call><function=evidence_coverage_by_plan><parameter=output_dir>.research/2026-06-17_23-47-50_rl-b-llm</parameter></function></tool_call>'
    const calls = extractTextToolCalls(reasoning)
    expect(calls).toHaveLength(1)
    expect(calls[0].name).toBe('evidence_coverage_by_plan')
    expect(calls[0].args.output_dir).toBe('.research/2026-06-17_23-47-50_rl-b-llm')
  })

  it('returns calls in order so the runtime can pick the LAST committed one', () => {
    const reasoning = 'First I might inspect…' +
      '<tool_call><function=evidence_coverage_by_plan><parameter=output_dir>.research/x</parameter></function></tool_call>' +
      ' …but actually the right move is to run gates.' +
      '<tool_call><function=run_quality_gates><parameter=output_dir>.research/x</parameter></function></tool_call>'
    const calls = extractTextToolCalls(reasoning)
    expect(calls.map((c) => c.name)).toEqual(['evidence_coverage_by_plan', 'run_quality_gates'])
    const last = calls[calls.length - 1]
    expect(last.name).toBe('run_quality_gates')
  })

  it('parses a full BATCH of committed evidence calls the model emits in one reasoning turn', () => {
    // Regression for the "all tool calls left in reasoning" stall: the model routinely
    // commits 4–5 fully-formed extract_evidence_from_corpus_item calls in a single
    // reasoning turn. The runtime must recover ALL of them (not just the last), otherwise
    // 80% of the committed evidence extractions are silently dropped and the run stalls.
    const ids = ['e899905960', 'd0b360bfec', 'db234858c1', '8fe7c75aa9', 'e53be6c80f']
    const reasoning = 'Let me extract evidence from multiple items now.' + ids.map((id) =>
      `<tool_call><function=extract_evidence_from_corpus_item>` +
      `<parameter=claim>claim for ${id}</parameter>` +
      `<parameter=corpus_id>${id}</parameter>` +
      `<parameter=plan_item_id>Q1</parameter>` +
      `<parameter=evidence_type>survey_statement</parameter>` +
      `<parameter=confidence>high</parameter>` +
      `<parameter=output_dir>.research/x</parameter>` +
      `</function></tool_call>`).join('')
    const calls = extractTextToolCalls(reasoning)
    expect(calls).toHaveLength(5)
    expect(calls.every((c) => c.name === 'extract_evidence_from_corpus_item')).toBe(true)
    expect(calls.map((c) => c.args.corpus_id)).toEqual(ids)
  })
})

describe('extractTextToolCalls (empty)', () => {
  it('returns nothing for plain prose', () => {
    expect(extractTextToolCalls('Just some analysis with no tool calls.')).toEqual([])
  })
  it('returns nothing for empty input', () => {
    expect(extractTextToolCalls('')).toEqual([])
  })
})

it('preserves mixed JSON/XML call order and balances nested JSON arguments', () => {
  const first = { name: 'write_file', arguments: { path: 'a', content: '{"nested":{"x":"}"}}' } }
  const middle = '<tool_call><function=append_file><parameter=path>a</parameter><parameter=content>next</parameter></function></tool_call>'
  const last = { arguments: { options: { nested: [1, { value: 'quoted " brace }' }] } }, name: 'custom_tool' }
  const calls = extractTextToolCalls(JSON.stringify(first) + middle + JSON.stringify(last))
  expect(calls.map(c => c.name)).toEqual(['write_file', 'append_file', 'custom_tool'])
  expect(calls[0].args).toEqual(first.arguments)
  expect(calls[2].args).toEqual(last.arguments)
})

it('does not execute tool-shaped examples nested in another call’s XML or JSON arguments', () => {
  const embeddedJson = JSON.stringify({ name: 'execute_command', arguments: { command: 'DO_NOT_RUN' } })
  const xmlWrite = `<tool_call><function=write_file><parameter=path>notes.txt</parameter><parameter=content>${embeddedJson}</parameter></function></tool_call>`
  expect(extractTextToolCalls(xmlWrite).map(c => c.name)).toEqual(['write_file'])
  const embeddedXml = '<tool_call><function=execute_command><parameter=command>DO_NOT_RUN</parameter></function></tool_call>'
  const jsonWrite = JSON.stringify({ name: 'write_file', arguments: { path: 'notes.txt', content: embeddedXml } })
  expect(extractTextToolCalls(jsonWrite).map(c => c.name)).toEqual(['write_file'])
})

it('keeps __proto__ XML parameters as data without introducing inherited arguments', () => {
  const calls = extractTextToolCalls('<tool_call><function=read_file><parameter=__proto__>{"path":"inherited.txt"}</parameter></function></tool_call>')
  expect(Object.getPrototypeOf(calls[0].args)).toBeNull()
  expect(calls[0].args.path).toBeUndefined()
  expect(Object.hasOwn(calls[0].args, '__proto__')).toBe(true)
})
