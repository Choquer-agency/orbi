"use node";

// ─────────────────────────────────────────────────────────────────────────────
// gmail.ts — Gmail incremental sync (history API) + chunked continuation.
//
// Ported from:
//   - packages/backend/src/services/gmail/gmail-sync.ts
//   - packages/backend/src/workers/gmail-sync.worker.ts
//
// Architecture notes
// ──────────────────
// Convex actions have a hard runtime ceiling around 10 minutes; we target
// ~2 minutes per chunk to stay well under that. The flow is:
//
//   1. `syncIncremental` (public action) — auth-checked, called by the user
//      "Sync now" button or by the cron job. It reads the current cursor and
//      schedules `_continueSync` with no work to do up front.
//   2. `_continueSync` (internalAction) — fetches a slice of work (one page
//      of history results, or one batch of changed thread ids), persists
//      everything via gmailData mutations, and if there's more to do it
//      schedules another `_continueSync` invocation. Otherwise it stamps the
//      new historyId as `syncCursor` and stops.
//
// Auto-reply for OOO is implemented as `_sendAutoReplyIfAllowed`, scheduled
// from `_onNewEmailInserted` for inbound mail when the user has an active
// auto-reply delegation.
// ─────────────────────────────────────────────────────────────────────────────

import { action, internalAction } from "../_generated/server";
import type { ActionCtx } from "../_generated/server";
import { internal } from "../_generated/api";
import { v } from "convex/values";
import type { Id } from "../_generated/dataModel";
import { requireUser } from "../lib/auth";
import { withRefreshOn401 } from "../oauth/tokenManager";
import { preprocessEmailBody } from "../lib/emailPreprocess";

// Per-chunk work caps. Tuned to stay well below Convex's per-action limit.
const THREADS_PER_CHUNK = 25;
const HISTORY_PAGE_SIZE = 100;
// Initial-sync cap: number of threads pulled when we have no cursor at all.
const INITIAL_THREAD_COUNT = 200;

// ─────────────────────────────────────────────────────────────────────────────
// Types — Gmail REST shapes (only the fields we touch)
// ─────────────────────────────────────────────────────────────────────────────
interface GmailHeader {
  name?: string;
  value?: string;
}
interface GmailPayload {
  mimeType?: string;
  filename?: string;
  headers?: GmailHeader[];
  body?: { data?: string; size?: number; attachmentId?: string };
  parts?: GmailPayload[];
}
interface GmailMessage {
  id?: string;
  threadId?: string;
  snippet?: string;
  internalDate?: string;
  labelIds?: string[];
  payload?: GmailPayload;
}
interface GmailHistoryEntry {
  messages?: { id?: string; threadId?: string }[];
  messagesAdded?: { message?: { id?: string; threadId?: string } }[];
  messagesDeleted?: { message?: { id?: string; threadId?: string } }[];
  labelsAdded?: { message?: { id?: string; threadId?: string } }[];
  labelsRemoved?: { message?: { id?: string; threadId?: string } }[];
}
interface GmailHistoryResponse {
  history?: GmailHistoryEntry[];
  nextPageToken?: string;
  historyId?: string;
}
interface GmailThreadListResponse {
  threads?: { id?: string; historyId?: string }[];
  nextPageToken?: string;
  resultSizeEstimate?: number;
}
interface GmailThreadResponse {
  id?: string;
  historyId?: string;
  messages?: GmailMessage[];
}
interface GmailProfileResponse {
  emailAddress?: string;
  historyId?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// fetch wrapper — surfaces a `status` property on errors so withRefreshOn401
// can detect a 401 and refresh the token.
// ─────────────────────────────────────────────────────────────────────────────
async function gmailFetch<T>(
  url: string,
  accessToken: string,
): Promise<T> {
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) {
    const body = await res.text();
    const err = new Error(
      `Gmail API ${res.status} ${res.statusText}: ${body.slice(0, 300)}`,
    ) as Error & { status: number };
    err.status = res.status;
    throw err;
  }
  return (await res.json()) as T;
}

// ─────────────────────────────────────────────────────────────────────────────
// MIME header / body helpers (1:1 port of Prisma version)
// ─────────────────────────────────────────────────────────────────────────────
function getHeader(
  headers: GmailHeader[] | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  return headers.find((h) => h.name?.toLowerCase() === name.toLowerCase())
    ?.value;
}

