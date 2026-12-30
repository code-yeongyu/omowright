// Read-only profile and session listings across Aside, BrowserSkill, and CloakBrowser. One engine
// being missing, stopped, or failing is reported in that engine's status and never hides the rest.
import { listAsideProfiles, listAsideSubProfiles } from "./aside/profiles.ts";
import { listBskProfiles, listBskSessions } from "./bsk/profiles.ts";
import { listCloakProfiles, listCloakSessions } from "./cloak-profiles.ts";
import { PROFILE_ENGINES } from "./profile-types.ts";
import type {
  BrowserProfile,
  BrowserSession,
  EngineListStatus,
  ListProfilesOptions,
  ListSessionsOptions,
  ProfileEngine,
  ProfileListResult,
  SessionListResult,
} from "./profile-types.ts";

function assertNever(value: never): never {
  throw new TypeError(`unhandled profile engine: ${String(value)}`);
}

function selectedEngines(requested: readonly ProfileEngine[] | undefined): readonly ProfileEngine[] {
  if (requested === undefined) return PROFILE_ENGINES;
  const known = new Set<ProfileEngine>(PROFILE_ENGINES);
  for (const engine of requested) {
    if (!known.has(engine)) {
      throw new TypeError(`unknown profile engine "${String(engine)}"; expected one of ${PROFILE_ENGINES.join(", ")}`);
    }
  }
  const selected = new Set<ProfileEngine>(requested);
  return PROFILE_ENGINES.filter((engine) => selected.has(engine));
}

function reasonOf(error: Error): string {
  const code = "code" in error ? error["code"] : undefined;
  return typeof code === "string" && code.length > 0 ? `${code}: ${error.message}` : error.message;
}

function profilesFor(engine: ProfileEngine, options: ListProfilesOptions): Promise<readonly BrowserProfile[]> {
  switch (engine) {
    case "aside":
      return listAsideProfiles(options.aside);
    case "bsk":
      return listBskProfiles(options.bsk);
    case "cloak":
      return listCloakProfiles(options.cloak);
    default:
      return assertNever(engine);
  }
}

export async function listProfiles(options: ListProfilesOptions = {}): Promise<ProfileListResult> {
  const engines = selectedEngines(options.engines);
  const profiles: BrowserProfile[] = [];
  const statuses: EngineListStatus[] = [];
  for (const engine of engines) {
    try {
      const items = await profilesFor(engine, options);
      profiles.push(...items);
      statuses.push({ engine, ok: true, count: items.length });
    } catch (error) {
      statuses.push({
        engine,
        ok: false,
        count: 0,
        reason: error instanceof Error ? reasonOf(error) : String(error),
      });
    }
  }
  return { profiles, engines: statuses };
}

interface EngineSessions {
  readonly items: readonly BrowserSession[];
  readonly note?: string;
}

async function sessionsFor(engine: ProfileEngine, options: ListSessionsOptions): Promise<EngineSessions> {
  switch (engine) {
    case "aside": {
      const session = options.aside?.session;
      if (session === undefined) {
        return {
          items: [],
          note: "Aside sub-profiles belong to a live Aside connection; pass aside.session to list them",
        };
      }
      return { items: await listAsideSubProfiles(session, options.aside?.includeNotes) };
    }
    case "bsk":
      return { items: await listBskSessions(options.bsk) };
    case "cloak":
      return { items: await listCloakSessions(options.cloak) };
    default:
      return assertNever(engine);
  }
}

export async function listSessions(options: ListSessionsOptions = {}): Promise<SessionListResult> {
  const engines = selectedEngines(options.engines);
  const sessions: BrowserSession[] = [];
  const statuses: EngineListStatus[] = [];
  for (const engine of engines) {
    try {
      const result = await sessionsFor(engine, options);
      sessions.push(...result.items);
      statuses.push({
        engine,
        ok: true,
        count: result.items.length,
        ...(result.note === undefined ? {} : { note: result.note }),
      });
    } catch (error) {
      statuses.push({
        engine,
        ok: false,
        count: 0,
        reason: error instanceof Error ? reasonOf(error) : String(error),
      });
    }
  }
  return { sessions, engines: statuses };
}
