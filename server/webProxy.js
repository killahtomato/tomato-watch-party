import { isIP } from 'net';
import { lookup } from 'dns/promises';
import { once } from 'events';
import { issueStreamToken, verifyStreamToken } from './auth.js';
import { logger } from './logger.js';

const AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const FETCH_TIMEOUT_MS = Number(process.env.WEB_PROXY_TIMEOUT_MS || 60000);
const FETCH_RETRIES = Math.max(0, Number(process.env.WEB_PROXY_RETRIES ?? 2) || 0);
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
const MAX_PLAYLIST_BYTES = 5 * 1024 * 1024;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchWithRetry(current, headers) {
  let lastError;
  for (let attempt = 0; attempt <= FETCH_RETRIES; attempt++) {
    try {
      const response = await fetch(current, {
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (RETRYABLE_STATUS.has(response.status) && attempt < FETCH_RETRIES) {
        try { response.body?.cancel(); } catch {}
        await sleep(400 * (attempt + 1));
        continue;
      }
      return response;
    } catch (err) {
      lastError = err;
      if (attempt < FETCH_RETRIES) await sleep(400 * (attempt + 1));
    }
  }
  throw lastError;
}

function sendError(res, status, message) {
  if (res.headersSent) return;
  res.status(status).json({ error: message });
}

function normalizeHostname(hostname) {
  let value = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  const mapped = value.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return mapped[1];
  const mappedHex = value.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mappedHex) {
    const high = parseInt(mappedHex[1], 16);
    const low = parseInt(mappedHex[2], 16);
    return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
  }
  return value;
}

function isBlockedHost(hostname) {
  const value = normalizeHostname(hostname);
  if (!value) return true;
  if (value === 'localhost' || value.endsWith('.localhost') || value === '0.0.0.0') return true;
  const literal = value;
  const version = isIP(literal);
  if (version === 4) {
    const [a, b] = literal.split('.').map(Number);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 192 && b === 0) return true;
    return false;
  }
  if (version === 6) {
    if (literal === '::' || literal === '::1') return true;
    const head = literal.split(':')[0].toLowerCase();
    return head.startsWith('fc') || head.startsWith('fd')
      || head.startsWith('fe8') || head.startsWith('fe9')
      || head.startsWith('fea') || head.startsWith('feb');
  }
  return false;
}

async function isPublicHostname(hostname) {
  if (['1', 'true'].includes(String(process.env.WEB_PROXY_ALLOW_PRIVATE || '').toLowerCase())) {
    return true;
  }
  const value = normalizeHostname(hostname);
  if (!value) return false;
  if (isBlockedHost(value)) return false;
  if (isIP(value)) return true;
  try {
    const records = await lookup(value, { all: true });
    if (!records.length) return false;
    return records.every((record) => !isBlockedHost(record.address));
  } catch {
    return false;
  }
}

function resolveUri(uri, baseUrl) {
  try {
    const url = new URL(uri, baseUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.toString();
  } catch {
    return null;
  }
}

function proxyUrlFor(absUrl, token) {
  return `/api/web/stream?token=${encodeURIComponent(token)}&url=${encodeURIComponent(absUrl)}`;
}

function splitLines(text) {
  return text.split('\n').map(line => line.replace(/\r$/, ''));
}

function collectHosts(lines, baseUrl, baseHosts) {
  const hosts = new Set(baseHosts);
  for (const line of lines) {
    if (line.startsWith('#')) {
      for (const match of line.matchAll(/URI="([^"]*)"/g)) {
        const abs = resolveUri(match[1], baseUrl);
        if (abs) {
          try { hosts.add(new URL(abs).hostname); } catch {}
        }
      }
    } else if (line.trim() !== '') {
      const abs = resolveUri(line.trim(), baseUrl);
      if (abs) {
        try { hosts.add(new URL(abs).hostname); } catch {}
      }
    }
  }
  return hosts;
}

function rewriteLines(lines, baseUrl, token) {
  return lines.map((line) => {
    if (line.startsWith('#')) {
      return line.replace(/URI="([^"]*)"/g, (_match, uri) => {
        const abs = resolveUri(uri, baseUrl);
        return `URI="${abs ? proxyUrlFor(abs, token) : uri}"`;
      });
    }
    if (line.trim() === '') return line;
    const abs = resolveUri(line.trim(), baseUrl);
    return abs ? proxyUrlFor(abs, token) : line;
  });
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 6;

