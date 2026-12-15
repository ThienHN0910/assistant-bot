const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function* javascriptFiles(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory() && !entry.name.startsWith('.') && !['node_modules', 'data'].includes(entry.name)) {
      yield* javascriptFiles(file);
    } else if (entry.isFile() && file.endsWith('.js')) {
      yield file;
    }
  }
}

for (const file of javascriptFiles(path.resolve(__dirname, '..'))) {
  const result = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exitCode = 1;
}
