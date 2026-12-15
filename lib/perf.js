const http = require('http');
const https = require('https');
const axios = require('axios');
const { formatFileSize } = require('../config/utils');
const { lookupPublicAddress, publicWebUrl } = require('./publicHttp');

function measureRequest(url, signal) {
  return new Promise((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : http;
    const startTime = process.hrtime.bigint();
    let dnsTime = null;
    let connectTime = null;
    let ttfbTime = null;
    let totalBytes = 0;

    const req = client.get(url, { lookup: lookupPublicAddress, agent: false, signal }, (res) => {
      ttfbTime = process.hrtime.bigint();

      res.on('error', reject);
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        resolve({ redirect: res.headers.location });
        res.destroy();
        return;
      }
      res.on('data', (chunk) => {
        totalBytes += chunk.length;
        if (totalBytes > 10 * 1024 * 1024) res.destroy(new Error('HTTP response exceeds 10 MiB'));
      });

      res.on('end', () => {
        const endTime = process.hrtime.bigint();
        const dnsMs = dnsTime ? Math.round(Number(dnsTime - startTime) / 1e6) : 0;
        const connectMs = connectTime && dnsTime ? Math.max(0, Math.round(Number(connectTime - dnsTime) / 1e6)) : 0;
        const ttfbMs = ttfbTime ? Math.round(Number(ttfbTime - startTime) / 1e6) : 0;
        const totalMs = Math.round(Number(endTime - startTime) / 1e6);

        resolve({
          method: 'node',
          statusCode: res.statusCode || 0,
          dnsMs,
          connectMs,
          ttfbMs,
          totalMs,
          sizeBytes: totalBytes,
          sizeFormatted: formatFileSize(totalBytes),
        });
      });
    });

    req.on('socket', (socket) => {
      socket.on('lookup', () => {
        dnsTime = process.hrtime.bigint();
      });
      socket.on('connect', () => {
        connectTime = process.hrtime.bigint();
      });
    });

    req.on('error', (err) => reject(err));
  });
}

async function measureHttpLatency(targetUrl) {
  let current = publicWebUrl(targetUrl);
  const signal = AbortSignal.timeout(15000);
  for (let redirects = 0; redirects <= 4; redirects++) {
    const result = await measureRequest(current, signal);
    if (!result.redirect) return result;
    current = publicWebUrl(new URL(result.redirect, current));
  }
  throw new Error('Quá nhiều lần chuyển hướng HTTP');
}

async function fetchPageSpeedScore(targetUrl, apiKey = null) {
  try {
    const parsed = new URL(targetUrl);
    const host = parsed.hostname.toLowerCase();
    if (['localhost', '127.0.0.1', '0.0.0.0'].includes(host) || host.startsWith('192.168.') || host.startsWith('10.')) {
      return { skipped: true, reason: 'URL là địa chỉ nội bộ, Google PageSpeed không thể truy cập từ bên ngoài.' };
    }

    let apiUrl = `https://www.googleapis.com/pagespeedonline/v5/runPagespeed?url=${encodeURIComponent(targetUrl)}&strategy=mobile`;
    if (apiKey) {
      apiUrl += `&key=${apiKey}`;
    }

    const response = await axios.get(apiUrl, { timeout: 35000 });
    const data = response.data;
    const lighthouse = data?.lighthouseResult;
    const categories = lighthouse?.categories;
    const audits = lighthouse?.audits;

    const scoreRaw = categories?.performance?.score;
    const score = typeof scoreRaw === 'number' ? Math.round(scoreRaw * 100) : null;

    const fcp = audits?.['first-contentful-paint']?.displayValue || 'N/A';
    const lcp = audits?.['largest-contentful-paint']?.displayValue || 'N/A';
    const tbt = audits?.['total-blocking-time']?.displayValue || 'N/A';
    const cls = audits?.['cumulative-layout-shift']?.displayValue || 'N/A';

    return {
      ok: true,
      score,
      fcp,
      lcp,
      tbt,
      cls,
    };
  } catch (error) {
    return {
      ok: false,
      reason: error.response?.data?.error?.message || error.message || 'Không thể kết nối PageSpeed API',
    };
  }
}

module.exports = {
  measureHttpLatency,
  fetchPageSpeedScore,
};
