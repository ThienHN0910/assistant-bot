const { execFile, spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const files = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');

const exec = promisify(execFile);
const root = path.resolve(__dirname, '..');
const revisionPattern = /^[a-f0-9]{40}$/;
const startupRevision = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', timeout: 2000 }).stdout?.trim();

async function git(args, run = exec) {
  return (await run('git', args, { cwd: root, timeout: 30000 })).stdout.trim();
}

async function verifiedRevision(run = exec, fetcher = fetch) {
  const origin = await git(['remote', 'get-url', 'origin'], run);
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:)([\w.-]+)\/([\w.-]+?)(?:\.git)?$/.exec(origin);
  if (!match) throw new Error('Origin must be a GitHub repository');
  await git(['fetch', 'origin', 'main'], run);
  const revision = await git(['rev-parse', 'FETCH_HEAD'], run);
  if (!revisionPattern.test(revision)) throw new Error('Invalid release commit');
  const query = new URLSearchParams({ branch: 'main', event: 'push', head_sha: revision, status: 'success', per_page: '10' });
  const response = await fetcher(`https://api.github.com/repos/${match[1]}/${match[2]}/actions/workflows/ci.yml/runs?${query}`, {
    headers: { accept: 'application/vnd.github+json' },
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error(`Cannot verify GitHub CI (HTTP ${response.status})`);
  const result = await response.json();
  if (!result.workflow_runs?.some(run => run.head_sha === revision && run.event === 'push' && run.head_branch === 'main' && run.conclusion === 'success')) {
    throw new Error('The latest main commit has no successful CI run');
  }
  return revision;
}

async function updateDirectory() {
  const directory = await git(['rev-parse', '--absolute-git-dir']);
  return path.join(directory, 'assistant-release');
}

async function updateStatus() {
  try { return JSON.parse(await files.readFile(path.join(await updateDirectory(), 'state.json'), 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return { status: 'idle' }; }
}

async function queueUpdate(role, revision) {
  if (!revisionPattern.test(revision)) throw new Error('Confirm an exact CI-verified commit');
  if (process.platform === 'win32') throw new Error('Service updates run on the Linux VPS');
  const directory = await updateDirectory();
  await files.mkdir(directory, { mode: 0o700, recursive: true });
  const lock = path.join(directory, 'lock');
  const handle = await files.open(lock, 'wx', 0o600).catch(error => {
    if (error.code === 'EEXIST') throw new Error('An update is already in progress or needs recovery');
    throw error;
  });
  try {
    await handle.close();
    await writeStatus(directory, { revision, status: 'queued' });
    await exec(process.execPath, [__filename, 'launch', role, revision, directory], { cwd: root, timeout: 8000 });
    return { revision, status: 'queued' };
  } catch (error) {
    await files.rm(lock, { force: true });
    throw error;
  }
}

async function launchUpdater(role, revision, directory) {
  // PM2 can kill the service's process tree. Exit this intermediary so the updater is reparented before restart.
  const child = spawn(process.execPath, [__filename, 'install', role, revision, directory, String(process.pid)], {
    cwd: root, detached: true, stdio: 'ignore',
  });
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  child.unref();
}

async function waitForLauncher(pid) {
  for (let attempt = 0; attempt < 40; attempt++) {
    try { process.kill(Number(pid), 0); }
    catch (error) { if (error.code === 'ESRCH') return; throw error; }
    await delay(100);
  }
  throw new Error('Updater launcher did not exit');
}

async function writeStatus(directory, value) {
  await files.writeFile(path.join(directory, 'state.tmp'), JSON.stringify(value), { mode: 0o600 });
  await files.rename(path.join(directory, 'state.tmp'), path.join(directory, 'state.json'));
}

async function waitForHealth(port, revision, fetcher = fetch, pause = delay) {
  let healthy = 0;
  for (let attempt = 0; attempt < 18; attempt++) {
    const data = await fetcher(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2000) })
      .then(response => response.ok ? response.json() : null).catch(() => null);
    healthy = data?.ok && data.revision === revision ? healthy + 1 : 0;
    if (healthy >= 2) return;
    await pause(2000);
  }
  throw new Error('Expected service revision did not pass health checks');
}

async function installRelease(role, revision, directory, launcher) {
  const worker = role === 'worker';
  const port = Number(worker ? process.env.AGENT_PORT || 3001 : process.env.DASHBOARD_PORT || 3001);
  const processName = worker ? process.env.PM2_AGENT_PROCESS_NAME || 'assistant-node-agent' : process.env.PM2_PROCESS_NAME || 'assistant-bot';
  let previous;
  let changed = false;
  const install = () => exec('npm', ['ci', '--omit=dev', '--no-audit', '--no-fund'], {
    cwd: worker ? __dirname : root, timeout: 90000,
  });
  const restart = () => exec('pm2', ['restart', processName, '--update-env'], { cwd: root, timeout: 30000 });
  try {
    await waitForLauncher(launcher);
    if (!['worker', 'master'].includes(role) || !revisionPattern.test(revision) ||
        !Number.isInteger(port) || port < 1 || port > 65535 || !/^[\w.-]+$/.test(processName) || processName.startsWith('-')) {
      throw new Error('Invalid service update configuration');
    }
    previous = await git(['rev-parse', 'HEAD']);
    if (await git(['status', '--porcelain', '--untracked-files=no'])) throw new Error('Service checkout contains tracked changes');
    await git(['symbolic-ref', '--quiet', '--short', 'HEAD']);
    if (await verifiedRevision() !== revision) throw new Error('main changed since confirmation');
    if (previous !== revision) {
      await git(['merge', '--ff-only', revision]);
      changed = true;
      await install();
      await restart();
    }
    await waitForHealth(port, revision);
    await writeStatus(directory, { revision, previous, status: 'healthy' });
  } catch (error) {
    if (changed) {
      try {
        await git(['reset', '--keep', previous]);
        await install();
        await restart();
        await waitForHealth(port, previous);
        await writeStatus(directory, { revision, previous, status: 'rolled_back' });
      } catch {
        await writeStatus(directory, { revision, previous, status: 'recovery_required' });
      }
    } else {
      await writeStatus(directory, { revision, previous, status: 'failed', message: error.message.split('\n')[0] });
    }
  } finally {
    await files.rm(path.join(directory, 'lock'), { force: true });
  }
}

if (require.main === module) {
  const [action, ...args] = process.argv.slice(2);
  const operation = action === 'launch' ? launchUpdater : installRelease;
  operation(...args).catch(() => { process.exitCode = 1; });
}

module.exports = { startupRevision, verifiedRevision, queueUpdate, updateStatus };
