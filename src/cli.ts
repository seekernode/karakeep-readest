#!/usr/bin/env bun
const USAGE = `karakeep-readest <command>

  sync                     run one reconcile pass
  serve                    listen for Karakeep webhooks and trigger syncs
  status                   linked items, failures, last run
  resync <bookmarkId|--all>
  rebuild                  recreate the state DB from both servers
  doctor                   check connectivity and credentials
`;

const [command] = process.argv.slice(2);
if (!command || command === "help" || command === "--help") {
  process.stdout.write(USAGE);
} else {
  process.stderr.write(`karakeep-readest: '${command}' is not implemented yet\n`);
  process.exit(2);
}
