// Read-only CloakBrowser listings: stored profile directories (default, named-instance records,
// and caller-supplied dirs) and live named instances from the registry.
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { readInstances } from "./instances.ts";
import type { InstanceStatus } from "./instances.ts";
import type { CloakInstanceSession, CloakListOptions, CloakStoredProfile } from "./profile-types.ts";

const METADATA_FILE = ".omowright-cloak.json";
const SEED_MIN = 10_000;
const SEED_MAX = 99_999;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

function homeOf(options: CloakListOptions): string {
  const env = options.env ?? process.env;
  const envHome = env["HOME"];
  return options.home ?? (envHome && envHome.length > 0 ? envHome : homedir());
}

function defaultProfileDir(options: CloakListOptions): string {
  const env = options.env ?? process.env;
  const configured = options.profileDir ?? env["CLOAK_PROFILE_DIR"];
  return path.resolve(configured ?? path.join(homeOf(options), ".local", "share", "omowright-cloak"));
}

function registryRootOf(options: CloakListOptions): string {
  return path.resolve(options.registryRoot ?? path.join(homeOf(options), ".local", "share", "omowright", "instances"));
}

function hasStoredIdentity(profileDir: string): boolean {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path.join(profileDir, METADATA_FILE), "utf8"));
    if (!isRecord(parsed)) return false;
    const seed = parsed["fingerprintSeed"];
    return typeof seed === "number" && Number.isInteger(seed) && seed >= SEED_MIN && seed <= SEED_MAX;
  } catch {
    return false;
  }
}

function isDirectory(dir: string): boolean {
  try {
    return existsSync(dir) && statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

async function instancesOf(options: CloakListOptions): Promise<InstanceStatus[]> {
  const root = registryRootOf(options);
  if (!existsSync(root)) return [];
  return readInstances({
    registryRoot: root,
    ...(options.probeTimeoutMs === undefined ? {} : { probeTimeoutMs: options.probeTimeoutMs }),
  });
}

interface CloakProfileCandidate {
  readonly path: string;
  readonly label?: string;
  readonly instanceName?: string;
  readonly inUse: boolean;
}

function storedProfile(candidate: CloakProfileCandidate, defaultDir: string): CloakStoredProfile {
  const label =
    candidate.label ?? (candidate.path === defaultDir ? "default" : path.basename(candidate.path) || candidate.path);
  const profile: CloakStoredProfile = {
    kind: "permanent",
    engine: "cloak",
    id: candidate.path,
    label,
    path: candidate.path,
    hasStoredIdentity: hasStoredIdentity(candidate.path),
    inUse: candidate.inUse,
  };
  return candidate.instanceName === undefined ? profile : { ...profile, instanceName: candidate.instanceName };
}

export async function listCloakProfiles(options: CloakListOptions = {}): Promise<CloakStoredProfile[]> {
  const instances = await instancesOf(options);
  const defaultDir = defaultProfileDir(options);
  const candidates = new Map<string, CloakProfileCandidate>();
  const add = (dir: string | null, instance?: InstanceStatus) => {
    if (!dir) return;
    const resolved = path.resolve(dir);
    if (!isDirectory(resolved)) return;
    const existing = candidates.get(resolved);
    if (existing) {
      const named = existing.instanceName === undefined && instance !== undefined;
      candidates.set(resolved, {
        ...existing,
        ...(named ? { instanceName: instance.name, label: instance.name } : {}),
        inUse: existing.inUse || instance?.alive === true,
      });
      return;
    }
    candidates.set(resolved, {
      path: resolved,
      inUse: instance?.alive === true,
      ...(instance === undefined ? {} : { instanceName: instance.name, label: instance.name }),
    });
  };
  add(defaultDir);
  for (const instance of instances) add(instance.profileDir, instance);
  for (const dir of options.profileDirs ?? []) add(dir);
  return [...candidates.values()]
    .map((candidate) => storedProfile(candidate, defaultDir))
    .toSorted((left, right) => left.label.localeCompare(right.label) || left.path.localeCompare(right.path));
}

export async function listCloakSessions(options: CloakListOptions = {}): Promise<CloakInstanceSession[]> {
  const instances = await instancesOf(options);
  return instances.map((instance) => ({
    kind: "instance",
    engine: "cloak",
    id: instance.name,
    label: instance.name,
    temporary: true,
    pid: instance.pid,
    profileDir: instance.profileDir,
    alive: instance.alive,
    responsive: instance.responsive,
    startedAt: instance.startedAt,
  }));
}
