const { installStaticSite } = require('./staticArchive');
const { switchSiteRelease, finishSiteRelease } = require('./siteRelease');
const fs = require('fs/promises');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

async function runCmd(cmd, args = [], opts = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, { timeout: 60000, ...opts });
    return { ok: true, stdout: (stdout || '').trim(), stderr: (stderr || '').trim() };
  } catch (error) {
    return {
      ok: false,
      stdout: (error.stdout || '').trim(),
      stderr: (error.stderr || error.message || String(error)).trim(),
      code: error.code,
    };
  }
}

function generateNginxVhost({ domain, rootPath, sslCert, sslKey }) {
  return `
server {
    listen 80;
    server_name ${domain};
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl;
    server_name ${domain};

    ssl_certificate ${sslCert};
    ssl_certificate_key ${sslKey};

    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_ciphers HIGH:!aNULL:!MD5;

    root ${rootPath};
    index index.html;

    location / {
        try_files $uri $uri/ /index.html;
    }

    gzip on;
    gzip_types text/plain text/css application/json application/javascript text/xml application/xml text/javascript;
}
`.trim();
}

function resolveNginxPaths(sanitizedName, options = {}) {
  if (options.nginxConfDir) {
    return {
      availablePath: path.join(options.nginxConfDir, `${sanitizedName}.conf`),
      enabledPath: null,
    };
  }
  const availableDir = options.nginxAvailableDir || '/etc/nginx/sites-available';
  const enabledDir = options.nginxEnabledDir || '/etc/nginx/sites-enabled';
  const siteName = `web-${sanitizedName}`;
  return {
    availablePath: path.join(availableDir, siteName),
    enabledPath: path.join(enabledDir, siteName),
  };
}

