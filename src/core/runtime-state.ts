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

/** Shared across calls and sessions belonging to one server runtime. */
export class RuntimeState {
  /** Active dispatch count by profile and payload digest, including forced sends. */
  readonly inFlight = new Map<string, number>();
  /** Shared by creator reads and publishes for each profile. */
  readonly buckets = new Map<string, BucketState>();
  readonly itemPlans = new Map<string, BatchPlan>();
}
