const fs = require('node:fs/promises');
const path = require('node:path');
const { createSerialQueue } = require('./jsonFile');

const enqueue = createSerialQueue();
const LIMIT = 1024 * 1024;
const commands = new Set(['deploy', 'deploy_web', 'redeploy', 'web_remove', 'sh', 'restart', 'update', 'cleancache']);
const callbacks = new Set(['zip_target', 'git_target', 'weblist_confirm_rm', 'wr']);
const endpoints = new Set(['/api/deployments/deploy-git', '/api/deployments/undeploy', '/api/deployments/recovery', '/api/sh', '/api/restart', '/api/update', '/api/cleancache']);

function append(config, entry) {
  if (!config.deployRegistryPath) return Promise.resolve();
  const filename = path.join(path.dirname(config.deployRegistryPath), 'operations.jsonl');
  return enqueue(async () => {
    await fs.mkdir(path.dirname(filename), { recursive: true });
    try {
      if ((await fs.stat(filename)).size >= LIMIT) {
        await fs.rm(`${filename}.1`, { force: true });
        await fs.rename(filename, `${filename}.1`);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    await fs.appendFile(filename, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n', { mode: 0o600 });
  }).catch(() => console.error('[OPERATION_AUDIT] Could not write operation history'));
}

function telegramAudit(config) {
  return async (ctx, next) => {
    const command = ctx.message?.text?.match(/^\/([a-z_]+)(?:@[^\s]+)?(?=\s|$)/i)?.[1];
    const callback = ctx.callbackQuery?.data?.split(':', 1)[0];
    if (commands.has(command) || callbacks.has(callback)) {
      await append(config, { channel: 'telegram', action: command || callback, outcome: 'accepted' });
    }
    return next();
  };
}

function dashboardAudit(config, req, res, pathname) {
  if (req.method === 'POST' && endpoints.has(pathname)) {
    res.once('finish', () => {
      void append(config, { channel: 'dashboard', action: pathname, status: res.statusCode });
    });
  }
}

module.exports = { telegramAudit, dashboardAudit };
