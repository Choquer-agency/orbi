/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { expect, it } from 'vitest';
import schema from './schema';
import { internal } from './_generated/api';
const modules = import.meta.glob('./**/*.ts');

async function setup() {
  const t = convexTest(schema, modules);
  const ids = await t.run(async (ctx) => {
    const userId = await ctx.db.insert('users', {});
    const otherId = await ctx.db.insert('users', {});
    const threadIds = [];
    for (const owner of [userId, otherId]) {
      const accountId = await ctx.db.insert('mailAccounts', {
        userId: owner, provider: 'GMAIL', email: 'owner@example.com', accessToken: 'test',
        scopes: [], isActive: true, historicalSyncStatus: 'IDLE',
      });
      threadIds.push(await ctx.db.insert('threads', {
        accountId, providerThreadId: 'test', subject: 'Reply target', isRead: true,
        isStarred: false, isArchived: false, isTrashed: false, labels: ['INBOX'],
        participantEmails: [], messageCount: 1, lastMessageAt: 1,
      }));
    }
    return { userId, owned: threadIds[0], foreign: threadIds[1] };
  });
  return { t, ...ids };
}

it('rejects the exact fabricated ID from the report and keeps the contextual thread', async () => {
  const { t, userId, owned } = await setup();
  expect(await t.query(internal.ai.chatData._resolveDraftThread, {
    userId, candidate: '9f0bc4dfe29d4b2f87e87e985331eeb8', contextThreadId: owned,
  })).toBe(owned);
});

it('checks existence and permissions instead of accepting IDs by their shape', async () => {
  const { t, userId, owned, foreign } = await setup();
  expect(await t.query(internal.ai.chatData._resolveDraftThread, { userId, candidate: foreign, contextThreadId: owned })).toBe(owned);
  expect(await t.query(internal.ai.chatData._resolveDraftThread, { userId, candidate: owned })).toBe(owned);
  await t.run((ctx) => ctx.db.delete(owned));
  expect(await t.query(internal.ai.chatData._resolveDraftThread, { userId, candidate: owned })).toBeNull();
});

it('leaves new-email drafts unattached and rejects IDs from another table', async () => {
  const { t, userId } = await setup();
  expect(await t.query(internal.ai.chatData._resolveDraftThread, { userId })).toBeNull();
  expect(await t.query(internal.ai.chatData._resolveDraftThread, { userId, candidate: userId })).toBeNull();
});
