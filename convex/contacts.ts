// ─────────────────────────────────────────────────────────────────────────────
// contacts.ts — port of routes/contacts.
//
// Public:
//   - list({ q, page, limit }) — search by name/email/company, exclude self.
//   - get({ id })
//   - update({ id, ... }) — manual edits clear isAutoLearned.
//   - threadsForContact({ id }) — recent threads where this contact is a
//     participant (across all the user's mail accounts).
//   - autocomplete({ q })
//   - nameMap() — { lowercaseEmail: displayName } (prefers Person displayName).
//
// Internal:
//   - upsertFromEmail({ userId, email, name, ... }) — called by sync workers
//     to auto-learn contacts and link them to a Person.
//
// AI-driven enrichment (Anthropic) is NOT ported here; that's owned by Agent C.
// ─────────────────────────────────────────────────────────────────────────────

import { query, mutation, internalMutation } from "./_generated/server";
import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import type { Doc, Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { requireUser } from "./lib/auth";
import {
  assignOrCreatePerson,
  normalizeName,
  emailPrefix,
} from "./lib/personMerge";
import {
  extractNameFromBody,
  looksLikeEmailLocalPart,
} from "./lib/nameExtraction";

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

async function getUserOwnEmails(
  ctx: { db: any },
  userId: Id<"users">,
): Promise<{ ids: Id<"mailAccounts">[]; emails: string[] }> {
  const accounts = await ctx.db
    .query("mailAccounts")
    .withIndex("by_user", (q: any) => q.eq("userId", userId))
    .collect();
  return {
    ids: accounts.map((a: Doc<"mailAccounts">) => a._id),
    emails: accounts
      .map((a: Doc<"mailAccounts">) => a.email.toLowerCase())
      .filter(Boolean),
  };
}

function ciIncludes(haystack: string | undefined | null, needle: string): boolean {
  if (!haystack) return false;
  return haystack.toLowerCase().includes(needle.toLowerCase());
}

// ─────────────────────────────────────────────────────────────────────────────
// Public queries / mutations
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// Compact whole-directory snapshot for the client-side instant autocomplete
// (2026-07-23 speed sprint). Fetched IMPERATIVELY once per session + slow
// background refresh — never useQuery-subscribed, because contacts are
// upserted on every synced email and a subscription would re-read the whole
// table per write (the exact cost pattern from the 07-10 incident). The
// client filters this list in memory, so keystrokes cost zero reads.
// ─────────────────────────────────────────────────────────────────────────────
export const directory = query({
  args: {},
  handler: async (ctx) => {
    const userId = await requireUser(ctx);
    const [contacts, persons, own] = await Promise.all([
      ctx.db
        .query("contacts")
        .withIndex("by_user_email", (q) => q.eq("userId", userId))
        .collect(),
      ctx.db
        .query("persons")
        .withIndex("by_user_updatedAt", (q) => q.eq("userId", userId))
        .collect(),
      getUserOwnEmails(ctx, userId),
    ]);
    const personName = new Map<string, string>();
    for (const p of persons) {
      if (p.displayName) personName.set(String(p._id), p.displayName);
    }
    const ownSet = new Set(own.emails);
    return contacts
      .filter((c) => !ownSet.has(c.email.toLowerCase()))
      .map((c) => ({
        email: c.email,
        name:
          c.name ||
          (c.personId ? personName.get(String(c.personId)) : undefined) ||
          undefined,
        personId: c.personId ? String(c.personId) : undefined,
        emailCount: c.emailCount ?? 0,
        lastEmailed: c.lastEmailed ?? 0,
      }));
  },
});

export const list = query({
  args: {
    q: v.optional(v.string()),
    page: v.optional(v.number()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const userId = await requireUser(ctx);
    const limitNum = Math.min(args.limit ?? 50, 200);
    const pageNum = Math.max(args.page ?? 1, 1);
    const skip = (pageNum - 1) * limitNum;
    const term = (args.q ?? "").trim();

    const { emails: userEmails } = await getUserOwnEmails(ctx, userId);
    const userEmailSet = new Set(userEmails);

    const all = await ctx.db
      .query("contacts")
      .withIndex("by_user_lastEmailed", (q) => q.eq("userId", userId))
      .order("desc")
      .collect();

    const filtered = all.filter((c) => {
      if (userEmailSet.has(c.email.toLowerCase())) return false;
      if (!term) return true;
      return (
        ciIncludes(c.name, term) ||
        ciIncludes(c.email, term) ||
        ciIncludes(c.company, term)
      );
    });

    const total = filtered.length;
    const data = filtered.slice(skip, skip + limitNum);
    return {
      data,
      meta: {
        total,
        page: pageNum,
        limit: limitNum,
        totalPages: Math.ceil(total / limitNum),
      },
    };
  },
});

export const get = query({
  args: { id: v.id("contacts") },
  handler: async (ctx, { id }) => {
    const userId = await requireUser(ctx);
    const contact = await ctx.db.get(id);
    if (!contact || contact.userId !== userId) {
      throw new Error("Contact not found");
    }
    return contact;
  },
});

export const update = mutation({
  args: {
    id: v.id("contacts"),
    name: v.optional(v.union(v.string(), v.null())),
    company: v.optional(v.union(v.string(), v.null())),
    title: v.optional(v.union(v.string(), v.null())),
    phone: v.optional(v.union(v.string(), v.null())),
    notes: v.optional(v.union(v.string(), v.null())),
  },
  handler: async (ctx, args) => {
    const userId = await requireUser(ctx);
    const contact = await ctx.db.get(args.id);
    if (!contact || contact.userId !== userId) {
      throw new Error("Contact not found");
    }
    const updates: Partial<Doc<"contacts">> = {};
    if (args.name !== undefined) {
      updates.name = args.name ?? undefined;
      updates.normalizedName = args.name ? normalizeName(args.name) : undefined;
    }
    if (args.company !== undefined) updates.company = args.company ?? undefined;
    if (args.title !== undefined) updates.title = args.title ?? undefined;
    if (args.phone !== undefined) updates.phone = args.phone ?? undefined;
    if (args.notes !== undefined) updates.notes = args.notes ?? undefined;

    if (Object.keys(updates).length > 0) {
      updates.isAutoLearned = false; // user has manually edited
    }
    await ctx.db.patch(args.id, updates);
    return await ctx.db.get(args.id);
  },
});

/**
 * GET /api/contacts/:id/threads — recent threads containing this contact's
 * email in `participantEmails`, across the user's accounts.
 */
export const threadsForContact = query({
  args: { id: v.id("contacts"), limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const userId = await requireUser(ctx);
    const contact = await ctx.db.get(args.id);
    if (!contact || contact.userId !== userId) {
      throw new Error("Contact not found");
    }
    const cap = Math.min(args.limit ?? 50, 100);
    const { ids: accountIds } = await getUserOwnEmails(ctx, userId);
    if (accountIds.length === 0) return [];

    // Per-account fan-out then filter in memory (Convex has no array-contains
    // index on `participantEmails`).
    const target = contact.email.toLowerCase();
    const fanOut = await Promise.all(
      accountIds.map((aid) =>
        ctx.db
          .query("threads")
          .withIndex("by_account_lastMessageAt", (q) => q.eq("accountId", aid))
          .order("desc")
          .take(500),
      ),
    );
    const all = fanOut.flat();
    const matching = all.filter((t) =>
      t.participantEmails.some((e) => e.toLowerCase() === target),
    );
    matching.sort((a, b) => b.lastMessageAt - a.lastMessageAt);
    return matching.slice(0, cap);
  },
});

export const autocomplete = query({
  args: { q: v.string() },
  handler: async (ctx, { q }) => {
    const userId = await requireUser(ctx);
    const term = q.trim();
    if (!term) return [];
    const termLower = term.toLowerCase();

    // Indexed lookups instead of collecting the whole contacts table per
    // keystroke (~1-2MB × keystrokes × concurrent composers):
    //  - email prefix via the by_user_email index range
    //  - name via the search index (prefix-matches the final token)
    const emailHits = await ctx.db
      .query("contacts")
      .withIndex("by_user_email", (q2) =>
        q2
          .eq("userId", userId)
          .gte("email", termLower)
          .lt("email", `${termLower}￿`),
      )
      .take(15);
    const nameHits = await ctx.db
      .query("contacts")
      .withSearchIndex("search_name", (q2) =>
        q2.search("name", term).eq("userId", userId),
      )
      .take(15);

    const seen = new Set<string>();
    const matching: typeof emailHits = [];
    for (const c of [...emailHits, ...nameHits]) {
      if (seen.has(c._id)) continue;
      seen.add(c._id);
      matching.push(c);
    }
    matching.sort((a, b) => b.emailCount - a.emailCount);
    return matching.slice(0, 10).map((c) => ({
      id: c._id,
      email: c.email,
      name: c.name ?? null,
      company: c.company ?? null,
      title: c.title ?? null,
    }));
  },
});

/**
 * Compatibility lookup for existing clients: recent contacts only, to bound
 * database reads. New clients use nameForEmail for exact sender lookups.
 * Person displayName takes precedence. Preserve the array response format.
 */
export const nameMap = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];
    const contacts = await ctx.db
      .query("contacts")
      .withIndex("by_user_lastEmailed", (q) => q.eq("userId", userId))
      .order("desc")
      .take(512);
    const named = contacts.filter((c) => c.name);

    const personIds = [
      ...new Set(named.map((c) => c.personId).filter(Boolean) as Id<"persons">[]),
    ];
    const persons = await Promise.all(personIds.map((id) => ctx.db.get(id)));
    const personMap = new Map<string, { name: string; manual: boolean }>();
    for (const p of persons) {
      if (p && p.userId === userId) personMap.set(p._id, { name: p.displayName, manual: !!p.manuallyNamed });
    }

    // manual=true when the user set the name by hand (person rename or contact
    // edit). The frontend lets manual names OUTRANK the email header's display
    // name; auto-learned ones still defer to a meaningful header.
    const entries: Array<{ email: string; name: string; manual: boolean }> = [];
    for (const c of named) {
      const email = c.email.toLowerCase();
      const contactManual = c.isAutoLearned === false;
      const viaPerson = c.personId ? personMap.get(c.personId) : undefined;
      if (viaPerson) {
        entries.push({ email, name: viaPerson.name, manual: viaPerson.manual || contactManual });
      } else if (c.name) {
        entries.push({ email, name: c.name, manual: contactManual });
      }
    }
    return entries;
  },
});

