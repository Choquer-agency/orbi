/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { describe, expect, it } from 'vitest';
import schema from './schema';
import { api } from './_generated/api';

const modules = import.meta.glob('./**/*.ts');

describe('sender name lookups', () => {
  it('bounds the legacy map for large contact lists and looks up older senders directly', async () => {
    const t = convexTest(schema, modules);
    const userId = await t.run(async (ctx) => {
      const userId = await ctx.db.insert('users', {});
      for (let i = 0; i < 1200; i++) {
        await ctx.db.insert('contacts', {
          userId, email: `sender${i}@example.com`, name: `Sender ${i}`,
          lastEmailed: i, emailCount: 1, isAutoLearned: true,
        });
      }
      return userId;
    });
    const user = t.withIdentity({ subject: userId });
    const map = await user.query(api.contacts.nameMap, {});
    expect(map).toHaveLength(512);
    expect(map.find((entry) => entry.email === 'sender1199@example.com')?.name).toBe('Sender 1199');
    expect(await user.query(api.contacts.nameForEmail, { email: ' SENDER0@example.com ' })).toEqual({ name: 'Sender 0', manual: false });
  });

  it('handles reserved and international email addresses as values', async () => {
    const t = convexTest(schema, modules);
    const emails = ['$sender@example.com', '_sender@example.com', 'é@example.com'];
    const userId = await t.run(async (ctx) => {
      const userId = await ctx.db.insert('users', {});
      for (const email of emails) {
        await ctx.db.insert('contacts', { userId, email, name: 'Sender', emailCount: 1, isAutoLearned: true });
      }
      return userId;
    });
    const user = t.withIdentity({ subject: userId });
    expect(await user.query(api.contacts.nameMap, {})).toHaveLength(3);
    for (const email of emails) {
      expect(await user.query(api.contacts.nameForEmail, { email })).toEqual({ name: 'Sender', manual: false });
    }
  });

  it('prefers owned person names, tolerates deleted persons, and isolates users', async () => {
    const t = convexTest(schema, modules);
    const { userId, otherId } = await t.run(async (ctx) => {
      const userId = await ctx.db.insert('users', {});
      const otherId = await ctx.db.insert('users', {});
      const personId = await ctx.db.insert('persons', { userId, displayName: 'Person Name', updatedAt: 1 });
      const foreignPerson = await ctx.db.insert('persons', { userId: otherId, displayName: 'Private Name', updatedAt: 1 });
      const deletedPerson = await ctx.db.insert('persons', { userId, displayName: 'Deleted Name', updatedAt: 1 });
      await ctx.db.delete(deletedPerson);
      for (const [email, id] of [['owned@example.com', personId], ['foreign@example.com', foreignPerson], ['deleted@example.com', deletedPerson]] as const) {
        await ctx.db.insert('contacts', { userId, email, name: 'Contact Name', personId: id, emailCount: 1, isAutoLearned: true });
      }
      return { userId, otherId };
    });
    const user = t.withIdentity({ subject: userId });
    expect(await user.query(api.contacts.nameForEmail, { email: 'owned@example.com' })).toEqual({ name: 'Person Name', manual: false });
    for (const email of ['foreign@example.com', 'deleted@example.com']) {
      expect(await user.query(api.contacts.nameForEmail, { email })).toEqual({ name: 'Contact Name', manual: false });
    }
    expect(await t.withIdentity({ subject: otherId }).query(api.contacts.nameForEmail, { email: 'owned@example.com' })).toBeNull();
    expect(await user.query(api.contacts.nameForEmail, { email: 'missing@example.com' })).toBeNull();
    expect((await user.query(api.contacts.nameMap, {})).find((entry) => entry.email === 'foreign@example.com')?.name).toBe('Contact Name');
  });

  it('returns empty enrichment while authentication is unavailable', async () => {
    const t = convexTest(schema, modules);
    expect(await t.query(api.contacts.nameMap, {})).toEqual([]);
    expect(await t.query(api.contacts.nameForEmail, { email: 'sender@example.com' })).toBeNull();
  });
});
