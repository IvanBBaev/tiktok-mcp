import { OAuthState } from './oauth/state.js';
import type { FoldedEntry } from './journal-types.js';

/** Resolved preview fields shown in the consent dialog. */
export interface ConsentDetails {
  sources: readonly string[];
  size?: number;
  settings: readonly string[];
}

/** Individual plan ids and consent details in input order. */
export interface BatchPlan {
  ids: readonly string[];
  details: readonly ConsentDetails[];
}

export interface BucketState {
  tokens: number;
  /** Epoch ms the current refill interval started from. */
  updatedAt: number;
}

/** One outstanding execution token. */
export interface PlanRecord {
  /** `sha256Hex(canonicalJson(fully resolved payload))` — see `mcp/plan.ts`. */
  digest: string;
  /** Resolved field fingerprints for diagnostics only. Never used to authorize a write. */
  fieldDigests?: ReadonlyMap<string, string>;
  /** Configured profile name the preview resolved to. */
  profile: string;
  /** `open_id` of the account the preview resolved to (never masked here). */
  openId: string;
  /** Tool name the preview was produced by, e.g. `tiktok_post_video`. */
  tool: string;
  /** `clock.now()` at mint time (epoch ms, CC-H2 — comparisons are numeric). */
  createdAt: number;
  /** Flipped by the first successful `consumePlan`; never flipped back. */
  used: boolean;
  /**
   * The local file's identity at preview time (CC-D3) — size, mtime, device and
   * inode, as one opaque string — or absent for a payload with no local file.
   *
   * Bound here rather than folded into {@link digest} on purpose. The digest is
   * also the duplicate guard's key (§ 2.6.5), and a re-copied or re-touched file
   * with the same bytes is the same post: an identity inside the digest would
   * let the guard wave a genuine duplicate through. Nor is it ever sent
   * upstream — it exists only so an apply can refuse a file that was swapped
   * for another of the same size between the preview a user approved and the
   * bytes about to leave.
   */
  fileIdentity?: string;
}

/**
 * Per-host concurrency (ARCHITECTURE § 6 item 4). One entry per hostname with
 * an attempt in flight or queued; it is deleted once both drop to zero, so the
 * map holds nothing between calls.
 */
export interface HostSlots {
  active: number;
  readonly waiters: (() => void)[];
}

export interface HostConcurrency {
  readonly limit: number;
  readonly slots: Map<string, HostSlots>;
}

/** Shared across calls and sessions belonging to one server runtime. */
export class RuntimeState {
  readonly oauth = new OAuthState();
  /** Active dispatch count by profile and payload digest, including forced sends. */
  readonly inFlight = new Map<string, number>();
  /** Shared by creator reads and publishes for each profile. */
  readonly buckets = new Map<string, BucketState>();
  /** Insertion order breaks ties when evicting plans of the same age. */
  readonly plans = new Map<string, PlanRecord>();
  /** Completion cache keyed by resolved journal path. */
  readonly folded = new Map<string, FoldedEntry>();
  readonly hostSlots = new Map<string, HostSlots>();
  readonly itemPlans = new Map<string, BatchPlan>();
}
