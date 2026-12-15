const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { test } = require('node:test');
const { tarBinary } = require('../config/utils');
const { switchSiteRelease, finishSiteRelease } = require('../agent/siteRelease');
const { verifiedRevision } = require('../agent/serviceRelease');
const { retryDeployment, saveRegistry } = require('../lib/deployer');

const run = promisify(execFile);

test('static release switch retains and restores the previous site', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'assistant-release-'));
  try {
    const oldRoot = path.join(base, 'site');
    const source = path.join(base, 'source');
    await fs.mkdir(oldRoot);
    await fs.mkdir(source);
    await fs.writeFile(path.join(oldRoot, 'index.html'), 'old');
    await fs.writeFile(path.join(source, 'index.html'), 'new');
    const archive = path.join(base, 'site.zip');
    if (process.platform === 'win32') {
      await run(tarBinary(), ['-a', '-cf', archive, '-C', source, 'index.html']);
    } else {
      await run('zip', [archive, 'index.html'], { cwd: source });
    }
    const configFile = path.join(base, 'site.conf');
    await fs.writeFile(configFile, `server_name site.example.test;\nroot ${oldRoot};\n`);
    const root = async () => (await fs.readFile(configFile, 'utf8')).match(/^root (.*);$/m)[1];
    const options = {
      project: 'site', domain: 'site.example.test', webRoot: base, configFile,
      activate: contents => fs.writeFile(configFile, contents),
      verify: async (_domain, token) => assert.equal(await fs.readFile(path.join(await root(), `assistant-release-${token}.txt`), 'utf8'), token),
    };
    await assert.rejects(switchSiteRelease({ ...options, archive, verify: async () => { throw new Error('probe failed'); } }), /probe failed/);
    assert.equal(await root(), oldRoot);
    const deployed = await switchSiteRelease({ ...options, archive });
    await finishSiteRelease({ ...options, token: deployed.token, accept: true });
    const newRoot = await root();
    assert.equal(await fs.readFile(path.join(newRoot, 'index.html'), 'utf8'), 'new');
    const rollback = await switchSiteRelease(options);
    await finishSiteRelease({ ...options, token: rollback.token, accept: true });
    assert.equal(await root(), oldRoot);
    assert.equal(await fs.readFile(path.join(oldRoot, 'index.html'), 'utf8'), 'old');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('update preview accepts a successful push workflow for the exact commit only', async () => {
  const revision = 'a'.repeat(40);
  const git = async (_cmd, args) => ({
    stdout: args[0] === 'remote' ? 'https://github.com/test-owner/test-repo.git' : revision,
  });
  const result = { head_sha: revision, event: 'push', head_branch: 'main', conclusion: 'success' };
  const response = row => async url => {
    assert.equal(new URL(url).searchParams.get('head_sha'), revision);
    return { ok: true, json: async () => ({ workflow_runs: [row] }) };
  };
  assert.equal(await verifiedRevision(git, response(result)), revision);
  await assert.rejects(verifiedRevision(git, response({ ...result, head_sha: 'b'.repeat(40) })), /no successful CI/);
  await assert.rejects(verifiedRevision(git, response({ ...result, event: 'pull_request' })), /no successful CI/);
});

test('readiness retry uses the installed origin and leaves owned DNS alone', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'assistant-retry-'));
  try {
    const config = { deployRegistryPath: path.join(base, 'registry.json'), baseDomain: 'example.test' };
    const site = {
      name: 'site', domain: 'site.example.test', target: 'vps', nodeId: 'worker',
      status: 'failed_readiness', dnsStatus: 'provisioned', dnsRecordId: 'record-id',
    };
    await saveRegistry(config.deployRegistryPath, [site]);
    const result = await retryDeployment('site', config, {
      nodeManager: { getNode: async () => ({ id: 'worker', ip: '1.2.3.4' }) },
      cloudflare: {
        isEnabled: () => true,
        resolveFullDomain: (name, domain) => `${name}.${domain}`,
        findDnsRecord: async () => ({ id: 'record-id', type: 'A' }),
      },
      getPublicStatus: async () => 200,
    });
    assert.equal(result.deployment.status, 'online');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});
