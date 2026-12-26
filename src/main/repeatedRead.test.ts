import { expect, it, vi } from 'vitest';
import { ActivityLog } from './activityStore';
import { repeatedRead } from './repeatedRead';
import { at, event, query, setup } from './traceStore.fixture';
import { TraceStore } from './traceStore';

it('reuses only identical eligible reads on the same unchanged WAL reader', () => {
  const { config, observe } = setup();
  observe(event());
  const log = new ActivityLog({ ...config, readonly: true });
  try {
    const load = vi.fn(log.traceQuery.bind(log));
    const read = repeatedRead(() => log.db, load, q => !!q.from && !!q.to);
    expect(read(query).total).toBe(1);
    expect(read({ ...query }).total).toBe(1);
    expect(load).toHaveBeenCalledTimes(1);
    observe(event({ sessionId: 'claude:another' }));
    expect(read(query).total).toBe(2);
    expect(read({ ...query, text: 'another' }).total).toBe(1);
    read({}); read({});
    expect(load).toHaveBeenCalledTimes(5);
    log.close();
    read({ ...query, text: 'another' });
    expect(load).toHaveBeenCalledTimes(6);
  } finally { log.close(); }
});

it('reuses trace scans across sorts and advancing bounds only until another observation enters the range', () => {
  const { config, observe, log } = setup();
  const after = (ms: number) => new Date(Date.parse(at) + ms).toISOString();
  observe(event());
  observe(event({ sessionId: 'later', at: after(2) }));
  const reader = new ActivityLog({ ...config, readonly: true });
  try {
    const read = TraceStore.localQuery(() => reader.db);
    const prepare = vi.spyOn(reader.db, 'prepare');
    const scans = () => prepare.mock.calls.filter(([sql]) => sql.includes('AS capture_state')).length;
    expect(read({ ...query, to: at }).total).toBe(1);
    const initial = scans();
    expect(initial).toBeGreaterThan(0);
    expect(read({ ...query, to: after(1), sort: 'recent' })).toEqual(log.traceQuery({ ...query, to: after(1), sort: 'recent' }));
    expect(scans()).toBe(initial);
    expect(read({ ...query, to: after(2) }).total).toBe(2);
    expect(read({ ...query, to: at }).total).toBe(1);
    expect(read({ ...query, to: at, text: 'later' }).total).toBe(0);
    observe(event({ sessionId: 'later' }));
    expect(read({ ...query, to: at, text: 'later' }).total).toBe(1);
  } finally { reader.close(); }
});

it('bypasses reuse on the writer and inside caller-owned transactions', () => {
  const { config, log, observe } = setup();
  observe(event());
  const reader = new ActivityLog({ ...config, readonly: true });
  try {
    const load = vi.fn(() => 1);
    const writerRead = repeatedRead(() => log.db, load);
    writerRead(); writerRead();
    const read = repeatedRead(() => reader.db, load);
    reader.db.transaction(() => { read(); read(); })();
    expect(load).toHaveBeenCalledTimes(4);
  } finally { reader.close(); }
});
