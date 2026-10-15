/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { expect, it, vi } from 'vitest';
import schema from './schema';
import { api, internal } from './_generated/api';

const modules = import.meta.glob('./**/*.ts');
vi.mock('./oauth/tokenManager', async (importOriginal) => ({
  ...await importOriginal<typeof import('./oauth/tokenManager')>(),
  withRefreshOn401: async (_ctx: unknown, _accountId: unknown, run: (token: string) => Promise<void>) => run('test-token'),
}));

async function setup() {
  const t = convexTest(schema, modules);
  const { userId, threadId } = await t.run(async (ctx) => {
    const userId = await ctx.db.insert('users', {});
    const accountId = await ctx.db.insert('mailAccounts', {
      userId, provider: 'GMAIL', email: 'me@example.com', accessToken: '',
      scopes: [], isActive: true, historicalSyncStatus: 'IDLE', tokenExpiry: Date.now() + 3600000,
    });
    const threadId = await ctx.db.insert('threads', {
      accountId, providerThreadId: 'local-thread-test', subject: 'Restore me', isRead: true,
      isStarred: false, isArchived: false, isTrashed: false, labels: ['INBOX'],
      participantEmails: ['sender@example.com'], messageCount: 1, lastMessageAt: 1,
      lastReceivedAt: 1, inboxAt: 1,
    });
    return { userId, threadId };
  });
  return { t, user: t.withIdentity({ subject: userId }), threadId };
}

it('delete then undo returns the thread to the inbox', async () => {
  const { t, user, threadId } = await setup();
  const deleted = await user.mutation(api.threads.update, { threadId, isTrashed: true });
  expect(deleted.previous).toEqual({ isTrashed: false, isArchived: false, labels: ['INBOX'] });
  // Provider sync can archive the thread and replace its labels while trashed.
  await t.run((ctx) => ctx.db.patch(threadId, { isArchived: true, labels: ['TRASH'] }));
  expect((await user.query(api.threads.list, { folder: 'inbox' })).data).toHaveLength(0);
  await user.mutation(api.threads.update, { threadId, ...deleted.previous });
  expect((await user.query(api.threads.list, { folder: 'inbox' })).data.map((t) => t.id)).toContain(threadId);
});

it('archive undo restores the INBOX label as well as the archived flag', async () => {
  const { t, user, threadId } = await setup();
  const archived = await user.mutation(api.threads.update, { threadId, isArchived: true });
  expect(archived.previous).toEqual({ isTrashed: false, isArchived: false, labels: ['INBOX'] });
  await user.mutation(api.threads.update, { threadId, ...archived.previous });
  const restored = await t.run((ctx) => ctx.db.get(threadId));
  expect(restored?.isArchived).toBe(false);
  expect(restored?.labels).toEqual(['INBOX']);
});

it('undoing a delete from archive preserves its original location', async () => {
  const { t, user, threadId } = await setup();
  await t.run((ctx) => ctx.db.patch(threadId, { isArchived: true, labels: [] }));
  const deleted = await user.mutation(api.threads.update, { threadId, isTrashed: true });
  await user.mutation(api.threads.update, { threadId, ...deleted.previous });
  const restored = await t.run((ctx) => ctx.db.get(threadId));
  expect(restored?.isTrashed).toBe(false);
  expect(restored?.isArchived).toBe(true);
  expect(restored?.labels).toEqual([]);
});

 it('restores the Gmail folder after untrash completes', async () => {
  const { t, threadId } = await setup();
  const accountId = await t.run(async (ctx) => (await ctx.db.get(threadId))!.accountId);
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));
  try {
    await t.action(internal.sync.gmail._pushThreadTrashState, { accountId, providerThreadId: 'gmail-thread', isTrashed: false, isArchived: false });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0][0])).toContain('/untrash');
    expect(String(fetchMock.mock.calls[1][0])).toContain('/modify');
    expect(JSON.parse(fetchMock.mock.calls[1][1]!.body as string)).toEqual({ addLabelIds: ['INBOX'] });
  } finally { fetchMock.mockRestore(); }
});
