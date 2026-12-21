// The OPFS test page's window.opfs (page.ts), as host.spec.ts sees it. Types only.
import type { BrowserHost } from '../../../src/host/browser/host.ts';
import type { TestControl } from '../test-deps.ts';

export interface OpfsHarness {
  host: BrowserHost;
  control: TestControl;
  /** Every host event so far, in order: [name, data]. */
  events: [string, unknown][];
  /** How many Workers the page has made, by script URL. */
  workers: string[];
  /** The bytes of a file the server has, as a number array (for writing into OPFS). */
  fetchBytes(path: string): Promise<Uint8Array>;
  /** Milliseconds from now until `check.json` (path in OPFS) names `sha` as agentSha256, or -1 after `limitMs`. */
  timeUntilCheck(path: string, sha: string, limitMs: number): Promise<number>;
  sha256(data: string | Uint8Array): Promise<string>;
}

declare global {
  interface Window { opfs: OpfsHarness; opfsReady: boolean }
}
