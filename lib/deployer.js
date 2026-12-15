const fs = require('fs/promises');
const path = require('path');
const os = require('os');
const axios = require('axios');
const net = require('net');
const crypto = require('crypto');
const cloudflare = require('./providers/cloudflare');
const vercel = require('./providers/vercel');
const render = require('./providers/render');
const sandbox = require('./sandbox');
const repoInspector = require('./repoInspector');
const nodeManager = require('./nodeManager');
const { writeJsonAtomic } = require('./jsonFile');
const nodeClient = require('./nodeClient');
const { releaseProject, finalizeRelease } = require('../agent/agentSandbox');
const { getPublicStatus, checkPublicRelease } = require('./publicHttp');
const { MAX_ARCHIVE_BYTES } = require('../agent/staticArchive');

async function downloadGithubRepoZip(owner, repo, destPath, client = axios, revision) {
  const url = `https://api.github.com/repos/${owner}/${repo}/zipball${revision ? `/${revision}` : ''}`;
  const response = await client.get(url, {
    responseType: 'arraybuffer',
    headers: {
      Accept: 'application/vnd.github.v3+json',
      'User-Agent': 'assistant-bot-downloader',
    },
    timeout: 30000,
    maxContentLength: MAX_ARCHIVE_BYTES,
  });
  await fs.mkdir(path.dirname(destPath), { recursive: true });
  await fs.writeFile(destPath, Buffer.from(response.data));
  return destPath;
}

let cachedVpsIp = null;
const registryLocks = new Map();

async function withRegistryLock(registryPath, action) {
  const key = path.resolve(registryPath);
  const previous = registryLocks.get(key) || Promise.resolve();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const queued = previous.then(() => gate);
  registryLocks.set(key, queued);
  await previous;
  try {
    return await action();
  } finally {
    release();
    if (registryLocks.get(key) === queued) registryLocks.delete(key);
  }
}

function isPublicIpv4(value) {
  if (net.isIP(value) !== 4) return false;
  const [a, b, c] = value.split('.').map(Number);
  return a !== 0 && a !== 10 && a !== 127 && a < 224 &&
    !(a === 100 && b >= 64 && b <= 127) &&
    !(a === 169 && b === 254) &&
    !(a === 172 && b >= 16 && b <= 31) &&
    !(a === 192 && (b === 168 || (b === 0 && c === 0) || (b === 0 && c === 2))) &&
    !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) &&
    !(a === 203 && b === 0 && c === 113);
}

function requirePublicIpv4(value) {
  const ip = String(value || '').trim();
  if (!isPublicIpv4(ip)) throw new Error('VPS_PUBLIC_IP must be a valid public IPv4 address');
  return ip;
}

async function getVpsPublicIp(config, client = axios) {
  if (config?.vpsPublicIp) {
    return requirePublicIpv4(config.vpsPublicIp);
  }
  if (cachedVpsIp) {
    return cachedVpsIp;
  }
  try {
    const res = await client.get('https://api.ipify.org?format=json', { timeout: 4000 });
    if (res.data?.ip) {
      cachedVpsIp = requirePublicIpv4(res.data.ip);
      return cachedVpsIp;
    }
  } catch {}

  try {
    const res2 = await client.get('https://ifconfig.me/ip', { timeout: 4000 });
    if (res2.data) {
      cachedVpsIp = requirePublicIpv4(res2.data);
      return cachedVpsIp;
    }
  } catch {}

  throw new Error('Unable to determine a valid public IPv4 address for this VPS');
}

function getActiveTargets(config) {
  const targets = ['vps'];
  // Cloud targets stay hidden until their providers can prove a real deployment is ready.
  if (config?.cloudTargetsReady && vercel.isEnabled(config)) targets.push('vercel');
  if (config?.cloudTargetsReady && render.isEnabled(config)) targets.push('render');
  return targets;
}

function getValidTargetsForSource(source, config, repoType = null) {
  const active = getActiveTargets(config);
  if (source === 'github_public') {
    return active.filter((t) => t === 'vercel' || t === 'render' || (t === 'vps' && repoType === 'static_pure'));
  }
  // ZIP uploads are allowed for VPS or Vercel
  return active.filter((t) => t === 'vps' || t === 'vercel');
}