/** Bounded, indexed enrichment for a sender currently on screen. */
export const nameForEmail = query({
  args: { email: v.string() },
  returns: v.union(v.object({ name: v.string(), manual: v.boolean() }), v.null()),
  handler: async (ctx, { email }) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const contact = await ctx.db.query("contacts")
      .withIndex("by_user_email", (q) =>
        q.eq("userId", userId).eq("email", email.toLowerCase().trim()),
      ).first();
    if (!contact) return null;
    const person = contact.personId ? await ctx.db.get(contact.personId) : null;
    if (person && person.userId === userId && person.displayName) {
      return { name: person.displayName, manual: !!person.manuallyNamed || contact.isAutoLearned === false };
    }
    return contact.name ? { name: contact.name, manual: contact.isAutoLearned === false } : null;
  },
});

/**
 * Reset auto-learned company/title/phone on all auto-learned contacts (to
 * clear noisy old-parser data). The frontend exposes this from settings.
 */
export const resetAuto = mutation({
  args: {},
  handler: async (ctx) => {
    const userId = await requireUser(ctx);
    const all = await ctx.db
      .query("contacts")
      .withIndex("by_user_email", (q) => q.eq("userId", userId))
      .collect();
    let count = 0;
    for (const c of all) {
      if (!c.isAutoLearned) continue;
      await ctx.db.patch(c._id, {
        company: undefined,
        title: undefined,
        phone: undefined,
      });
      count++;
    }
    return { reset: count };
  },
});

