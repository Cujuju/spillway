import { sessionKind, type SessionKind } from './types';
import type { ArchiveDetail, ArchiveEntry, ArchivePolicy, ArchiveQuery, ArchiveStatus, CaptureState } from './archive';
import { normalizeTransport, type TransportMetadata } from './activityTransport';
import { normalizeOutputTiming, type OutputTiming } from './outputTiming';

export const PORTABLE_ARCHIVE_FORMAT = 'spillway.request-archive';
export const PORTABLE_ARCHIVE_VERSION = 1;
export const EXPORT_MAX_RECORD_BYTES = 32 * 1024 * 1024;
export const EXPORT_MAX_SNAPSHOT_BYTES = 128 * 1024 * 1024;
export const EXPORT_MAX_RECORDS = 20_000;
export interface ExportLimits { recordBytes: number; snapshotBytes: number; records: number }
export const DEFAULT_EXPORT_LIMITS: ExportLimits = { recordBytes: EXPORT_MAX_RECORD_BYTES, snapshotBytes: EXPORT_MAX_SNAPSHOT_BYTES, records: EXPORT_MAX_RECORDS };
export const EXPORT_PREVIEW_TTL_MS = 15 * 60_000;

export interface ArchiveExportOptions {
  query?: Omit<ArchiveQuery, 'before'>;
  /** Exact stable archive IDs. Intersects query when both are supplied. */
  ids?: string[];
  includeRecordedBodies?: boolean;
}
export interface ArchiveAttemptProvenance extends Required<TransportMetadata> {
  source: 'proxy'; model: string | null; effectiveModel: string | null; reasoningEffort: string | null;
  provider: string | null; client: string | null; sessionId: string | null; parentSessionId: string | null; sessionKind: SessionKind | null;
  failed: boolean | null; stream: boolean | null; statusCode: number | null; latencyMs: number | null; ttftMs: number | null;
  outputTiming?: OutputTiming;
}
/** Longest stored provenance label; longer values are clipped. */
export const PROVENANCE_TEXT_MAX = 512;
const label = (v: unknown) => typeof v === 'string' && v ? v.slice(0, PROVENANCE_TEXT_MAX) : null;
const measured = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
const flag = (v: unknown) => typeof v === 'boolean' ? v : null;
/** The one allowlist for proxy attempt provenance, on write and every read. Absent or invalid observations stay null, never coerced. */
export function proxyProvenance(v: Record<string, unknown>): ArchiveAttemptProvenance {
  const outputTiming = normalizeOutputTiming(v.outputTiming);
  return { source: 'proxy', model: label(v.model), effectiveModel: label(v.effectiveModel), reasoningEffort: label(v.reasoningEffort),
    provider: label(v.provider), client: label(v.client), sessionId: label(v.sessionId), parentSessionId: label(v.parentSessionId), sessionKind: sessionKind(v.sessionKind),
    failed: flag(v.failed), stream: flag(v.stream), statusCode: measured(v.statusCode), latencyMs: measured(v.latencyMs), ttftMs: measured(v.ttftMs),
    ...(outputTiming ? { outputTiming } : {}), ...normalizeTransport(v) };
}
/** Stored provenance, or null when absent (legacy links) or not the proxy shape. */
export const archiveProvenance = (raw: unknown): ArchiveAttemptProvenance | null =>
  raw && typeof raw === 'object' && !Array.isArray(raw) && (raw as Record<string, unknown>).source === 'proxy' ? proxyProvenance(raw as Record<string, unknown>) : null;
export type PortableAttempt = Omit<ArchiveDetail['attempts'][number], 'provenance'> & { provenance: ArchiveAttemptProvenance | null };
export type PortablePayloadData = Pick<ArchiveDetail, 'requestCut' | 'responseCut' | 'request' | 'response' | 'requestType' | 'responseType' | 'requestEncoding' | 'responseEncoding' | 'requestDecoded' | 'responseDecoded' | 'format' | 'frames'>;
export interface PortableCapture {
  type: 'capture'; entry: ArchiveEntry; attempts: PortableAttempt[]; attemptsState: 'recorded' | 'malformed';
  payload: { state: 'included' | 'omitted' | 'unavailable' | 'malformed'; reason: string; representation: 'downstream-protocol-v1'; sha256: string | null; data: PortablePayloadData | null };
}
export interface PortableManifest {
  type: 'manifest'; format: typeof PORTABLE_ARCHIVE_FORMAT; version: 1 | 2; id: string; createdAt: string; expiresAt: string;
  selection: ArchiveExportOptions; unresolvedIds: string[]; records: number; snapshotBytes: number; captureStates: Record<CaptureState, number>;
  recordingPolicy: ArchivePolicy;
  captureDiagnostics: Pick<ArchiveStatus, 'epoch' | 'sequence' | 'dropped' | 'gaps' | 'restarts' | 'rejected'>;
  boundary: 'observed-downstream-only'; taskOutcome: 'unknown'; rawPayloads: 'included-if-recorded' | 'omitted';
  attemptLimit: 200; attemptCompleteness: 'bounded-recorded-links';
}
export interface PortableTrailer {
  type: 'complete'; records: number; bytesBeforeTrailer: number; sha256: string;
  payloadStates: Record<PortableCapture['payload']['state'], number>;
}
export interface ArchiveExportJob {
  id: string; state: 'preview' | 'writing' | 'finalizing' | 'complete' | 'canceled' | 'failed' | 'expired';
  manifest: PortableManifest; writtenRecords: number; writtenBytes: number; path: string | null; error: string | null; warning: string | null;
}
