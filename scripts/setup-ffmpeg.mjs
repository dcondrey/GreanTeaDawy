#!/usr/bin/env node
// Installs ffmpeg (optional, for MP3/AAC/Ogg/Opus/FLAC/ALAC/AIFF export) through the system package manager.
// Usage: npm run setup:ffmpeg
import { spawnSync } from 'node:child_process';

const has = (cmd) => spawnSync(process.platform === 'win32' ? 'where' : 'which', [cmd], { stdio: 'ignore' }).status === 0;
const sudo = process.getuid?.() === 0 || !has('sudo') ? [] : ['sudo'];

// the first entry whose program exists is used
const INSTALLERS = {
  darwin: [['brew', 'install', 'ffmpeg']],
  win32: [['winget', 'install', '--id', 'Gyan.FFmpeg', '-e'], ['choco', 'install', 'ffmpeg', '-y']],
  linux: [
    [...sudo, 'apt-get', 'install', '-y', 'ffmpeg'],
    [...sudo, 'dnf', 'install', '-y', 'ffmpeg'],
    [...sudo, 'pacman', '-S', '--noconfirm', 'ffmpeg'],
    [...sudo, 'apk', 'add', 'ffmpeg']
  ]
};

if (has('ffmpeg')) {
  console.log(`${spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' }).stdout.split('\n')[0]}\nffmpeg is already installed.`);
  process.exit(0);
}

const command = (INSTALLERS[process.platform] || []).find((c) => has(c.find((x) => x !== 'sudo')));
if (!command) {
  console.error('No supported package manager found. Install ffmpeg manually (https://ffmpeg.org/download.html) or set FFMPEG_PATH.');
  process.exit(1);
}
console.log(`Running: ${command.join(' ')}`);
const result = spawnSync(command[0], command.slice(1), { stdio: 'inherit' });
if (result.status !== 0) process.exit(result.status || 1);
console.log(has('ffmpeg')
  ? 'ffmpeg installed. Restart the server, or use Settings → Audio export to check again.'
  : 'Installed, but ffmpeg is not on the PATH yet: open a new terminal.');
