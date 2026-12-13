import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { gzipSync, strToU8, zipSync } from 'fflate';
// @ts-expect-error The checker is a plain Node script without type declarations.
import { RELEASE_FILES as files, verifyReleaseAssets as verify } from '../scripts/verify-release-assets.mjs';

const RELEASE_FILES = files as string[];
const verifyReleaseAssets = verify as (options: { dir: string; tag: string; profile?: string }) => Promise<string[]>;

const EXTENSION_FILES = ['background.js', 'chatgpt-dom.js', 'content.js', 'fiber.js', 'overlay.css', 'popup.html', 'popup.css', 'popup.js',
  'icons/icon16.png', 'icons/icon32.png', 'icons/icon48.png', 'icons/icon128.png', 'LICENSE'];
let dir = '';
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = ''; });

/** A complete, correct release folder; `change` edits it before the checksums are written. */
function release(change: { manifest?: object; stamp?: string | null; omit?: string; afterSums?: () => void; firefoxVersion?: string; updatesVersion?: string; updatesHash?: string; updatesRelease?: string; firefoxId?: string; updatesId?: string; updates?: unknown[] } = {}) {
  dir = mkdtempSync(path.join(tmpdir(), 'release-'));
  const extensionEntries: Record<string, Uint8Array> = {
    'manifest.json': strToU8(JSON.stringify(change.manifest ?? { version: '2.1.21' }))
  };
  if (change.stamp !== null) {
    extensionEntries['build-stamp.txt'] = strToU8(change.stamp ?? '7b3057119b13\n');
  }
  for (const name of EXTENSION_FILES) extensionEntries[name] = strToU8(name);
  const xpi = zipSync({ 'manifest.json': strToU8(JSON.stringify({ version: change.firefoxVersion ?? '2.1.21',
    browser_specific_settings: { gecko: { id: change.firefoxId ?? 'companion@chatonsteroids.app' } } })), 'META-INF/cose.sig': strToU8('signature') });
  const updates = Buffer.from(JSON.stringify({ addons: { [change.updatesId ?? 'companion@chatonsteroids.app']: { updates: change.updates ?? [{
    version: change.updatesVersion ?? '2.1.21',
    update_link: `https://github.com/umedjonkhudoiberdievvv-art/chat-on-steroids/releases/download/v${change.updatesRelease ?? change.updatesVersion ?? '2.1.21'}/Chat-On-Steroids-Firefox.xpi`,
    update_hash: `sha256:${change.updatesHash ?? createHash('sha256').update(xpi).digest('hex')}` }] } } }));
  const sums: string[] = [];
  for (const name of RELEASE_FILES) {
    const bytes = name === 'Chat-On-Steroids-Extension.zip' ? zipSync(extensionEntries)
      : name === 'Chat-On-Steroids-Firefox.xpi' ? xpi : name === 'firefox-updates.json' ? updates : Buffer.from(`contents of ${name}`);
    sums.push(`${createHash('sha256').update(bytes).digest('hex')}  ${name}`);
    if (name !== change.omit) writeFileSync(path.join(dir, name), bytes);
  }
  writeFileSync(path.join(dir, 'SHA256SUMS.txt'), sums.join('\n') + '\n');
  change.afterSums?.();
  return dir;
}

it('accepts a complete release whose files match their checksums and whose extension is the tagged build', async () => {
  expect(RELEASE_FILES).not.toContain('Chat-On-Steroids-Firefox.zip');
  expect(await verifyReleaseAssets({ dir: release(), tag: 'v2.1.21' })).toEqual([]);
});

it('reports a file whose bytes differ from the published checksum', async () => {
  const folder = release({ afterSums: () => writeFileSync(path.join(dir, 'Chat-On-Steroids-Setup-x64.exe'), 'truncated') });
  expect(await verifyReleaseAssets({ dir: folder, tag: 'v2.1.21' })).toEqual([
    'Chat-On-Steroids-Setup-x64.exe does not match its SHA256SUMS.txt checksum.'
  ]);
});

it('reports missing files and a Chromium extension whose version or build stamp is wrong', async () => {
  expect(await verifyReleaseAssets({ dir: release({ omit: 'Chat-On-Steroids-Linux-arm64.deb' }), tag: 'v2.1.21' }))
    .toEqual(['Chat-On-Steroids-Linux-arm64.deb is missing from the release.']);
  rmSync(dir, { recursive: true, force: true });
  expect(await verifyReleaseAssets({ dir: release({ manifest: { version: '2.1.20' }, stamp: null }), tag: 'v2.1.21' })).toEqual([
    'Chat-On-Steroids-Extension.zip is missing build-stamp.txt.',
    'The extension in Chat-On-Steroids-Extension.zip is version 2.1.20, not 2.1.21.'
  ]);
});

