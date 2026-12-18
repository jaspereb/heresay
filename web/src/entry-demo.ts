// esbuild entry for the browser demo (dist/site/demo/app.js). Carries no bridge code.
import { startApp } from './main.ts';
import { createDemoHost } from './host/demo.ts';

void startApp(createDemoHost());
