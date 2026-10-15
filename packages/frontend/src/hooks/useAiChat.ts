import { useCallback } from 'react';
import { useConvex } from 'convex/react';
import { useAuthToken } from '@convex-dev/auth/react';
import { api } from '../../../../convex/_generated/api';
import type { Id } from '../../../../convex/_generated/dataModel';
import { useAiChatStore } from '../stores/aiChatStore';
import { useUiStore } from '../stores/uiStore';
import type {
  SearchResultData,
  PriorityItem,
  TaskItem,
  ContactResult,
  AiChatMessage,
} from '../stores/aiChatStore';

// Convex HTTP actions live on `.site`, not `.cloud`. The streaming AI chat
// endpoint is registered in convex/ai/http.ts at POST /ai/chat/stream.
const STREAM_URL = `${import.meta.env.VITE_CONVEX_SITE_URL}/ai/chat/stream`;

function normalizeDraftHtml(value: string): string {
  const raw = value.trim();
  if (!raw) return '';
  if (/<\/?[a-z][\s\S]*>/i.test(raw)) return raw;
  return raw
    .split(/\n{2,}/)
    .map((paragraph) => `<p>${paragraph.replace(/\n/g, '<br/>')}</p>`)
    .join('');
}

function stripHtml(html: string): string {
  return normalizeDraftHtml(html)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>\s*<p[^>]*>/gi, '\n\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<\/li>/gi, '\n')
    .replace(/<\/?(?:ul|ol)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function syncOpenDraftFromAi(draft: AiChatMessage['draft'] | undefined) {
  if (!draft) return;
  const ui = useUiStore.getState();
  if (!ui.pendingDraft) return;
  if (draft.threadId && ui.pendingDraft.threadId && draft.threadId !== ui.pendingDraft.threadId) return;
  const htmlBody = normalizeDraftHtml(draft.body);
  ui.setPendingDraft({
    ...ui.pendingDraft,
    body: stripHtml(htmlBody),
    bodyHtml: htmlBody,
    to: draft.to ?? ui.pendingDraft.to,
    subject: draft.subject ?? ui.pendingDraft.subject,
    threadId: draft.threadId ?? ui.pendingDraft.threadId,
    aiOriginal: ui.pendingDraft.aiOriginal ?? { body: stripHtml(htmlBody) },
  });
}

// ── Main hook ──

export function useAiChat() {
  const convex = useConvex();
  const token = useAuthToken();
  const { messages, isLoading, addUserMessage, setLoading, clearChat } =
    useAiChatStore();

  const sendMessage = useCallback(
    async (content: string, scope: 'thread' | 'all' | 'compose' = 'thread') => {
      if (!content.trim() || isLoading) return;

      const { selectedThreadId, selectedAccountId, composeContext } =
        useUiStore.getState();

      addUserMessage(content.trim());
      setLoading(true);
      // Anchor the conversation to the thread being viewed. If the user later
      // manually opens a different thread, the panel starts a fresh chat.
      useAiChatStore.getState().setAnchorThreadId(selectedThreadId ?? null);

      // Ensure we have a conversation for persistence (server-side dedup
      // creates one if missing).
      let conversationId = useAiChatStore.getState().conversationId;
      if (!conversationId) {
        try {
          const result = (await convex.mutation(
            api.ai.chatHistory.createConversation,
            {},
          )) as { id: Id<'chatConversations'> };
          conversationId = result.id;
          useAiChatStore.getState().setConversationId(conversationId);
        } catch {
          // Streaming will still work without a conversationId; persistence
          // simply won't happen.
        }
      }

      // Persist user message to server (fire-and-forget).
      if (conversationId) {
        convex
          .mutation(api.ai.chatHistory.saveMessage, {
            conversationId: conversationId as Id<'chatConversations'>,
            role: 'user',
            content: content.trim(),
          })
          .catch(() => {
            /* silent fail — local state is the source of truth */
          });
      }

      // Build conversation history (last 20, role + content only, drop the
      // freshly-added user message — it goes into the `message` field).
      const store = useAiChatStore.getState();
      const history = store.messages
        .slice(-20)
        .map((m) => ({ role: m.role, content: m.content }));

      const requestBody = JSON.stringify({
        message: content.trim(),
        messages: history.slice(0, -1),
        // Compose mode: a brand-new email — no thread context, so the model
        // can't anchor the draft to whatever conversation happens to be open.
        threadId: scope === 'compose' ? undefined : selectedThreadId || undefined,
        accountId: selectedAccountId || undefined,
        scope,
        conversationId: conversationId || undefined,
        ...(composeContext ? { composeContext } : {}),
      });

      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      };

      let streamingMsgId: string | null = null;

      try {
        const response = await fetch(STREAM_URL, {
          method: 'POST',
          headers,
          body: requestBody,
        });

        if (!response.ok || !response.body) {
          let detail = '';
          try {
            detail = (await response.text()).slice(0, 200);
          } catch {
            /* body unreadable */
          }
          throw new Error(
            `AI request failed (${response.status}${detail ? `: ${detail}` : ''})`,
          );
        }

        const {
          startStreamingMessage,
          appendToStreamingMessage,
          finalizeStreamingMessage,
        } = useAiChatStore.getState();

        streamingMsgId = startStreamingMessage();
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let draft:
          | {
              to?: string;
              subject?: string;
              body: string;
              threadId?: string;
            }
          | undefined;
        let toolText = '';
        let threadReferences:
          | { id: string; subject: string }[]
          | undefined;
        let searchResults: SearchResultData[] | undefined;
        let priorityInbox: PriorityItem[] | undefined;
        let tasks: TaskItem[] | undefined;
        let contactResults: ContactResult[] | undefined;
        let hasError = false;
        let errorMessage: string | null = null;
        let errorCode: string | null = null;

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          buffer += decoder.decode(value, { stream: true });

          const lines = buffer.split('\n');
          buffer = lines.pop() || '';

          for (const line of lines) {
            if (!line.startsWith('data: ')) continue;
            try {
              const event = JSON.parse(line.slice(6));
              if (event.type === 'text_delta') {
                appendToStreamingMessage(streamingMsgId!, event.data.text);
              } else if (event.type === 'tool_result') {
                if (event.data.tool === 'generate_draft') {
                  draft = event.data.draft;
                } else if (event.data.text) {
                  toolText = event.data.text;
                }
              } else if (event.type === 'thread_references') {
                threadReferences = event.data.references;
              } else if (event.type === 'search_results') {
                searchResults = event.data.results;
              } else if (event.type === 'priority_inbox') {
                priorityInbox = event.data.emails;
              } else if (event.type === 'tasks') {
                tasks = event.data.tasks;
              } else if (event.type === 'contact_results') {
                contactResults = event.data.contacts;
              } else if (event.type === 'tool_progress') {
                // Progress handled by AI's own text — no duplicate needed
              } else if (event.type === 'error') {
                hasError = true;
                errorCode = (event.data?.code as string) ?? null;
                errorMessage = (event.data?.message as string) ?? null;
              }
            } catch {
              // skip malformed events
            }
          }
        }

        if (hasError) {
          // Billing and budget failures need an account action, not a retry of
          // the same provider request. Preserve any text already received.
          if ((errorCode === 'daily_budget_exceeded' || errorCode === 'billing') && streamingMsgId) {
            const state = useAiChatStore.getState();
            // Flush animation-buffered text before reading the partial reply.
            state.finalizeStreamingMessage(streamingMsgId);
            const partial = useAiChatStore.getState().messages.find(m => m.id === streamingMsgId)?.content.trim();
            const explanation = errorMessage || (errorCode === 'billing'
              ? "Orbi's AI provider needs more API credits. Ask your workspace owner to top up, then try again."
              : "You've hit today's AI chat budget. Try again tomorrow.");
            state.finalizeStreamingMessage(streamingMsgId, {
              replaceContent: partial ? `${partial}\n\n${explanation}` : explanation,
              draft, threadReferences, searchResults, priorityInbox, tasks, contactResults,
            });
            const failedMsg = useAiChatStore.getState().messages.find(m => m.id === streamingMsgId);
            if (failedMsg && conversationId) persistAssistantMessage(convex, conversationId, failedMsg);
            return;
          }
          throw new Error(errorMessage || 'Stream reported error');
        }

        const currentMsg = useAiChatStore
          .getState()
          .messages.find((m) => m.id === streamingMsgId);
        const streamedContent = currentMsg?.content || '';
        const hasStreamedText = streamedContent.trim().length > 0;

        if (toolText && !hasStreamedText) {
          finalizeStreamingMessage(streamingMsgId!, {
            draft,
            replaceContent: toolText,
            threadReferences,
            searchResults,
            priorityInbox,
            tasks,
            contactResults,
          });
        } else if (!hasStreamedText && draft) {
          finalizeStreamingMessage(streamingMsgId!, {
            draft,
            replaceContent: "Here's a draft for you:",
            threadReferences,
            searchResults,
            priorityInbox,
            tasks,
            contactResults,
          });
        } else {
          finalizeStreamingMessage(streamingMsgId!, {
            draft,
            threadReferences,
            searchResults,
            priorityInbox,
            tasks,
            contactResults,
          });
        }

        // Persist assistant message to server (the server stream also persists
        // the plain text content, but we send a follow-up with metadata).
        const finalMsg = useAiChatStore
          .getState()
          .messages.find((m) => m.id === streamingMsgId);
        syncOpenDraftFromAi(finalMsg?.draft);
        if (finalMsg && conversationId) {
          persistAssistantMessage(convex, conversationId, finalMsg);
        }

        streamingMsgId = null;
      } catch {
        // Do not fall back after a stream has started: the server may already
        // have made one or more provider calls, and retrying non-streaming can
        // double-bill the same request. Let the user explicitly retry instead.
        if (streamingMsgId) {
          // Preserve any partial content already streamed; append a notice
          // rather than replacing it so the user doesn't lose work.
          const { finalizeStreamingMessage } = useAiChatStore.getState();
          finalizeStreamingMessage(streamingMsgId);
          const current = useAiChatStore.getState().messages.find((m) => m.id === streamingMsgId);
          const partial = (current?.content || '').trim();
          const notice =
            '\n\nOrbi couldn’t finish this response. Please try again.';
          finalizeStreamingMessage(streamingMsgId, {
            replaceContent: partial ? `${partial}${notice}` : notice.trim(),
          });
          return;
        }

        // Fall back only when streaming failed before an assistant message began.
        try {
          const result = (await convex.action(api.ai.chat.chat, {
            message: content.trim(),
            messages: history.slice(0, -1) as Array<{
              role: 'user' | 'assistant';
              content: string;
            }>,
            threadId: selectedThreadId
              ? (selectedThreadId as Id<'threads'>)
              : undefined,
            accountId: selectedAccountId
              ? (selectedAccountId as Id<'mailAccounts'>)
              : undefined,
            scope,
            composeContext: composeContext ?? undefined,
          })) as {
            reply: string;
            draft?: AiChatMessage['draft'];
            searchResults?: SearchResultData[];
            priorityInbox?: PriorityItem[];
            tasks?: TaskItem[];
            contactResults?: ContactResult[];
            threadReferences?: { id: string; subject: string }[];
          };

          if (streamingMsgId) {
            const { finalizeStreamingMessage } = useAiChatStore.getState();
            finalizeStreamingMessage(streamingMsgId, {
              replaceContent: result.reply,
              draft: result.draft,
              searchResults: result.searchResults,
              priorityInbox: result.priorityInbox,
              tasks: result.tasks,
              contactResults: result.contactResults,
              threadReferences: result.threadReferences,
            });
            const fallbackMsg = useAiChatStore
              .getState()
              .messages.find((m) => m.id === streamingMsgId);
            syncOpenDraftFromAi(fallbackMsg?.draft);
            if (fallbackMsg && conversationId) {
              persistAssistantMessage(convex, conversationId, fallbackMsg);
            }
          } else {
            const { addAssistantMessage } = useAiChatStore.getState();
            addAssistantMessage(result.reply, {
              threadReferences: result.threadReferences,
              searchResults: result.searchResults,
              priorityInbox: result.priorityInbox,
              tasks: result.tasks,
              contactResults: result.contactResults,
              draft: result.draft,
            });
            syncOpenDraftFromAi(result.draft);
            // Persist it. This branch runs when the stream never started, so
            // the server-side stream persistence never ran either — without
            // this the reply shows on screen and then vanishes for good when
            // the conversation is reopened (Bryce 2026-09-08: "the response
            // Orbi originally wrote is not there now"). Every assistant
            // message in the database was missing because of this.
            const addedMsg = useAiChatStore
              .getState()
              .messages.filter((m) => m.role === 'assistant')
              .at(-1);
            if (addedMsg && conversationId) {
              persistAssistantMessage(convex, conversationId, addedMsg);
            }
          }
        } catch (err) {
          // Never swallow the real reason — a budget cap, expired session, or
          // server error each need a DIFFERENT user action than "check that
          // the backend is running".
          console.error('[ai-chat] request failed:', err);
          const reason = err instanceof Error ? err.message : String(err);
          const friendly = /401|403/.test(reason)
            ? "Your session needs a refresh — reload the app (Cmd+R) and try again."
            : `That request didn't go through (${reason}). Try again — if it repeats, tell Claude the exact time it happened.`;
          if (streamingMsgId) {
            const { finalizeStreamingMessage } = useAiChatStore.getState();
            finalizeStreamingMessage(streamingMsgId, { replaceContent: friendly });
          } else {
            const { addAssistantMessage } = useAiChatStore.getState();
            addAssistantMessage(friendly);
          }
          // Record the failure in the transcript too, so reopening the
          // conversation shows what happened instead of a question with no
          // answer at all.
          const failedMsg = useAiChatStore
            .getState()
            .messages.filter((m) => m.role === 'assistant')
            .at(-1);
          if (failedMsg && conversationId) {
            persistAssistantMessage(convex, conversationId, failedMsg);
          }
        }
      } finally {
        setLoading(false);
      }
    },
    [convex, token, isLoading, addUserMessage, setLoading],
  );

  return { messages, isLoading, sendMessage, clearChat };
}

// ── Persistence helper ──

type ConvexClient = ReturnType<typeof useConvex>;

function persistAssistantMessage(
  convex: ConvexClient,
  conversationId: string,
  msg: AiChatMessage,
) {
  const metadata: Record<string, unknown> = {};
  if (msg.draft) metadata.draft = msg.draft;
  if (msg.searchResults) metadata.searchResults = msg.searchResults;
  if (msg.threadReferences) metadata.threadReferences = msg.threadReferences;
  if (msg.priorityInbox) metadata.priorityInbox = msg.priorityInbox;
  if (msg.tasks) metadata.tasks = msg.tasks;
  if (msg.contactResults) metadata.contactResults = msg.contactResults;

  convex
    .mutation(api.ai.chatHistory.saveMessage, {
      conversationId: conversationId as Id<'chatConversations'>,
      role: 'assistant',
      content: msg.content,
      metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
    })
    .catch(() => {
      /* silent fail */
    });
}