it('reports a release without checksums instead of trusting its files', async () => {
  const folder = release({ afterSums: () => rmSync(path.join(dir, 'SHA256SUMS.txt')) });
  expect(await verifyReleaseAssets({ dir: folder, tag: 'v2.1.21' })).toEqual(['SHA256SUMS.txt is missing from the release.']);
});

// Firefox installs the signed add-on and follows firefox-updates.json from the latest release.
it('checks the signed Firefox add-on and the update manifest that points at it', async () => {
  expect(RELEASE_FILES).toEqual(expect.arrayContaining(['Chat-On-Steroids-Firefox.xpi', 'firefox-updates.json']));
  expect(await verifyReleaseAssets({ dir: release({ firefoxVersion: '2.1.20' }), tag: 'v2.1.21' }))
    .toEqual(['The add-on in Chat-On-Steroids-Firefox.xpi is version 2.1.20, not 2.1.21.']);
  rmSync(dir, { recursive: true, force: true });
  expect(await verifyReleaseAssets({ dir: release({ updatesVersion: '2.1.20' }), tag: 'v2.1.21' }))
    .toEqual(['firefox-updates.json does not offer Chat-On-Steroids-Firefox.xpi of v2.1.21 with its checksum.']);
  rmSync(dir, { recursive: true, force: true });
  expect(await verifyReleaseAssets({ dir: release({ updatesHash: 'b'.repeat(64) }), tag: 'v2.1.21' }))
    .toEqual(['firefox-updates.json does not offer Chat-On-Steroids-Firefox.xpi of v2.1.21 with its checksum.']);
});

it('accepts a Firefox-only fourth version part of this release, and nothing looser', async () => {
  // v2.1.43 (2026-10-20): Mozilla had already signed 2.1.43 from a tag that moved, so this release
  // signed its add-on as 2.1.43.1 (publish.yml firefox_build), and the check reported it as wrong.
  const fourth = { firefoxVersion: '2.1.21.1', updatesVersion: '2.1.21.1', updatesRelease: '2.1.21' };
  expect(await verifyReleaseAssets({ dir: release(fourth), tag: 'v2.1.21' })).toEqual([]);
  rmSync(dir, { recursive: true, force: true });
  // The update file must offer exactly the add-on it ships.
  expect(await verifyReleaseAssets({ dir: release({ ...fourth, updatesVersion: '2.1.21', updatesRelease: undefined }), tag: 'v2.1.21' }))
    .toEqual(['firefox-updates.json does not offer Chat-On-Steroids-Firefox.xpi of v2.1.21 with its checksum.']);
  rmSync(dir, { recursive: true, force: true });
  for (const version of ['2.1.22.1', '2.1.21.0', '2.1.21.1000', '2.1.211']) {
    expect(await verifyReleaseAssets({ dir: release({ firefoxVersion: version, updatesVersion: version, updatesRelease: '2.1.21' }), tag: 'v2.1.21' }), version)
      .toContain(`The add-on in Chat-On-Steroids-Firefox.xpi is version ${version}, not 2.1.21.`);
    rmSync(dir, { recursive: true, force: true });
  }
});

it('checks the signed XPI identity and only the update offered for that same add-on', async () => {
  const expected = 'firefox-updates.json does not offer Chat-On-Steroids-Firefox.xpi of v2.1.21 with its checksum.';
  expect(await verifyReleaseAssets({ dir: release({ updatesId: 'other@example.test' }), tag: 'v2.1.21' })).toEqual([expected]);
  rmSync(dir, { recursive: true, force: true });
  expect(await verifyReleaseAssets({ dir: release({ firefoxId: 'other@example.test' }), tag: 'v2.1.21' }))
    .toContain('Chat-On-Steroids-Firefox.xpi has an unexpected Firefox add-on ID.');
  rmSync(dir, { recursive: true, force: true });
  expect(await verifyReleaseAssets({ dir: release({ updates: [null] }), tag: 'v2.1.21' })).toEqual([expected]);
});