function parseAddress(raw: string): { email: string; name?: string } {
  if (!raw) return { email: "" };
  const trimmed = raw.trim();
  if (!trimmed) return { email: "" };
  // "Name" <email@x.com>
  const m = trimmed.match(/^(.+?)\s*<([^>]+)>\s*$/);
  if (m) {
    const name = m[1].replace(/"/g, "").trim();
    return { name: name || undefined, email: m[2].trim() };
  }
  // Bare email
  if (trimmed.includes("@")) return { email: trimmed };
  return { email: trimmed };
}

function parseAddressList(
  raw: string | undefined,
): { email: string; name?: string }[] {
  if (!raw) return [];
  return raw.split(",").map((a) => parseAddress(a));
}

function decodeBase64Url(b64url: string): string {
  // Convert base64url → base64, then decode UTF-8.
  const padded =
    b64url.replace(/-/g, "+").replace(/_/g, "/") +
    "=".repeat((4 - (b64url.length % 4)) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder("utf-8").decode(bytes);
}

function getBody(payload: GmailPayload): { text: string; html: string } {
  let text = "";
  let html = "";
  // Strip params like "text/html; charset=UTF-8" → "text/html"
  const mt = (payload.mimeType ?? "").split(";")[0].trim().toLowerCase();
  if (mt === "text/plain" && payload.body?.data) {
    text = decodeBase64Url(payload.body.data);
  } else if (mt === "text/html" && payload.body?.data) {
    html = decodeBase64Url(payload.body.data);
  }
  if (payload.parts) {
    for (const part of payload.parts) {
      const sub = getBody(part);
      if (sub.text && !text) text = sub.text;
      if (sub.html && !html) html = sub.html;
    }
  }
  return { text, html };
}

interface ParsedAttachment {
  filename: string;
  mimeType: string;
  size: number;
  providerAttachmentId?: string;
  contentId?: string;
}

function getAttachments(
  payload: GmailPayload,
  out: ParsedAttachment[] = [],
): ParsedAttachment[] {
  const cidHeader = payload.headers?.find(
    (h) => h.name?.toLowerCase() === "content-id",
  );
  const hasFilename = payload.filename && payload.filename.length > 0;
  const hasCid = !!cidHeader?.value;
  if ((hasFilename || hasCid) && payload.body?.attachmentId) {
    const contentId = cidHeader?.value?.replace(/[<>]/g, "");
    const mimeType = payload.mimeType || "application/octet-stream";
    out.push({
      filename:
        payload.filename ||
        `inline-${contentId || payload.body.attachmentId}.${
          mimeType.split("/")[1] || "bin"
        }`,
      mimeType,
      size: payload.body.size ?? 0,
      providerAttachmentId: payload.body.attachmentId,
      contentId: contentId ?? undefined,
    });
  }
  if (payload.parts) {
    for (const part of payload.parts) getAttachments(part, out);
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// Conversation splitter — Gmail occasionally collapses unrelated emails into
// a single thread. Split into independent groups using In-Reply-To /
// References. (Direct port of the Prisma worker.)
// ─────────────────────────────────────────────────────────────────────────────
function splitIntoConversations(messages: GmailMessage[]): GmailMessage[][] {
  // DISABLED: trust Gmail's threadId. The header-based splitter
  // permanently fractured threads whenever an outgoing message had a
  // missing/placeholder Message-ID, which broke replies in both Orbi and
  // downstream clients (Spark). Gmail occasionally collapsing unrelated
  // emails into one thread is the lesser evil.
  if (messages.length === 0) return [];
  return [messages];
}

// ─────────────────────────────────────────────────────────────────────────────
// Persist a single Gmail thread (split into sub-threads if necessary).
// Returns the count of newly inserted emails so the caller can dispatch
// downstream work (notifications, classification, etc.) for those alone.
// ─────────────────────────────────────────────────────────────────────────────
async function persistGmailThread(
  ctx: ActionCtx,
  args: {
    accountId: Id<"mailAccounts">;
    gmailThreadId: string;
    messages: GmailMessage[];
    userEmails: string[];
  },
): Promise<{
  newEmailIds: Id<"emails">[];
  bodyTextByEmailId: Record<string, string | null>;
  isOutboundByEmailId: Record<string, boolean>;
}> {
  const { accountId, gmailThreadId, messages, userEmails } = args;
  const newEmailIds: Id<"emails">[] = [];
  const bodyTextByEmailId: Record<string, string | null> = {};
  const isOutboundByEmailId: Record<string, boolean> = {};

  if (messages.length === 0) {
    return { newEmailIds, bodyTextByEmailId, isOutboundByEmailId };
  }

  const groups = splitIntoConversations(messages);

  for (let groupIdx = 0; groupIdx < groups.length; groupIdx++) {
    const group = groups[groupIdx];
    const firstMsg = group[0];
    const lastMsg = group[group.length - 1];
    const firstHeaders = firstMsg.payload?.headers ?? [];

    const subThreadId =
      groups.length === 1 ? gmailThreadId : `${gmailThreadId}::${groupIdx}`;

    const subject = getHeader(firstHeaders, "Subject") || "(no subject)";
    const lastSnippet = lastMsg.snippet || "";
    const threadLabels = [
      ...new Set(group.flatMap((m) => m.labelIds ?? [])),
    ];

    const participants = new Set<string>();
    for (const msg of group) {
      const headers = msg.payload?.headers ?? [];
      const from = getHeader(headers, "From");
      if (from) parseAddressList(from).forEach((a) => participants.add(a.email));
      const to = getHeader(headers, "To");
      if (to) parseAddressList(to).forEach((a) => participants.add(a.email));
    }

    const lastDate = lastMsg.internalDate
      ? Number(lastMsg.internalDate)
      : Date.now();

    let lastReceivedAt: number | undefined;
    for (const msg of [...group].reverse()) {
      const msgHeaders = msg.payload?.headers ?? [];
      const msgFrom = parseAddress(getHeader(msgHeaders, "From") || "");
      if (
        msgFrom.email &&
        !userEmails.includes(msgFrom.email.toLowerCase())
      ) {
        lastReceivedAt = msg.internalDate
          ? Number(msg.internalDate)
          : Date.now();
        break;
      }
    }

    // Gate the upsert on a fingerprint match so no-op deltas don't fire it.
    const tIsRead = !threadLabels.includes("UNREAD");
    const tIsStarred = threadLabels.includes("STARRED");
    const tIsArchived =
      !threadLabels.includes("INBOX") && !threadLabels.includes("SENT");
    // TRASH on the label union only means SOME message is trashed (e.g. a
    // discarded draft) — if Gmail still stamps INBOX, the conversation is
    // alive. Treating any TRASH as thread-trashed vanished a live thread
    // when its deleted draft got (correctly) trashed (Bryce 2026-08-25).
    const tIsTrashed =
      threadLabels.includes("TRASH") && !threadLabels.includes("INBOX");
    const tParticipants = [...participants];
    const tSnippet = lastSnippet || undefined;
    const tFp = (await ctx.runQuery(
      internal.sync.gmailData._getThreadFingerprint,
      { accountId, providerThreadId: subThreadId },
    )) as {
      id: Id<"threads">;
      subject: string;
      snippet?: string;
      isRead: boolean;
      isStarred: boolean;
      isArchived: boolean;
      isTrashed: boolean;
      labels: string[];
      participantEmails: string[];
      messageCount: number;
      lastMessageAt: number;
      lastReceivedAt?: number;
    } | null;
    const tMatches =
      tFp &&
      tFp.subject === subject &&
      tFp.snippet === tSnippet &&
      tFp.isRead === tIsRead &&
      tFp.isStarred === tIsStarred &&
      tFp.isArchived === tIsArchived &&
      tFp.isTrashed === tIsTrashed &&
      tFp.messageCount === group.length &&
      tFp.lastMessageAt === lastDate &&
      (tFp.lastReceivedAt ?? undefined) === (lastReceivedAt ?? undefined) &&
      tFp.labels.length === threadLabels.length &&
      tFp.labels.every((l, i) => l === threadLabels[i]) &&
      tFp.participantEmails.length === tParticipants.length &&
      tFp.participantEmails.every((p, i) => p === tParticipants[i]);
    let threadId: Id<"threads">;
    if (tMatches) {
      threadId = tFp!.id;
    } else {
      threadId = await ctx.runMutation(
        internal.sync.gmailData._upsertThread,
        {
          accountId,
          providerThreadId: subThreadId,
          subject,
          snippet: tSnippet,
          isRead: tIsRead,
          isStarred: tIsStarred,
          isArchived: tIsArchived,
          isTrashed: tIsTrashed,
          labels: threadLabels,
          participantEmails: tParticipants,
          messageCount: group.length,
          lastMessageAt: lastDate,
          lastReceivedAt,
        },
      );
    }

    for (const msg of group) {
      const headers = msg.payload?.headers ?? [];
      const msgId = msg.id;
      if (!msgId) continue;

      const from = parseAddress(getHeader(headers, "From") || "");
      const toRaw = getHeader(headers, "To");
      const ccRaw = getHeader(headers, "Cc");
      const bccRaw = getHeader(headers, "Bcc");
      const internetMessageId = getHeader(headers, "Message-ID");
      const inReplyTo = getHeader(headers, "In-Reply-To");
      const referencesRaw = getHeader(headers, "References") || "";
      const refs = referencesRaw.split(/\s+/).filter(Boolean);

      const body = msg.payload ? getBody(msg.payload) : { text: "", html: "" };
      const attachments = msg.payload ? getAttachments(msg.payload) : [];
      const labels = msg.labelIds ?? [];

      // A TRASHED draft is a DELETED draft. Without this, discarding a
      // Gmail-synced draft (local delete + provider trash) got undone by the
      // next thread sync re-importing the message — Gmail keeps the DRAFT
      // label on trashed drafts, so it resurrected as a live draft forever
      // (Bryce 2026-08-21: "I click yes and it's still there").
      if (labels.includes("TRASH") && labels.includes("DRAFT")) {
        await ctx.runMutation(internal.sync.gmailData._deleteEmailIfExists, {
          accountId,
          providerMessageId: msgId,
        });
        continue;
      }
      const receivedAt = msg.internalDate
        ? Number(msg.internalDate)
        : Date.now();

      // Pre-sanitize + strip quoted history once on ingest. The client just
      // plugs `bodyHtmlTrimmed` into the iframe — no per-render work.
      const subjectHeader = getHeader(headers, "Subject") || "";

      // Pre-check fingerprint: if this email already exists and its mutable
      // metadata (threadId/read/starred/labels) hasn't changed, skip both
      // the body preprocessing AND the upsert call. Gmail's history.list
      // surfaces a lot of no-op deltas (label recomputes, importance bumps),
      // and this is what keeps `_upsertEmail` from spamming the log.
      const isRead = !labels.includes("UNREAD");
      const isStarred = labels.includes("STARRED");
      const fingerprint = (await ctx.runQuery(
        internal.sync.gmailData._getEmailFingerprint,
        { providerMessageId: msgId },
      )) as {
        id: Id<"emails">;
        threadId: Id<"threads">;
        isRead: boolean;
        isStarred: boolean;
        isDraft: boolean;
        labels: string[];
      } | null;
      if (
        fingerprint &&
        fingerprint.threadId === threadId &&
        fingerprint.isRead === isRead &&
        fingerprint.isStarred === isStarred &&
        fingerprint.isDraft === labels.includes("DRAFT") &&
        fingerprint.labels.length === labels.length &&
        fingerprint.labels.every((l, i) => l === labels[i])
      ) {
        continue;
      }

      const pre = preprocessEmailBody(
        body.html || undefined,
        body.text || undefined,
        subjectHeader,
      );

      const upsertResult: { emailId: Id<"emails">; isNew: boolean } =
        await ctx.runMutation(internal.sync.gmailData._upsertEmail, {
          accountId,
          threadId,
          providerMessageId: msgId,
          internetMessageId,
          inReplyTo,
          references: refs,
          fromAddress: from.email,
          fromName: from.name,
          toAddresses: parseAddressList(toRaw),
          ccAddresses: parseAddressList(ccRaw),
          bccAddresses: parseAddressList(bccRaw),
          subject: getHeader(headers, "Subject") || "(no subject)",
          bodyText: body.text || undefined,
          bodyHtml: body.html || undefined,
          bodyHtmlClean: pre.bodyHtmlClean,
          bodyHtmlTrimmed: pre.bodyHtmlTrimmed,
          hasQuotedHistory: pre.hasQuotedHistory,
          isForwarded: pre.isForwarded,
          snippet: msg.snippet || undefined,
          isRead: !labels.includes("UNREAD"),
          isStarred: labels.includes("STARRED"),
          isDraft: labels.includes("DRAFT"),
          labels,
          hasAttachments: attachments.length > 0,
          receivedAt,
          sentAt: labels.includes("SENT") ? receivedAt : undefined,
        });

      if (upsertResult.isNew) {
        newEmailIds.push(upsertResult.emailId);
        bodyTextByEmailId[upsertResult.emailId] = body.text || null;
        // Per-message outbound check: this specific email is outbound iff its
        // From: header matches one of the user's mailbox addresses. Don't fall
        // back to thread-level SENT label — a thread can mix inbound + outbound
        // messages and we don't want to mis-tag inbound replies as outbound.
        const fromLower = from.email?.toLowerCase();
        isOutboundByEmailId[upsertResult.emailId] =
          !!fromLower && userEmails.includes(fromLower);
        if (attachments.length > 0) {
          await ctx.runMutation(internal.sync.gmailData._insertAttachments, {
            emailId: upsertResult.emailId,
            attachments,
          });
        }
      }
    }
  }

  // If we split a previously-combined thread, drop the now-empty original.
  if (groups.length > 1) {
    await ctx.runMutation(internal.sync.gmailData._cleanupEmptyThread, {
      accountId,
      providerThreadId: gmailThreadId,
    });
  }

  return { newEmailIds, bodyTextByEmailId, isOutboundByEmailId };
}

// ─────────────────────────────────────────────────────────────────────────────
// Background self-heal: scans for orphan threads (zero email rows) across all
// active Gmail accounts and refetches them. Cron-driven; safe to run idempotently.
// ─────────────────────────────────────────────────────────────────────────────
const ORPHAN_REPAIR_BATCH = 25; // cap per run so we never block on a huge backlog

export const repairOrphanThreads = internalAction({
  args: {},
  handler: async (ctx): Promise<{ scanned: number; repaired: number; failed: number }> => {
    const accounts: Array<{ _id: Id<"mailAccounts"> }> = await ctx.runQuery(
      internal.sync.gmailData._listActiveAccounts,
      {},
    );
    let scanned = 0;
    let repaired = 0;
    let failed = 0;

    for (const a of accounts) {
      const orphans: Array<{
        threadId: Id<"threads">;
        providerThreadId: string;
        userEmails: string[];
        hasEmail: boolean;
      }> = await ctx.runQuery(internal.sync.gmailData._listOrphanThreads, {
        accountId: a._id,
        limit: ORPHAN_REPAIR_BATCH,
      });
      scanned += orphans.length;
      for (const o of orphans) {
        if (o.hasEmail) {
          // Healthy — freshly-created thread that did get its emails. Just
          // clear the flag; no Gmail refetch needed.
          await ctx.runMutation(internal.sync.gmailData._clearNeedsRepair, {
            threadId: o.threadId,
          });
          continue;
        }
        // Genuine orphan (0 email rows) — refetch from Gmail. The flag clears
        // on the next pass once emails land (hasEmail becomes true).
        try {
          await syncOneThread(ctx, a._id, o.providerThreadId, o.userEmails);
          repaired++;
        } catch (err) {
          failed++;
          console.error(`[orphan-repair] thread ${o.threadId} failed:`, err);
        }
      }
    }
    return { scanned, repaired, failed };
  },
});

// ─────────────────────────────────────────────────────────────────────────────
// Re-fetch an entire thread from Gmail. Used to repair threads that came
// through with no email rows (orphan threads from historical sync hiccups).
// ─────────────────────────────────────────────────────────────────────────────
export const refreshThread = action({
  args: { threadId: v.id("threads") },
  handler: async (ctx, { threadId }): Promise<{ ok: boolean; reason?: string; emailCount?: number }> => {
    const userId = await requireUser(ctx);
    const data = (await ctx.runQuery(
      internal.sync.gmailData._getThreadForRefresh,
      { threadId },
    )) as {
      providerThreadId: string;
      accountId: Id<"mailAccounts">;
      ownerUserId: Id<"users">;
      provider: string;
      userEmails: string[];
    } | null;
    if (!data) return { ok: false, reason: "Thread not found" };
    if (data.ownerUserId !== userId) return { ok: false, reason: "Not authorized" };
    if (data.provider !== "GMAIL") return { ok: false, reason: "Only Gmail supported" };

    await syncOneThread(ctx, data.accountId, data.providerThreadId, data.userEmails);
    return { ok: true };
  },
});

// ─────────────────────────────────────────────────────────────────────────────
// Re-fetch a single email from Gmail and patch its body / sender fields.
// Used to repair emails that came through with empty body or sender during a
// historical sync (e.g., calendar invites, RSVP notifications).
// ─────────────────────────────────────────────────────────────────────────────
export const refreshEmail = action({
  args: { emailId: v.id("emails") },
  handler: async (ctx, { emailId }): Promise<{ ok: boolean; reason?: string }> => {
    const userId = await requireUser(ctx);
    const data = (await ctx.runQuery(
      internal.sync.gmailData._getEmailForRefresh,
      { emailId },
    )) as {
      providerMessageId: string;
      accountId: Id<"mailAccounts">;
      ownerUserId: Id<"users">;
      provider: string;
    } | null;
    if (!data) return { ok: false, reason: "Email not found" };
    if (data.ownerUserId !== userId) return { ok: false, reason: "Not authorized" };
    if (data.provider !== "GMAIL") return { ok: false, reason: "Only Gmail supported" };

    const message: GmailMessage = await withRefreshOn401(
      ctx,
      data.accountId,
      async (token) =>
        await gmailFetch<GmailMessage>(
          `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(
            data.providerMessageId,
          )}?format=full`,
          token,
        ),
    );
    const headers = message.payload?.headers ?? [];
    const from = parseAddress(getHeader(headers, "From") || "");
    const body = getBody(message.payload ?? {});
    await ctx.runMutation(internal.sync.gmailData._patchEmailBodyAndFrom, {
      emailId,
      fromAddress: from.email,
      fromName: from.name,
      bodyHtml: body.html || undefined,
      bodyText: body.text || undefined,
    });
    return { ok: true };
  },
});

// ─────────────────────────────────────────────────────────────────────────────
// Public trigger: queue an incremental sync for a single account. The caller
// must own `accountId`.
// ─────────────────────────────────────────────────────────────────────────────
export const syncIncremental = action({
  args: { accountId: v.id("mailAccounts") },
  handler: async (ctx, { accountId }) => {
    const userId = await requireUser(ctx);
    const account = await ctx.runQuery(
      internal.sync.gmailData._getAccountForSync,
      { accountId },
    );
    if (!account) throw new Error("Account not found");
    if (account.userId !== userId) throw new Error("Account not found");
    if (account.provider !== "GMAIL") {
      throw new Error("Account is not a Gmail account");
    }

    // Schedule the first chunk. The chunk reads the cursor itself, so the
    // trigger doesn't need to pass it through.
    await ctx.scheduler.runAfter(0, internal.sync.gmail._continueSync, {
      accountId,
      pageToken: undefined,
      mode: "auto",
    });
    return { queued: true };
  },
});

// ─────────────────────────────────────────────────────────────────────────────
// Cron-driven entry point. No auth (called by Convex cron). Iterates over all
// active Gmail accounts and schedules a sync for each.
// ─────────────────────────────────────────────────────────────────────────────
export const syncAllActiveAccounts = internalAction({
  args: {
    // Split by push-watch status so watched accounts stop paying the 1-min
    // poll: default (undefined/false) syncs only accounts WITHOUT a live
    // watch; true syncs ONLY watched accounts (the 10-min fallback that
    // catches dropped Pub/Sub messages).
    watchedOnly: v.optional(v.boolean()),
  },
  handler: async (ctx, { watchedOnly }) => {
    const accounts: Array<{
      _id: Id<"mailAccounts">;
      watchExpiration?: number;
    }> = await ctx.runQuery(internal.sync.gmailData._listActiveAccounts, {});
    // A watch within 5 min of expiry is treated as dead — the poll resumes
    // before pushes can silently stop.
    const watchCutoff = Date.now() + 5 * 60_000;
    let scheduled = 0;
    for (const a of accounts) {
      const hasLiveWatch =
        a.watchExpiration !== undefined && a.watchExpiration > watchCutoff;
      if (watchedOnly ? !hasLiveWatch : hasLiveWatch) continue;
      await ctx.scheduler.runAfter(0, internal.sync.gmail._continueSync, {
        accountId: a._id,
        pageToken: undefined,
        mode: "auto",
      });
      scheduled++;
    }
    return { scheduled };
  },
});

// ─────────────────────────────────────────────────────────────────────────────
// Resumable chunk runner. Two modes:
//   - "auto":     decide between history-API incremental sync and an
//                 initial thread-list pull based on whether a syncCursor
//                 exists. Used by syncIncremental + cron.
//   - "history":  continuation of an in-progress history-API pagination.
//   - "initial":  continuation of an in-progress initial thread-list pull.
//
// `pageToken` carries the position. When the entire sync is done the
// chunk stamps the new historyId on the account and stops.
// ─────────────────────────────────────────────────────────────────────────────
export const _continueSync = internalAction({
  args: {
    accountId: v.id("mailAccounts"),
    pageToken: v.optional(v.string()),
    mode: v.union(
      v.literal("auto"),
      v.literal("history"),
      v.literal("initial"),
    ),
    // True when an earlier page of this history pagination had thread
    // fetches fail — carried forward so the final page knows not to advance
    // the cursor past mail that was never persisted.
    hadFailures: v.optional(v.boolean()),
  },
  handler: async (ctx, { accountId, pageToken, mode, hadFailures }) => {
    const cursorInfo = await ctx.runQuery(
      internal.sync.gmailData._getSyncCursor,
      { accountId },
    );
    if (!cursorInfo) return;

    const account = await ctx.runQuery(
      internal.sync.gmailData._getAccountForSync,
      { accountId },
    );
    if (!account) return;

    let resolvedMode: "history" | "initial" = "history";
    if (mode === "auto") {
      resolvedMode = cursorInfo.syncCursor ? "history" : "initial";
    } else {
      resolvedMode = mode;
    }

    try {
      if (resolvedMode === "history") {
        await runHistoryChunk(ctx, {
          accountId,
          pageToken,
          startHistoryId: cursorInfo.syncCursor!,
          userEmails: account.userEmails,
          hadFailures: hadFailures ?? false,
        });
      } else {
        await runInitialChunk(ctx, {
          accountId,
          pageToken,
          userEmails: account.userEmails,
        });
      }
    } catch (err: unknown) {
      const status =
        typeof err === "object" && err !== null && "status" in err
          ? (err as { status?: number }).status
          : undefined;
      // historyId expired — fall back to initial sync from a fresh pull.
      if (
        resolvedMode === "history" &&
        (status === 404 ||
          (err instanceof Error && /history/i.test(err.message)))
      ) {
        await ctx.scheduler.runAfter(0, internal.sync.gmail._continueSync, {
          accountId,
          pageToken: undefined,
          mode: "initial",
        });
        return;
      }
      throw err;
    }
  },
});

// ─────────────────────────────────────────────────────────────────────────────
// History-API chunk: collect all changed thread ids on this page and
// fetch + persist them. Schedules the next page if there is one; otherwise
// stamps the latest historyId as the cursor.
// ─────────────────────────────────────────────────────────────────────────────
async function runHistoryChunk(
  ctx: ActionCtx,
  args: {
    accountId: Id<"mailAccounts">;
    pageToken: string | undefined;
    startHistoryId: string;
    userEmails: string[];
    hadFailures: boolean;
  },
): Promise<void> {
  const { accountId, pageToken, startHistoryId, userEmails, hadFailures } =
    args;

  const data: GmailHistoryResponse = await withRefreshOn401(
    ctx,
    accountId,
    async (token) => {
      const url = new URL(
        "https://gmail.googleapis.com/gmail/v1/users/me/history",
      );
      url.searchParams.set("startHistoryId", startHistoryId);
      for (const t of [
        "messageAdded",
        "messageDeleted",
        "labelAdded",
        "labelRemoved",
      ]) {
        url.searchParams.append("historyTypes", t);
      }
      if (pageToken) url.searchParams.set("pageToken", pageToken);
      return await gmailFetch<GmailHistoryResponse>(url.toString(), token);
    },
  );

  const changedThreadIds = new Set<string>();
  for (const h of data.history ?? []) {
    for (const m of h.messagesAdded ?? []) {
      if (m.message?.threadId) changedThreadIds.add(m.message.threadId);
    }
    for (const m of h.messagesDeleted ?? []) {
      if (m.message?.threadId) changedThreadIds.add(m.message.threadId);
    }
    for (const m of h.labelsAdded ?? []) {
      if (m.message?.threadId) changedThreadIds.add(m.message.threadId);
    }
    for (const m of h.labelsRemoved ?? []) {
      if (m.message?.threadId) changedThreadIds.add(m.message.threadId);
    }
  }

  // Process this page's worth of thread IDs. A failure on one thread must
  // not stop the rest — but it also must NOT be forgotten: advancing the
  // cursor past a failed thread means those messages are never fetched
  // again (the old behavior — permanently lost mail on a transient 429/500).
  let failedThreads = 0;
  const ids = [...changedThreadIds];
  for (let i = 0; i < ids.length; i += THREADS_PER_CHUNK) {
    const slice = ids.slice(i, i + THREADS_PER_CHUNK);
    for (const tid of slice) {
      try {
        await syncOneThread(ctx, accountId, tid, userEmails);
      } catch (err) {
        const status =
          typeof err === "object" && err !== null && "status" in err
            ? (err as { status?: number }).status
            : undefined;
        if (status === 404) {
          // Thread deleted between history.list and our fetch — nothing to
          // sync; safe to move past it.
          continue;
        }
        failedThreads++;
        console.error(`[gmail-sync] thread ${tid} failed:`, err);
      }
    }
  }
  const anyFailures = hadFailures || failedThreads > 0;

  if (data.nextPageToken) {
    await ctx.scheduler.runAfter(0, internal.sync.gmail._continueSync, {
      accountId,
      pageToken: data.nextPageToken,
      mode: "history",
      hadFailures: anyFailures,
    });
    return;
  }

  if (anyFailures) {
    // Do NOT advance the cursor: next minute's sync re-lists from the same
    // startHistoryId and retries the failed threads (upserts are
    // fingerprint-idempotent, so re-processing the succeeded ones is a
    // no-op). Transient provider errors clear themselves this way instead
    // of costing mail.
    console.error(
      `[gmail-sync] ${accountId}: leaving cursor at ${startHistoryId} — thread fetches failed this pass; will retry next tick`,
    );
    return;
  }

  // No more pages — stamp the historyId reported by the history.list
  // response itself. (Previously this fetched /profile and stamped ITS
  // historyId, which is newer than the last processed change: any message
  // arriving between the final history page and the profile call fell below
  // the stamped cursor and was never synced — a per-minute lost-mail
  // window.)
  let cursorToStamp = data.historyId;
  if (!cursorToStamp) {
    const profile: GmailProfileResponse = await withRefreshOn401(
      ctx,
      accountId,
      async (token) =>
        await gmailFetch<GmailProfileResponse>(
          "https://gmail.googleapis.com/gmail/v1/users/me/profile",
          token,
        ),
    );
    cursorToStamp = profile.historyId;
  }
  await ctx.runMutation(internal.sync.gmailData._setSyncCursor, {
    accountId,
    syncCursor: cursorToStamp,
    lastSyncAt: Date.now(),
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Initial-sync chunk: list a page of recent threads (first sync) and persist.
// ─────────────────────────────────────────────────────────────────────────────
async function runInitialChunk(
  ctx: ActionCtx,
  args: {
    accountId: Id<"mailAccounts">;
    pageToken: string | undefined;
    userEmails: string[];
  },
): Promise<void> {
  const { accountId, pageToken, userEmails } = args;

  // FIRST chunk only: capture the mailbox's current historyId BEFORE we list
  // anything, and stash it in the progress scratch. That's the cursor we
  // stamp at the end — so mail arriving WHILE the initial pull runs is
  // above the cursor and gets replayed by the first incremental sync.
  // (Previously the cursor came from a profile call made AFTER processing,
  // silently skipping anything that arrived in between.)
  if (!pageToken) {
    const profile: GmailProfileResponse = await withRefreshOn401(
      ctx,
      accountId,
      async (token) =>
        await gmailFetch<GmailProfileResponse>(
          "https://gmail.googleapis.com/gmail/v1/users/me/profile",
          token,
        ),
    );
    await ctx.runMutation(internal.sync.gmailData._setHistoricalProgress, {
      accountId,
      progress: { _initialFetched: 0, _initialStartHistoryId: profile.historyId },
    });
  }

  const list: GmailThreadListResponse = await withRefreshOn401(
    ctx,
    accountId,
    async (token) => {
      const url = new URL(
        "https://gmail.googleapis.com/gmail/v1/users/me/threads",
      );
      url.searchParams.set("maxResults", String(HISTORY_PAGE_SIZE));
      url.searchParams.set("q", "in:inbox OR in:sent");
      if (pageToken) url.searchParams.set("pageToken", pageToken);
      return await gmailFetch<GmailThreadListResponse>(url.toString(), token);
    },
  );

  const ids = (list.threads ?? []).map((t) => t.id).filter(Boolean) as string[];
  for (const tid of ids) {
    try {
      await syncOneThread(ctx, accountId, tid, userEmails);
    } catch (err) {
      // One inline retry; a still-failing thread is logged but doesn't block
      // the initial sync (unlike incremental, this path must terminate — the
      // pre-captured start historyId means an incremental replay will pick
      // up anything recent that failed here anyway).
      try {
        await syncOneThread(ctx, accountId, tid, userEmails);
      } catch (err2) {
        console.error(`[gmail-sync] initial thread ${tid} failed twice:`, err2);
      }
    }
  }

  // Cap the very first sync so we don't pull years of mail through this path.
  // (Historical sync covers the rest, on demand.)
  const cursorInfo = await ctx.runQuery(
    internal.sync.gmailData._getSyncCursor,
    { accountId },
  );
  const progress =
    (cursorInfo?.historicalSyncProgress as {
      _initialFetched?: number;
      _initialStartHistoryId?: string;
    } | null) ?? null;
  const fetchedSoFar = progress?._initialFetched ?? 0;
  const startHistoryId = progress?._initialStartHistoryId;
  const newCount = fetchedSoFar + ids.length;
  if (list.nextPageToken && newCount < INITIAL_THREAD_COUNT) {
    await ctx.runMutation(internal.sync.gmailData._setHistoricalProgress, {
      accountId,
      progress: {
        _initialFetched: newCount,
        _initialStartHistoryId: startHistoryId,
      },
    });
    await ctx.scheduler.runAfter(0, internal.sync.gmail._continueSync, {
      accountId,
      pageToken: list.nextPageToken,
      mode: "initial",
    });
    return;
  }

  // Stamp the historyId captured BEFORE the pull (fallback: profile now,
  // for in-flight syncs that started under the old code).
  let cursorToStamp = startHistoryId;
  if (!cursorToStamp) {
    const profile: GmailProfileResponse = await withRefreshOn401(
      ctx,
      accountId,
      async (token) =>
        await gmailFetch<GmailProfileResponse>(
          "https://gmail.googleapis.com/gmail/v1/users/me/profile",
          token,
        ),
    );
    cursorToStamp = profile.historyId;
  }
  await ctx.runMutation(internal.sync.gmailData._setSyncCursor, {
    accountId,
    syncCursor: cursorToStamp,
    lastSyncAt: Date.now(),
  });
  // Clear scratch progress.
  await ctx.runMutation(internal.sync.gmailData._setHistoricalProgress, {
    accountId,
    progress: null,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Fetch one Gmail thread (full payload) and persist it. Dispatch follow-ups
// for newly-inserted emails (classification / notification / OOO reply).
// ─────────────────────────────────────────────────────────────────────────────
async function syncOneThread(
  ctx: ActionCtx,
  accountId: Id<"mailAccounts">,
  gmailThreadId: string,
  userEmails: string[],
): Promise<void> {
  // Pull headers + snippet only. Full bodies are fetched on-demand when the
  // user opens the message (see convex/sync/onDemandBody.ts). This is the
  // single biggest egress reduction in the app — bodies of unopened mail
  // (marketing, notifications) never hit Convex.
  const thread: GmailThreadResponse = await withRefreshOn401(
    ctx,
    accountId,
    async (token) =>
      await gmailFetch<GmailThreadResponse>(
        `https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(
          gmailThreadId,
        )}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Cc&metadataHeaders=Bcc&metadataHeaders=Subject&metadataHeaders=Date&metadataHeaders=Reply-To&metadataHeaders=Message-ID&metadataHeaders=In-Reply-To&metadataHeaders=References&metadataHeaders=Content-Type`,
        token,
      ),
  );
  const messages = thread.messages ?? [];
  if (messages.length === 0) return;

  const { newEmailIds, bodyTextByEmailId, isOutboundByEmailId } =
    await persistGmailThread(ctx, {
      accountId,
      gmailThreadId,
      messages,
      userEmails,
    });

  // Dispatch downstream work for genuinely new messages only.
  for (const emailId of newEmailIds) {
    const bodyText = bodyTextByEmailId[emailId] ?? null;
    const isOutbound = isOutboundByEmailId[emailId] ?? false;
    await ctx.runMutation(internal.sync.gmailData._onNewEmailInserted, {
      emailId,
      accountId,
      bodyText,
      isOutbound,
    });
    // Auto-fetch the full body for new mail so it renders immediately — no
    // manual "Re-fetch from Gmail" click. Fires only for new messages, so no
    // re-write churn on label/read changes. ~$0.02/mo, big UX win.
    await ctx.scheduler.runAfter(
      0,
      internal.sync.onDemandBody.fetchBodyForNewEmail,
      { emailId },
    );
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// OOO auto-reply. Called once per inbound new email when the user has an
// active auto-reply delegation. Idempotent per (delegation, sender) — the
// dedupe lives in `convex/ooo.ts:hasAutoRepliedTo`.
// ─────────────────────────────────────────────────────────────────────────────
export const _sendAutoReplyIfAllowed = internalAction({
  args: {
    delegationId: v.id("outOfOfficeDelegations"),
    accountId: v.id("mailAccounts"),
    emailId: v.id("emails"),
  },
  handler: async (ctx, { delegationId, accountId, emailId }) => {
    // 1. Load the original email + delegation.
    const data = await ctx.runQuery(internal.sync.gmailData._loadAutoReplyContext, {
      delegationId,
      accountId,
      emailId,
    });
    if (!data) return;
    const { delegation, email, account } = data;
    if (!delegation.autoReplyEnabled) return;
    const now = Date.now();
    if (now < delegation.startAt || now > delegation.endAt) return;

    // 2. Skip if we've already auto-replied to this sender for this delegation.
    const senderAddress = email.fromAddress.toLowerCase().trim();
    const already = await ctx.runQuery(internal.ooo.hasAutoRepliedTo, {
      delegationId,
      senderAddress,
    });
    if (already) return;

    // 3. Build the reply body.
    const subject = (email.subject || "").startsWith("Re:")
      ? email.subject
      : `Re: ${email.subject || ""}`;
    const bodyHtml = delegation.autoReplyBody || "";
    const bodyText = bodyHtml.replace(/<[^>]+>/g, "");

    // 4. Build a minimal RFC2822 message and send via Gmail API.
    const fromHeader = account.email;
    const headers: string[] = [
      `From: ${fromHeader}`,
      `To: ${senderAddress}`,
      `Subject: ${subject}`,
      "MIME-Version: 1.0",
      "Content-Type: text/html; charset=UTF-8",
    ];
    if (email.internetMessageId) {
      headers.push(`In-Reply-To: ${email.internetMessageId}`);
      headers.push(`References: ${email.internetMessageId}`);
    }
    const raw = [...headers, "", bodyHtml || bodyText].join("\r\n");
    const rawB64 = btoa(unescape(encodeURIComponent(raw)))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");

    try {
      await withRefreshOn401(ctx, accountId, async (token) => {
        const res = await fetch(
          "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ raw: rawB64 }),
          },
        );
        if (!res.ok) {
          const text = await res.text();
          const err = new Error(
            `Gmail send failed (${res.status}): ${text.slice(0, 300)}`,
          ) as Error & { status: number };
          err.status = res.status;
          throw err;
        }
      });

      // 5. Record so future inbound from this sender are skipped.
      await ctx.runMutation(internal.ooo.recordAutoReply, {
        delegationId,
        senderAddress,
      });
    } catch (err) {
      console.error("[gmail-sync] auto-reply send failed:", err);
    }
  },
});

// ─────────────────────────────────────────────────────────────────────────────
// Push the user's read-state change up to Gmail. Best-effort: if it fails we
// log and move on — local DB is already updated and the next incremental sync
// will reconcile.
// ─────────────────────────────────────────────────────────────────────────────
export const _pushThreadReadState = internalAction({
  args: {
    accountId: v.id("mailAccounts"),
    providerThreadId: v.string(),
    isRead: v.boolean(),
  },
  handler: async (ctx, { accountId, providerThreadId, isRead }) => {
    try {
      await withRefreshOn401(ctx, accountId, async (token) => {
        const url = `https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(providerThreadId)}/modify`;
        const body = isRead
          ? { removeLabelIds: ["UNREAD"] }
          : { addLabelIds: ["UNREAD"] };
        const res = await fetch(url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        });
        if (!res.ok) {
          const text = await res.text();
          const err = new Error(
            `Gmail label modify failed (${res.status}): ${text.slice(0, 200)}`,
          ) as Error & { status: number };
          err.status = res.status;
          throw err;
        }
      });
    } catch (err) {
      console.error("[gmail-sync] push read-state failed:", err);
    }
  },
});

// ─────────────────────────────────────────────────────────────────────────────
// Trash a single Gmail message. Used when discarding a provider-synced draft —
// without this, Gmail keeps the draft and the next incremental sync
// resurrects it locally. Best-effort; 404 means it's already gone.
// ─────────────────────────────────────────────────────────────────────────────
export const _trashProviderMessage = internalAction({
  args: {
    accountId: v.id("mailAccounts"),
    providerMessageId: v.string(),
  },
  handler: async (ctx, { accountId, providerMessageId }) => {
    try {
      await withRefreshOn401(ctx, accountId, async (token) => {
        const res = await fetch(
          `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(providerMessageId)}/trash`,
          { method: "POST", headers: { Authorization: `Bearer ${token}` } },
        );
        if (!res.ok && res.status !== 404) {
          const text = await res.text();
          const err = new Error(
            `Gmail message trash failed (${res.status}): ${text.slice(0, 200)}`,
          ) as Error & { status: number };
          err.status = res.status;
          throw err;
        }
      });
    } catch (err) {
      console.error("[gmail-sync] trash provider message failed:", err);
    }
  },
});

// ─────────────────────────────────────────────────────────────────────────────
// Push trash / archive up to Gmail. Best-effort, same contract as the
// read-state push. WITHOUT these, a local delete or archive lived only in
// Orbi — the next incremental sync re-imported Gmail's labels and the thread
// popped back within seconds (Bryce 2026-07-28: "deleting these and they
// came back after a second").
// ─────────────────────────────────────────────────────────────────────────────
export const _pushThreadTrashState = internalAction({
  args: {
    accountId: v.id("mailAccounts"),
    providerThreadId: v.string(),
    isTrashed: v.boolean(),
    isArchived: v.optional(v.boolean()),
  },
  handler: async (ctx, { accountId, providerThreadId, isTrashed, isArchived }) => {
    try {
      await withRefreshOn401(ctx, accountId, async (token) => {
        const verb = isTrashed ? "trash" : "untrash";
        const res = await fetch(
          `https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(providerThreadId)}/${verb}`,
          { method: "POST", headers: { Authorization: `Bearer ${token}` } },
        );
        if (!res.ok && res.status !== 404) {
          const text = await res.text();
          const err = new Error(
            `Gmail thread ${verb} failed (${res.status}): ${text.slice(0, 200)}`,
          ) as Error & { status: number };
          err.status = res.status;
          throw err;
        }
        // Gmail untrash does not guarantee a return to INBOX. Restore its
        // original folder explicitly, after untrash completes (not in a
        // competing scheduled action).
        if (!isTrashed && res.ok && isArchived !== undefined) {
          const restored = await fetch(
            `https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(providerThreadId)}/modify`,
            {
              method: "POST",
              headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
              body: JSON.stringify(isArchived ? { removeLabelIds: ["INBOX"] } : { addLabelIds: ["INBOX"] }),
            },
          );
          if (!restored.ok && restored.status !== 404) {
            const err = new Error(`Gmail restore folder failed (${restored.status})`) as Error & { status: number };
            err.status = restored.status;
            throw err;
          }
        }
      });
    } catch (err) {
      console.error("[gmail-sync] push trash-state failed:", err);
    }
  },
});

export const _pushThreadArchiveState = internalAction({
  args: {
    accountId: v.id("mailAccounts"),
    providerThreadId: v.string(),
    isArchived: v.boolean(),
  },
  handler: async (ctx, { accountId, providerThreadId, isArchived }) => {
    try {
      await withRefreshOn401(ctx, accountId, async (token) => {
        const body = isArchived
          ? { removeLabelIds: ["INBOX"] }
          : { addLabelIds: ["INBOX"] };
        const res = await fetch(
          `https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(providerThreadId)}/modify`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(body),
          },
        );
        if (!res.ok && res.status !== 404) {
          const text = await res.text();
          const err = new Error(
            `Gmail archive modify failed (${res.status}): ${text.slice(0, 200)}`,
          ) as Error & { status: number };
          err.status = res.status;
          throw err;
        }
      });
    } catch (err) {
      console.error("[gmail-sync] push archive-state failed:", err);
    }
  },
});

// ─────────────────────────────────────────────────────────────────────────────
// Push a spam verdict up to Gmail: mark spam = add SPAM + drop INBOX (the
// thread moves to Gmail's Spam folder); un-spam = the reverse. Best-effort,
// same contract as _pushThreadReadState — local DB is already updated and
// keeping Gmail in agreement is what stops the next incremental sync from
// pulling the thread back into the inbox.
// ─────────────────────────────────────────────────────────────────────────────
export const _pushThreadSpamState = internalAction({
  args: {
    accountId: v.id("mailAccounts"),
    providerThreadId: v.string(),
    isSpam: v.boolean(),
  },
  handler: async (ctx, { accountId, providerThreadId, isSpam }) => {
    try {
      await withRefreshOn401(ctx, accountId, async (token) => {
        const url = `https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(providerThreadId)}/modify`;
        const body = isSpam
          ? { addLabelIds: ["SPAM"], removeLabelIds: ["INBOX"] }
          : { addLabelIds: ["INBOX"], removeLabelIds: ["SPAM"] };
        const res = await fetch(url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        });
        if (!res.ok) {
          const text = await res.text();
          const err = new Error(
            `Gmail spam modify failed (${res.status}): ${text.slice(0, 200)}`,
          ) as Error & { status: number };
          err.status = res.status;
          throw err;
        }
      });
    } catch (err) {
      console.error("[gmail-sync] push spam-state failed:", err);
    }
  },
});
