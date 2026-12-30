// Read-only BrowserSkill listings over one `system.status` snapshot: connected browser labels
// become permanent profile entries, and the daemon's live sessions become temporary sessions.
import type { BskListOptions, BskLiveSession, BskPermanentProfile } from "../profile-types.ts";
import { BskIpcClient } from "./ipc-client.ts";
import { listOrEmpty, optionalProperty } from "./reply-fields.ts";

const DEFAULT_TIMEOUT_MS = 5_000;

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function isoFromMs(value: unknown): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || Math.abs(value) > 8.64e15) return undefined;
  return new Date(value).toISOString();
}

async function readStatus(options: BskListOptions): Promise<unknown> {
  const client =
    options.client ??
    new BskIpcClient({
      home: options.home,
      env: options.env,
      sockPath: options.sockPath,
      bskBin: options.bskBin,
      timeoutMs: options.timeoutMs,
      autoStart: false,
    });
  return client.call(
    "system.status",
    { wait_for_browser_ms: 0 },
    { idPrefix: "status", timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS },
  );
}

function browsersOf(status: unknown): readonly unknown[] {
  return listOrEmpty(optionalProperty(status, "browsers"), "system.status browsers");
}

function browserLabels(status: unknown): Map<string, string> {
  const labels = new Map<string, string>();
  for (const browser of browsersOf(status)) {
    const id = text(optionalProperty(browser, "instance_id"));
    if (!id) continue;
    const label = text(optionalProperty(browser, "label")) ?? text(optionalProperty(browser, "browser_name")) ?? id;
    labels.set(id, label);
  }
  return labels;
}

export async function listBskProfiles(options: BskListOptions = {}): Promise<BskPermanentProfile[]> {
  const status = await readStatus(options);
  const profiles: BskPermanentProfile[] = [];
  for (const browser of browsersOf(status)) {
    const id = text(optionalProperty(browser, "instance_id"));
    if (!id) continue;
    const browserName = text(optionalProperty(browser, "browser_name")) ?? "browser";
    const label = text(optionalProperty(browser, "label")) ?? browserName;
    const browserVersion = text(optionalProperty(browser, "browser_version"));
    const sessionValue = optionalProperty(browser, "session_count");
    const sessionCount = typeof sessionValue === "number" && Number.isFinite(sessionValue) ? sessionValue : 0;
    const onlineSince = isoFromMs(optionalProperty(browser, "connected_at_ms"));
    profiles.push({
      kind: "permanent",
      engine: "bsk",
      id,
      label,
      browserName,
      sessionCount,
      ...(browserVersion === undefined ? {} : { browserVersion }),
      ...(onlineSince === undefined ? {} : { onlineSince }),
    });
  }
  return profiles;
}

export async function listBskSessions(options: BskListOptions = {}): Promise<BskLiveSession[]> {
  const status = await readStatus(options);
  const labels = browserLabels(status);
  const sessions: BskLiveSession[] = [];
  for (const raw of listOrEmpty(optionalProperty(status, "sessions"), "system.status sessions")) {
    const id = text(optionalProperty(raw, "session_id"));
    const browserId = text(optionalProperty(raw, "browser_instance_id"));
    if (!id || !browserId) continue;
    const browserLabel = labels.get(browserId);
    const controllerRaw = optionalProperty(raw, "controller");
    const controllerName = text(optionalProperty(controllerRaw, "name"));
    const project = text(optionalProperty(controllerRaw, "project"));
    const controller =
      controllerName === undefined
        ? undefined
        : { name: controllerName, ...(project === undefined ? {} : { project }) };
    const createdAt = isoFromMs(optionalProperty(raw, "created_at_ms"));
    const windowValue = optionalProperty(raw, "agent_window_id");
    const agentWindowId =
      typeof windowValue === "number" && Number.isFinite(windowValue)
        ? windowValue
        : windowValue === null
          ? null
          : undefined;
    sessions.push({
      kind: "session",
      engine: "bsk",
      id,
      label: controller?.name ?? browserLabel ?? id,
      temporary: true,
      browserId,
      ownerConnection: browserLabel ?? browserId,
      ...(browserLabel === undefined ? {} : { browserLabel }),
      ...(controller === undefined ? {} : { controller }),
      ...(createdAt === undefined ? {} : { createdAt }),
      ...(agentWindowId === undefined ? {} : { agentWindowId }),
    });
  }
  return sessions;
}
