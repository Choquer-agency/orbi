// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AiChatPanel } from './AiChatPanel';
import { useUiStore } from '../../stores/uiStore';

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  error: vi.fn(),
  messages: [{ id: 'ai', role: 'assistant', content: "Here's a draft for you:",
    draft: { to: 'recipient@example.com', body: '<p>Draft text is preserved.</p>', threadId: '9f0bc4dfe29d4b2f87e87e985331eeb8' } }],
}));
vi.mock('convex/react', () => ({ useConvex: () => ({ query: mocks.query }) }));
vi.mock('react-hot-toast', () => ({ default: { error: mocks.error } }));
vi.mock('../../hooks/useAiChat', () => ({ useAiChat: () => ({ messages: mocks.messages, isLoading: false, sendMessage: vi.fn(), clearChat: vi.fn() }) }));
vi.mock('../../hooks/useConversations', () => ({ useConversations: () => ({ conversations: [], loadChat: vi.fn(), refresh: vi.fn() }) }));
vi.mock('../../hooks/useThreads', () => ({ useThread: (id: string) => ({ data: { data: { id, subject: 'Original thread' } } }) }));
vi.mock('../../hooks/useContacts', () => ({ useContactAutocomplete: () => ({ data: { data: [] } }) }));
vi.mock('../../hooks/useIsMobile', () => ({ useIsMobile: () => false }));

beforeEach(() => {
  useUiStore.setState({ selectedThreadId: 'owned', pendingDraft: null, composingNew: false, ticketChatPrompt: null });
  mocks.error.mockClear();
  mocks.query.mockReset().mockImplementation(async (_query, { threadId }) => ({ data: threadId === 'owned' ? { id: 'owned' } : null }));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('Create Draft keeps the open thread and preserves text when the AI supplied the reported fake ID', async () => {
  render(<AiChatPanel />);
  fireEvent.click(screen.getByRole('button', { name: 'Create Draft' }));
  await waitFor(() => expect(useUiStore.getState().pendingDraft?.threadId).toBe('owned'));
  expect(useUiStore.getState().selectedThreadId).toBe('owned');
  expect(useUiStore.getState().pendingDraft?.body).toBe('Draft text is preserved.');
  expect(useUiStore.getState().pendingDraft?.bodyHtml).toBe('<p>Draft text is preserved.</p>');
  expect(useUiStore.getState().composingNew).toBe(false);
});

it('keeps the current view and draft card intact when validation cannot reach the server', async () => {
  mocks.query.mockRejectedValue(new Error('offline'));
  render(<AiChatPanel />);
  fireEvent.click(screen.getByRole('button', { name: 'Create Draft' }));
  await waitFor(() => expect(mocks.error).toHaveBeenCalled());
  expect(useUiStore.getState().selectedThreadId).toBe('owned');
  expect(useUiStore.getState().pendingDraft).toBeNull();
  expect(screen.getByText('Draft text is preserved.')).toBeTruthy();
});