// ─────────────────────────────────────────────────────────────────────────────
// Internal — called by Gmail/Microsoft sync workers (Phase 4)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Upsert a contact from a single email participant, optionally extracting a
 * better name from the message body (sender only). Always ensures the contact
 * is linked to a Person.
 *
 * Caller should pass:
 *   - `email` lowercased+trimmed
 *   - `isSender` true if this participant is the From: address
 *   - `isOutbound` true if the user sent this email (counts toward emailCount)
 *   - `bodyText` if available (used for sender name extraction)
 */
export const upsertFromEmail = internalMutation({
  args: {
    userId: v.id("users"),
    email: v.string(),
    name: v.optional(v.union(v.string(), v.null())),
    isSender: v.boolean(),
    isOutbound: v.boolean(),
    bodyText: v.optional(v.union(v.string(), v.null())),
    receivedAt: v.number(),
    sigCompany: v.optional(v.union(v.string(), v.null())),
    sigTitle: v.optional(v.union(v.string(), v.null())),
    sigPhone: v.optional(v.union(v.string(), v.null())),
  },
  handler: async (ctx, args) => {
    const email = args.email.toLowerCase().trim();
    if (!email || !email.includes("@")) return null;
    if (/noreply|no-reply|donotreply|mailer-daemon|notifications?@|bounce/i.test(email)) {
      return null;
    }

    let participantName = args.name ?? null;
    if (
      args.isSender &&
      (!participantName || looksLikeEmailLocalPart(participantName)) &&
      args.bodyText
    ) {
      const extracted = extractNameFromBody(args.bodyText);
      if (extracted) participantName = extracted;
    }

    const existing = await ctx.db
      .query("contacts")
      .withIndex("by_user_email", (q) =>
        q.eq("userId", args.userId).eq("email", email),
      )
      .unique();

    let contactId: Id<"contacts">;

    if (existing) {
      contactId = existing._id;
      const patch: Partial<Doc<"contacts">> = {};

      if (args.isOutbound) patch.emailCount = existing.emailCount + 1;
      // Throttle lastEmailed to daily granularity. This runs for EVERY new
      // email; patching the row each time invalidated the query cache for
      // nameMap/autocomplete/contacts.list — which every open client then
      // re-read in full (the same write-amplification shape that caused two
      // prior cost incidents). Recency ranking doesn't need sub-day
      // precision.
      const LAST_EMAILED_GRANULARITY_MS = 24 * 60 * 60 * 1000;
      if (
        args.receivedAt >
        (existing.lastEmailed ?? 0) + LAST_EMAILED_GRANULARITY_MS
      ) {
        patch.lastEmailed = args.receivedAt;
      }
      if (!existing.name && participantName) patch.name = participantName;
      if (
        existing.name &&
        existing.isAutoLearned &&
        looksLikeEmailLocalPart(existing.name) &&
        participantName &&
        !looksLikeEmailLocalPart(participantName)
      ) {
        patch.name = participantName;
      }
      // Keep the derived person-matching keys in sync (see schema comment).
      if (typeof patch.name === "string") {
        patch.normalizedName = normalizeName(patch.name);
      }
      if (existing.normalizedLocalPart === undefined) {
        patch.normalizedLocalPart = emailPrefix(email);
      }
      if (existing.isAutoLearned && args.isSender) {
        if (!existing.company && args.sigCompany) patch.company = args.sigCompany;
        if (!existing.title && args.sigTitle) patch.title = args.sigTitle;
        if (!existing.phone && args.sigPhone) patch.phone = args.sigPhone;
      }
      if (Object.keys(patch).length > 0) {
        await ctx.db.patch(existing._id, patch);
      }
    } else {
      contactId = await ctx.db.insert("contacts", {
        userId: args.userId,
        email,
        name: participantName ?? undefined,
        company: args.isSender ? args.sigCompany ?? undefined : undefined,
        title: args.isSender ? args.sigTitle ?? undefined : undefined,
        phone: args.isSender ? args.sigPhone ?? undefined : undefined,
        lastEmailed: args.receivedAt,
        emailCount: args.isOutbound ? 1 : 0,
        isAutoLearned: true,
        normalizedName: participantName
          ? normalizeName(participantName)
          : undefined,
        normalizedLocalPart: emailPrefix(email),
      });
    }

    try {
      await assignOrCreatePerson(
        ctx,
        args.userId,
        contactId,
        email,
        participantName,
      );
    } catch {
      // Non-critical — backfill can retry.
    }

    return contactId;
  },
});

