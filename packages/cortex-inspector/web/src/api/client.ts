/**
 * The hub API as TanStack Query hooks, plus the /live feed that invalidates
 * them. Every query is keyed under its session, so one live notice refreshes
 * exactly that session's views.
 */
import { QueryClient, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import type {
  Selection,
  Alert,
  CallDetail,
  CacheReport,
  DuplexLogEntry,
  GatesReport,
  CallListItem,
  Exchange,
  LiveNotice,
  LogLine,
  MemoryEventItem,
  MemoryView,
  RefusedConnection,
  SearchHit,
  SessionListItem,
  SessionSummary,
  StateSnapshot,
  ToolCallItem,
} from '../../../src/api/types';

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { credentials: 'same-origin', ...init, headers: { 'content-type': 'application/json', ...init?.headers } });
  const body = (await res.json().catch(() => ({}))) as unknown;
  if (!res.ok) throw new ApiError(res.status, (body as { error?: string }).error ?? res.statusText);
  return body as T;
}

export const api = {
  whoami: () => request<{ authenticated: boolean }>('/api/whoami'),
  login: (token: string) => request<{ ok: boolean }>('/api/auth', { method: 'POST', body: JSON.stringify({ token }) }),
  refreshState: (id: string) => request<{ ok: boolean; error?: string }>(`/api/sessions/${id}/snapshot`, { method: 'POST' }),
  attach: (id: string, attached: boolean) => request<{ ok: boolean; error?: string }>(`/api/sessions/${id}/${attached ? 'attach' : 'detach'}`, { method: 'POST' }),
  /** Tell the hub what is open, so coding agents can ask (MCP get_selection). */
  setSelection: (selection: Partial<Selection>) => request<Selection>('/api/selection', { method: 'PUT', body: JSON.stringify(selection) }),
};

export const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: Infinity, retry: 1, refetchOnWindowFocus: false } },
});

export const keys = {
  sessions: ['sessions'] as const,
  session: (id: string) => ['session', id] as const,
  part: (id: string, ...rest: unknown[]) => ['session', id, ...rest] as const,
  blob: (hash: string) => ['blob', hash] as const,
};

export function useSessions() {
  return useQuery({ queryKey: keys.sessions, queryFn: () => request<SessionListItem[]>('/api/sessions') });
}

/** Apps the hub is turning away for a protocol mismatch. Keyed under sessions so the same live notice refreshes it. */
export function useRefused() {
  return useQuery({ queryKey: [...keys.sessions, 'refused'], queryFn: () => request<RefusedConnection[]>('/api/refused') });
}

export function useSession(id: string) {
  return useQuery({ queryKey: keys.session(id), queryFn: () => request<SessionSummary>(`/api/sessions/${id}`) });
}

export function useExchanges(id: string) {
  return useQuery({ queryKey: keys.part(id, 'exchanges'), queryFn: () => request<Exchange[]>(`/api/sessions/${id}/exchanges`) });
}

export function useCalls(id: string, loop?: string) {
  const query = loop ? `?loop=${encodeURIComponent(loop)}` : '';
  return useQuery({ queryKey: keys.part(id, 'calls', loop ?? null), queryFn: () => request<CallListItem[]>(`/api/sessions/${id}/calls${query}`) });
}

export function useCall(id: string, callId: string | null) {
  return useQuery({
    queryKey: keys.part(id, 'call', callId),
    queryFn: () => request<CallDetail>(`/api/sessions/${id}/calls/${callId}`),
    enabled: callId !== null,
  });
}

export function useTool(id: string, toolCallId: string | null) {
  return useQuery({
    queryKey: keys.part(id, 'tool', toolCallId),
    queryFn: () => request<ToolCallItem>(`/api/sessions/${id}/tools/${toolCallId}`),
    enabled: toolCallId !== null,
  });
}

export function useMemory(id: string, loop: string | null) {
  return useQuery({
    queryKey: keys.part(id, 'memory', loop),
    queryFn: () => request<MemoryView>(`/api/sessions/${id}/memory/${encodeURIComponent(loop!)}`),
    enabled: loop !== null,
  });
}

