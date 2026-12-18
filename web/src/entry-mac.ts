// esbuild entry for the Mac app (dist/web/app.js). Carries no demo code.
import { startApp } from './main.ts';
import { createMacHost } from './host/mac.ts';

void startApp(createMacHost());