async function loadRegistry(registryPath) {
  try {
    const raw = await fs.readFile(registryPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error('Deployment registry must be an array');
    return parsed;
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function saveRegistry(registryPath, items) {
  await writeJsonAtomic(registryPath, items);
}

async function resolveAvailableSubdomain(baseName, config, deps = {}) {
  const depListAllDeployments = deps.listAllDeployments || listAllDeployments;

  let sanitized = (baseName || 'app')
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  if (!sanitized) sanitized = 'app';

  const existingDeployments = await depListAllDeployments(config).catch(() => []);
  const baseDomain = (config?.baseDomain || 'thienhn.io.vn').toLowerCase();

  const usedSubdomains = new Set();
  for (const dep of existingDeployments) {
    if (dep.name) usedSubdomains.add(dep.name.toLowerCase());
    if (dep.subdomain) usedSubdomains.add(dep.subdomain.toLowerCase());
    if (dep.domain) {
      const cleanDom = dep.domain.toLowerCase();
      if (cleanDom.endsWith(`.${baseDomain}`)) {
        const sub = cleanDom.replace(new RegExp(`\\.${baseDomain}$`), '');
        usedSubdomains.add(sub);
      } else {
        const first = cleanDom.split('.')[0];
        if (first) usedSubdomains.add(first);
      }
    }
  }

  // If not taken, use directly
  if (!usedSubdomains.has(sanitized)) {
    return sanitized;
  }

  // If taken, try suffix 0, then 1, 2, ...
  let counter = 0;
  while (true) {
    const candidate = `${sanitized}${counter}`;
    if (!usedSubdomains.has(candidate)) {
      return candidate;
    }
    counter += 1;
  }
}

async function listAllDeployments(config) {
  const registryPath = config.deployRegistryPath || path.resolve(process.cwd(), 'data/deployments.json');
  const registry = await loadRegistry(registryPath);

  // Sync with local VPS deployments
  let vpsDeployments = [];
  if (config.webDeployDir) {
    vpsDeployments = await sandbox.listDeployments(config.webDeployDir);
  }

  const vpsMap = new Map(vpsDeployments.map((d) => [d.name, d]));
  const seenNames = new Set();
  const merged = [];

  for (const item of registry) {
    seenNames.add(item.name);
    if (item.target === 'vps' && vpsMap.has(item.name)) {
      const vpsInfo = vpsMap.get(item.name);
      merged.push({
        ...item,
        port: vpsInfo.port,
        sizeFormatted: vpsInfo.sizeFormatted,
        status: item.status || 'online',
      });
    } else {
      merged.push(item);
    }
  }

  // Any VPS deployments not in registry
  for (const vps of vpsDeployments) {
    if (!seenNames.has(vps.name)) {
      merged.push({
        id: vps.name,
        name: vps.name,
        target: 'vps',
        source: 'zip_upload',
        domain: vps.domain || null,
        url: vps.url || null,
        port: vps.port,
        type: vps.type,
        sizeFormatted: vps.sizeFormatted,
        status: 'legacy_unmanaged',
        deployedAt: vps.deployedAt || new Date().toISOString(),
      });
    }
  }

  return merged;
}

async function deployUnlocked(
  { source, sourcePath, repoUrl, revision, projectName, target, subdomain, port, nodeId },
  config,
  deps = {}
) {
  const depSandbox = deps.sandbox || sandbox;
  const depVercel = deps.vercel || vercel;
  const depRender = deps.render || render;
  const depCloudflare = deps.cloudflare || cloudflare;
  const depInspector = deps.inspector || repoInspector;
  const depDownloader = deps.downloadGithubZip || downloadGithubRepoZip;
  const depNodeManager = deps.nodeManager || nodeManager;
  const depNodeClient = deps.nodeClient || nodeClient;

  let effectiveSourcePath = sourcePath;

  // 1. Validate Target and Source Compatibility
  if (source === 'github_public' && target === 'vps') {
    if (!repoUrl) {
      throw new Error('VPS chỉ hỗ trợ web tĩnh thuần (HTML/CSS/JS không build). Không hỗ trợ deploy link GitHub public trực tiếp lên VPS khi thiếu repoUrl.');
    }
  }

  const validTargets = ['vps', 'vercel', 'render'];
  if (!validTargets.includes(target)) {
    throw new Error(`Nền tảng đích '${target}' không hợp lệ. Hỗ trợ: ${validTargets.join(', ')}`);
  }

  if (target !== 'vps' && !config.cloudTargetsReady) {
    throw new Error('Vercel and Render deployment targets are temporarily disabled until origin readiness is verified');
  }

  // 2. Validate Feature Flag for Target
  if (target === 'vercel' && !depVercel.isEnabled(config)) {
    throw new Error('Nền tảng Vercel chưa được cấu hình VERCEL_TOKEN trong .env.');
  }
  if (target === 'render' && !depRender.isEnabled(config)) {
    throw new Error('Nền tảng Render chưa được cấu hình RENDER_API_KEY hoặc RENDER_OWNER_ID trong .env.');
  }

  if (!projectName || typeof projectName !== 'string') throw new Error('Project name is required');
  const sanitizedName = projectName.replace(/[^a-zA-Z0-9-]/g, '-').toLowerCase();
  const baseDomain = config.baseDomain || 'thienhn.io.vn';
  const effectiveSubdomain = (subdomain || sanitizedName).toLowerCase();
  const fullDomain = depCloudflare.resolveFullDomain(effectiveSubdomain, baseDomain);
  if (!depCloudflare.isEnabled(config)) throw new Error('Cloudflare DNS credentials are required for deployment');
  const registryPath = config.deployRegistryPath || path.resolve(process.cwd(), 'data/deployments.json');
  const registry = await loadRegistry(registryPath);
  let existingIdx = registry.findIndex((item) => item.name === sanitizedName);
  const existing = existingIdx >= 0 ? registry[existingIdx] : null;
  if (existing && (!['failed_dns', 'failed_origin', 'failed_readiness', 'provisioning_dns', 'provisioning_origin', 'provisioning_readiness'].includes(existing.status) || existing.target !== target || existing.domain !== fullDomain)) {
    throw new Error(`Deployment ${sanitizedName} already exists; remove it before replacing`);
  }
  if (registry.some((item) => item.domain === fullDomain && item.name !== sanitizedName)) {
    throw new Error(`Subdomain ${fullDomain} is already assigned`);
  }
  let selectedNode = null;
  if (target === 'vps') {
    selectedNode = await depNodeManager.getNode(existing?.nodeId || nodeId || 'gcp-master', config);
    if (existing?.nodeId && nodeId && existing.nodeId !== nodeId) {
      throw new Error('Retry must use the original deployment node');
    }
    if (!selectedNode) {
      throw new Error(`Node '${nodeId || 'gcp-master'}' not found`);
    }
  }

  if (target === 'vps' && !existing && selectedNode?.isLocal && config.webDeployDir) {
    const localDir = path.join(config.webDeployDir, sanitizedName);
    try {
      await fs.access(localDir);
      throw new Error(`VPS origin ${sanitizedName} already exists outside the deployment registry`);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  let recoveredDnsId = null;
  if (typeof depCloudflare.findDnsRecord === 'function') {
    const currentDns = await depCloudflare.findDnsRecord(fullDomain, null, config);
    if (currentDns) {
      const expectedType = target === 'vps' ? 'A' : 'CNAME';
      const ownedById = currentDns.id === existing?.dnsRecordId;
      const ownedByTag = Boolean(existing?.dnsOwnershipTag && currentDns.comment === existing.dnsOwnershipTag);
      if (currentDns.type !== expectedType || (!ownedById && !ownedByTag)) {
        throw new Error(`DNS collision: ${fullDomain} already exists outside this deployment`);
      }
      recoveredDnsId = currentDns.id;
    }
  }

  let vpsIp = null;
  if (target === 'vps') {
    vpsIp = selectedNode.ip;
    if (selectedNode.isLocal && (!vpsIp || vpsIp === '127.0.0.1')) {
      try {
        vpsIp = await getVpsPublicIp(config, deps.client || axios);
      } catch (err) {
        if (!vpsIp) throw err;
      }
    }
    if (!vpsIp) throw new Error('Unable to determine VPS public IP');
  }

  let deployResult = existing;

  // 3. Execute Deployment per Target
  if ((!existing || ['failed_origin', 'provisioning_origin'].includes(existing.status)) && target === 'vps') {
    if (existing && !selectedNode.isLocal && !existing.safeRetry) {
      existing.status = 'origin_review_required';
      await saveRegistry(registryPath, registry);
      throw new Error('Check the previous Worker deployment outcome before retrying');
    }
    if (source === 'github_public') {
      const inspection = await depInspector.inspectRepo(repoUrl, { client: deps.client, pinRevision: true, revision });
      if (inspection?.type !== 'static_pure') {
        throw new Error('VPS chỉ hỗ trợ web tĩnh thuần và không hỗ trợ build trực tiếp trên VPS.');
      }
      if (!/^[a-f0-9]{40}$/i.test(inspection.revision)) throw new Error('GitHub commit SHA is required');
      revision = inspection.revision;
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'assistant-github-'));
      try {
        const { owner, repo } = repoInspector.parseGithubUrl(repoUrl);
        const zip = path.join(directory, 'source.zip');
        await depDownloader(owner, repo, zip, deps.client || axios, revision);
        effectiveSourcePath = await fs.readFile(zip);
      } finally {
        await fs.rm(directory, { recursive: true, force: true });
      }
    }
    let workerZip;
    if (!selectedNode.isLocal) {
      if (!Buffer.isBuffer(effectiveSourcePath) && (await fs.stat(effectiveSourcePath)).size > MAX_ARCHIVE_BYTES) {
        throw new Error('ZIP exceeds the compressed size limit');
      }
      workerZip = Buffer.isBuffer(effectiveSourcePath) ? effectiveSourcePath : await fs.readFile(effectiveSourcePath);
    }
    const reservation = {
      id: sanitizedName,
      name: sanitizedName,
      target: 'vps',
      nodeId: selectedNode.id,
      source: source || 'zip_upload',
      sourceDetail: path.basename(sourcePath || sanitizedName),
      domain: fullDomain,
      url: `https://${fullDomain}`,
      status: 'provisioning_origin',
      dnsStatus: 'pending',
      dnsOwnershipTag: existing?.dnsOwnershipTag || `assistant-bot:${crypto.randomUUID()}`,
    };
    if (existingIdx >= 0) {
      registry[existingIdx] = reservation;
    } else {
      registry.push(reservation);
      existingIdx = registry.length - 1;
    }
    await saveRegistry(registryPath, registry);

    if (existing && selectedNode.isLocal) {
      try {
        const cleanup = await depSandbox.removeProject(sanitizedName, config);
        if (!cleanup?.ok) throw new Error('Previous incomplete VPS origin cleanup was not confirmed');
      } catch (error) {
        reservation.status = 'failed_origin';
        reservation.lastError = error.message;
        await saveRegistry(registryPath, registry);
        throw error;
      }
    }
    let vpsRes;
    if (selectedNode.isLocal) {
      try {
        vpsRes = await depSandbox.deployProject(effectiveSourcePath, sanitizedName, port, config, effectiveSubdomain);
      } catch (error) {
        if (error.code === 'ORIGIN_EXISTS') {
          if (existingIdx >= 0) registry[existingIdx] = existing;
          else registry.splice(registry.indexOf(reservation), 1);
          await saveRegistry(registryPath, registry);
          throw error;
        }
        let cleanupError = null;
        if (error.originCreated) {
          try {
            const cleanup = await depSandbox.removeProject(sanitizedName, config);
            if (!cleanup?.ok) cleanupError = 'Origin cleanup was not confirmed';
          } catch (failure) {
            cleanupError = failure.message;
          }
        }
        const failed = {
          ...reservation,
          status: 'failed_origin',
          dnsStatus: 'pending',
          lastError: cleanupError ? `${error.message}; cleanup: ${cleanupError}` : error.message,
        };
        if (existingIdx >= 0) registry[existingIdx] = failed;
        else registry.push(failed);
        await saveRegistry(registryPath, registry);
        throw error;
      }
      if (!vpsRes.ok) throw new Error('VPS origin deployment failed');
    } else {
      try {
        vpsRes = await depNodeClient.deploy(
          selectedNode,
          {
            projectName: sanitizedName,
            subdomain: effectiveSubdomain,
            zipBuffer: workerZip,
          },
          deps.client || axios
        );
        if (!vpsRes?.ok) throw new Error(vpsRes?.error || 'VPS remote origin deployment failed');
      } catch (error) {
        if (error.code === 'ORIGIN_EXISTS') {
          registry.splice(existingIdx, 1);
          await saveRegistry(registryPath, registry);
          throw error;
        }
        const safeRetry = error.code === 'INVALID_ARCHIVE';
        const failed = {
          ...reservation,
          status: safeRetry ? 'failed_origin' : 'origin_review_required',
          safeRetry,
          dnsStatus: 'pending',
          lastError: error.message,
        };
        if (existingIdx >= 0) registry[existingIdx] = failed;
        else registry.push(failed);
        await saveRegistry(registryPath, registry);
        throw error;
      }
    }

    const depData = vpsRes.deployment || vpsRes;
    deployResult = {
      id: sanitizedName,
      name: sanitizedName,
      target: 'vps',
      nodeId: selectedNode.id,
      source: source || 'zip_upload',
      sourceDetail: repoUrl || path.basename(sourcePath || sanitizedName),
      revision,
      domain: depData.domain || fullDomain,
      url: depData.url || `https://${fullDomain}`,
      port: depData.type === 'backend' ? depData.port : null,
      type: depData.type || 'static',
      dnsOwnershipTag: reservation.dnsOwnershipTag,
      dnsStatus: 'pending',
      status: 'provisioning_dns',
      deployedAt: new Date().toISOString(),
    };
  } else if (!existing && target === 'vercel') {
    let vercelSourcePath = sourcePath;
    let tempDir = null;
    if (source === 'github_public' && repoUrl && !vercelSourcePath) {
      try {
        const { owner, repo } = repoInspector.parseGithubUrl(repoUrl);
        tempDir = path.join(os.tmpdir(), `vcl-gh-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
        await fs.mkdir(tempDir, { recursive: true });
        const destZip = path.join(tempDir, `${repo}.zip`);
        await depDownloader(owner, repo, destZip, deps.client || axios);
        vercelSourcePath = destZip;
      } catch (dlErr) {
        console.warn(`[VERCEL_GITHUB_DOWNLOAD_FALLBACK] Could not download zipball: ${dlErr.message}`);
      }
    }

    let vercelRes;
    try {
      vercelRes = await depVercel.deploy(
        {
          projectName: sanitizedName,
          subdomain: effectiveSubdomain,
          source,
          sourcePath: vercelSourcePath,
          repoUrl,
        },
        config,
        deps.client || axios
      );
    } finally {
      if (tempDir) {
        await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
      }
    }

    deployResult = {
      id: sanitizedName,
      name: sanitizedName,
      target: 'vercel',
      source: source || 'github_public',
      sourceDetail: repoUrl || path.basename(sourcePath || ''),
      domain: vercelRes.domain || fullDomain,
      url: vercelRes.url || `https://${fullDomain}`,
      cnameTarget: vercelRes.cnameTarget,
      dnsStatus: 'pending',
      status: 'provisioning_dns',
      deployedAt: vercelRes.deployedAt || new Date().toISOString(),
    };
  } else if (!existing && target === 'render') {
    const renderRes = await depRender.deploy(
      {
        projectName: sanitizedName,
        subdomain: effectiveSubdomain,
        repoUrl,
      },
      config
    );

    deployResult = {
      id: sanitizedName,
      name: sanitizedName,
      target: 'render',
      serviceId: renderRes.serviceId,
      source: 'github_public',
      sourceDetail: repoUrl,
      domain: renderRes.domain || fullDomain,
      url: renderRes.url || `https://${fullDomain}`,
      cnameTarget: renderRes.cnameTarget,
      dnsStatus: 'pending',
      status: 'provisioning_dns',
      deployedAt: renderRes.deployedAt || new Date().toISOString(),
    };
  }

  // Persist the origin before provisioning DNS so a failed API call can be retried.
  deployResult.dnsOwnershipTag ||= `assistant-bot:${crypto.randomUUID()}`;
  if (selectedNode && !deployResult.nodeId) deployResult.nodeId = selectedNode.id;
  if (recoveredDnsId) deployResult.dnsRecordId = recoveredDnsId;
  if (existingIdx >= 0) {
    registry[existingIdx] = deployResult;
  } else {
    registry.push(deployResult);
  }
  await saveRegistry(registryPath, registry);

  const dnsConfirmed = ['failed_readiness', 'provisioning_readiness'].includes(deployResult.status) &&
    deployResult.dnsStatus === 'provisioned' && deployResult.dnsRecordId &&
    (recoveredDnsId || typeof depCloudflare.findDnsRecord !== 'function');
  try {
    let dnsRes;
    if (dnsConfirmed) {
      dnsRes = { ok: true, recordId: deployResult.dnsRecordId };
    } else if (target === 'vps') {
      dnsRes = await depCloudflare.upsertARecord({
        subdomain: effectiveSubdomain,
        ip: vpsIp,
        proxied: true,
        ownedRecordId: deployResult.dnsRecordId,
        ownershipTag: deployResult.dnsOwnershipTag,
      }, config);
    } else {
      dnsRes = await depCloudflare.upsertCnameRecord({
        subdomain: effectiveSubdomain,
        targetCname: deployResult.cnameTarget,
        proxied: false,
        ownedRecordId: deployResult.dnsRecordId,
        ownershipTag: deployResult.dnsOwnershipTag,
      }, config);
    }
    if (!dnsRes?.ok || !dnsRes.recordId) throw new Error('Cloudflare did not confirm a DNS record ID');
    deployResult.dnsRecordId = dnsRes.recordId;
    deployResult.dnsRecordType = target === 'vps' ? 'A' : 'CNAME';
    deployResult.dnsStatus = 'provisioned';
    deployResult.status = 'provisioning_readiness';
  } catch (error) {
    deployResult.dnsStatus = 'failed';
    deployResult.status = 'failed_dns';
    deployResult.lastError = error.message;
    await saveRegistry(registryPath, registry);
    throw error;
  }
  await saveRegistry(registryPath, registry);

  try {
    const status = await (deps.getPublicStatus || getPublicStatus)(`https://${fullDomain}/`);
    if (status < 200 || status >= 400) throw new Error(`Site returned HTTP ${status}`);
    deployResult.status = 'online';
    delete deployResult.lastError;
  } catch (error) {
    deployResult.status = 'failed_readiness';
    deployResult.lastError = error.message;
    await saveRegistry(registryPath, registry);
    throw new Error(`DNS is configured, but site readiness has not been confirmed: ${error.message}`);
  }
  await saveRegistry(registryPath, registry);
  return { ok: true, deployment: deployResult };
}

async function undeployUnlocked(projectName, config, deps = {}) {
  const depSandbox = deps.sandbox || sandbox;
  const depVercel = deps.vercel || vercel;
  const depRender = deps.render || render;
  const depCloudflare = deps.cloudflare || cloudflare;
  const depNodeManager = deps.nodeManager || nodeManager;
  const depNodeClient = deps.nodeClient || nodeClient;

  if (!projectName || typeof projectName !== 'string') throw new Error('Project name is required');
  const targetId = projectName.toLowerCase().trim();
  const registryPath = config.deployRegistryPath || path.resolve(process.cwd(), 'data/deployments.json');
  const registry = await loadRegistry(registryPath);
  const found = registry.find(
    (d) => d.name === targetId || d.id === targetId || d.domain === targetId || d.domain?.startsWith(`${targetId}.`)
  );

  if (!found) {
    const local = config.webDeployDir && typeof depSandbox.listDeployments === 'function'
      ? (await depSandbox.listDeployments(config.webDeployDir)).find((item) => item.name === targetId)
      : null;
    if (!local) throw new Error(`Deployment ${targetId} is not in the registry`);
    if (!depCloudflare.isEnabled(config) || typeof depCloudflare.findDnsRecord !== 'function') {
      throw new Error('Cloudflare lookup is required before removing a legacy VPS deployment');
    }
    const legacyDomain = depCloudflare.resolveFullDomain(local.domain || targetId, config.baseDomain || 'thienhn.io.vn');
    if (await depCloudflare.findDnsRecord(legacyDomain, null, config)) {
      throw new Error(`Legacy deployment ${targetId} has an unowned DNS record; reconcile it before removal`);
    }
    const removal = await depSandbox.removeProject(targetId, config);
    if (!removal?.ok) throw new Error(`Could not remove legacy VPS origin for ${targetId}`);
    return { ok: true, name: targetId, target: 'vps', dnsDeleted: false };
  }
  const target = found.target;
  const actualName = found.name;
  if (found.status === 'origin_review_required') {
    throw new Error('Check the Worker files and Nginx configuration before clearing the origin reservation');
  }
  if (depCloudflare.isEnabled(config) && !found.dnsRecordId) {
    const incomplete = ['failed_origin', 'failed_dns', 'cleanup_pending'].includes(found.status);
    const dnsRecord = incomplete && typeof depCloudflare.findDnsRecord === 'function'
      ? await depCloudflare.findDnsRecord(found.domain, null, config)
      : null;
    const expectedType = target === 'vps' ? 'A' : 'CNAME';
    if (dnsRecord && found.dnsOwnershipTag && dnsRecord.comment === found.dnsOwnershipTag && dnsRecord.type === expectedType) {
      found.dnsRecordId = dnsRecord.id;
      found.dnsRecordType = expectedType;
      await saveRegistry(registryPath, registry);
    } else if (!incomplete || dnsRecord || typeof depCloudflare.findDnsRecord !== 'function') {
      throw new Error(`Deployment ${actualName} has no owned DNS record ID; reconcile legacy DNS before removal`);
    }
  }
  if (found.dnsRecordId && !depCloudflare.isEnabled(config)) {
    throw new Error('Cloudflare credentials are required to remove an owned DNS record');
  }

  let dnsDeleted = false;
  try {
    let originRes;
    if (found.safeRetry && found.status === 'failed_origin') {
      originRes = { ok: true };
    } else if (target === 'vps') {
      const nodeId = found.nodeId || 'gcp-master';
      const node = await depNodeManager.getNode(nodeId, config);
      if (!node && nodeId !== 'gcp-master') {
        throw new Error(`Node '${nodeId}' not found for deployment ${actualName}`);
      }
      if (node && !node.isLocal) {
        originRes = await depNodeClient.undeploy(node, actualName, deps.client || axios);
      } else {
        originRes = await depSandbox.removeProject(actualName, config);
      }
    }
    else if (target === 'vercel') originRes = await depVercel.remove(actualName, config);
    else if (target === 'render') originRes = await depRender.remove(found.serviceId || actualName, config);
    else throw new Error(`Unknown deployment target ${target}`);
    if (!originRes?.ok) throw new Error(`Could not remove ${target} origin for ${actualName}`);

    if (found.dnsRecordId) {
      const dnsRes = await depCloudflare.deleteDnsRecord({
        subdomain: found.domain,
        type: found.dnsRecordType || (target === 'vps' ? 'A' : 'CNAME'),
        recordId: found.dnsRecordId,
      }, config);
      if (!dnsRes?.ok) throw new Error(`Could not remove DNS for ${found.domain}`);
      dnsDeleted = dnsRes.deleted === true;
    }
  } catch (error) {
    found.status = 'cleanup_pending';
    found.lastError = error.message;
    await saveRegistry(registryPath, registry);
    throw error;
  }

  await saveRegistry(registryPath, registry.filter((item) => item !== found));
  return { ok: true, name: actualName, target, dnsDeleted };
}

async function deploy(input, config, deps = {}) {
  const registryPath = config.deployRegistryPath || path.resolve(process.cwd(), 'data/deployments.json');
  return withRegistryLock(registryPath, () => deployUnlocked(input, config, deps));
}

function canRetryDeployment(deployment) {
  return ['failed_dns', 'provisioning_dns', 'failed_readiness', 'provisioning_readiness'].includes(deployment.status);
}

async function retryDeployment(name, config, deps = {}) {
  const registryPath = config.deployRegistryPath || path.resolve(process.cwd(), 'data/deployments.json');
  return withRegistryLock(registryPath, async () => {
    const deployment = (await loadRegistry(registryPath)).find(item => item.name === name);
    if (!deployment || !canRetryDeployment(deployment)) {
      throw new Error('Only deployments with a confirmed origin can be retried here');
    }
    const baseDomain = config.baseDomain || 'thienhn.io.vn';
    const suffix = `.${baseDomain}`;
    if (!deployment.domain?.endsWith(suffix)) throw new Error('Deployment has an unexpected domain');
    return deployUnlocked({
      projectName: deployment.name,
      target: deployment.target,
      nodeId: deployment.nodeId,
      subdomain: deployment.domain.slice(0, -suffix.length),
    }, config, deps);
  });
}

async function changeRelease(name, zipName, config, deps = {}) {
  const registryPath = config.deployRegistryPath || path.resolve(process.cwd(), 'data/deployments.json');
  return withRegistryLock(registryPath, async () => {
    const registry = await loadRegistry(registryPath);
    const item = registry.find(entry => entry.name === name);
    if (item?.target !== 'vps' || item.type !== 'static' || item.status !== 'online' || !item.dnsRecordId) {
      throw new Error('Release changes require an online managed static VPS deployment');
    }
    const cloud = deps.cloudflare || cloudflare;
    const record = await cloud.findDnsRecord(item.domain, null, config);
    if (record?.id !== item.dnsRecordId || record.type !== 'A') throw new Error('Owned DNS record could not be confirmed');
    const node = await (deps.nodeManager || nodeManager).getNode(item.nodeId || 'gcp-master', config);
    if (!node) throw new Error('Deployment target node is unavailable');
    const expectedIp = node.isLocal && (!node.ip || node.ip === '127.0.0.1')
      ? await getVpsPublicIp(config, deps.client || axios)
      : node.ip;
    if (record.content !== expectedIp) throw new Error('The owned DNS record points to a different origin');
    let archive = null;
    if (zipName !== null) {
      if (typeof zipName !== 'string' || !/^[a-z0-9][a-z0-9._-]*\.zip$/i.test(zipName)) throw new Error('Specify an uploaded ZIP filename');
      const file = path.join(config.uploadDir, zipName);
      const entry = await fs.lstat(file);
      if (!entry.isFile() || entry.size > MAX_ARCHIVE_BYTES) throw new Error('ZIP is missing or exceeds the upload limit');
      archive = node.isLocal ? file : await fs.readFile(file);
    }
    const switchOrigin = artifact => node.isLocal
      ? (deps.releaseProject || releaseProject)(artifact, name, item.domain, config)
      : (deps.nodeClient || nodeClient).release(node, item, artifact);
    item.status = 'provisioning_release';
    await saveRegistry(registryPath, registry);
    let result;
    try {
      result = await switchOrigin(archive);
      if (!result?.ok) throw Object.assign(new Error('Release change was not confirmed by the origin'), { uncertain: true });
    } catch (error) {
      item.status = error.uncertain ? 'origin_review_required' : 'online';
      item.lastError = error.message;
      await saveRegistry(registryPath, registry);
      throw error;
    }
    const finish = accept => node.isLocal
      ? (deps.finalizeRelease || finalizeRelease)(name, result.token, accept, config)
      : (deps.nodeClient || nodeClient).finalizeRelease(node, name, result.token, accept);
    try {
      await (deps.checkPublicRelease || checkPublicRelease)(item.domain, result.token);
    } catch (error) {
      try {
        const reverted = await finish(false);
        if (!reverted?.ok) throw new Error('Origin rollback was not confirmed');
      } catch (rollbackError) {
        item.status = 'origin_review_required';
        item.lastError = rollbackError.message;
        await saveRegistry(registryPath, registry);
        throw new Error('Public readiness and rollback failed. Check the origin before trying again.');
      }
      item.status = 'online';
      item.lastError = `Public HTTPS check failed. Switched back to the prior release: ${error.message}`;
      await saveRegistry(registryPath, registry);
      throw new Error(item.lastError);
    }
    try {
      const finished = await finish(true);
      if (!finished?.ok) throw new Error('Origin did not acknowledge the verified release');
    } catch (error) {
      item.status = 'origin_review_required';
      item.lastError = error.message;
      await saveRegistry(registryPath, registry);
      throw error;
    }
    const previous = { source: item.source, sourceDetail: item.sourceDetail, revision: item.revision };
    if (zipName) {
      Object.assign(item, { source: 'zip_upload', sourceDetail: zipName, revision: null });
    } else if (item.previousReleaseSource) {
      Object.assign(item, item.previousReleaseSource);
    }
    item.previousReleaseSource = previous;
    item.hasPreviousRelease = true;
    item.status = 'online';
    delete item.lastError;
    item.deployedAt = new Date().toISOString();
    await saveRegistry(registryPath, registry);
    return { ok: true, deployment: item };
  });
}

async function undeploy(projectName, config, deps = {}) {
  const registryPath = config.deployRegistryPath || path.resolve(process.cwd(), 'data/deployments.json');
  return withRegistryLock(registryPath, () => undeployUnlocked(projectName, config, deps));
}

module.exports = {
  getVpsPublicIp,
  getActiveTargets,
  getValidTargetsForSource,
  loadRegistry,
  saveRegistry,
  listAllDeployments,
  resolveAvailableSubdomain,
  deploy,
  canRetryDeployment,
  retryDeployment,
  changeRelease,
  undeploy,
};
