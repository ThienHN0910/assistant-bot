const fs = require('node:fs/promises');
const path = require('node:path');
const https = require('node:https');
const { randomUUID } = require('node:crypto');
const { installStaticSite } = require('./staticArchive');

const busy = new Set();

async function readState(file) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return {}; }
}

async function saveState(file, state) {
  const temporary = `${file}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(state), { mode: 0o600 });
  await fs.rename(temporary, file);
}

function checkOrigin(domain, token) {
  // The loopback check identifies the loaded origin through SNI and a unique response body.
  // Cloudflare origin certificates may use a private CA.
  return new Promise((resolve, reject) => {
    const request = https.get({
      hostname: '127.0.0.1',
      servername: domain,
      headers: { host: domain },
      path: `/assistant-release-${token}.txt`,
      rejectUnauthorized: false,
      signal: AbortSignal.timeout(5000),
    }, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => {
        body += chunk;
        if (body.length > token.length) response.destroy(new Error('Unexpected release response'));
      });
      response.on('error', reject);
      response.on('end', () => {
        if (response.statusCode === 200 && body === token) resolve();
        else reject(new Error('Nginx did not serve the expected release'));
      });
    });
    request.on('error', reject);
  });
}

async function switchSiteRelease({ archive, project, domain, webRoot, configFile, activate, verify = checkOrigin }) {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(project) || !/^[a-z0-9.-]+$/.test(domain)) {
    throw new Error('Invalid release project or domain');
  }
  if (busy.has(configFile)) throw new Error('A release operation is already running');
  busy.add(configFile);
  try {
    const original = path.resolve(webRoot, project);
    const releases = path.resolve(webRoot, '.assistant-releases', project);
    const file = path.join(releases, 'state.json');
    const rootPattern = /^(\s*root\s+)([^;\n]+);/m;
    const currentConfig = await fs.readFile(configFile, 'utf8');
    const serverNames = [...currentConfig.matchAll(/^\s*server_name\s+([^;]+);/gm)].map(match => match[1].trim());
    if (!serverNames.length || serverNames.some(name => name !== domain) || /\bproxy_pass\b/.test(currentConfig)) {
      throw new Error('Managed static origin configuration does not match this deployment');
    }
    const root = currentConfig.match(rootPattern)?.[2].trim();
    const allowedRoot = value => typeof value === 'string' && /^[\/a-zA-Z0-9_.:-]+$/.test(value.split(path.sep).join('/')) &&
      (value === original || value === path.join(original, 'dist') ||
        (value.startsWith(releases + path.sep) && path.resolve(value) === value));
    if (!allowedRoot(root)) throw new Error('Unexpected Nginx root for this deployment');
    await fs.mkdir(releases, { recursive: true });
    let state = await readState(file);
    if (state.pending) {
      if (![state.pending.old, state.pending.next].includes(root) || !allowedRoot(state.pending.old)) {
        throw new Error('Previous release switch needs operator review');
      }
      await activate(currentConfig.replace(rootPattern, (_match, prefix) => `${prefix}${state.pending.old};`));
      await saveState(file, state.pending.priorState || {});
      throw new Error('An interrupted switch was reverted. Confirm a new release action.');
    }
    const token = randomUUID();
    const candidate = path.join(releases, token);
    let next = state.previous;
    if (archive) {
      await installStaticSite(archive, candidate);
      const built = await fs.stat(path.join(candidate, 'dist', 'index.html')).catch(() => null);
      next = built?.isFile() ? path.join(candidate, 'dist') : candidate;
    }
    if (!allowedRoot(next) || next === root) throw new Error('No previous release is available');
    const marker = path.join(next, `assistant-release-${token}.txt`);
    let published = false;
    try {
      const index = await fs.stat(path.join(next, 'index.html'));
      if (!index.isFile() || !index.size) throw new Error('Release needs a non-empty index.html');
      await fs.writeFile(marker, token, { flag: 'wx' });
      await saveState(file, { pending: { old: root, next, priorState: state, token, candidate: archive ? candidate : null } });
      await activate(currentConfig.replace(rootPattern, (_match, prefix) => `${prefix}${next};`));
      await verify(domain, token);
      published = true;
    } catch (error) {
      const recorded = await readState(file);
      if (recorded.pending) {
        try {
          await activate(currentConfig);
          await saveState(file, state);
        } catch (rollbackError) {
          rollbackError.uncertain = true;
          throw rollbackError;
        }
      }
      if (archive) await fs.rm(candidate, { recursive: true, force: true });
      throw error;
    } finally {
      if (!published) await fs.rm(marker, { force: true }).catch(() => {});
    }
    return { ok: true, token };
  } finally {
    busy.delete(configFile);
  }
}

async function finishSiteRelease({ project, webRoot, configFile, activate, token, accept }) {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(project) || !/^[a-f0-9-]{36}$/.test(token) || typeof accept !== 'boolean') {
    throw new Error('Invalid release decision');
  }
  if (busy.has(configFile)) throw new Error('A release operation is already running');
  busy.add(configFile);
  try {
    const releases = path.resolve(webRoot, '.assistant-releases', project);
    const file = path.join(releases, 'state.json');
    const state = await readState(file);
    if ((accept && state.marker === token) || (!accept && state.rejected === token)) return { ok: true };
    const pending = state.pending;
    if (pending?.token !== token) throw new Error('Pending release does not match the verification token');
    const config = await fs.readFile(configFile, 'utf8');
    const rootPattern = /^(\s*root\s+)([^;\n]+);/m;
    if (config.match(rootPattern)?.[2].trim() !== pending.next) throw new Error('Nginx release has changed during verification');
    const prior = pending.priorState || {};
    if (accept) {
      await saveState(file, { previous: pending.old, marker: token });
      if (/^[a-f0-9-]{36}$/.test(prior.marker)) {
        await fs.rm(path.join(pending.old, `assistant-release-${prior.marker}.txt`), { force: true }).catch(() => {});
      }
      if (pending.candidate && prior.previous?.startsWith(releases + path.sep)) {
        const [older] = path.relative(releases, prior.previous).split(path.sep);
        if (/^[a-f0-9-]{36}$/.test(older)) {
          await fs.rm(path.join(releases, older), { recursive: true, force: true }).catch(() => {});
        }
      }
    } else {
      await activate(config.replace(rootPattern, (_match, prefix) => `${prefix}${pending.old};`));
      await saveState(file, { ...prior, rejected: token });
      await fs.rm(path.join(pending.next, `assistant-release-${token}.txt`), { force: true }).catch(() => {});
      if (pending.candidate) await fs.rm(pending.candidate, { recursive: true, force: true }).catch(() => {});
    }
    return { ok: true };
  } finally {
    busy.delete(configFile);
  }
}

module.exports = { switchSiteRelease, finishSiteRelease };