it('preserves checksum and archive diagnostics instead of losing the report on a bad archive', async () => {
  const folder = release({ afterSums: () => {
    writeFileSync(path.join(dir, 'Chat-On-Steroids-Extension.zip'), 'incomplete ZIP');
    writeFileSync(path.join(dir, 'Chat-On-Steroids-Firefox.xpi'), zipSync({ 'manifest.json': strToU8('not JSON') }));
  } });
  expect(await verifyReleaseAssets({ dir: folder, tag: 'v2.1.21' })).toEqual(expect.arrayContaining([
    'Chat-On-Steroids-Extension.zip does not match its SHA256SUMS.txt checksum.',
    'Chat-On-Steroids-Extension.zip is not a readable ZIP archive.',
    'Chat-On-Steroids-Firefox.xpi has an invalid manifest.json.'
  ]));
});

const winProfile = { profile: 'windows-x64', tag: 'v2.1.66' } as const;
function windowsRelease(version = '2.1.66', replace: Record<string, Uint8Array> = {}) {
  dir = mkdtempSync(path.join(tmpdir(), 'cos-win-'));
  const exe = Buffer.alloc(80);
  exe.write('MZ'); exe.writeUInt32LE(64, 60); exe.write('PE\0\0', 64);
  const extension = zipSync({ 'manifest.json': strToU8(JSON.stringify({ version })), 'build-stamp.txt': strToU8('7b3057119b13\n') });
  const assets = {
    'Chat-On-Steroids-Setup-x64.exe': exe,
    'Chat-On-Steroids-Extension.zip': extension,
    'Chat-On-Steroids-Native-Sources.tar.gz': gzipSync(strToU8('native source fixture')),
    'TEST-EVIDENCE.md': strToU8('# Test evidence\n'),
    ...replace
  };
  const lines = Object.entries(assets).map(([name, bytes]) => {
    writeFileSync(path.join(dir, name), bytes);
    return createHash('sha256').update(bytes).digest('hex')+' *'+name;
  });
  writeFileSync(path.join(dir, 'SHA256SUMS.txt'), lines.join('\r\n')+'\r\n');
  return dir;
}

it('requires an explicit Windows profile; a Windows-only delivery cannot pass the full release check', async () => {
  const folder = windowsRelease();
  expect(await verifyReleaseAssets({ dir: folder, ...winProfile })).toEqual([]);
  expect(await verifyReleaseAssets({ dir: folder, tag: winProfile.tag })).toContain('Chat-On-Steroids-Setup-arm64.exe is missing from the release.');
  expect(await verifyReleaseAssets({ dir: folder, ...winProfile, profile: 'win' })).not.toEqual([]);
  expect(await verifyReleaseAssets({ dir: folder, ...winProfile, tag: 'v2.1.65' })).toContain(
    'The extension in Chat-On-Steroids-Extension.zip is version 2.1.66, not 2.1.65.');
});

it('accepts the documented chat-sync build suffix only with an explicit Windows profile', async () => {
  const folder = windowsRelease('2.1.65');
  expect(await verifyReleaseAssets({ dir: folder, ...winProfile, tag: 'v2.1.65-chat-sync.1' })).toEqual([]);
  for (const bad of ['v2.1.65-chat-sync.0', 'v2.1.65-chat-sync.1-extra', 'v2.1.65-rc.1', 'v2x1x65']) {
    expect(await verifyReleaseAssets({ dir: folder, ...winProfile, tag: bad })).not.toEqual([]);
  }
});

it.each(['TEST-EVIDENCE.md', 'Chat-On-Steroids-Native-Sources.tar.gz'])('requires %s and its checksum', async name => {
  const folder = windowsRelease();
  writeFileSync(path.join(folder, name), 'changed');
  expect(await verifyReleaseAssets({ dir: folder, ...winProfile })).toContain(name+' does not match its SHA256SUMS.txt checksum.');
  rmSync(path.join(folder, name));
  expect(await verifyReleaseAssets({ dir: folder, ...winProfile })).toContain(name+' is missing from the release.');
});

it('rejects a mislabeled installer, empty evidence and unexpected assets even if checksums agree', async () => {
  const folder = windowsRelease('2.1.66', {
    'Chat-On-Steroids-Setup-x64.exe': zipSync({ 'manifest.json': strToU8('{}') }),
    'TEST-EVIDENCE.md': strToU8('  \n'),
    'other.exe': strToU8('not part of the Windows release')
  });
  expect(await verifyReleaseAssets({ dir: folder, ...winProfile })).toEqual(expect.arrayContaining([
    'Chat-On-Steroids-Setup-x64.exe is not a Windows executable.',
    'TEST-EVIDENCE.md is empty.',
    'Unexpected Windows release asset: other.exe.'
  ]));
});