// ─────────────────────────────────────────────────────────────────────────────
// Recipient-contact backfill — chunked, resumable.
//
// Scans the user's already-synced emails for OUTBOUND messages and upserts
// contacts for every TO/CC/BCC recipient. Necessary for users who imported
// their inbox before the per-email outbound recipient extraction landed.
//
// Trigger surfaces:
//   - `startContactBackfill(accountId)` — public mutation, called by the
//     "Rebuild contacts" button in Settings.
//   - `_resumeOrStartContactBackfill(accountId)` — internal, fired by the
//     historical-sync resume cron once the historical import is COMPLETED but
//     the contact backfill hasn't yet run.
// ─────────────────────────────────────────────────────────────────────────────

const CONTACT_BACKFILL_BATCH = 200;

export const startContactBackfill = mutation({
  args: { accountId: v.id("mailAccounts") },
  handler: async (ctx, { accountId }) => {
    const userId = await requireUser(ctx);
    const account = await ctx.db.get(accountId);
    if (!account || account.userId !== userId) {
      throw new Error("Account not found");
    }
    if (account.contactBackfillStatus === "IN_PROGRESS") {
      throw new Error("Contact backfill already running");
    }
    await ctx.db.patch(accountId, {
      contactBackfillStatus: "IN_PROGRESS",
      contactBackfillCursor: undefined,
      contactBackfillCount: 0,
    });
    await ctx.scheduler.runAfter(0, internal.contacts._backfillRecipientsChunk, {
      accountId,
      cursor: undefined,
    });
    return { ok: true };
  },
});

