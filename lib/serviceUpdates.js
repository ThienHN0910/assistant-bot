const { setTimeout: delay } = require('node:timers/promises');
const serviceRelease = require('../agent/serviceRelease');
const nodeManager = require('./nodeManager');
const nodeClient = require('./nodeClient');

let executing = false;
let batch = null;

async function targets(target, config, manager) {
  const nodes = await manager.getNodes(config);
  if (!target || target === 'local') {
    return [nodes.find(node => node.isLocal) || { id: 'gcp-master', isLocal: true }];
  }
  if (target === 'all') {
    if (!nodes.length) throw new Error('No update targets are registered');
    return [...nodes.filter(node => !node.isLocal), ...nodes.filter(node => node.isLocal)];
  }
  const selected = nodes.find(node => node.id === target);
  if (!selected) throw new Error('Update target does not exist');
  return [selected];
}

async function startUpdate(target, revision, config, deps = {}) {
  const run = await prepareUpdate(target, revision, config, deps);
  return run();
}

async function queueUpdate(target, revision, config, deps = {}) {
  const run = await prepareUpdate(target, revision, config, deps);
  void run().catch(() => {});
  return [{ node: target || 'local', revision, status: 'coordinating' }];
}

async function prepareUpdate(target, revision, config, deps) {
  if (executing) throw new Error('An update is in progress');
  executing = true;
  try {
    const service = deps.serviceRelease || serviceRelease;
    const client = deps.nodeClient || nodeClient;
    const nodes = await targets(target, config, deps.nodeManager || nodeManager);
    if (!/^[a-f0-9]{40}$/.test(revision) || await service.verifiedRevision() !== revision) {
      throw new Error('Confirm the latest CI-verified commit before updating');
    }
    batch = { node: target || 'local', revision, status: 'coordinating' };
    return async () => {
      try {
        const results = await runUpdate(nodes, revision, service, client, deps.delay || delay);
        batch = { ...batch, status: 'dispatched' };
        return results;
      } catch (error) {
        batch = { ...batch, status: 'stopped', message: error.message };
        throw error;
      } finally {
        executing = false;
      }
    };
  } catch (error) {
    executing = false;
    throw error;
  }
}

async function runUpdate(nodes, revision, service, client, pause) {
  const results = [];
  for (const node of nodes) {
    if (node.isLocal) {
      results.push({ node: node.id, ...await service.queueUpdate('master', revision) });
      continue;
    }
    const queued = await client.update(node, revision);
    if (!queued.ok || queued.update?.revision !== revision) throw new Error(`Worker ${node.id} did not acknowledge the exact commit`);
    let healthy = false;
    for (let attempt = 0; attempt < 60; attempt++) {
      const status = await client.updateStatus(node);
      if (status.revision === revision && status.status === 'healthy') {
        results.push({ node: node.id, ...status });
        healthy = true;
        break;
      }
      if (status.revision === revision && ['failed', 'rolled_back', 'recovery_required'].includes(status.status)) {
        throw new Error(`Worker ${node.id}: ${status.status}`);
      }
      await pause(3000);
    }
    if (!healthy) throw new Error(`Worker ${node.id} did not confirm a healthy update`);
  }
  return results;
}

async function getUpdateStatus(target, config, deps = {}) {
  const nodes = await targets(target, config, deps.nodeManager || nodeManager);
  const service = deps.serviceRelease || serviceRelease;
  const client = deps.nodeClient || nodeClient;
  const results = await Promise.all(nodes.map(async node => ({
    node: node.id,
    ...await (node.isLocal ? service.updateStatus() : client.updateStatus(node)),
  })));
  if (batch?.node === (target || 'local') && ['coordinating', 'stopped'].includes(batch.status)) results.unshift(batch);
  return results;
}

module.exports = { startUpdate, queueUpdate, getUpdateStatus, verifiedRevision: serviceRelease.verifiedRevision };
