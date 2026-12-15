const assert = require('assert');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const perf = require('../lib/perf');
const perfCommand = require('../commands/perf');

async function testPerfLatency() {
  await assert.rejects(perf.measureHttpLatency('http://127.0.0.1:8081'), /URL/);
  await assert.rejects(perf.measureHttpLatency('https://[::1]'), /URL/);
  await assert.rejects(perf.measureHttpLatency('https://localhost'), /public addresses/);
}

async function testPageSpeedLocalSkip() {
  const localUrl = 'http://127.0.0.1:8081';
  const result = await perf.fetchPageSpeedScore(localUrl);
  assert.strictEqual(result.skipped, true, 'Local URL should be skipped for PageSpeed');
  console.log('✅ perf fetchPageSpeedScore local skip test passed');
}

async function testPerfCommand() {
  assert.strictEqual(perfCommand.name, 'perf');
  assert.strictEqual(typeof perfCommand.execute, 'function');
  console.log('✅ perf command definition test passed');
}

async function testResolveTargetUrl() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'assistant-perf-'));
  const config = { baseDomain: 'example.test', deployRegistryPath: path.join(directory, 'deployments.json') };
  try {
    await fs.writeFile(config.deployRegistryPath, JSON.stringify([{ name: 'site', domain: 'site.example.test', status: 'online' }]));
    assert.strictEqual(await perfCommand.resolveTargetUrl('site', config), 'https://site.example.test/');
    assert.strictEqual(await perfCommand.resolveTargetUrl('https://site.example.test/', config), 'https://site.example.test/');
    assert.strictEqual(await perfCommand.resolveTargetUrl('https://example.com/test', config), 'https://example.com/test');
    assert.strictEqual(await perfCommand.resolveTargetUrl('https://site.example.test@example.com', config), null);
    assert.strictEqual(await perfCommand.resolveTargetUrl('8081', config), null);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

async function run() {
  await testPerfLatency();
  await testPageSpeedLocalSkip();
  await testPerfCommand();
  await testResolveTargetUrl();
}

run().catch((err) => {
  console.error('Perf test failed:', err);
  process.exit(1);
});
