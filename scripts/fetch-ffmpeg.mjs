// Downloads a static ffmpeg build into src-tauri/binaries so the packaged app is self-contained.
// Usage: node scripts/fetch-ffmpeg.mjs
import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, statSync, copyFileSync, rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const binDir = join(root, 'src-tauri', 'binaries');
const target = join(binDir, 'ffmpeg-x86_64-pc-windows-msvc.exe');
if (existsSync(target)) { console.log('ffmpeg already present:', target); process.exit(0); }

const urls = [
  'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip',
  'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip',
];

const tmp = join(root, '.ffmpeg-tmp');
mkdirSync(tmp, { recursive: true });
mkdirSync(binDir, { recursive: true });
const zip = join(tmp, 'ffmpeg.zip');

if (!existsSync(zip)) {
let res;
for (const url of urls) {
  console.log('Downloading', url);
  try {
    res = await fetch(url);
    if (res.ok) break;
    console.log('  ->', res.status);
  } catch (e) {
    console.log('  ->', e.message);
  }
  res = undefined;
}
if (!res) throw new Error('all ffmpeg mirrors failed');
await writeFile(zip, Buffer.from(await res.arrayBuffer()));
}

console.log('Extracting…');
// Use Windows' bsdtar explicitly: Git-Bash's GNU tar treats "E:" as a remote host.
const tar = process.platform === 'win32' ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
execSync(`"${tar}" -xf "${zip}" -C "${tmp}"`, { stdio: 'inherit' });
const find = (d) => {
  for (const f of readdirSync(d)) {
    const p = join(d, f);
    if (statSync(p).isDirectory()) { const r = find(p); if (r) return r; }
    else if (f.toLowerCase() === 'ffmpeg.exe') return p;
  }
};
const exe = find(tmp);
if (!exe) throw new Error('ffmpeg.exe not found in archive');
copyFileSync(exe, target);
rmSync(tmp, { recursive: true, force: true });
console.log('Installed', target);