async function activateNginxConfig(confPath, contents, options = {}) {
  const platform = options.platform || process.platform;
  const command = options.runCommand || runCmd;
  const enabledPath = options.enabledPath || null;
  let previous = null;
  try {
    previous = await fs.readFile(confPath, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }

  async function changeConfig(value) {
    if (value === null) {
      if (platform === 'linux') {
        if (enabledPath) await command('sudo', ['-n', 'rm', '-f', enabledPath]);
        const removed = await command('sudo', ['-n', 'rm', '-f', confPath]);
        if (!removed.ok) throw new Error(`Nginx config removal failed: ${removed.stderr}`);
      } else {
        if (enabledPath) await fs.rm(enabledPath, { force: true }).catch(() => {});
        await fs.rm(confPath, { force: true });
      }
      return;
    }
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-nginx-'));
    const tempPath = path.join(tempDir, 'site.conf');
    try {
      await fs.writeFile(tempPath, value, { mode: 0o600 });
      if (platform === 'linux') {
        const installed = await command('sudo', ['-n', 'install', '-m', '644', tempPath, confPath]);
        if (!installed.ok) throw new Error(`Nginx config install failed: ${installed.stderr}`);
        if (enabledPath) {
          const linked = await command('sudo', ['-n', 'ln', '-sf', confPath, enabledPath]);
          if (!linked.ok) throw new Error(`Nginx symlink failed: ${linked.stderr}`);
        }
      } else {
        await fs.mkdir(path.dirname(confPath), { recursive: true });
        await fs.copyFile(tempPath, confPath);
        if (enabledPath) {
          await fs.mkdir(path.dirname(enabledPath), { recursive: true });
          await fs.copyFile(tempPath, enabledPath);
        }
      }
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  }

  try {
    await changeConfig(contents);
    if (platform === 'linux') {
      const tested = await command('sudo', ['-n', 'nginx', '-t']);
      if (!tested.ok) throw new Error(`nginx -t failed: ${tested.stderr}`);
      const reloaded = await command('sudo', ['-n', 'systemctl', 'reload', 'nginx']);
      if (!reloaded.ok) throw new Error(`nginx reload failed: ${reloaded.stderr}`);
    }
  } catch (err) {
    try {
      await changeConfig(previous);
    } catch (rollbackError) {
      throw Object.assign(new Error(`${err.message}; rollback failed: ${rollbackError.message}`), { rollbackFailed: true });
    }
    if (platform === 'linux') {
      const restored = await command('sudo', ['-n', 'nginx', '-t']);
      if (!restored.ok) throw Object.assign(new Error(`${err.message}; rollback nginx -t failed: ${restored.stderr}`), { rollbackFailed: true });
      const reloaded = await command('sudo', ['-n', 'systemctl', 'reload', 'nginx']);
      if (!reloaded.ok) throw Object.assign(new Error(`${err.message}; rollback reload failed: ${reloaded.stderr}`), { rollbackFailed: true });
    }
    throw err;
  }
}

function resolveWebDeployDir(options = {}) {
  const directory = options.webDeployDir || process.env.WEB_DEPLOY_DIR;
  if (!directory) throw new Error('WEB_DEPLOY_DIR must be configured in worker .env');
  return directory;
}

function resolveUploadDir(options = {}) {
  const directory = options.uploadDir || process.env.UPLOAD_DIR || path.join(process.env.HOME || '/home/ubuntu', 'uploads');
  return directory;
}

async function deployZipPayload(zipBuffer, projectName, subdomain, options = {}) {
  if (typeof projectName !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(projectName)) {
    throw new Error('Invalid project name');
  }
  const sanitizedName = projectName.replace(/[^a-zA-Z0-9_-]/g, '-').toLowerCase();
  const effectiveSub = (subdomain || sanitizedName).toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(effectiveSub)) {
    throw new Error('Invalid subdomain');
  }
  const baseDomain = process.env.BASE_DOMAIN || options.baseDomain || 'thienhn.io.vn';
  const domain = `${effectiveSub}.${baseDomain}`;
  const webDeployDir = resolveWebDeployDir(options);
  const targetDir = path.join(webDeployDir, sanitizedName);

  await installStaticSite(zipBuffer, targetDir);
  const built = await fs.stat(path.join(targetDir, "dist", "index.html")).then(entry => entry.isFile(), () => false);

  // Generate Nginx configuration
  const sslCert = process.env.SSL_CERT_PATH || options.sslCert || '/etc/ssl/certs/cloudflare_cert.pem';
  const sslKey = process.env.SSL_KEY_PATH || options.sslKey || '/etc/ssl/private/cloudflare_key.key';
  const vhostConfig = generateNginxVhost({
    domain,
    rootPath: built ? path.join(targetDir, 'dist') : targetDir,
    sslCert,
    sslKey,
  });

  const { availablePath, enabledPath } = resolveNginxPaths(sanitizedName, options);

  try {
    await activateNginxConfig(availablePath, vhostConfig, { ...options, enabledPath });
  } catch (err) {
    if (!err.rollbackFailed) await fs.rm(targetDir, { recursive: true, force: true });
    throw new Error(`Nginx configuration failed: ${err.message}`);
  }

  try {
    const uploadDir = resolveUploadDir(options);
    await fs.mkdir(uploadDir, { recursive: true });
    await fs.writeFile(path.join(uploadDir, `${sanitizedName}.zip`), zipBuffer, { mode: 0o600 });
  } catch {
    // A retained ZIP is optional once the origin has been activated.
  }

  return {
    ok: true,
    projectName: sanitizedName,
    subdomain: effectiveSub,
    type: 'static',
    domain,
    url: `https://${domain}`,
  };
}

async function releaseProject(archive, project, domain, options = {}) {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(project)) throw new Error('Invalid project name');
  const { availablePath, enabledPath } = resolveNginxPaths(project, options);
  return switchSiteRelease({
    archive, project, domain,
    webRoot: resolveWebDeployDir(options),
    configFile: availablePath,
    activate: contents => activateNginxConfig(availablePath, contents, { ...options, enabledPath }),
  });
}

