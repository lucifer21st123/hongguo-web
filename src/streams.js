import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { Router } from 'express';
import { pickStream, resolvePlaybackCached, errorStatus } from './hongguo.js';

const UA =
  'Mozilla/5.0 (Linux; Android 14; 23127PN0CC Build/UKQ1.230804.001) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/119.0.6045.163 Mobile Safari/537.36';

const ffmpegState = { ok: false, checkedAt: 0 };

export function hasFfmpeg() {
  if (ffmpegState.ok) return true;
  const now = Date.now();
  if (now - ffmpegState.checkedAt < 30 * 1000) return false;
  ffmpegState.checkedAt = now;
  try {
    const r = spawnSync('ffmpeg', ['-version'], { timeout: 10000 });
    ffmpegState.ok = r.status === 0;
  } catch {
    ffmpegState.ok = false;
  }
  return ffmpegState.ok;
}

export async function streamsFor(episodeId) {
  const { playback, contentKey, contentKeyError } = await resolvePlaybackCached(episodeId);
  const sorted = pickStream(playback);
  const ffmpeg = hasFfmpeg();
  const streams = sorted.map((s, index) => {
    if (!s.protected) {
      return {
        index,
        type: 'hls',
        definition: s.definition || '',
        width: s.width || null,
        height: s.height || null,
        url: `/stream/${encodeURIComponent(episodeId)}/${index}/index.m3u8`,
        protected: false,
      };
    }
    if (ffmpeg && contentKey) {
      return {
        index,
        type: 'mp4',
        definition: s.definition || '',
        width: s.width || null,
        height: s.height || null,
        url: `/mp4/${encodeURIComponent(episodeId)}/${index}`,
        protected: true,
      };
    }
    return {
      index,
      type: 'drm',
      definition: s.definition || '',
      width: s.width || null,
      height: s.height || null,
      url: null,
      protected: true,
    };
  });
  return {
    episodeId,
    protected: !!playback.protected,
    duration: playback.duration_seconds || null,
    expiresAt: playback.expires_at || null,
    key: contentKey ? contentKey.key : null,
    keyError: contentKeyError ? contentKeyError.code : null,
    streams,
  };
}

function upstream(url, { method = 'GET', headers = {} } = {}) {
  const mod = url.startsWith('http://') ? http : https;
  return new Promise((resolve, reject) => {
    const req = mod.request(
      url,
      { method, headers: { 'user-agent': UA, 'accept-encoding': 'identity', ...headers } },
      (res) => resolve(res)
    );
    req.setTimeout(20000, () => req.destroy(new Error('upstream timeout')));
    req.on('error', reject);
    req.end();
  });
}

async function fetchText(url) {
  const res = await upstream(url);
  if (res.statusCode >= 400) {
    res.resume();
    throw new Error(`upstream ${res.statusCode}`);
  }
  const chunks = [];
  for await (const c of res) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

function rewriteMaster(text, baseUrl, selfBase) {
  return text
    .split('\n')
    .map((line) => {
      const t = line.trim();
      if (!t || t.startsWith('#')) {
        if (t.startsWith('#EXT-X-MEDIA:')) {
          return line.replace(/URI="([^"]+)"/, (_m, u) => {
            const abs = new URL(u, baseUrl).href;
            return `URI="${selfBase}/seg?u=${encodeURIComponent(abs)}"`;
          });
        }
        return line;
      }
      const abs = new URL(t, baseUrl).href;
      return `${selfBase}/index.m3u8?u=${encodeURIComponent(abs)}`;
    })
    .join('\n');
}

