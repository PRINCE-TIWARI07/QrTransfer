#!/usr/bin/env node
// Installs QuickTransfer as a macOS LaunchAgent so it starts at login and
// restarts automatically if the process ever exits.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const action = process.argv[2] || 'install';
if (process.platform !== 'darwin') {
  console.error('This installer uses macOS LaunchAgents. On Linux use systemd or your platform process manager.');
  process.exit(1);
}

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const label = 'com.quicktransfer.server';
const uid = process.getuid();
const launchAgents = path.join(os.homedir(), 'Library', 'LaunchAgents');
const plistPath = path.join(launchAgents, `${label}.plist`);
const logDir = path.join(os.homedir(), 'Library', 'Logs');
const outLog = path.join(logDir, 'quicktransfer.out.log');
const errLog = path.join(logDir, 'quicktransfer.err.log');

function run(command, args) {
  try {
    return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch {
    return null;
  }
}

function xml(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

if (action === 'uninstall') {
  run('launchctl', ['bootout', `gui/${uid}/${label}`]);
  run('launchctl', ['bootout', `gui/${uid}`, plistPath]);
  if (existsSync(plistPath)) rmSync(plistPath);
  console.log(`Removed ${label}.`);
  process.exit(0);
}

if (action !== 'install') {
  console.error('Usage: node scripts/service.mjs [install|uninstall]');
  process.exit(1);
}

mkdirSync(launchAgents, { recursive: true });
mkdirSync(logDir, { recursive: true });

const nodePath = process.execPath;
const serverPath = path.join(root, 'server.js');
const port = String(process.env.PORT || 3000);
const pathEnv = process.env.PATH || '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';

const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${label}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(nodePath)}</string>
    <string>${xml(serverPath)}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${xml(root)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PORT</key>
    <string>${xml(port)}</string>
    <key>NODE_ENV</key>
    <string>production</string>
    <key>PATH</key>
    <string>${xml(pathEnv)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>3</integer>
  <key>StandardOutPath</key>
  <string>${xml(outLog)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(errLog)}</string>
</dict>
</plist>
`;

writeFileSync(plistPath, plist, 'utf8');

run('launchctl', ['bootout', `gui/${uid}/${label}`]);
run('launchctl', ['bootout', `gui/${uid}`, plistPath]);

try {
  execFileSync('launchctl', ['bootstrap', `gui/${uid}`, plistPath], { stdio: 'pipe' });
  execFileSync('launchctl', ['kickstart', '-k', `gui/${uid}/${label}`], { stdio: 'pipe' });
} catch (error) {
  console.error(`Could not start ${label}: ${error.stderr?.toString().trim() || error.message}`);
  process.exit(1);
}

console.log(`Installed and started ${label}.`);
console.log(`QuickTransfer: http://localhost:${port}`);
console.log(`Logs: ${outLog} / ${errLog}`);
