// Assertions count statements and read query plans independently of row count.
// 3,000 requests (30 migration days × 100 rows) give whole days and whole percent buckets.
export const ACTIVITY_FIXTURE_REQUESTS = 3_000;
