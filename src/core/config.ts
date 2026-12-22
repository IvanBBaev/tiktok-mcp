/**
 * core/config.ts — the env file: where it lives, how it parses, how it is
 * rewritten without losing anything, and how a profile's credentials are read.
 *
 * Spec: CONTRACTS.md § core/config, CONFIGURATION.md (§ Location, § Profiles,
 * § Writes, § Schema versioning), CORNER-CASES.md CC-F1 (parse edge cases),
 * CC-F2 (presence-based overlay), CC-F3 (`0600`), CC-F4 (profile names),
 * CC-H2 (ISO-8601 UTC persisted, epoch compared) and CC-H3 (win32 rename
 * ladder + degrade).
 *
 * Design notes:
 *
 * - **The file is a document, not a key-value store.** An operator's comments,
 *   blank lines, CRLF endings and unknown `TT_*` keys survive a rewrite
 *   byte-for-byte: only the lines whose keys we actually change are re-rendered
 *   (CONFIGURATION.md § Writes). That is why the snapshot keeps the raw lines
 *   rather than just a map.
 * - **No inline comments.** Everything after the first `=` is the value, `#`
 *   included. A `#` inside a token is far more likely than a comment on a
 *   generated credential line, and guessing wrong would silently truncate a
 *   secret. Comments must be on their own line.
 * - **Reads are snapshots.** `readEnvFile` takes one file handle and reads both
 *   the text and the mode through it, and every write lands via `rename`, so a
 *   reader either sees the whole old file or the whole new one — a torn read,
 *   or a snapshot whose two halves came from two different inodes, is not
 *   representable (TESTING.md § core/config).
 * - **A failed write never fails a tool call** (CC-H3). Persisting is
 *   best-effort: EPERM/EBUSY on `rename` (a virus scanner or an editor holding
 *   the file open on Windows) is retried three times, and any other I/O failure
 *   degrades to `{ persisted: false }` plus a warning. The caller keeps the
 *   perfectly valid token it already has in memory. The one exception is a
 *   schema marker from the future, which is a deliberate refusal to write rather
 *   than a failure to write, and must be visible.
 * - **The lock is the caller's job.** `persistProfilePatch` is read-merge-write,
 *   so concurrent callers would lose updates; every caller must already hold
 *   `withEnvLock` (CONTRACTS.md § core/config, CC-A2/CC-F5).
 */

export {
  CONFIG_SCHEMA_VERSION,
  type ProfileCredentials,
  envKeyFor,
  type EnvLine,
  type ExistingEnvFile,
  type MissingEnvFile,
  type EnvFileSnapshot,
  displayPath,
  resolveEnvFilePath,
  readEnvFile,
  overlayEnvFile,
  canonicalProfileName,
  normalizeProfileName,
  listProfiles,
  readProfile,
} from './config/document.js';
export { type PersistOptions, persistProfilePatch } from './config/write.js';
