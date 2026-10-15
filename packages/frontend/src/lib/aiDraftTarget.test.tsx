import { expect, it, vi } from 'vitest';
import { resolveAiDraftTarget } from './aiDraftTarget';

it('opens the current thread when a saved AI card has the reported bogus ID', async () => {
  const lookup = vi.fn(async (id: string) => ({ data: id === 'current' ? { id } : null }));
  expect(await resolveAiDraftTarget('9f0bc4dfe29d4b2f87e87e985331eeb8', 'current', lookup)).toBe('current');
  expect(lookup).toHaveBeenCalledTimes(2);
});

it('allows a valid explicitly targeted thread and leaves new email drafts independent', async () => {
  const lookup = vi.fn(async (id: string) => ({ data: { id } }));
  expect(await resolveAiDraftTarget('target', 'current', lookup)).toBe('target');
  lookup.mockClear();
  expect(await resolveAiDraftTarget(undefined, 'current', lookup)).toBeUndefined();
  expect(lookup).not.toHaveBeenCalled();
});

it('opens a separate compose when no thread exists and keeps request errors explicit', async () => {
  expect(await resolveAiDraftTarget('gone', null, async () => ({ data: null }))).toBeUndefined();
  await expect(resolveAiDraftTarget('target', 'current', async () => { throw new Error('offline'); })).rejects.toThrow('offline');
});
