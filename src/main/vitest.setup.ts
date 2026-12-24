import Database from 'better-sqlite3-multiple-ciphers';

/** Untouched, for tests of the key derivation the app ships with. */
export const { pragma: productionPragma } = Database.prototype;

/** For openers outside the test's own thread, which this file can't reach. */
export const FAST_KEY_PRAGMA = 'kdf_iter = 1';

// Deriving a key at the cipher's default cost takes about 48 ms of CPU, and tests open hundreds of throwaway databases.
Database.prototype.pragma = function (this: Database.Database, source, options) {
  if (source.startsWith('hexkey=')) productionPragma.call(this, FAST_KEY_PRAGMA);
  return productionPragma.call(this, source, options);
};
