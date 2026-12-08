#!/usr/bin/env node
'use strict';

const argv = process.argv.slice(2);

if (argv[0] === '__daemon') {
  // Started detached by ensureDaemon; the daemon's server keeps the process alive.
  const { runDaemon } = require('../lib/cli/daemon');
  runDaemon({ cwd: argv[1] }).catch((err) => {
    console.error('onetag daemon: ' + err.message);
    process.exitCode = 1;
  });
} else {
  const { main } = require('../lib/cli/commands');
  main(argv).then((code) => {
    process.exitCode = code;
  });
}
