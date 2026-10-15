// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ErrorBoundary } from './ErrorBoundary';

const mocks = vi.hoisted(() => ({ recover: vi.fn(), reload: vi.fn() }));
vi.mock('../lib/buildRecovery', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/buildRecovery')>(),
  recoverStaleBuild: mocks.recover,
  reloadCurrentBuild: mocks.reload,
}));
vi.mock('../lib/telemetry', () => ({ track: vi.fn() }));

beforeEach(() => {
  mocks.recover.mockReset().mockResolvedValue(false);
  mocks.reload.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function BrokenPanel({ error }: { error: Error }): never { throw error; }

it('recovers an unavailable AI panel and offers a fresh-page reload instead of retrying a cached import', () => {
  const error = new Error('Failed to fetch dynamically imported module: /assets/AiChatPanel-old.js');
  render(<ErrorBoundary><BrokenPanel error={error} /></ErrorBoundary>);
  expect(mocks.recover).toHaveBeenCalledWith(error);
  expect(screen.getByText('Orbi needs to reload')).toBeTruthy();
  expect(screen.queryByText('Try again')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Reload Orbi' }));
  expect(mocks.reload).toHaveBeenCalledOnce();
});

it('keeps normal application errors visible with a retry option', () => {
  render(<ErrorBoundary><BrokenPanel error={new Error('Other app error')} /></ErrorBoundary>);
  expect(screen.getByText('Something went wrong')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  expect(mocks.reload).not.toHaveBeenCalled();
});
