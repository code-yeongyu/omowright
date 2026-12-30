// Public shapes for read-only browser profile and session listings across engines.
export const PROFILE_ENGINES = ["aside", "bsk", "cloak"] as const;

export type ProfileEngine = (typeof PROFILE_ENGINES)[number];

export interface EngineListStatus {
  readonly engine: ProfileEngine;
  readonly ok: boolean;
  readonly count: number;
  readonly reason?: string;
  readonly note?: string;
}

export interface AsidePermanentProfile {
  readonly kind: "permanent";
  readonly engine: "aside";
  readonly id: string;
  readonly label: string;
  readonly host?: string;
  readonly connected: boolean;
  readonly account?: string;
}

export interface BskPermanentProfile {
  readonly kind: "permanent";
  readonly engine: "bsk";
  readonly id: string;
  readonly label: string;
  readonly browserName: string;
  readonly browserVersion?: string;
  readonly sessionCount: number;
  readonly onlineSince?: string;
}

export interface CloakStoredProfile {
  readonly kind: "permanent";
  readonly engine: "cloak";
  readonly id: string;
  readonly label: string;
  readonly path: string;
  readonly hasStoredIdentity: boolean;
  readonly inUse: boolean;
  readonly instanceName?: string;
}

export type BrowserProfile = AsidePermanentProfile | BskPermanentProfile | CloakStoredProfile;

export interface SessionBase {
  readonly engine: ProfileEngine;
  readonly id: string;
  readonly label: string;
  readonly temporary: true;
  readonly ownerConnection?: string;
  readonly expiresAt?: string;
  readonly asideAccount?: string;
}

export interface AsideSubProfileSession extends SessionBase {
  readonly kind: "subProfile";
  readonly engine: "aside";
  readonly status: string;
  readonly tabs: number;
  readonly noteCount: number;
  /** The notes themselves, only with `includeNotes: true`. */
  readonly notes?: readonly string[];
  readonly createdAt?: string;
  readonly lastUsedAt?: string;
}

export interface BskLiveSession extends SessionBase {
  readonly kind: "session";
  readonly engine: "bsk";
  readonly browserId: string;
  readonly browserLabel?: string;
  readonly controller?: { readonly name: string; readonly project?: string };
  readonly createdAt?: string;
  readonly agentWindowId?: number | null;
}

export interface CloakInstanceSession extends SessionBase {
  readonly kind: "instance";
  readonly engine: "cloak";
  readonly pid: number;
  readonly profileDir: string | null;
  readonly alive: boolean;
  readonly responsive: boolean;
  readonly startedAt: string;
}

export type BrowserSession = AsideSubProfileSession | BskLiveSession | CloakInstanceSession;

export interface ProfileListResult {
  readonly profiles: readonly BrowserProfile[];
  readonly engines: readonly EngineListStatus[];
}

export interface SessionListResult {
  readonly sessions: readonly BrowserSession[];
  readonly engines: readonly EngineListStatus[];
}

export interface AsideSessionLike {
  readonly connectionId?: string | undefined;
  readonly account: string | null;
  readonly sessionDir: string | null;
  run(code: string): Promise<unknown>;
}

export interface AsideListOptions {
  readonly asideCommand?: readonly [bin?: string | null | undefined, ...lead: string[]] | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly home?: string | undefined;
  readonly account?: string | undefined;
  readonly host?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface AsideSessionListOptions extends AsideListOptions {
  /** Also return the text of each sub-profile's notes. */
  readonly includeNotes?: boolean | undefined;
  readonly session?: AsideSessionLike | undefined;
}

export interface BskClientLike {
  call(
    method: string,
    params?: unknown,
    options?: { readonly idPrefix?: string; readonly timeoutMs?: number },
  ): Promise<unknown>;
}

export interface BskListOptions {
  readonly client?: BskClientLike | undefined;
  readonly home?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly sockPath?: string | undefined;
  readonly bskBin?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface CloakListOptions {
  readonly home?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly profileDir?: string | undefined;
  readonly profileDirs?: readonly string[] | undefined;
  readonly registryRoot?: string | undefined;
  readonly probeTimeoutMs?: number | undefined;
}

export interface ListProfilesOptions {
  readonly engines?: readonly ProfileEngine[] | undefined;
  readonly aside?: AsideListOptions | undefined;
  readonly bsk?: BskListOptions | undefined;
  readonly cloak?: CloakListOptions | undefined;
}

export interface ListSessionsOptions {
  readonly engines?: readonly ProfileEngine[] | undefined;
  readonly aside?: AsideSessionListOptions | undefined;
  readonly bsk?: BskListOptions | undefined;
  readonly cloak?: CloakListOptions | undefined;
}
