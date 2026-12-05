import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import { hasFfmpeg } from './streams.js';

const ALLOWED_HOSTS = [
  /^[\w-]+\.fqnovelpic\.com$/,
  /^[\w-]+\.byteimg\.com$/,
  /^[\w-]+\.pstatp\.com$/,
  /^[\w-]+\.snssdk\.com$/,
  /^[\w-]+\.ibyteimg\.com$/,
];

const DATA_DIR = process.env.DATA_DIR || './data';
const CACHE_DIR = path.join(DATA_DIR, 'cache', 'img');
fs.mkdirSync(CACHE_DIR, { recursive: true });

const DEFAULT_TTL = 6 * 3600 * 1000;
const MAX_TTL = 7 * 24 * 3600 * 1000;

function upstreamTtl(url) {
  try {
    const u = new URL(url);
    const exp = Number(u.searchParams.get('x-expires'));
    if (Number.isFinite(exp) && exp > 0) {
      return Math.min(Math.max((exp - Date.now() / 1000) * 1000, 60 * 1000), MAX_TTL);
    }
  } catch {}
  return DEFAULT_TTL;
}

async function fetchImage(url) {
  const res = await fetch(url, {
    headers: { 'user-agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/119 Mobile Safari/537.36' },
  });
  if (!res.ok) {
    throw new Error(`upstream ${res.status}`);
  }
  const type = res.headers.get('content-type') || 'application/octet-stream';
  const buf = Buffer.from(await res.arrayBuffer());
  return { type, buf };
}

function convertHeic(buf, key) {
  return new Promise((resolve, reject) => {
    const inFile = path.join(CACHE_DIR, `${key}.in`);
    const outFile = path.join(CACHE_DIR, `${key}.out.jpg`);
    fs.writeFileSync(inFile, buf);
    const ff = spawn('ffmpeg', ['-y', '-loglevel', 'error', '-i', inFile, '-f', 'image2', '-c:v', 'mjpeg', '-q:v', '3', outFile]);
    let stderr = '';
    ff.stderr.on('data', (c) => (stderr += c.toString()));
    ff.on('error', (err) => {
      cleanup(inFile, outFile);
      reject(err);
    });
    ff.on('close', (code) => {
      if (code !== 0) {
        cleanup(inFile, outFile);
        reject(new Error(`ffmpeg exit ${code}: ${stderr.slice(-300)}`));
        return;
      }
      try {
        resolve(fs.readFileSync(outFile));
      } catch (err) {
        reject(err);
        return;
      }
      cleanup(inFile, outFile);
    });
  });
}

function cleanup(...files) {
  for (const f of files) {
    try {
      fs.unlinkSync(f);
    } catch {}
  }
}

export function imageRouter() {
  const r = Router();

  r.get('/img', async (req, res) => {
    try {
      const raw = String(req.query.url || '');
      if (!/^https?:\/\//.test(raw)) return res.status(400).end('bad url');
      const u = new URL(raw);
      if (u.protocol !== 'https:' || !ALLOWED_HOSTS.some((re) => re.test(u.hostname))) {
        return res.status(400).end('host not allowed');
      }
      const key = crypto.createHash('sha1').update(raw).digest('hex');
      const metaFile = path.join(CACHE_DIR, `${key}.meta`);
      let meta = null;
      try {
        meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
      } catch {}
      if (meta && meta.expires > Date.now() && !/image\/hei[cf]/i.test(meta.type || '')) {
        const cached = path.join(CACHE_DIR, meta.file);
        if (fs.existsSync(cached)) {
          res.setHeader('content-type', meta.type);
          res.setHeader('cache-control', `public, max-age=${Math.floor((meta.expires - Date.now()) / 1000)}`);
          return fs.createReadStream(cached).pipe(res);
        }
      }
      if (meta) {
        // 坏缓存（HEIC 未转换）或过期：清掉重取
        try { fs.unlinkSync(metaFile); } catch {}
        if (meta.file) {
          try { fs.unlinkSync(path.join(CACHE_DIR, meta.file)); } catch {}
        }
      }
      const { type, buf } = await fetchImage(raw);
      const ttl = upstreamTtl(raw);
      let outBuf = buf;
      let outType = type;
      if (/image\/hei[cf]/i.test(type) && hasFfmpeg()) {
        try {
          outBuf = await convertHeic(buf, key);
          outType = 'image/jpeg';
        } catch (err) {
          console.error('heic convert failed, serving raw:', err.message);
        }
      }
      if (/image\/hei[cf]/i.test(outType)) {
        // 转换失败：直接返回原始数据但不落缓存，避免坏缓存存活 7 天
        res.setHeader('content-type', outType);
        res.setHeader('cache-control', 'no-store');
        return res.end(outBuf);
      }
      const ext = outType.includes('jpeg') ? '.jpg' : outType.includes('png') ? '.png' : outType.includes('webp') ? '.webp' : '.bin';
      const file = `${key}${ext}`;
      fs.writeFileSync(path.join(CACHE_DIR, file), outBuf);
      try {
        fs.writeFileSync(metaFile, JSON.stringify({ file, type: outType, expires: Date.now() + ttl }));
      } catch {}
      res.setHeader('content-type', outType);
      res.setHeader('cache-control', `public, max-age=${Math.floor(ttl / 1000)}`);
      res.end(outBuf);
    } catch (err) {
      res.status(502).end(String((err && err.message) || err));
    }
  });

  return r;
}
