// SuperSync REST calls over fetch (the plugin runtime's documented transport).
'use strict';

function SyncError(message, code, status) {
  var err = new Error(message);
  err.code = code;
  err.status = status;
  return err;
}

// setTimeout is blocked in the plugin sandbox. AbortSignal.timeout works where
// the engine has it (Android); elsewhere the host's request limit applies.
function timeoutSignal(ms) {
  return typeof AbortSignal === 'function' && AbortSignal.timeout ? AbortSignal.timeout(ms) : undefined;
}

function createApi(config, fetchFn) {
  var base = String(config.baseUrl || 'https://sync.super-productivity.com').replace(/\/+$/, '');

  async function request(method, path, body, timeoutMs) {
    var res, text;
    try {
      res = await fetchFn(base + path, {
        method: method,
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + config.token },
        body: body ? JSON.stringify(body) : undefined,
        signal: timeoutSignal(timeoutMs)
      });
      text = await res.text();
    } catch (e) {
      // No status: a transport failure, safe to queue and retry.
      // NotAllowedError: the user has not granted the network permission.
      if (e.name === 'NotAllowedError') {
        throw SyncError('Network access is not allowed: turn on the plugin\'s permissions in the Pebble app', 'PERMISSION_DENIED', 403);
      }
      throw SyncError(e.message || 'Network error', 'NETWORK');
    }
    var data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
    if (res.status === 401 || res.status === 403) {
      throw SyncError('SuperSync rejected the access token', 'AUTH_REQUIRED', res.status);
    }
    if (res.status === 429) throw SyncError('SuperSync rate limit hit, try again shortly', 'RATE_LIMITED', 429);
    if (!res.ok) throw SyncError('SuperSync ' + res.status + ' ' + ((data && data.error) || path), 'HTTP', res.status);
    if (!data) throw SyncError('SuperSync sent an unreadable response', 'HTTP', res.status);
    return data;
  }

  return {
    download: function (sinceSeq, limit, timeoutMs) {
      return request('GET', '/api/sync/ops?sinceSeq=' + sinceSeq + '&limit=' + limit, null, timeoutMs);
    },
    upload: function (ops, clientId, lastKnownServerSeq, timeoutMs) {
      return request('POST', '/api/sync/ops',
        { ops: ops, clientId: clientId, lastKnownServerSeq: lastKnownServerSeq }, timeoutMs);
    }
  };
}

module.exports = { createApi: createApi, SyncError: SyncError };
