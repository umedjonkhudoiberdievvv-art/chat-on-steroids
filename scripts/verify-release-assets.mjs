import { createHash } from 'node:crypto';
import { createReadStream, existsSync, lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { strFromU8, unzipSync } from 'fflate';
import { FIREFOX_ADDON_ID, FIREFOX_XPI as FIREFOX, FIREFOX_UPDATES, firefoxUpdateManifest } from './firefox-update-manifest.mjs';

/** The files release.yml publishes, in its SHA256SUMS.txt order. */
export const RELEASE_FILES = [
  'Chat-On-Steroids-Setup-x64.exe',
  'Chat-On-Steroids-Setup-arm64.exe',
  'Chat-On-Steroids-macOS-x64.dmg',
  'Chat-On-Steroids-macOS-x64.zip',
  'Chat-On-Steroids-macOS-arm64.dmg',
  'Chat-On-Steroids-macOS-arm64.zip',
  'Chat-On-Steroids-Linux-x64.AppImage',
  'Chat-On-Steroids-Linux-x64.deb',
  'Chat-On-Steroids-Linux-arm64.AppImage',
  'Chat-On-Steroids-Linux-arm64.deb',
  'Chat-On-Steroids-Extension.zip',
  'Chat-On-Steroids-Native-Sources.tar.gz',
  'Chat-On-Steroids-Firefox.xpi',
  'firefox-updates.json'
];
const EXTENSION = 'Chat-On-Steroids-Extension.zip';
const SETUP = 'Chat-On-Steroids-Setup-x64.exe';
const SOURCES = 'Chat-On-Steroids-Native-Sources.tar.gz';
const EVIDENCE = 'TEST-EVIDENCE.md';
const SUMS = 'SHA256SUMS.txt';
// This is an explicit, smaller delivery contract, never inferred from missing files.
const WINDOWS_FILES = [SETUP, EXTENSION, SOURCES, EVIDENCE];
// The signed XPI and its update manifest are added separately by publish.yml.
// Do not derive this contract from the received files or the supplied checksums.
export const NATIVE_FILES = RELEASE_FILES.filter(name => name !== FIREFOX && name !== FIREFOX_UPDATES);
const profiles = new Map([['all', RELEASE_FILES], ['native-all', NATIVE_FILES], ['windows-x64', WINDOWS_FILES]]);

async function inspectFile(file, name, problems) {
  const hash = createHash('sha256');
  let header;
  const dmg = name?.endsWith('.dmg');
  let trailer = Buffer.alloc(0);
  let hasText = false;
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk);
    header ??= chunk;
    if (dmg) trailer = chunk.length >= 512 ? chunk.subarray(-512) : Buffer.concat([trailer, chunk]).subarray(-512);
    if (name === EVIDENCE && !hasText) hasText = !!chunk.toString('utf8').trim();
  }
  // The NSIS bootstrap itself may be 32-bit even for an x64 payload. Only check
  // the package format here; architecture is verified by the native runner.
  if (name?.endsWith('.exe') && !(header?.length >= 64 && header.readUInt16LE(0) === 0x5a4d &&
      header.readUInt32LE(60) <= header.length - 4 && header.readUInt32LE(header.readUInt32LE(60)) === 0x4550)) {
    problems.push(name+' is not a Windows executable.');
  }
  if (name?.endsWith('.AppImage')) {
    const arch = name.endsWith('-arm64.AppImage') ? 183 : 62;
    if (header?.length < 20 || header?.readUInt32BE(0) !== 0x7f454c46 || header.readUInt16LE(18) !== arch) {
      problems.push(name+' has the wrong ELF architecture.');
    }
  }
  if (name?.endsWith('.deb') && header?.toString('ascii', 0, 8) !== '!<arch>\n') problems.push(name+' is not a Debian archive.');
  if (name?.endsWith('.zip') && header?.toString('hex', 0, 4) !== '504b0304') problems.push(name+' is not a macOS ZIP archive.');
  if (dmg && (trailer.length !== 512 || trailer.toString('ascii', 0, 4) !== 'koly')) problems.push(name+' has no UDIF trailer.');
  if (name === SOURCES && header?.subarray(0, 3).toString('hex') !== '1f8b08') problems.push(SOURCES+' is not a gzip archive.');
  if (name === EVIDENCE && !hasText) problems.push(EVIDENCE+' is empty.');
  return hash.digest('hex');
}

function extensionMetadata(bytes, name, problems) {
  let entries;
  try {
    // Do not inflate scripts, images and signatures just to read two tiny files.
    entries = unzipSync(bytes, { filter: entry => entry.name === 'manifest.json' ||
      (name === EXTENSION && entry.name === 'build-stamp.txt') });
  } catch {
    problems.push(name+' is not a readable ZIP archive.');
    return;
  }
  if (name === EXTENSION && (!entries['build-stamp.txt'] || !strFromU8(entries['build-stamp.txt']).trim())) {
    problems.push(EXTENSION+' is missing build-stamp.txt.');
  }
  try {
    const manifest = JSON.parse(strFromU8(entries['manifest.json']));
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error();
    return manifest;
  } catch {
    problems.push(name+' has an invalid manifest.json.');
  }
}

