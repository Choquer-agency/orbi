import { useCallback, useMemo, useState } from 'react';
import { useQuery, useQueries, useMutation, useConvexAuth } from 'convex/react';
import { api } from '../../../../convex/_generated/api';
import type { Id } from '../../../../convex/_generated/dataModel';

function shapeContact(c: any) {
  if (!c) return c;
  return {
    ...c,
    id: c._id ?? c.id,
    createdAt: c._creationTime ?? c.createdAt,
  };
}

/**
 * Returns a function that resolves an email address to a display name.
 * Prefer the current message's From display name when it is meaningful; cached
 * contact/person names can be stale or mis-merged for brand/newsletter senders
 * that reuse shared ESP infrastructure.
 */
export function useContactNameResolver(addresses: (string | undefined | null)[]) {
  const { isAuthenticated } = useConvexAuth();
  const emailKey = JSON.stringify([...new Set(addresses
    .filter((email): email is string => !!email)
    .map((email) => email.toLowerCase().trim())
    .filter(Boolean))].sort());
  // Convex's subscription hook updates state during render when this object
  // changes. Memoize by address contents: callers create fresh arrays each
  // render, and using those arrays as dependencies would recreate the loop.
  const queries = useMemo(() => {
    const emails: string[] = isAuthenticated ? JSON.parse(emailKey) : [];
    return Object.fromEntries(emails.map((email) =>
      [email, { query: api.contacts.nameForEmail, args: { email } }],
    ));
  }, [emailKey, isAuthenticated]);
  // Errors are returned as values by useQueries: optional name enrichment
  // cannot crash the inbox while auth refreshes or the connection recovers.
  const names = useQueries(queries);

  const resolveName = useCallback(
    (fromAddress: string | undefined | null, fromName: string | undefined | null): string => {
      if (!fromAddress) return fromName || 'Unknown';
      const result = names[fromAddress.toLowerCase().trim()];
      const entry = result && !(result instanceof Error)
        ? result as { name: string; manual: boolean }
        : null;
      // Precedence (2026-08-29, after "NASCAR" showed on a Flic email):
      // 1. A name the user typed themselves beats everything.
      // 2. The sender's own header name beats AUTO-learned names — even when
      //    it matches the address local-part ("Flic" from flic@...): a brand
      //    naming itself after its address is normal, while auto-learned
      //    names can be mis-merged garbage from shared ESP infrastructure.
      // 3. Auto-learned names only fill a VOID (no header name at all).
      if (entry?.manual) return entry.name;
      const headerName = fromName?.trim();
      if (headerName && !headerName.includes('@')) return headerName;
      if (entry) return entry.name;
      // No usable name anywhere: humanize the address instead of printing it
      // ("johnny@choquer.agency" → "Johnny"). Dots/underscores read as word
      // breaks ("jane.doe" → "Jane Doe").
      const at = fromAddress.indexOf('@');
      if (at > 0) {
        const local = fromAddress.slice(0, at);
        const pretty = local
          .split(/[._\-]+/)
          .filter(Boolean)
          .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
          .join(' ');
        if (pretty && !/^\d+$/.test(pretty)) return pretty;
        const domain = fromAddress.slice(at + 1).split('.')[0];
        if (domain) return domain.charAt(0).toUpperCase() + domain.slice(1);
      }
      return fromAddress;
    },
    [names],
  );

  return resolveName;
}

export function useContacts(params: { q?: string; page?: number; limit?: number } = {}) {
  const { isAuthenticated } = useConvexAuth();
  const result = useQuery(
    api.contacts.list,
    isAuthenticated
      ? { q: params.q, page: params.page, limit: params.limit }
      : 'skip',
  );
  if (result === undefined) {
    return { data: undefined, isLoading: true };
  }
  // Preserve `{ data: { data: [...], meta } }` shape so consumers can do
  // `res.data.data` / `res.data.meta`.
  return {
    data: {
      data: result.data.map(shapeContact),
      meta: result.meta,
    },
    isLoading: false,
  };
}

export function useContact(id: string | null) {
  const { isAuthenticated } = useConvexAuth();
  const enabled = isAuthenticated && !!id;
  const result = useQuery(
    api.contacts.get,
    enabled ? { id: id as Id<'contacts'> } : 'skip',
  );
  if (!enabled) {
    return { data: undefined, isLoading: false };
  }
  if (result === undefined) {
    return { data: undefined, isLoading: true };
  }
  // Preserve `{ data: { data: contact } }` so consumers can do `res.data?.data`.
  return { data: { data: shapeContact(result) }, isLoading: false };
}

export function useContactThreads(id: string | null) {
  const { isAuthenticated } = useConvexAuth();
  const enabled = isAuthenticated && !!id;
  const result = useQuery(
    api.contacts.threadsForContact,
    enabled ? { id: id as Id<'contacts'> } : 'skip',
  );
  if (!enabled) {
    return { data: undefined, isLoading: false };
  }
  if (result === undefined) {
    return { data: undefined, isLoading: true };
  }
  const threads = result.map((t: any) => ({
    ...t,
    id: t._id ?? t.id,
  }));
  return { data: { data: threads }, isLoading: false };
}

export function useUpdateContact() {
  const fn = useMutation(api.contacts.update);
  const [isPending, setIsPending] = useState(false);
  const mutate = async (
    args: { id: string; [key: string]: any },
    opts?: { onSuccess?: (data: any) => void; onError?: (err: unknown) => void },
  ) => {
    setIsPending(true);
    try {
      const { id, ...rest } = args;
      const result = await fn({ id: id as Id<'contacts'>, ...rest });
      opts?.onSuccess?.(result);
      return result;
    } catch (err) {
      opts?.onError?.(err);
      throw err;
    } finally {
      setIsPending(false);
    }
  };
  return { mutate, mutateAsync: mutate, isPending };
}

export function useContactAutocomplete(query: string) {
  const { isAuthenticated } = useConvexAuth();
  const enabled = isAuthenticated && query.trim().length >= 1;
  const result = useQuery(
    api.contacts.autocomplete,
    enabled ? { q: query } : 'skip',
  );
  if (!enabled) {
    return { data: undefined, isLoading: false };
  }
  if (result === undefined) {
    return { data: undefined, isLoading: true };
  }
  return { data: { data: result }, isLoading: false };
}

export function useResetAutoContacts() {
  const fn = useMutation(api.contacts.resetAuto);
  const [isPending, setIsPending] = useState(false);
  const mutate = async (
    _?: void,
    opts?: { onSuccess?: (data: any) => void; onError?: (err: unknown) => void },
  ) => {
    setIsPending(true);
    try {
      const result = await fn({});
      opts?.onSuccess?.(result);
      return result;
    } catch (err) {
      opts?.onError?.(err);
      throw err;
    } finally {
      setIsPending(false);
    }
  };
  return { mutate, mutateAsync: mutate, isPending };
}
