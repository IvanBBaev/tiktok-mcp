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

/** Shared across calls and sessions belonging to one server runtime. */
export class RuntimeState {
  readonly itemPlans = new Map<string, BatchPlan>();
}
