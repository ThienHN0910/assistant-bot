const dns = require('node:dns');
const https = require('node:https');
const ipaddr = require('ipaddr.js');

function lookupPublicAddress(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error);
    if (!addresses.length || addresses.some(({ address }) => ipaddr.process(address).range() !== 'unicast')) {
      return callback(new Error('Host must resolve to public addresses'));
    }
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
}

function publicWebUrl(input) {
  const url = new URL(input);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!['http:', 'https:'].includes(url.protocol) || url.port || url.username || url.password ||
      (ipaddr.isValid(host) && ipaddr.process(host).range() !== 'unicast')) {
    throw new Error('URL phải dùng HTTP(S), địa chỉ public và không chứa thông tin đăng nhập');
  }
  return url;
}

function getPublicStatus(input, timeout = 5000) {
  const url = publicWebUrl(input);
  if (url.protocol !== 'https:') throw new Error('Deployment readiness requires HTTPS');
  return new Promise((resolve, reject) => {
    const request = https.get(url, { lookup: lookupPublicAddress, agent: false, signal: AbortSignal.timeout(timeout) }, response => {
      resolve(response.statusCode);
      response.destroy();
    });
    request.on('error', reject);
  });
}

function checkPublicRelease(domain, token) {
  if (!/^[a-f0-9-]{36}$/.test(token)) throw new Error('Invalid release verification token');
  const url = publicWebUrl(`https://${domain}/assistant-release-${token}.txt`);
  return new Promise((resolve, reject) => {
    const request = https.get(url, {
      lookup: lookupPublicAddress, agent: false, signal: AbortSignal.timeout(7000),
      headers: { 'Cache-Control': 'no-cache' },
    }, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', data => {
        body += data;
        if (body.length > token.length) response.destroy(new Error('Unexpected public release response'));
      });
      response.on('error', reject);
      response.on('end', () => {
        if (response.statusCode === 200 && body === token) resolve();
        else reject(new Error('Public site did not serve the expected release'));
      });
    });
    request.on('error', reject);
  });
}

module.exports = { getPublicStatus, lookupPublicAddress, publicWebUrl, checkPublicRelease };
