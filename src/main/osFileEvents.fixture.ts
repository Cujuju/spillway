/** One OS file-event delivery. macOS fseventsd latency grows with load: p50 26–84 ms, worst 28.4 s at load average 171 on 14 cores (#378). */
export const OS_FILE_EVENT_TIMEOUT_MS = 60_000;

/** Waits resolve on the event; this only bounds a failed test that waits for `events` deliveries in sequence. */
export const osFileEventTestTimeout = (events: number) => events * OS_FILE_EVENT_TIMEOUT_MS;
