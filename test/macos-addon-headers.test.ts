import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { create } from 'tar';
import { expect, it } from 'vitest';
import { devDependencies } from '../package.json';

// Exercise the actual download path used by the macOS addon. Passing --tarball
// would hide the stream-API mismatch and skip node-gyp's header checksum check.
it('extracts streamed Electron headers with the build tool and rejects a bad checksum', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cos-gyp-'));
  const version = devDependencies.electron;
  const file = `node-v${version}-headers.tar.gz`;
  const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
  const root = `node-v${version}`;
  const header = 'include/node/node.h';
  const lib = Buffer.from('fixture only'); // node-gyp also fetches node.lib on Windows
  const server = createServer();
  try {
    await mkdir(path.join(dir, root, 'include/node'), { recursive: true });
    await writeFile(path.join(dir, root, header), 'fixture header');
    const archive = path.join(dir, file);
    await create({ cwd: dir, file: archive, gzip: true }, [root + '/' + header]);
    const bytes = await readFile(archive);
    let digest = sha(bytes);
    server.on('request', (req, res) => {
      if (req.url === `/v${version}/${file}`) res.end(bytes);
      else if (req.url === `/v${version}/win-x64/node.lib`) res.end(lib);
      else if (req.url === `/v${version}/SHASUMS256.txt`) res.end(`${digest}  ${file}\n${sha(lib)}  win-x64/node.lib\n`);
      else res.writeHead(404).end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('No loopback port');
    const install = (cache: string) => promisify(execFile)(process.execPath, [
      path.resolve('node_modules/node-gyp/bin/node-gyp.js'), 'install',
      `--target=${version}`, '--arch=x64', `--devdir=${path.join(dir, cache)}`,
      `--dist-url=http://127.0.0.1:${addr.port}`, '--noproxy=127.0.0.1'
    ], { cwd: dir, timeout: 15_000 });

    await install('valid');
    expect(await readFile(path.join(dir, 'valid', version, header), 'utf8')).toBe('fixture header');
    digest = '0'.repeat(64);
    await expect(install('invalid')).rejects.toThrow(/checksum.*not match/i);
    await expect(readFile(path.join(dir, 'invalid', version, header))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}, 40_000);
