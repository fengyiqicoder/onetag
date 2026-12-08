'use strict';

// Stand-in for bin/onetag.js in tests: `node daemon-entry.js __daemon <cwd>`.
const { runDaemon } = require('../../lib/cli/daemon');

if (process.argv[2] === '__daemon') {
  runDaemon({ cwd: process.argv[3] }).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
