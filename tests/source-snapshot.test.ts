import { it, expect } from 'vitest'
import { SourceTracker } from '../electron/sources'
it('restores citation numbers exactly and allocates an unused ID after sparse historical IDs', () => {
  const tracker = new SourceTracker()
  const snapshot = [{ idx: 4, title: 'Observed', url: 'https://example.invalid/a', sourceTool: 'fixture' }]
  tracker.restore(snapshot); snapshot[0].title = 'CHANGED_OUTSIDE'
  expect(tracker.find(4)?.title).toBe('Observed')
  expect(tracker.add({ title: 'Duplicate', url: 'https://example.invalid/a', sourceTool: 'fixture' })).toBe(4)
  expect(tracker.add({ title: 'Next', url: 'https://example.invalid/b', sourceTool: 'fixture' })).toBe(5)
})
it('rejects an invalid snapshot atomically, retaining the previous source registry', () => {
  const tracker = new SourceTracker(); tracker.add({ title: 'Original', url: 'https://example.invalid/a', sourceTool: 'fixture' })
  const before = tracker.exportForIpc()
  expect(() => tracker.restore([...before, { ...before[0], url: 'https://example.invalid/b' }])).toThrow('unique')
  expect(tracker.exportForIpc()).toEqual(before)
})
