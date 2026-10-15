// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { StrictMode, type ReactNode } from 'react';
import { ConvexProvider, type ConvexReactClient } from 'convex/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useContactNameResolver } from './useContacts';

const auth = vi.hoisted(() => ({ authenticated: true }));
vi.mock('convex/react', async (importOriginal) => ({
  ...await importOriginal<typeof import('convex/react')>(),
  useConvexAuth: () => ({ isAuthenticated: auth.authenticated, isLoading: false }),
}));

// Keep Convex's real useQueries / useSubscription hooks. Only stub the network
// client, so unstable subscription arguments exercise the actual render loop.
const values = new Map<string, { name: string; manual: boolean } | Error>();
const listeners = new Map<string, Set<() => void>>();
const subscribe = vi.fn();
const client = {
  watchQuery: (_query: unknown, args: { email: string }) => ({
    localQueryResult: () => {
      const value = values.get(args.email);
      if (value instanceof Error) throw value;
      return value;
    },
    onUpdate: (listener: () => void) => {
      subscribe(args.email);
      const callbacks = listeners.get(args.email) ?? new Set();
      listeners.set(args.email, callbacks);
      callbacks.add(listener);
      return () => callbacks.delete(listener);
    },
    journal: () => undefined,
  }),
} as unknown as ConvexReactClient;

function wrapper({ children }: { children: ReactNode }) {
  return <StrictMode><ConvexProvider client={client}>{children}</ConvexProvider></StrictMode>;
}

beforeEach(() => {
  auth.authenticated = true;
  values.clear();
  listeners.clear();
  subscribe.mockClear();
});
afterEach(cleanup);

it('renders loading and loaded senders without a loop when address arrays are recreated', () => {
  const { result, rerender } = renderHook(
    () => useContactNameResolver(['sender@example.com']), { wrapper },
  );
  expect(result.current('sender@example.com', 'Header Name')).toBe('Header Name');
  const subscriptionCount = subscribe.mock.calls.length;
  rerender();
  expect(subscribe).toHaveBeenCalledTimes(subscriptionCount);
  act(() => {
    values.set('sender@example.com', { name: 'Manual Name', manual: true });
    listeners.get('sender@example.com')?.forEach((listener) => listener());
  });
  expect(result.current('sender@example.com', 'Header Name')).toBe('Manual Name');
});

it('falls back on query errors and recovers when the subscription updates', () => {
  values.set('sender@example.com', new Error('Server Error'));
  const { result } = renderHook(() => useContactNameResolver(['sender@example.com']), { wrapper });
  expect(result.current('sender@example.com', null)).toBe('Sender');
  act(() => {
    values.set('sender@example.com', { name: 'Recovered Name', manual: false });
    listeners.get('sender@example.com')?.forEach((listener) => listener());
  });
  expect(result.current('sender@example.com', null)).toBe('Recovered Name');
});

it('handles signed-out and empty lookups without a render loop', () => {
  auth.authenticated = false;
  const { result, rerender } = renderHook(
    ({ addresses }) => useContactNameResolver(addresses),
    { wrapper, initialProps: { addresses: ['sender@example.com'] } },
  );
  expect(result.current('sender@example.com', null)).toBe('Sender');
  rerender({ addresses: [] });
  expect(subscribe).not.toHaveBeenCalled();
});

it('deduplicates and normalizes addresses without resubscribing when their order changes', () => {
  const { rerender } = renderHook(({ addresses }) => useContactNameResolver(addresses), {
    wrapper, initialProps: { addresses: ['B@example.com', 'a@example.com', ' a@example.com '] },
  });
  const subscriptionCount = subscribe.mock.calls.length;
  rerender({ addresses: ['a@example.com', 'b@example.com'] });
  expect(subscribe).toHaveBeenCalledTimes(subscriptionCount);
  expect([...listeners.keys()].sort()).toEqual(['a@example.com', 'b@example.com']);
});
