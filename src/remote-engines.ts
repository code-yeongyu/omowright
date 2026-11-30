import type { AsideSession } from "./aside/session.ts";
import type { BskSession } from "./bsk/session.ts";

/** The part of an AsideSession connectBrowser uses and returns; a relay to another machine provides the same calls. */
export type RemoteAsideHandle = Pick<
  AsideSession,
  "engine" | "account" | "run" | "runWithLogs" | "open" | "snapshot" | "close"
>;

/**
 * A browser on another machine. omowright has no transport of its own: `connect` reaches the browser however the
 * caller can (a relay, a tunnel) and returns the engine's handle. `where` names the machine in attempts and results.
 */
export type RemoteEngine =
  | { engine: "aside"; where: string; connect: () => Promise<RemoteAsideHandle> }
  | { engine: "bsk"; where: string; connect: () => Promise<BskSession> };
