import { beforeEach, expect, it, vi } from 'vitest';
import { useUndoStore } from './undoStore';

beforeEach(() => useUndoStore.setState({ stack: [], undoing: false }));

it('waits for restoration before returning success and prevents simultaneous undos', async () => {
  let resolve!: () => void;
  const pending = new Promise<void>((r) => { resolve = r; });
  useUndoStore.getState().push({ id: 'one', patch: { isTrashed: true }, restore: () => pending }, 'trash');
  const undo = useUndoStore.getState().undo();
  const success = vi.fn();
  void undo.then(success);
  await Promise.resolve();
  expect(success).not.toHaveBeenCalled();
  expect(await useUndoStore.getState().undo()).toBeNull();
  resolve();
  expect((await undo)?.threads).toHaveLength(1);
});

it('retries only failed conversations after a partial bulk restore', async () => {
  const restored = vi.fn().mockResolvedValue(undefined);
  const failed = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
  useUndoStore.getState().push({ id: 'one', patch: { isTrashed: true }, restore: restored }, 'trash');
  useUndoStore.getState().push({ id: 'two', patch: { isTrashed: true }, restore: failed }, 'trash');
  await expect(useUndoStore.getState().undo()).rejects.toThrow('Could not restore');
  expect(useUndoStore.getState().stack[0].threads.map((thread) => thread.id)).toEqual(['two']);
  await useUndoStore.getState().undo();
  expect(restored).toHaveBeenCalledTimes(1);
  expect(failed).toHaveBeenCalledTimes(2);
});

it('does not requeue a failed delete while Undo is waiting for it', async () => {
  let reject!: (error: Error) => void;
  const pending = new Promise<void>((_, r) => { reject = r; });
  const item = { id: 'one', patch: { isTrashed: true }, restore: () => pending };
  useUndoStore.getState().push(item, 'trash');
  const undo = useUndoStore.getState().undo();
  useUndoStore.getState().discard(item);
  reject(new Error('delete failed'));
  await expect(undo).rejects.toThrow('original action failed');
  expect(useUndoStore.getState().stack).toHaveLength(0);
});