export function useMemoryEvents(id: string) {
  return useQuery({ queryKey: keys.part(id, 'memory-events'), queryFn: () => request<MemoryEventItem[]>(`/api/sessions/${id}/memory-events`) });
}

export function useLogs(id: string) {
  return useQuery({ queryKey: keys.part(id, 'logs'), queryFn: () => request<LogLine[]>(`/api/sessions/${id}/logs`) });
}

export function useAlerts(id: string) {
  return useQuery({ queryKey: keys.part(id, 'alerts'), queryFn: () => request<Alert[]>(`/api/sessions/${id}/alerts`) });
}

export function useTools(id: string) {
  return useQuery({ queryKey: keys.part(id, 'tools'), queryFn: () => request<ToolCallItem[]>(`/api/sessions/${id}/tools`) });
}

export function useDuplexLog(id: string) {
  return useQuery({ queryKey: keys.part(id, 'duplex-log'), queryFn: () => request<DuplexLogEntry[]>(`/api/sessions/${id}/duplex-log`) });
}

/** The latest state snapshot of each domain (budget, skills, MCP, queues, ...), per loop and agent. */
export function useStateSnapshots(id: string) {
  return useQuery({ queryKey: keys.part(id, 'state'), queryFn: () => request<StateSnapshot[]>(`/api/sessions/${id}/state`) });
}

/** Full-text search across the session; idle below three characters. */
export function useSearch(id: string, query: string) {
  const q = query.trim();
  return useQuery({
    queryKey: keys.part(id, 'search', q),
    queryFn: () => request<SearchHit[]>(`/api/sessions/${id}/search?q=${encodeURIComponent(q)}&limit=30`),
    enabled: q.length >= 3,
    placeholderData: (prev) => prev,
  });
}

export function useGates(id: string) {
  return useQuery({ queryKey: keys.part(id, 'gates'), queryFn: () => request<GatesReport>(`/api/sessions/${id}/gates`) });
}

export function useCacheReport(id: string) {
  return useQuery({ queryKey: keys.part(id, 'cache'), queryFn: () => request<CacheReport>(`/api/sessions/${id}/cache`) });
}

/** Blobs are content-addressed: fetched once, never stale. */
export function useBlob<T = unknown>(hash: string | null | undefined) {
  return useQuery({
    queryKey: keys.blob(hash ?? ''),
    queryFn: () => request<T>(`/api/blobs/${hash}`),
    enabled: !!hash,
    staleTime: Infinity,
    gcTime: 5 * 60_000,
  });
}

/** Subscribe to /live and invalidate what changed. Reconnects with backoff. */
export function useLiveFeed(): void {
  const client = useQueryClient();
  useEffect(() => {
    let socket: WebSocket | null = null;
    let closed = false;
    let delay = 500;
    const connect = () => {
      const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/live`;
      socket = new WebSocket(url);
      socket.onopen = () => (delay = 500);
      socket.onmessage = (event) => {
        const notice = JSON.parse(String(event.data)) as LiveNotice;
        if (notice.t === 'sessions') void client.invalidateQueries({ queryKey: keys.sessions });
        else void client.invalidateQueries({ queryKey: keys.session(notice.sessionId) });
      };
      socket.onclose = () => {
        if (closed) return;
        setTimeout(connect, delay);
        delay = Math.min(delay * 2, 8000);
      };
    };
    connect();
    return () => {
      closed = true;
      socket?.close();
    };
  }, [client]);
}

/** Text content stored by ref: a bare string, `{ text }`, or a pi message's text parts. */
export function useBlobText(hash: string | null | undefined): string | null {
  const blob = useBlob<unknown>(hash);
  return textOf(blob.data);
}

export function textOf(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    const v = value as { text?: unknown; content?: unknown };
    if (typeof v.text === 'string') return v.text;
    if (typeof v.content === 'string') return v.content;
    if (Array.isArray(v.content)) {
      const parts = v.content.flatMap((p: { type?: string; text?: unknown }) => (p?.type === 'text' && typeof p.text === 'string' ? [p.text] : []));
      return parts.length ? parts.join('\n') : null;
    }
  }
  return null;
}
