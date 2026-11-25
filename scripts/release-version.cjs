'use strict';
const fs = require('node:fs');
const path = require('node:path');

function releaseVersion(baseVersion, runNumber) {
  const match = /^(\d+)\.(\d+)\.0$/.exec(baseVersion);
  const build = Number(runNumber);
  if (!match || !Number.isSafeInteger(build) || build < 1 || build > 65535) throw new Error('Use a major.minor.0 version train and a GitHub run number between 1 and 65535.');
  return `${match[1]}.${match[2]}.${build}`;
}

if (require.main === module) {
  const root = path.resolve(__dirname, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const version = releaseVersion(pkg.version, process.argv[2]);
  pkg.version = version;
  fs.writeFileSync(path.join(root, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
  lock.version = lock.packages[''].version = version;
  fs.writeFileSync(path.join(root, 'package-lock.json'), `${JSON.stringify(lock, null, 2)}\n`);
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `version=${version}\n`);
  process.stdout.write(`${version}\n`);
}

module.exports = { releaseVersion };
