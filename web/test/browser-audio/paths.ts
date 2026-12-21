// Where the browser-audio tests keep their temporary files: the system's temp folder, or HERESAY_TEST_TMP.
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const WORK = join(process.env['HERESAY_TEST_TMP'] ?? tmpdir(), 'heresay-browser-audio');
/** The fake microphone's input (made by scripts/make-test-audio.mjs). */
export const WAV = join(WORK, 'fake-mic.wav');
/** The bundled test page. */
export const WWW = join(WORK, 'www');
