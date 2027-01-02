'use strict';
/*
 * ZeroAI BOSS server client for Node 18+ (BOSS project 104 feature 245): email domains, Cloudflare DNS,
 * delivery results and sending, the same calls as the PHP SDK.
 *
 * SERVER ONLY. It signs with the client secret, which must never reach a browser. The browser SDK (embed.js)
 * stays secret-free and does not load this file.
 *
 *   const { createBossServer } = require('@zeroai/boss-js-sdk/src/server.js');
 *   const boss = createBossServer({ clientId, clientSecret });
 *   await boss.emailDomains.add('example.com');
 */
const crypto = require('node:crypto');

class BossApiError extends Error {
  constructor(status, error) {
    super((error && error.message) || `BOSS API error ${status}`);
    this.status = status;
    this.code = error && error.code;
    this.details = (error && error.details) || {};
  }
}

// PHP's RFC 3986 query encoding, sorted by key: the server signs the same string.
const encode = (v) => encodeURIComponent(v).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const queryString = (query) => Object.keys(query)
  .filter((k) => query[k] !== undefined && query[k] !== null)
  .sort()
  .map((k) => `${encode(k)}=${encode(String(query[k]))}`)
  .join('&');

function createBossServer({ clientId, clientSecret, baseUrl = 'https://zeroaiboss.com/api/v2', fetch: fetchFn = globalThis.fetch } = {}) {
  if (typeof window !== 'undefined') throw new Error('boss server client must not run in a browser');
  if (!clientId || !clientSecret) throw new Error('clientId and clientSecret are required');

  async function call(method, path, { query = {}, body, idempotencyKey } = {}) {
    const write = method !== 'GET';
    const raw = write ? JSON.stringify(body || {}) : '';
    const qs = queryString(query);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const canonical = [method, path, qs, crypto.createHash('sha256').update(raw).digest('hex'), timestamp].join('\n');
    const headers = {
      'Content-Type': 'application/json',
      'X-Client-Name': 'boss-js-sdk-server',
      'X-ZeroAI-Client': clientId,
      'X-ZeroAI-Timestamp': timestamp,
      'X-ZeroAI-Signature': crypto.createHmac('sha256', clientSecret).update(canonical).digest('hex'),
    };
    if (write) headers['Idempotency-Key'] = idempotencyKey || crypto.randomUUID();
    const res = await fetchFn(baseUrl.replace(/\/$/, '') + path + (qs ? `?${qs}` : ''), { method, headers, body: write ? raw : undefined });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.success === false) throw new BossApiError(res.status, json.error);
    return json.data;
  }

  const seg = encodeURIComponent;
  const get = (path, query) => call('GET', path, { query });
  const send = (method, path, body, idempotencyKey) => call(method, path, { body, idempotencyKey });

  return {
    call,
    emailDomains: {
      keys: (q) => get('/email/keys', q),
      saveKeys: (data) => send('PUT', '/email/keys', data),
      testKeys: (data) => send('POST', '/email/keys/test', data),
      all: (q) => get('/email/domains', q),
      add: (domain, data) => send('POST', '/email/domains', { domain, ...data }),
      get: (domain, q) => get(`/email/domains/${seg(domain)}`, q),
      verify: (domain, data) => send('PUT', `/email/domains/${seg(domain)}/verify`, data),
      remove: (domain, data) => send('DELETE', `/email/domains/${seg(domain)}`, { confirm: domain, ...data }),
      setSender: (domain, fromEmail = '', fromName = '', data) => send('PUT', '/email/sender', { domain, from_email: fromEmail, from_name: fromName, ...data }),
      subaccounts: (q) => get('/email/subaccounts', q),
      createSubaccount: (name, data) => send('POST', '/email/subaccounts', { name, ...data }),
      suppressions: (q) => get('/email/suppressions', q),
      addSuppression: (type, address, data) => send('POST', '/email/suppressions', { type, address, ...data }),
      removeSuppression: (type, address, data) => send('DELETE', '/email/suppressions', { type, address, ...data }),
      message: (outboxId, q) => get(`/email/messages/${Number(outboxId)}`, q),
      messages: (q) => get('/email/messages', q),
      stats: (q) => get('/email/stats', q),
    },
    dns: {
      keys: (q) => get('/dns/keys', q),
      saveKey: (apiToken, data) => send('PUT', '/dns/keys', { api_token: apiToken, ...data }),
      testKey: (data) => send('POST', '/dns/keys/test', data),
      zones: (q) => get('/dns/zones', q),
      records: (zone, q) => get(`/dns/zones/${seg(zone)}/records`, q),
      createRecord: (zone, record) => send('POST', `/dns/zones/${seg(zone)}/records`, record),
      updateRecord: (zone, id, record) => send('PUT', `/dns/zones/${seg(zone)}/records/${seg(id)}`, record),
      deleteRecord: (zone, id, confirm, data) => send('DELETE', `/dns/zones/${seg(zone)}/records/${seg(id)}`, { confirm, ...data }),
      changes: (q) => get('/dns/changes', q),
      emailSetup: (domain, planId, data) => send('POST', '/dns/email-setup', { domain, ...(planId ? { plan_id: planId } : {}), ...data }),
    },
    armor: {
      validateEmail: (data) => send('POST', '/armor/email/validate', data),
      validatePhone: (data) => send('POST', '/armor/phone/validate', data),
      validateIp: (ip, data) => send('POST', '/armor/ip/validate', { ip, ...data }),
      options: () => get('/armor/options'),
      usage: () => get('/armor/usage'),
    },
    communications: {
      sendEmail: (data, idempotencyKey) => send('POST', '/communications/email', data, idempotencyKey),
    },
  };
}

module.exports = { createBossServer, BossApiError };