// Internal kickoff used by the resume cron — same as startContactBackfill but
// won't throw if a backfill is already running, and is a no-op if the account
// is already COMPLETED.
export const _resumeOrStartContactBackfill = internalMutation({
  args: { accountId: v.id("mailAccounts") },
  handler: async (ctx, { accountId }) => {
    const account = await ctx.db.get(accountId);
    if (!account) return;
    if (account.contactBackfillStatus === "COMPLETED") return;
    if (account.contactBackfillStatus === "IN_PROGRESS") return;
    await ctx.db.patch(accountId, {
      contactBackfillStatus: "IN_PROGRESS",
      contactBackfillCursor: undefined,
      contactBackfillCount: account.contactBackfillCount ?? 0,
    });
    await ctx.scheduler.runAfter(0, internal.contacts._backfillRecipientsChunk, {
      accountId,
      cursor: undefined,
    });
  },
});

export const _backfillRecipientsChunk = internalMutation({
  args: {
    accountId: v.id("mailAccounts"),
    // Cursor: only consider emails with receivedAt strictly less than this.
    // Undefined on the first invocation (start at the most recent).
    cursor: v.optional(v.number()),
  },
  handler: async (ctx, { accountId, cursor }) => {
    const account = await ctx.db.get(accountId);
    if (!account) return;

    // All addresses the user owns — we skip these as recipients (don't add
    // self) and use them to detect outbound messages.
    const userAccounts = await ctx.db
      .query("mailAccounts")
      .withIndex("by_user", (q) => q.eq("userId", account.userId))
      .collect();
    const selfEmails = new Set(
      userAccounts.map((a) => a.email.toLowerCase().trim()),
    );

    const emailsBatch = await ctx.db
      .query("emails")
      .withIndex("by_account_receivedAt", (q) =>
        cursor !== undefined
          ? q.eq("accountId", accountId).lt("receivedAt", cursor)
          : q.eq("accountId", accountId),
      )
      .order("desc")
      .take(CONTACT_BACKFILL_BATCH);

    let count = account.contactBackfillCount ?? 0;
    let lastReceivedAt: number | undefined;

    for (const email of emailsBatch) {
      lastReceivedAt = email.receivedAt;
      const from = email.fromAddress.toLowerCase().trim();
      // Outbound = sender is one of the user's own addresses.
      if (!selfEmails.has(from)) continue;

      const recipients = [
        ...((email.toAddresses as { email?: string; name?: string }[] | undefined) ?? []),
        ...((email.ccAddresses as { email?: string; name?: string }[] | undefined) ?? []),
        ...((email.bccAddresses as { email?: string; name?: string }[] | undefined) ?? []),
      ];
      for (const r of recipients) {
        const addr = (r?.email ?? "").toLowerCase().trim();
        if (!addr || !addr.includes("@")) continue;
        if (selfEmails.has(addr)) continue;
        await ctx.scheduler.runAfter(0, internal.contacts.upsertFromEmail, {
          userId: account.userId,
          email: addr,
          name: r?.name ?? null,
          isSender: false,
          isOutbound: true,
          bodyText: null,
          receivedAt: email.receivedAt,
        });
        count++;
      }
    }

    const isFullBatch = emailsBatch.length === CONTACT_BACKFILL_BATCH;
    if (isFullBatch && lastReceivedAt !== undefined) {
      await ctx.db.patch(accountId, {
        contactBackfillCursor: lastReceivedAt,
        contactBackfillCount: count,
      });
      await ctx.scheduler.runAfter(
        0,
        internal.contacts._backfillRecipientsChunk,
        { accountId, cursor: lastReceivedAt },
      );
      return;
    }

    // Last chunk — finalize.
    await ctx.db.patch(accountId, {
      contactBackfillStatus: "COMPLETED",
      contactBackfillCount: count,
      contactBackfillCompletedAt: Date.now(),
    });
  },
});

