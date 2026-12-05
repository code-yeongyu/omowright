import type { AsideOnboardReport } from "./onboard.ts";
import type { AsideReplErrorOptions } from "./session-types.ts";

export class AsideReplError extends Error {
  declare code: string;
  declare output: string[];
  declare setup?: AsideOnboardReport;
  /** Set on a failed call: true when REPL globals and `page` from before the call are gone. */
  declare stateLost?: boolean;

  constructor(code: string, message: string, { output = [], setup, stateLost }: AsideReplErrorOptions = {}) {
    super(message);
    this.name = "AsideReplError";
    this.code = code;
    this.output = output;
    if (setup) this.setup = setup;
    if (stateLost !== undefined) this.stateLost = stateLost;
  }
}
