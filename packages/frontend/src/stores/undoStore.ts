import { create } from 'zustand';

// Undo stack for mailbox actions (delete / archive). Each entry is one user
// gesture — a bulk delete of 5 threads is ONE entry (calls arriving within
// the merge window with the same action are coalesced), so one ⌘Z restores
// all five. Only destructive folder moves are recorded; read/star toggles
// would pollute the stack (opening a thread marks it read automatically).

export interface UndoThreadPatch {
  id: string;
  patch: { isTrashed?: boolean; isArchived?: boolean };
  restore: () => Promise<void>;
  discarded?: boolean;
}

interface UndoEntry {
  threads: UndoThreadPatch[];
  /** 'trash' | 'archive' — used for the merge window and the toast copy. */
  action: string;
  at: number;
}

interface UndoState {
  stack: UndoEntry[];
  undoing: boolean;
  push: (item: UndoThreadPatch, action: string) => void;
  pop: () => UndoEntry | null;
  discard: (item: UndoThreadPatch) => void;
  undo: () => Promise<UndoEntry | null>;
}

const MERGE_WINDOW_MS = 1000;
const MAX_ENTRIES = 20;
/** Entries older than this are stale — the mailbox has likely moved on. */
export const UNDO_TTL_MS = 10 * 60 * 1000;

export const useUndoStore = create<UndoState>((set, get) => ({
  stack: [],
  undoing: false,
  push: (item, action) =>
    set((s) => {
      const last = s.stack[s.stack.length - 1];
      // Coalesce a burst of identical actions (bulk select → delete) into
      // one gesture, unless this thread is already in it.
      if (
        last &&
        last.action === action &&
        Date.now() - last.at < MERGE_WINDOW_MS &&
        !last.threads.some((t) => t.id === item.id)
      ) {
        const merged = { ...last, threads: [...last.threads, item] };
        return { stack: [...s.stack.slice(0, -1), merged] };
      }
      return {
        stack: [
          ...s.stack.slice(-(MAX_ENTRIES - 1)),
          { threads: [item], action, at: Date.now() },
        ],
      };
    }),
  pop: () => {
    const s = get();
    const fresh = s.stack.filter((e) => Date.now() - e.at < UNDO_TTL_MS);
    const last = fresh[fresh.length - 1] ?? null;
    set({ stack: fresh.slice(0, -1) });
    return last;
  },
  discard: (item) => { item.discarded = true; set((s) => ({ stack: s.stack
    .map((entry) => ({ ...entry, threads: entry.threads.filter((thread) => thread !== item) }))
    .filter((entry) => entry.threads.length > 0) })); },
  undo: async () => {
    if (get().undoing) return null;
    const entry = get().pop();
    if (!entry) return null;
    set({ undoing: true });
    try {
      const results = await Promise.allSettled(entry.threads.map((thread) => thread.restore()));
      const failed = entry.threads.filter((thread, i) => results[i].status === 'rejected' && !thread.discarded);
      if (failed.length) {
        set((s) => ({ stack: [...s.stack, { ...entry, threads: failed }] }));
        throw new Error('Could not restore every conversation. Please try Undo again.');
      }
      if (results.some((result) => result.status === 'rejected')) throw new Error('The original action failed.');
      return entry;
    } finally {
      set({ undoing: false });
    }
  },
}));
