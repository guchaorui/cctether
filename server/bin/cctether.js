#!/usr/bin/env node
// Only what Node 12 can read too, and no static import: an old Node would stop at the first line of
// newer code with a syntax error, instead of saying that it is too old.
var major = Number(process.versions.node.split('.')[0]);
if (major < 22) {
  process.stderr.write('cctether needs Node.js 22 or newer (this is ' + process.version + '). Get it at https://nodejs.org/en/download\n');
  process.exitCode = 1;
} else {
  import('../src/cli.js').then(function (cli) {
    return cli.main(process.argv.slice(2));
  }).then(function (code) {
    if (typeof code === 'number') process.exitCode = code;
  }, function (e) {
    process.stderr.write('cctether: ' + (e.stack || e.message) + '\n');
    process.exitCode = 1;
  });
}