it('rejects a second checksum for the same artifact', async () => {
  const folder = windowsRelease();
  const file = path.join(folder, 'SHA256SUMS.txt');
  const sums = readFileSync(file, 'utf8');
  writeFileSync(file, sums+sums.split('\r\n')[0]+'\r\n');
  expect(await verifyReleaseAssets({ dir: folder, ...winProfile })).toContain('Duplicate checksum for Chat-On-Steroids-Setup-x64.exe.');
});

const nativeProfile = {profile: 'native-all', tag: 'v2.1.66'};

function nativeRelease() {
  dir = mkdtempSync(path.join(tmpdir(), 'cos-native-'));
  const sums: string[] = [];
  for (const name of RELEASE_FILES) {
    if (name.endsWith('.xpi') || name === 'firefox-updates.json') continue;
    let bytes: Uint8Array;
    if (name.endsWith('.exe')) {
      const pe = Buffer.alloc(80);
      pe.write('MZ'); pe.writeUInt32LE(64, 60); pe.write('PE\0\0', 64); bytes = pe;
    } else if (name.endsWith('.dmg')) {
      const dmg = Buffer.alloc(1024); dmg.write('koly', 512); bytes = dmg;
    } else if (name.endsWith('.AppImage')) {
      const elf = Buffer.alloc(64);
      elf.write('\x7fELF'); elf.writeUInt16LE(name.includes('arm64') ? 183 : 62, 18); bytes = elf;
    } else if (name.endsWith('.deb')) {
      bytes = strToU8('!<arch>\n');
    } else if (name.endsWith('.tar.gz')) {
      bytes = gzipSync(strToU8('native source fixture'));
    } else if (name.endsWith('Extension.zip')) {
      bytes = zipSync({'manifest.json': strToU8('{"version":"2.1.66"}'), 'build-stamp.txt': strToU8('7b3057119b13')});
    } else {
      bytes = zipSync({'Chat On Steroids.app/Contents/Info.plist': strToU8('fixture')});
    }
    writeFileSync(path.join(dir, name), bytes);
    sums.push(createHash('sha256').update(bytes).digest('hex')+'  '+name);
  }
  writeFileSync(path.join(dir, 'SHA256SUMS.txt'), sums.join('\n')+'\n');
  return dir;
}

it('accepts all six native targets plus Chromium and native sources only under an explicit native-all profile', async () => {
  const folder = nativeRelease();
  expect(await verifyReleaseAssets({ dir: folder, ...nativeProfile })).toEqual([]);
  expect(await verifyReleaseAssets({ dir: folder, tag: nativeProfile.tag })).toContain('Chat-On-Steroids-Firefox.xpi is missing from the release.');
  expect(await verifyReleaseAssets({ dir: folder, ...nativeProfile, tag: 'v2.1.66-chat-sync.1' })).not.toEqual([]);
  writeFileSync(path.join(folder, 'Chat-On-Steroids-Firefox.xpi'), 'not a signed release');
  expect(await verifyReleaseAssets({ dir: folder, ...nativeProfile })).toContain('Unexpected native release asset: Chat-On-Steroids-Firefox.xpi.');
});

it('does not silently accept omitted targets, wrong Linux architecture or a partial checksum list', async () => {
  const folder = nativeRelease();
  const arm = 'Chat-On-Steroids-Linux-arm64.AppImage';
  const x64 = 'Chat-On-Steroids-Linux-x64.AppImage';
  writeFileSync(path.join(folder, arm), readFileSync(path.join(folder, x64)));
  rmSync(path.join(folder, 'Chat-On-Steroids-Setup-arm64.exe'));
  const sums = path.join(folder, 'SHA256SUMS.txt');
  writeFileSync(sums, readFileSync(sums, 'utf8').split('\n').filter(line => !line.endsWith('-macOS-x64.dmg')).join('\n'));
  expect(await verifyReleaseAssets({ dir: folder, ...nativeProfile })).toEqual(expect.arrayContaining([
    'Chat-On-Steroids-Setup-arm64.exe is missing from the release.',
    'Chat-On-Steroids-macOS-x64.dmg is not listed in SHA256SUMS.txt.',
    arm+' has the wrong ELF architecture.',
    arm+' does not match its SHA256SUMS.txt checksum.'
  ]));
});