function rewriteMedia(text, baseUrl, selfBase) {
  return text
    .split('\n')
    .map((line) => {
      const t = line.trim();
      if (!t) return line;
      if (t.startsWith('#')) {
        if (t.startsWith('#EXT-X-KEY')) {
          return line.replace(/URI="([^"]+)"/, (_m, u) => {
            const abs = new URL(u, baseUrl).href;
            return `URI="${selfBase}/key?u=${encodeURIComponent(abs)}"`;
          });
        }
        if (t.startsWith('#EXT-X-MAP:')) {
          return line.replace(/URI="([^"]+)"/, (_m, u) => {
            const abs = new URL(u, baseUrl).href;
            return `URI="${selfBase}/seg?u=${encodeURIComponent(abs)}"`;
          });
        }
        return line;
      }
      const abs = new URL(t, baseUrl).href;
      return `${selfBase}/seg?u=${encodeURIComponent(abs)}`;
    })
    .join('\n');
}

function pipeUpstream(req, res, url, extraHeaders = {}) {
  const headers = { ...extraHeaders };
  if (req.headers.range) headers.range = req.headers.range;
  upstream(url, { headers })
    .then((up) => {
      if (up.statusCode >= 400) {
        res.status(502).end(`upstream ${up.statusCode}`);
        up.resume();
        return;
      }
      const h = {};
      for (const name of ['content-type', 'content-length', 'accept-ranges', 'etag', 'last-modified']) {
        if (up.headers[name] !== undefined) h[name] = up.headers[name];
      }
      res.writeHead(up.statusCode, h);
      up.pipe(res);
      res.on('close', () => up.destroy());
    })
    .catch((err) => {
      if (!res.headersSent) res.status(502).end(String((err && err.message) || err));
      else res.end();
    });
}

export const streamRouter = Router();

streamRouter.get('/:episodeId/:idx/index.m3u8', async (req, res) => {
  try {
    const { episodeId, idx } = req.params;
    let url;
    if (req.query.u) {
      url = String(req.query.u);
    } else {
      const { playback } = await resolvePlaybackCached(episodeId);
      const s = pickStream(playback)[Number(idx)];
      if (!s || !s.url) return res.status(404).end('stream not found');
      url = s.url;
    }
    const text = await fetchText(url);
    const selfBase = `/stream/${encodeURIComponent(episodeId)}/${Number(idx)}`;
    const isMaster = text.includes('#EXT-X-STREAM-INF');
    const body = isMaster ? rewriteMaster(text, url, selfBase) : rewriteMedia(text, url, selfBase);
    res.setHeader('content-type', 'application/vnd.apple.mpegurl');
    res.setHeader('cache-control', 'no-store');
    res.end(body);
  } catch (err) {
    if (!res.headersSent) res.status(errorStatus(err) || 500).end(String((err && err.message) || err));
    else res.end();
  }
});

