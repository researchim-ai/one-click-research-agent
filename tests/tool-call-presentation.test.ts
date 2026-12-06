// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { ToolCallBlock } from '../src/components/ToolCallBlock'
import { toolFailed, toolTitle, toolSubject } from '../src/utils/tool-presentation'

it('keeps shell syntax and absolute paths out of the collapsed row, but preserves completed arguments and output', async () => {
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
  const host = document.createElement('div'), root = createRoot(host)
  const command = 'cd /private/project && python train.py --seed 42', props = { name: 'execute_command', args: { command }, result: 'Exit code: 7\nMissing training data' }
  try {
    await act(async () => root.render(createElement(ToolCallBlock, props)))
    expect(host.textContent).toContain('Выполнение команды')
    expect(host.textContent).toContain('Ошибка')
    expect(host.textContent).not.toContain('✓')
    expect(host.textContent).not.toContain(command)
    expect(host.textContent).not.toContain('execute_command')
    expect(host.querySelector('button')!.getAttribute('aria-expanded')).toBe('false')
    await act(async () => host.querySelector('button')!.click())
    expect(host.textContent).toContain(command)
    expect(host.textContent).toContain('Missing training data')
    expect(host.textContent).toContain('execute_command')
    await act(async () => host.querySelector('button')!.click())
    expect(host.textContent).not.toContain(command)
  } finally { await act(async () => root.unmount()) }
})
it('shows the full action before approval even while details are collapsed, with localized controls', async () => {
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
  const host = document.createElement('div'), root = createRoot(host), approve = vi.fn(), deny = vi.fn()
  const command = 'EXACT_ACTION_' + 'x'.repeat(250)
  try {
    await act(async () => root.render(createElement(ToolCallBlock, { name: 'execute_command', args: { command }, approvalId: 'a', approvalStatus: 'pending', appLanguage: 'en', onApprove: approve, onDeny: deny })))
    expect(host.querySelector('pre')!.textContent).toContain(command)
    expect(host.querySelector('button')!.getAttribute('aria-expanded')).toBe('false')
    const buttons = [...host.querySelectorAll('button')]
    await act(async () => buttons.find(b => b.textContent === 'Allow')!.click())
    await act(async () => buttons.find(b => b.textContent === 'Deny')!.click())
    expect(approve).toHaveBeenCalledWith('a'); expect(deny).toHaveBeenCalledWith('a')
  } finally { await act(async () => root.unmount()) }
})
it('expands live output and never labels interrupted work as running or successful', async () => {
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
  const host = document.createElement('div'), root = createRoot(host)
  const props = { name: 'execute_command', args: { description: 'Проверка поиска', command: 'test' }, progress: { elapsedMs: 125000, stdout: '17/400', stderr: 'warning' } }
  try {
    await act(async () => root.render(createElement(ToolCallBlock, props)))
    expect(host.textContent).toContain('Проверка поиска'); expect(host.textContent).toContain('2 мин')
    expect(host.textContent).not.toContain('17/400')
    await act(async () => host.querySelector('button')!.click())
    expect(host.querySelector('[aria-label="Текущий вывод команды"]')!.textContent).toContain('17/400')
    await act(async () => root.render(createElement(ToolCallBlock, { ...props, progress: undefined, interrupted: true })))
    expect(host.textContent).toContain('Не завершено'); expect(host.textContent).not.toContain('В работе'); expect(host.textContent).not.toContain('✓')
  } finally { await act(async () => root.unmount()) }
})
it('classifies real exit codes and localizes labels without exposing raw shell arguments', () => {
  for (const result of ['Exit code: 1\nfailed', 'Exit code: -1\nTimed out', 'Error: broken', '[Denied by user]']) expect(toolFailed(result)).toBe(true)
  expect(toolFailed('Exit code: 0\nOK')).toBe(false)
  expect(toolFailed('OK', true)).toBe(true)
  expect(toolSubject('read_file', { path: 'C:\\work\\project\\log.txt' })).toBe('log.txt')
  expect(toolSubject('execute_command', { command: 'SECRET' })).toBe('')
  expect(toolTitle('execute_command', { description: 'English purpose' }, 'ru')).toBe('Выполнение команды')
})
