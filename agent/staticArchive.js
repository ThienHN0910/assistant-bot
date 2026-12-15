const fs = require('node:fs/promises');
const { createWriteStream } = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const yauzl = require('yauzl');

const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024;
const MAX_EXTRACTED_BYTES = 200 * 1024 * 1024;
const MAX_ENTRIES = 5000;

async function extractArchive(archive, directory) {
  const size = Buffer.isBuffer(archive) ? archive.length : (await fs.stat(archive)).size;
  if (size > MAX_ARCHIVE_BYTES) throw new Error('ZIP exceeds the compressed size limit');
  const options = { lazyEntries: true, strictFileNames: true };
  const zip = Buffer.isBuffer(archive)
    ? await yauzl.fromBufferPromise(archive, options)
    : await yauzl.openPromise(archive, options);
  let extractedBytes = 0;
  try {
    if (zip.entryCount > MAX_ENTRIES) throw new Error('ZIP contains too many entries');
    for await (const entry of zip.eachEntry()) {
      const isDirectory = entry.fileName.endsWith('/');
      const parts = entry.fileName.replace(/\/$/, '').replace(/^(?:\.\/)+/, '').split('/');
      const unixType = (entry.externalFileAttributes >>> 16) & 0o170000;
      if (unixType && unixType !== (isDirectory ? 0o040000 : 0o100000)) {
        throw new Error('ZIP entries must be regular files or directories');
      }
      if (isDirectory && parts.length === 1 && (parts[0] === '' || parts[0] === '.')) continue;
      if (parts.some(part => !part || part === '.' || part === '..' || /[:<>|?*"\\\u0000-\u001f]/.test(part) || /[. ]$/.test(part))) {
        throw new Error('ZIP contains an invalid file name');
      }
      extractedBytes += entry.uncompressedSize;
      if (extractedBytes > MAX_EXTRACTED_BYTES) throw new Error('ZIP exceeds the expanded size limit');
      if (parts.some(part => (part.startsWith('.') && part !== '.well-known') ||
          ['__macosx', 'node_modules', 'meta.json', 'thumbs.db'].includes(part.toLowerCase()))) continue;
      const destination = path.join(directory, ...parts);
      await fs.mkdir(isDirectory ? destination : path.dirname(destination), { recursive: true, mode: 0o755 });
      if (!isDirectory) {
        const stream = await zip.openReadStreamPromise(entry);
        await pipeline(stream, createWriteStream(destination, { flags: 'wx', mode: 0o644 }));
      }
    }
  } finally {
    zip.close();
  }
}

async function installStaticSite(archive, destination) {
  const parent = path.dirname(destination);
  await fs.mkdir(parent, { recursive: true });
  const staging = await fs.mkdtemp(path.join(parent, '.staging-'));
  try {
    let root = path.join(staging, 'site');
    await fs.mkdir(root, { mode: 0o755 });
    try {
      await extractArchive(archive, root);
    } catch (error) {
      throw Object.assign(new Error(`ZIP extraction failed: ${error.message}`, { cause: error }), { code: 'INVALID_ARCHIVE' });
    }
    while (true) {
      const entries = await fs.readdir(root, { withFileTypes: true });
      if (entries.length !== 1 || !entries[0].isDirectory() || entries[0].name === 'dist') break;
      root = path.join(root, entries[0].name);
    }
    const entry = await fs.stat(path.join(root, 'index.html')).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return fs.stat(path.join(root, 'dist', 'index.html')).catch(second => {
        if (second.code !== 'ENOENT') throw second;
        return null;
      });
    });
    if (!entry?.isFile()) {
      throw Object.assign(new Error('Static site requires index.html or dist/index.html'), { code: 'INVALID_ARCHIVE' });
    }
    try {
      await fs.lstat(destination);
      throw Object.assign(new Error('Deployment directory already exists'), { code: 'ORIGIN_EXISTS' });
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    try {
      await fs.rename(root, destination);
    } catch (error) {
      if (['EEXIST', 'ENOTEMPTY'].includes(error.code)) {
        throw Object.assign(new Error('Deployment directory already exists'), { code: 'ORIGIN_EXISTS' });
      }
      throw error;
    }
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}

module.exports = { extractArchive, installStaticSite, MAX_ARCHIVE_BYTES };
