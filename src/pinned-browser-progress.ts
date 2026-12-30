import type { PinnedBrowserPhase, PinnedBrowserProgress } from "./pinned-browser-types.ts";

export const PROGRESS_INTERVAL_MS = 250;

export interface ProgressEmitter {
  downloading(received: number, resumed: boolean): void;
  phase(phase: Exclude<PinnedBrowserPhase, "downloading">, received: number, resumed: boolean): void;
}

export interface ProgressEmitterConfig {
  readonly version: string;
  readonly total: number;
  readonly now?: (() => number) | undefined;
  readonly intervalMs?: number | undefined;
}

export function createProgressEmitter(
  onProgress: ((progress: PinnedBrowserProgress) => void) | undefined,
  config: ProgressEmitterConfig,
): ProgressEmitter {
  if (onProgress === undefined) {
    return {
      downloading() {},
      phase() {},
    };
  }
  const now = config.now ?? (() => performance.now());
  const intervalMs = config.intervalMs ?? PROGRESS_INTERVAL_MS;
  let lastPhase: PinnedBrowserPhase | null = null;
  let lastAt = Number.NEGATIVE_INFINITY;
  const emit = (phase: PinnedBrowserPhase, received: number, resumed: boolean) => {
    lastPhase = phase;
    lastAt = now();
    onProgress({
      product: "chrome-for-testing",
      version: config.version,
      phase,
      received,
      total: config.total,
      resumed,
    });
  };
  return {
    downloading(received, resumed) {
      if (lastPhase === "downloading" && now() - lastAt < intervalMs) return;
      emit("downloading", received, resumed);
    },
    phase(phase, received, resumed) {
      emit(phase, received, resumed);
    },
  };
}
