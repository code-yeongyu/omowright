// Read-only Aside profile and sub-profile listings: permanent profiles come from the CLI's
// `aside host profiles --json`; connection-scoped sub-profiles come from a live session's REPL.
import { spawn as spawnChild } from "node:child_process";
import { ProfileListingError } from "../profile-errors.ts";
import type {
  AsideListOptions,
  AsidePermanentProfile,
  AsideSessionLike,
  AsideSubProfileSession,
} from "../profile-types.ts";
import { findAsideBinary } from "./cli-binary.ts";
import { captureCli } from "./cli-contract.ts";

const DEFAULT_TIMEOUT_MS = 5_000;
// Aside expires a sub-profile after 1 h idle (or an Aside restart); lastUsedAt anchors that window.
const SUB_PROFILE_IDLE_TTL_MS = 60 * 60 * 1000;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
const listOf = (value: unknown): readonly unknown[] | undefined => (Array.isArray(value) ? value : undefined);

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function isoTime(value: unknown): string | undefined {
  const raw = text(value);
  return raw !== undefined && !Number.isNaN(Date.parse(raw)) ? raw : undefined;
}

function commandOf(options: AsideListOptions): readonly [string, ...string[]] | null {
  const [configured, ...lead] = options.asideCommand ?? [];
  if (configured) return [configured, ...lead];
  if (options.asideCommand !== undefined) return null;
  const env = options.env ?? process.env;
  const bin = findAsideBinary({ env, ...(options.home === undefined ? {} : { home: options.home }) });
  return bin ? [bin] : null;
}

export async function listAsideProfiles(options: AsideListOptions = {}): Promise<AsidePermanentProfile[]> {
  const command = commandOf(options);
  if (!command) {
    throw new ProfileListingError(
      "aside_not_found",
      "the Aside CLI is not installed: install it from Aside Settings > Developers, or set ASIDE_BIN",
    );
  }
  const args = ["host", "profiles", "--json"];
  if (options.account) args.push("--account", options.account);
  if (options.host) args.push("--host", options.host);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const captured = await captureCli({
    spawn: spawnChild,
    command,
    args,
    env: options.env ?? process.env,
    timeoutMs,
  });
  if (captured.timedOut) {
    throw new ProfileListingError(
      "aside_profiles_timeout",
      `aside host profiles did not answer within ${timeoutMs} ms`,
    );
  }
  if (captured.out === null) {
    const detail = captured.text.trim();
    if (captured.code === null) {
      throw new ProfileListingError("aside_profiles_failed", `could not run the Aside CLI at ${command[0]}`);
    }
    throw new ProfileListingError(
      "aside_profiles_failed",
      `aside host profiles exited with code ${captured.code}${detail ? `: ${detail}` : ""}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(captured.out);
  } catch {
    throw new ProfileListingError("aside_profiles_invalid", "aside host profiles printed invalid JSON");
  }
  if (!isRecord(parsed)) {
    throw new ProfileListingError("aside_profiles_invalid", "aside host profiles JSON is not an object");
  }
  const entries = listOf(parsed["profiles"]);
  if (entries === undefined) {
    throw new ProfileListingError("aside_profiles_invalid", "aside host profiles JSON has no profiles list");
  }
  const host = text(parsed["host"]);
  const profiles: AsidePermanentProfile[] = [];
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    const id = text(entry["profileId"]);
    if (!id) continue;
    const label = text(entry["label"]) ?? id;
    const connected = typeof entry["connected"] === "boolean" ? entry["connected"] : false;
    profiles.push({
      kind: "permanent",
      engine: "aside",
      id,
      label,
      connected,
      ...(host === undefined ? {} : { host }),
      ...(options.account === undefined ? {} : { account: options.account }),
    });
  }
  return profiles;
}

const SUB_PROFILES_QUERY = `if (typeof subProfiles === "undefined" || subProfiles === null || typeof subProfiles.list !== "function") return [];\nreturn await subProfiles.list();`;

export async function listAsideSubProfiles(
  session: AsideSessionLike,
  includeNotes = false,
): Promise<AsideSubProfileSession[]> {
  const entries = listOf(await session.run(SUB_PROFILES_QUERY));
  if (entries === undefined) {
    throw new ProfileListingError("aside_subprofiles_invalid", "Aside subProfiles.list() did not return a list");
  }
  const ownerConnection =
    session.connectionId !== undefined
      ? `aside:${session.connectionId}`
      : (session.sessionDir ?? (session.account === null ? undefined : `aside:${session.account}`));
  const asideAccount = session.account ?? undefined;
  const sessions: AsideSubProfileSession[] = [];
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    const name = text(entry["name"]);
    if (!name) continue;
    const createdAt = isoTime(entry["createdAt"]);
    const lastUsedAt = isoTime(entry["lastUsedAt"]);
    const expiresAt =
      lastUsedAt === undefined ? undefined : new Date(Date.parse(lastUsedAt) + SUB_PROFILE_IDLE_TTL_MS).toISOString();
    const tabsValue = entry["tabs"];
    const tabs = typeof tabsValue === "number" && Number.isInteger(tabsValue) && tabsValue >= 0 ? tabsValue : 0;
    const notes = listOf(entry["notes"])?.filter((note): note is string => typeof note === "string") ?? [];
    sessions.push({
      kind: "subProfile",
      engine: "aside",
      id: name,
      label: name,
      temporary: true,
      status: text(entry["status"]) ?? "active",
      tabs,
      noteCount: notes.length,
      ...(includeNotes ? { notes } : {}),
      ...(createdAt === undefined ? {} : { createdAt }),
      ...(lastUsedAt === undefined ? {} : { lastUsedAt }),
      ...(expiresAt === undefined ? {} : { expiresAt }),
      ...(ownerConnection === undefined ? {} : { ownerConnection }),
      ...(asideAccount === undefined ? {} : { asideAccount }),
    });
  }
  return sessions;
}