streamRouter.get('/:episodeId/:idx/seg', (req, res) => {
  const url = String(req.query.u || '');
  if (!/^https?:\/\//.test(url)) return res.status(400).end('bad url');
  pipeUpstream(req, res, url);
});

streamRouter.get('/:episodeId/:idx/key', (req, res) => {
  const url = String(req.query.u || '');
  if (!/^https?:\/\//.test(url)) return res.status(400).end('bad url');
  pipeUpstream(req, res, url);
});

streamRouter.get('/:episodeId/:idx', async (req, res) => {
  try {
    const { episodeId, idx } = req.params;
    const info = await streamsFor(episodeId);
    const s = info.streams[Number(idx)];
    if (!s) return res.status(404).end('stream not found');
    if (s.type === 'hls') return res.redirect(`/stream/${encodeURIComponent(episodeId)}/${Number(idx)}/index.m3u8`);
    return res.redirect(s.url || '/');
  } catch (err) {
    res.status(errorStatus(err) || 500).end(String((err && err.message) || err));
  }
});

export const mp4Router = Router();

const DATA_DIR = process.env.DATA_DIR || './data';
const MP4_CACHE_DIR = path.resolve(DATA_DIR, 'cache', 'mp4');
const MP4_CACHE_MAX_BYTES = (Number(process.env.MP4_CACHE_GB) || 2) * 1024 * 1024 * 1024;
const inflight = new Map();

// 全局转码并发闸门：Jellyfin 扫库 ffprobe 会并发打 /mp4，避免同时起 N 个 ffmpeg 打爆 CPU/上游。
let transcodeSlots = Number(process.env.TRANSCODE_CONCURRENCY || 2);
const transcodeQueue = [];

function acquireSlot() {
  if (transcodeSlots > 0) {
    transcodeSlots--;
    return Promise.resolve();
  }
  return new Promise((resolve) => transcodeQueue.push(resolve));
}

function releaseSlot() {
  if (transcodeQueue.length) {
    transcodeQueue.shift()();
  } else {
    transcodeSlots++;
  }
}

mp4Router.get('/:episodeId', (req, res) => {
  handleMp4(req, res, 0);
});

mp4Router.get('/:episodeId/:idx', (req, res) => {
  handleMp4(req, res, Number(req.params.idx) || 0);
});

async function ensureMp4(episodeId, idx) {
  await fsp.mkdir(MP4_CACHE_DIR, { recursive: true });
  const cachePath = path.join(MP4_CACHE_DIR, `${episodeId}_${idx}.mp4`);
  try {
    const st = await fsp.stat(cachePath);
    if (st.size > 1024) return cachePath;
  } catch {}
  const key = `${episodeId}_${idx}`;
  if (inflight.has(key)) return inflight.get(key);
  const job = (async () => {
    await acquireSlot();
    try {
      const { playback, contentKey } = await resolvePlaybackCached(episodeId);
    const s = pickStream(playback)[idx];
    if (!s || !s.url) throw new Error('stream not found');
    if (!s.protected) return null;
    if (!playback.protected || !contentKey) throw new Error('no decryption key available');
    if (!hasFfmpeg()) throw new Error('ffmpeg not installed on server');
    const partPath = `${cachePath}.part`;
    const args = [
      '-loglevel', 'error',
      '-decryption_key', contentKey.key,
      '-i', s.url,
      '-c', 'copy',
      '-movflags', '+faststart',
      '-f', 'mp4',
      '-y',
      partPath,
    ];
    let stderrTail = '';
    await new Promise((resolve, reject) => {
      const ff = spawn('ffmpeg', args);
      ff.stderr.on('data', (c) => {
        stderrTail = (stderrTail + c.toString()).slice(-2000);
      });
      const watchdog = setTimeout(() => {
        ff.kill('SIGKILL');
        reject(new Error('ffmpeg timeout'));
      }, 15 * 60 * 1000);
      ff.on('error', (err) => {
        clearTimeout(watchdog);
        reject(err);
      });
      ff.on('close', (code) => {
        clearTimeout(watchdog);
        if (code === 0) resolve();
        else reject(new Error(`ffmpeg exited ${code}: ${stderrTail.slice(-400)}`));
      });
    });
      await fsp.rename(partPath, cachePath);
      scheduleCleanup();
      return cachePath;
    } finally {
      releaseSlot();
    }
  })();
  inflight.set(key, job);
  try {
    return await job;
  } finally {
    inflight.delete(key);
  }
}

let cleaning = false;
function scheduleCleanup() {
  if (cleaning) return;
  cleaning = true;
  fsp.readdir(MP4_CACHE_DIR)
    .then(async (names) => {
      const now = Date.now();
      for (const name of names) {
        if (name.endsWith('.part')) {
          try {
            const st = await fsp.stat(path.join(MP4_CACHE_DIR, name));
            if (now - st.mtimeMs > 30 * 60 * 1000) {
              await fsp.unlink(path.join(MP4_CACHE_DIR, name));
            }
          } catch {}
        }
      }
      const files = [];
      for (const name of names) {
        if (!name.endsWith('.mp4')) continue;
        try {
          const st = await fsp.stat(path.join(MP4_CACHE_DIR, name));
          files.push({ name, size: st.size, mtime: st.mtimeMs });
        } catch {}
      }
      let total = files.reduce((a, f) => a + f.size, 0);
      if (total <= MP4_CACHE_MAX_BYTES) return;
      files.sort((a, b) => a.mtime - b.mtime);
      for (const f of files) {
        if (total <= MP4_CACHE_MAX_BYTES * 0.9) break;
        try {
          await fsp.unlink(path.join(MP4_CACHE_DIR, f.name));
          total -= f.size;
        } catch {}
      }
    })
    .catch(() => {})
    .finally(() => {
      cleaning = false;
    });
}

async function handleMp4(req, res, idx) {
  const { episodeId } = req.params;
  try {
    const { playback } = await resolvePlaybackCached(episodeId);
    const s = pickStream(playback)[idx];
    if (!s || !s.url) return res.status(404).end('stream not found');
    if (!s.protected) return res.redirect(`/stream/${encodeURIComponent(episodeId)}/${idx}/index.m3u8`);
    const cachePath = await ensureMp4(episodeId, idx);
    if (cachePath === null) return res.redirect(`/stream/${encodeURIComponent(episodeId)}/${idx}/index.m3u8`);
    res.sendFile(cachePath, { cacheControl: 'no-store', acceptRanges: true });
  } catch (err) {
    const msg = String((err && err.message) || err);
    if (/no decryption key/.test(msg)) return res.status(403).end(msg);
    if (/ffmpeg not installed/.test(msg)) return res.status(501).end(msg);
    console.error(`mp4 cache failed for ${episodeId}/${idx}:`, msg);
    if (!res.headersSent) res.status(errorStatus(err) || 500).end(msg);
  }
}

export const playRouter = Router();

// ---------- 流式解密（在线播放，不落盘） ----------

export const tsRouter = Router();

tsRouter.get('/:episodeId/:idx', async (req, res) => {
  const { episodeId } = req.params;
  const idx = Number(req.params.idx) || 0;
  try {
    const { playback, contentKey } = await resolvePlaybackCached(episodeId);
    const s = pickStream(playback)[idx];
    if (!s || !s.url) return res.status(404).end('stream not found');
    if (!s.protected) {
      return res.redirect(`/stream/${encodeURIComponent(episodeId)}/${idx}/index.m3u8`);
    }
    if (!playback.protected || !contentKey) return res.status(403).end('no decryption key available');
    if (!hasFfmpeg()) return res.status(501).end('ffmpeg not installed on server');
    const args = [
      '-loglevel', 'error',
      '-decryption_key', contentKey.key,
      '-i', s.url,
      '-c', 'copy',
      '-f', 'mpegts',
      'pipe:1',
    ];
    const ff = spawn('ffmpeg', args);
    let stderrTail = '';
    let gotData = false;
    ff.stderr.on('data', (c) => (stderrTail = (stderrTail + c.toString()).slice(-500)));
    ff.stdout.on('data', () => {
      if (!gotData) {
        gotData = true;
        res.setHeader('content-type', 'video/mp2t');
        res.setHeader('cache-control', 'no-store');
      }
    });
    ff.stdout.pipe(res);
    ff.on('error', (err) => {
      if (!res.headersSent) res.status(500).end(String(err.message || err));
      else res.end();
    });
    ff.on('close', () => {
      if (!gotData && !res.headersSent) {
        res.status(502).end(`transcode failed: ${stderrTail.slice(-300)}`);
      } else if (!res.writableEnded) {
        res.end();
      }
    });
    res.on('close', () => {
      try { ff.kill('SIGKILL'); } catch {}
    });
  } catch (err) {
    if (!res.headersSent) res.status(errorStatus(err) || 500).end(String((err && err.message) || err));
    else res.end();
  }
});

playRouter.get('/:episodeId', async (req, res) => {
  try {
    const info = await streamsFor(req.params.episodeId);
    const s = info.streams.find((x) => x.url);
    if (!s) {
      return res
        .status(501)
        .end(
          info.key
            ? `encrypted episode; server has no ffmpeg. decryption key: ${info.key}`
            : 'no playable stream'
        );
    }
    res.redirect(s.url);
  } catch (err) {
    res.status(errorStatus(err) || 500).end(String((err && err.message) || err));
  }
});
