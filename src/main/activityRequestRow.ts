import { normalizeTransport } from '@shared/activityTransport';
import type { StoredActivityEvent } from '@shared/types';

export interface RequestRow {
  id: number;
  event: string;
}

export function toStored(r: RequestRow): StoredActivityEvent {
  // The parsed row belongs to this read. Fill legacy fields without copying the whole event again.
  const e = JSON.parse(r.event) as StoredActivityEvent;
  Object.assign(e, normalizeTransport(e));
  e.effectiveModel ??= null;
  e.reasoningEffort ??= null;
  e.parentSessionId ??= null;
  e.sessionKind ??= null;
  e.latencyMs ??= null;
  e.ttftMs ??= null;
  e.source ??= 'proxy';
  e.upstreamId ??= null;
  e.cacheWriteTokens ??= 0;
  e.sessionId ??= null;
  e.movedFrom ??= null;
  e.userAgent ??= null;
  e.client ??= null;
  e.id = r.id;
  return e;
}
