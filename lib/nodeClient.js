const axios = require('axios');

function resolveAgentUrl(node) {
  if (node.agentUrl) return node.agentUrl.replace(/\/+$/, '');
  const port = node.port || 3001;
  return `http://${node.ip}:${port}`;
}

function resolveSecret(secret) {
  if (typeof secret === 'string' && secret.startsWith('env:')) {
    const varName = secret.slice(4).trim();
    return process.env[varName] || '';
  }
  return secret || process.env.NODE_AGENT_SECRET || '';
}

function throwAgentError(error) {
  const reason = error.response?.data?.error;
  if (typeof reason === 'string' && reason.trim()) {
    const status = error.response.status;
    const code = error.response.data.code;
    const mapped = (status === 409 && code === 'ORIGIN_EXISTS') || (status === 422 && code === 'INVALID_ARCHIVE');
    throw Object.assign(new Error(reason), { code: mapped ? code : undefined });
  }
  throw error;
}

async function getMetrics(node, client = axios) {
  const url = `${resolveAgentUrl(node)}/api/metrics`;
  try {
    const res = await client.get(url, {
      headers: { 'X-Agent-Secret': resolveSecret(node.secret) },
      timeout: 5000,
    });
    return res.data;
  } catch (err) {
    return { ok: false, error: err.message, status: 'offline' };
  }
}

async function deploy(node, { projectName, subdomain, zipBuffer }, client = axios) {
  const url = `${resolveAgentUrl(node)}/api/deploy`;
  try {
    const res = await client.post(url, zipBuffer, {
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Agent-Secret': resolveSecret(node.secret),
        'x-project-name': projectName,
        'x-subdomain': subdomain || projectName,
      },
      timeout: 60000,
    });
    return res.data;
  } catch (err) {
    throwAgentError(err);
  }
}

async function undeploy(node, projectName, client = axios) {
  const url = `${resolveAgentUrl(node)}/api/undeploy`;
  try {
    const res = await client.post(url, { projectName }, {
      headers: {
        'Content-Type': 'application/json',
        'X-Agent-Secret': resolveSecret(node.secret),
      },
      timeout: 15000,
    });
    return res.data;
  } catch (err) {
    throwAgentError(err);
  }
}

async function release(node, { name, domain }, archive, client = axios) {
  try {
    const response = await client.post(resolveAgentUrl(node) + (archive ? '/api/redeploy' : '/api/rollback'), archive || {}, {
      headers: {
        'X-Agent-Secret': resolveSecret(node.secret),
        'Content-Type': 'application/octet-stream',
        'x-project-name': name,
        'x-project-domain': domain,
      },
      timeout: 120000,
    });
    return response.data;
  } catch (error) {
    if (!error.response || error.response.status >= 500) {
      throw Object.assign(new Error('Worker release result is uncertain'), { uncertain: true });
    }
    throwAgentError(error);
  }
}

async function update(node, revision, client = axios) {
  const url = `${resolveAgentUrl(node)}/api/update`;
  const res = await client.post(url, { revision }, {
    headers: {
      'Content-Type': 'application/json',
      'X-Agent-Secret': resolveSecret(node.secret),
    },
    timeout: 30000,
  });
  return res.data;
}

function updateStatus(node, client = axios) {
  return requestNode(node, 'GET', '/api/update/status', null, 5000, client);
}

function finalizeRelease(node, name, token, accept, client = axios) {
  return requestNode(node, 'POST', '/api/release/confirm', { name, token, accept }, 20000, client);
}

async function requestNode(node, method, endpoint, body, timeout, client) {
  const url = `${resolveAgentUrl(node)}${endpoint}`;
  const options = { headers: { 'X-Agent-Secret': resolveSecret(node.secret) }, timeout };
  try {
    const response = method === 'GET'
      ? await client.get(url, options)
      : await client.post(url, body, { ...options, headers: { ...options.headers, 'Content-Type': 'application/json' } });
    return response.data;
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function getProcesses(node, client = axios) {
  return requestNode(node, 'GET', '/api/processes', null, 5000, client);
}

function getLogs(node, lines = 20, client = axios) {
  const count = Math.max(1, Math.min(Number(lines) || 20, 100));
  return requestNode(node, 'GET', `/api/logs?lines=${count}`, null, 8000, client);
}

function cleanCache(node, client = axios) {
  return requestNode(node, 'POST', '/api/cleancache', {}, 30000, client);
}

function restartAgent(node, client = axios) {
  return requestNode(node, 'POST', '/api/restart', {}, 5000, client);
}

function execCommand(node, command, client = axios) {
  return requestNode(node, 'POST', '/api/exec', { command }, 15000, client);
}


module.exports = {
  resolveAgentUrl,
  getMetrics,
  deploy,
  undeploy,
  release,
  finalizeRelease,
  update,
  updateStatus,
  getProcesses,
  getLogs,
  cleanCache,
  restartAgent,
  execCommand,
};