/** Verify the full release unless the caller explicitly requests a narrower profile. */
export async function verifyReleaseAssets({ dir, tag, profile = 'all' }) {
  const files = profiles.get(profile);
  if (!files) return ['Unknown release profile.'];
  const windows = profile === 'windows-x64';
  const restricted = profile !== 'all';
  const label = windows ? 'Windows' : 'native';
  const match = /^v(\d+\.\d+\.\d+)(?:-chat-sync\.[1-9]\d*)?$/.exec(tag);
  if (profile === 'native-all' && (!match || tag !== 'v'+match[1])) return ['Expected vX.Y.Z for the native candidate.'];
  if (windows && !match) return ['Expected vX.Y.Z or vX.Y.Z-chat-sync.N for a Windows x64 release.'];
  if (!windows && !/^v?\d+\.\d+\.\d+$/.test(tag)) return ['Expected a three-part release tag for the full release.'];
  const wanted = windows ? match[1] : tag.replace(/^v/, '');
  const sumsFile = path.join(dir, SUMS);
  if (!existsSync(sumsFile)) return ['SHA256SUMS.txt is missing from the release.'];
  const problems = [];
  const sums = new Map();
  let lines;
  try { lines = readFileSync(sumsFile, 'utf8').split('\n'); }
  catch { return ['SHA256SUMS.txt could not be read.']; }
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    const parts = /^([0-9a-f]{64})\s+\*?(\S+)$/i.exec(line.trim());
    if (!parts) { problems.push('Invalid checksum on line '+(index + 1)+' of SHA256SUMS.txt.'); continue; }
    const [, hash, name] = parts;
    if (sums.has(name)) problems.push('Duplicate checksum for '+name+'.');
    if (restricted && !files.includes(name)) problems.push('Unexpected '+label+' release checksum: '+name+'.');
    sums.set(name, hash.toLowerCase());
  }
  if (restricted) {
    for (const name of readdirSync(dir)) {
      if (name !== SUMS && !files.includes(name)) problems.push('Unexpected '+label+' release asset: '+name+'.');
    }
  }
  const manifests = new Map();
  let firefoxHash, updatesBytes;
  for (const name of files) {
    const file = path.join(dir, name);
    if (!existsSync(file)) { problems.push(name+' is missing from the release.'); continue; }
    if (!sums.has(name)) { problems.push(name+' is not listed in SHA256SUMS.txt.'); continue; }
    try {
      if (!lstatSync(file).isFile()) { problems.push(name+' is not a regular file.'); continue; }
      let actual;
      if (name === EXTENSION || name === FIREFOX) {
        // Hash precisely the archive whose manifest we inspect, including for Firefox updates.
        const bytes = readFileSync(file);
        actual = createHash('sha256').update(bytes).digest('hex');
        if (name === FIREFOX) firefoxHash = actual;
        manifests.set(name, extensionMetadata(bytes, name, problems));
      } else if (name === FIREFOX_UPDATES) {
        updatesBytes = readFileSync(file);
        actual = createHash('sha256').update(updatesBytes).digest('hex');
      } else {
        actual = await inspectFile(file, restricted ? name : undefined, problems);
      }
      if (actual !== sums.get(name)) problems.push(name+' does not match its SHA256SUMS.txt checksum.');
    } catch { problems.push(name+' could not be read.'); }
  }
  const extension = manifests.get(EXTENSION);
  if (extension && extension.version !== wanted) {
    problems.push('The extension in '+EXTENSION+' is version '+(extension.version ?? 'unknown')+', not '+wanted+'.');
  }
  const firefox = manifests.get(FIREFOX);
  if (firefox) {
    if (firefox.browser_specific_settings?.gecko?.id !== FIREFOX_ADDON_ID) problems.push(FIREFOX+' has an unexpected Firefox add-on ID.');
    const version = firefox.version;
    // A fourth part is a Firefox-only rebuild of the same tagged release.
    const ours = typeof version === 'string' && (version === wanted || (version.startsWith(wanted+'.') && /^[1-9]\d{0,2}$/.test(version.slice(wanted.length + 1))));
    if (!ours) problems.push('The add-on in '+FIREFOX+' is version '+(version ?? 'unknown')+', not '+wanted+'.');
    if (updatesBytes) {
      let offered;
      try { offered = JSON.parse(updatesBytes.toString('utf8')).addons?.[FIREFOX_ADDON_ID]?.updates; }
      catch { /* The missing offer is reported below. */ }
      const expected = firefoxUpdateManifest({ version: ours ? version : wanted, sha256: firefoxHash }).addons[FIREFOX_ADDON_ID].updates[0];
      if (!Array.isArray(offered) || !offered.some(update => update?.version === expected.version &&
          update.update_hash === expected.update_hash && update.update_link === expected.update_link)) {
        problems.push(FIREFOX_UPDATES+' does not offer '+FIREFOX+' of '+tag+' with its checksum.');
      }
    }
  }
  return problems;
}

async function main() {
  const args = process.argv.slice(2);
  const flags = args.filter(arg => arg.startsWith('--profile='));
  const positional = args.filter(arg => !arg.startsWith('--profile='));
  const [dir, tag, report] = positional;
  if (!dir || !tag || flags.length > 1 || positional.length > 3 || positional.some(arg => arg.startsWith('--'))) {
    throw new Error('Usage: node scripts/verify-release-assets.mjs <folder> <tag> [report.md] [--profile=all|native-all|windows-x64]');
  }
  const profile = flags.length ? flags[0].slice('--profile='.length) : 'all';
  const problems = await verifyReleaseAssets({ dir, tag, profile });
  if (report) writeFileSync(report, problems.map(problem => '- '+problem).join('\n') + '\n');
  if (problems.length) {
    for (const problem of problems) console.error(problem);
    process.exitCode = 1;
  } else {
    const count = profiles.get(profile).length;
    console.log(tag+' ('+profile+'): all '+count+' files match SHA256SUMS.txt and the extension package is the tagged build.');
  }
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