export async function fetchUpstream(url, decoded, range) {
  const headers = { 'User-Agent': AGENT, 'Accept': '*/*' };
  if (decoded.referrer) headers.Referer = decoded.referrer;
  if (decoded.origin) headers.Origin = decoded.origin;
  if (range) headers.Range = range;

  let current = url;
  for (let hop = 0; hop < MAX_REDIRECTS; hop++) {
    const currentUrl = new URL(current);
    if (!(await isPublicHostname(currentUrl.hostname))) {
      throw new Error('target host is not allowed');
    }
    const response = await fetchWithRetry(current, headers);
    if (!REDIRECT_STATUSES.has(response.status)) return response;

    const location = response.headers.get('location');
    if (!location) return response;
    let next;
    try {
      next = new URL(location, current);
    } catch {
      return response;
    }
    if (next.protocol !== 'http:' && next.protocol !== 'https:') return response;
    if (isBlockedHost(next.hostname)) {
      try { response.body?.cancel(); } catch {}
      throw new Error('redirect host is not allowed');
    }
    if (!decoded.hosts.includes(next.hostname)) {
      try { response.body?.cancel(); } catch {}
      throw new Error('redirect host is not allowed');
    }
    if (!(await isPublicHostname(next.hostname))) {
      try { response.body?.cancel(); } catch {}
      throw new Error('redirect host is not allowed');
    }
    try { response.body?.cancel(); } catch {}
    current = next.toString();
  }
  throw new Error('too many redirects');
}

export function streamHost(url) {
  try {
    const parsed = new URL(String(url));
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.hostname;
  } catch {
    return null;
  }
}

export function buildStreamProxyUrl(url, { hosts, referrer = '', origin = '' }) {
  const token = issueStreamToken({ hosts, referrer, origin });
  return `/api/web/stream?token=${encodeURIComponent(token)}&url=${encodeURIComponent(url)}`;
}

export async function handleWebStream(req, res) {
  const token = String(req.query.token || '');
  const target = String(req.query.url || '');
  if (!token || !target) return sendError(res, 400, 'missing token or url');

  const decoded = verifyStreamToken(token);
  if (!decoded) return sendError(res, 401, 'invalid or expired token');

  let url;
  try {
    url = new URL(target);
  } catch {
    return sendError(res, 400, 'invalid url');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return sendError(res, 400, 'unsupported protocol');
  }
  if (isBlockedHost(url.hostname) || !decoded.hosts.includes(url.hostname)) {
    return sendError(res, 403, 'host not allowed');
  }
  if (!(await isPublicHostname(url.hostname))) {
    return sendError(res, 403, 'host not allowed');
  }

  let upstream;
  try {
    upstream = await fetchUpstream(url.toString(), decoded, req.headers.range);
  } catch (err) {
    logger.warn(`web proxy fetch failed for ${url.hostname}: ${err.message}`);
    return sendError(res, 504, 'upstream request failed');
  }

  if (!upstream.ok) {
    return sendError(res, upstream.status === 404 ? 404 : 502, 'upstream error');
  }

  const contentType = upstream.headers.get('content-type') || '';
  if (/mpegurl|m3u8/i.test(contentType)) {
    let text;
    try {
      text = await upstream.text();
    } catch {
      return sendError(res, 502, 'upstream read failed');
    }
    if (text.length > MAX_PLAYLIST_BYTES) return sendError(res, 502, 'playlist too large');
    const lines = splitLines(text);
    const hosts = collectHosts(lines, url.toString(), decoded.hosts);
    const playlistToken = issueStreamToken({
      hosts: [...hosts],
      referrer: decoded.referrer,
      origin: decoded.origin,
    });
    const rewritten = rewriteLines(lines, url.toString(), playlistToken).join('\n');
    res.status(200);
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.setHeader('Cache-Control', 'no-store');
    return res.end(rewritten);
  }

  res.status(upstream.status);
  for (const name of ['content-type', 'content-length', 'accept-ranges', 'content-range', 'etag', 'last-modified']) {
    const value = upstream.headers.get(name);
    if (value != null) res.setHeader(name, value);
  }
  if (!res.hasHeader('Content-Type')) res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Cache-Control', 'no-store');

  try {
    if (!upstream.body) return res.end();
    for await (const chunk of upstream.body) {
      if (!res.write(chunk)) await once(res, 'drain');
    }
  } catch (err) {
    logger.warn(`web proxy stream error for ${url.hostname}: ${err.message}`);
    try { upstream.body?.destroy?.(); } catch {}
  } finally {
    res.end();
  }
}
