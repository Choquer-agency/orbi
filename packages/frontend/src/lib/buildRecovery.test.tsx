import { expect, it, vi } from 'vitest';
import { createBuildRecovery } from './buildRecovery';

const error = new Error('Failed to fetch dynamically imported module: /assets/AiChatPanel-old.js');
function setup() {
  let target: string | null = null;
  const options = {
    currentBundle: () => 'assets/index-old.js',
    deployedBundle: vi.fn().mockResolvedValue('assets/index-new.js'),
    lastReloadTarget: () => target,
    saveReloadTarget: (value: string) => { target = value; },
    reload: vi.fn(),
    online: () => true,
  };
  return { options, recover: createBuildRecovery(options) };
}

it('reloads once into a newer deployment after an old chunk fails', async () => {
  const { options, recover } = setup();
  expect(await recover(error)).toBe(true);
  expect(options.reload).toHaveBeenCalledOnce();
  expect(await createBuildRecovery(options)(error)).toBe(false);
  expect(options.reload).toHaveBeenCalledOnce();
});

it('coalesces the preload event and error boundary into one reload', async () => {
  const { options, recover } = setup();
  expect(await Promise.all([recover(error), recover(error)])).toEqual([true, true]);
  expect(options.deployedBundle).toHaveBeenCalledOnce();
  expect(options.reload).toHaveBeenCalledOnce();
});

it('does not reload for a current-build error or a network outage', async () => {
  const { options } = setup();
  options.deployedBundle.mockResolvedValue('assets/index-old.js');
  expect(await createBuildRecovery(options)(error)).toBe(false);
  expect(await createBuildRecovery({ ...options, online: () => false })(error)).toBe(false);
  expect(options.reload).not.toHaveBeenCalled();
});

it('keeps normal app errors visible and avoids loops when storage or the version check fails', async () => {
  const { options, recover } = setup();
  expect(await recover(new Error('Minified React error #301'))).toBe(false);
  expect(options.deployedBundle).not.toHaveBeenCalled();
  expect(await createBuildRecovery({ ...options, lastReloadTarget: () => { throw new Error('storage disabled'); } })(error)).toBe(false);
  options.deployedBundle.mockRejectedValue(new Error('offline'));
  expect(await recover(error)).toBe(false);
  expect(options.reload).not.toHaveBeenCalled();
});
