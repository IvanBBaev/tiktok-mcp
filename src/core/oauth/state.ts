import type { TokenSet } from './authorization.js';

/** One credential cache per runtime. Private fields keep credentials out of object dumps. */
export class OAuthState {
  /** Replace the whole set to keep access and refresh tokens paired (AUTH.md § 6). */
  readonly #adopted = new Map<string, TokenSet>();
  readonly #inFlight = new Map<string, Promise<string>>();
  /**
   * Every refresh token this runtime has **spent**, per profile.
   *
   * TikTok rotates on every use, so a spent token is dead. That matters because
   * credential precedence is presence-based and the *process environment wins*
   * over the env file (CC-F2) — an MCP client config that pins `TT_REFRESH_TOKEN`
   * inline keeps handing back the original token no matter how many times this
   * process rotates it, and re-reading would spend a dead token on every refresh.
   * Remembering the spent values lets the re-read prefer a token it has not
   * burned yet, without pretending to know which of two unknown tokens is newer.
   * It is every spent value, not only the last one: after two rotations the
   * pinned token is no longer the most recent spend, yet it is still dead. One
   * entry per refresh, so the set grows by one token a day at most.
   */
  readonly #spentTokens = new Map<string, Set<string>>();

  current(profile: string): TokenSet | undefined {
    return this.#adopted.get(profile);
  }

  adopt(profile: string, set: TokenSet): void {
    this.#adopted.set(profile, set);
  }

  dropAdopted(profile: string): void {
    this.#adopted.delete(profile);
  }

  forget(profile: string): void {
    this.dropAdopted(profile);
    this.#spentTokens.delete(profile);
  }

  spent(profile: string): ReadonlySet<string> | undefined {
    return this.#spentTokens.get(profile);
  }

  markSpent(profile: string, token: string): void {
    const set = this.#spentTokens.get(profile);
    if (set === undefined) this.#spentTokens.set(profile, new Set([token]));
    else set.add(token);
  }

  /** Register synchronously before another caller can launch a second rotation. */
  singleFlight(profile: string, start: () => Promise<string>): Promise<string> {
    const pending = this.#inFlight.get(profile);
    if (pending !== undefined) return pending;
    const attempt = start().finally(() => {
      this.#inFlight.delete(profile);
    });
    this.#inFlight.set(profile, attempt);
    return attempt;
  }
}
