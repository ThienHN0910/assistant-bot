const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { writeJsonAtomic } = require('../lib/jsonFile');

function digest(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

async function run() {
  const [command, directory] = process.argv.slice(2);
  if (!['create', 'verify'].includes(command) || !directory) {
    throw new Error('Usage: npm run backup -- create|verify <backup-directory>');
  }
  const manifestPath = path.join(directory, 'manifest.json');
  const files = ['deployments.json', 'nodes.json', 'notes.txt'];
  if (command === 'verify') {
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    if (!manifest || !Object.keys(manifest).length || Object.keys(manifest).some(name => !files.includes(name))) {
      throw new Error('Invalid backup manifest');
    }
    for (const [name, expected] of Object.entries(manifest)) {
      if (digest(await fs.readFile(path.join(directory, name))) !== expected) throw new Error(`Backup checksum failed for ${name}`);
    }
    console.log('Backup verified');
    return;
  }
  const { getConfig } = require('../config/env');
  const config = getConfig();
  const sources = [config.deployRegistryPath, config.nodesConfigPath, config.notesFilePath];
  await fs.mkdir(directory, { mode: 0o700 });
  const manifest = {};
  for (const [index, filename] of sources.entries()) {
    let bytes;
    try {
      bytes = await fs.readFile(filename);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    await fs.writeFile(path.join(directory, files[index]), bytes, { mode: 0o600, flag: 'wx' });
    manifest[files[index]] = digest(bytes);
  }
  if (!Object.keys(manifest).length) throw new Error('No existing state files to back up');
  await writeJsonAtomic(manifestPath, manifest);
  console.log('Backup created');
}

run().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