async function finalizeRelease(project, token, accept, options = {}) {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(project)) throw new Error('Invalid project name');
  const { availablePath, enabledPath } = resolveNginxPaths(project, options);
  return finishSiteRelease({
    project, token, accept,
    webRoot: resolveWebDeployDir(options),
    configFile: availablePath,
    activate: contents => activateNginxConfig(availablePath, contents, { ...options, enabledPath }),
  });
}

async function removeProject(projectName, options = {}) {
  if (typeof projectName !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(projectName)) {
    throw new Error('Invalid project name');
  }
  const sanitizedName = projectName.replace(/[^a-zA-Z0-9_-]/g, '-').toLowerCase();
  const webDeployDir = resolveWebDeployDir(options);
  const targetDir = path.join(webDeployDir, sanitizedName);
  const { availablePath, enabledPath } = resolveNginxPaths(sanitizedName, options);
  await activateNginxConfig(availablePath, null, { ...options, enabledPath });

  try {
    const uploadDir = resolveUploadDir(options);
    await fs.rm(path.join(uploadDir, `${sanitizedName}.zip`), { force: true });
  } catch {}

  await fs.rm(targetDir, { recursive: true, force: true });
  await fs.rm(path.join(webDeployDir, '.assistant-releases', sanitizedName), { recursive: true, force: true });

  return { ok: true, projectName: sanitizedName };
}

function restartSelf(options = {}) {
  const runner = options.execFile || execFile;
  const processName = options.processName || process.env.PM2_AGENT_PROCESS_NAME || 'assistant-node-agent';
  runner('pm2', ['restart', processName, '--update-env', '--max-memory-restart', '100M'], () => {});
}

async function getProcessList() {
  const result = await runCmd('ps', ['aux', '--sort=-%mem'], { timeout: 10000, maxBuffer: 64 * 1024 });
  if (!result.ok) return { ok: false, error: result.stderr };
  const processes = result.stdout.split('\n').slice(1, 6).map((line) => {
    const parts = line.trim().split(/\s+/);
    return { user: parts[0] || '', pid: Number(parts[1]) || 0,
      cpu: Number(parts[2]) || 0, mem: Number(parts[3]) || 0,
      name: parts.slice(10).join(' ').slice(0, 80) };
  });
  return { ok: true, processes };
}

async function getAgentLogs(lines = 20) {
  const logPath = process.env.PM2_ERROR_LOG_PATH;
  if (!logPath) return { ok: true, log: '(PM2_ERROR_LOG_PATH not set)' };
  let handle;
  try {
    handle = await fs.open(logPath, 'r');
    const stat = await handle.stat();
    const size = Math.min(stat.size, 64 * 1024);
    const buffer = Buffer.alloc(size);
    await handle.read(buffer, 0, size, stat.size - size);
    return { ok: true, log: buffer.toString('utf8').split('\n').slice(-Math.max(1, Math.min(lines, 100))).join('\n') };
  } catch (err) {
    return { ok: false, error: err.message };
  } finally {
    await handle?.close();
  }
}

async function cleanCacheAndLogs() {
  const pm2 = await runCmd('pm2', ['flush'], { timeout: 30000, maxBuffer: 64 * 1024 });
  let cacheFreed = 'N/A';
  if (process.platform === 'linux') {
    await runCmd('sync', [], { timeout: 10000 });
    const drop = await runCmd('sh', ['-c', 'echo 3 | sudo -n tee /proc/sys/vm/drop_caches'], {
      timeout: 10000, maxBuffer: 64 * 1024,
    });
    cacheFreed = drop.ok ? 'cache cleared' : 'cache clear unavailable';
  }
  return { ok: pm2.ok, cacheFreed, pm2Flush: pm2.ok ? 'OK' : pm2.stderr };
}

module.exports = {
  releaseProject,
  finalizeRelease,
  runCmd,
  generateNginxVhost,
  activateNginxConfig,
  resolveNginxPaths,
  resolveWebDeployDir,
  resolveUploadDir,
  deployZipPayload,
  removeProject,
  restartSelf,
  getProcessList,
  getAgentLogs,
  cleanCacheAndLogs,
};
