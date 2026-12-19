#!/usr/bin/env node
// Keep this stub parseable on older Node versions until the launcher runs.
require('./node-launcher.cjs').launch(__filename, 'server');
import('./runtime.mjs').then(function (runtime) {
  runtime.useRuntime({ allowInstall: true });
  return import('../servers/code-server.mjs');
}).catch(function (error) {
  console.error('tokensaver: ' + error.message);
  process.exitCode = 1;
});