// ─────────────────────────────────────────────────────────────────────────────
// One-shot backfill of the derived person-matching keys (normalizedName /
// normalizedLocalPart) on legacy contact rows. Batched cursor walk;
// self-reschedules until done. Kick off with:
//   npx convex run contacts:backfillSearchFields '{}'
// ─────────────────────────────────────────────────────────────────────────────

export const backfillSearchFields = internalMutation({
  args: { cursor: v.optional(v.number()) },
  handler: async (ctx, { cursor }) => {
    const rows = await ctx.db
      .query("contacts")
      .withIndex("by_creation_time", (q) =>
        cursor !== undefined ? q.gt("_creationTime", cursor) : q,
      )
      .order("asc")
      .take(200);
    let patched = 0;
    for (const c of rows) {
      const patch: Partial<Doc<"contacts">> = {};
      if (c.normalizedName === undefined && c.name) {
        patch.normalizedName = normalizeName(c.name);
      }
      if (c.normalizedLocalPart === undefined) {
        patch.normalizedLocalPart = emailPrefix(c.email);
      }
      if (Object.keys(patch).length > 0) {
        await ctx.db.patch(c._id, patch);
        patched++;
      }
    }
    if (rows.length > 0) {
      await ctx.scheduler.runAfter(
        1_000,
        internal.contacts.backfillSearchFields,
        { cursor: rows[rows.length - 1]._creationTime },
      );
      return { patched, status: "continuing" };
    }
    return { patched, status: "done" };
  },
});
