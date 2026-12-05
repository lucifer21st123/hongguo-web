import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Router } from 'express';
import { verifyPassword } from './auth.js';
import { getSeriesWithEpisodes } from './hongguo.js';

/**
 * Jellyfin strm 库导出：把当前用户的收藏 ∪ 播放历史导出为
 * tar.gz（strm + NFO 目录树），供 NAS 定时任务下载解压到 Jellyfin 媒体库目录。
 *
 * 目录结构（tar 根即库根，rsync --delete 同步）：
 *   {剧名}/tvshow.nfo
 *   {剧名}/{剧名} - S01E05.strm               → 内容为 {BASE}/mp4/{epId}/0
 *   {剧名}/{剧名} - S01E05.nfo
 * 集数补零宽度按该剧最大集数自适应：≥100 集用 3 位（S001E100），≥1000 集用 4 位（S0001E1000）。
 */

const BASE_URL = (process.env.JELLYFIN_BASE_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');

function xmlEscape(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function sanitizeName(s) {
  const out = String(s || '')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '');
  return out || 'untitled';
}

/** 按 UTF-8 字节截断（不切断多字节字符）。 */
function truncateUtf8(s, maxBytes) {
  let n = 0;
  let out = '';
  for (const ch of String(s || '')) {
    const b = Buffer.byteLength(ch);
    if (n + b > maxBytes) break;
    out += ch;
    n += b;
  }
  return out;
}

// ---------- 极简 ustar tar 写入器（无第三方依赖） ----------

function tarHeader(pathStr, size) {
  let prefix = '';
  let name = pathStr;
  if (Buffer.byteLength(pathStr) > 100) {
    const idx = pathStr.indexOf('/');
    if (idx < 0 || idx > 155 || pathStr.length - idx - 1 > 100) {
      throw new Error(`tar path too long: ${pathStr.slice(0, 40)}...`);
    }
    prefix = pathStr.slice(0, idx);
    name = pathStr.slice(idx + 1);
  }
  const buf = Buffer.alloc(512);
  buf.write(name, 0, 'utf8');
  buf.write('0000644\0', 100);
  buf.write('0000000\0', 108);
  buf.write('0000000\0', 116);
  buf.write(size.toString(8).padStart(11, '0') + '\0', 124);
  buf.write(Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + '\0', 136);
  buf.write('        ', 148);
  buf.write('0', 156);
  buf.write('ustar\0', 257);
  buf.write('00', 263);
  buf.write('root', 265);
  buf.write('root', 297);
  buf.write(prefix, 345, 'utf8');
  let sum = 0;
  for (const b of buf) sum += b;
  buf.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  return buf;
}

function tarEntry(pathStr, content) {
  const body = Buffer.isBuffer(content) ? content : Buffer.from(content);
  const header = tarHeader(pathStr, body.length);
  const pad = Buffer.alloc((512 - (body.length % 512)) % 512);
  return Buffer.concat([header, body, pad]);
}

// ---------- NFO / strm 生成 ----------

function tvshowNfo(series) {
  const thumb = series.cover_url ? `${BASE_URL}/img?url=${encodeURIComponent(series.cover_url)}` : '';
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<tvshow>\n' +
    `  <title>${xmlEscape(series.title)}</title>\n` +
    `  <plot>${xmlEscape([series.description, series.right_text].filter(Boolean).join(' — '))}</plot>\n` +
    `  <id>hg-${xmlEscape(series.id)}</id>\n` +
    `  <uniqueid type="hongguo" default="true">${xmlEscape(series.id)}</uniqueid>\n` +
    (thumb ? `  <thumb aspect="poster">${xmlEscape(thumb)}</thumb>\n` : '') +
    '</tvshow>\n'
  );
}

function episodeNfo(ep, series) {
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<episodedetails>\n' +
    `  <title>${xmlEscape(ep.title || `第${ep.number}集`)}</title>\n` +
    '  <season>1</season>\n' +
    `  <episode>${ep.number}</episode>\n` +
    `  <showtitle>${xmlEscape(series.title)}</showtitle>\n` +
    `  <uniqueid type="hongguo" default="true">${xmlEscape(ep.id)}</uniqueid>\n` +
    '</episodedetails>\n'
  );
}

function strmContent(ep, fmt) {
  const id = encodeURIComponent(ep.id);
  // ts = 流式解密在线播放（不落盘不预热）；mp4 = 整集转码缓存（预热后即点即播，seek 更顺）
  if (fmt === 'mp4') return `${BASE_URL}/mp4/${id}/0\n`;
  return `${BASE_URL}/ts/${id}/0\n`;
}

// ---------- 封面抓取（HEIC 自动转 JPEG） ----------

function heicBrand(buf) {
  if (buf.length < 12 || buf.toString('ascii', 4, 8) !== 'ftyp') return false;
  return /^(heic|heix|hevc|heim|heis|mif1|msf1)$/.test(buf.toString('ascii', 8, 12));
}

function convertHeicToJpeg(buf) {
  return new Promise((resolve, reject) => {
    const inFile = path.join(os.tmpdir(), `jf-${Date.now()}-${process.pid}.in`);
    const outFile = `${inFile}.jpg`;
    fs.writeFileSync(inFile, buf);
    const ff = spawn('ffmpeg', ['-y', '-loglevel', 'error', '-i', inFile, '-f', 'image2', '-c:v', 'mjpeg', '-q:v', '3', outFile]);
    let stderr = '';
    ff.stderr.on('data', (c) => (stderr += c.toString()));
    const clean = () => {
      try { fs.unlinkSync(inFile); fs.unlinkSync(outFile); } catch {}
    };
    ff.on('error', (err) => {
      clean();
      reject(err);
    });
    ff.on('close', (code) => {
      if (code !== 0) {
        clean();
        reject(new Error(`ffmpeg exit ${code}: ${stderr.slice(-200)}`));
        return;
      }
      try {
        const out = fs.readFileSync(outFile);
        clean();
        resolve(out);
      } catch (err) {
        clean();
        reject(err);
      }
    });
  });
}

async function fetchPoster(coverUrl) {
  if (!coverUrl) return null;
  try {
    const res = await fetch(coverUrl, {
      headers: { 'user-agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/119 Mobile Safari/537.36' },
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) throw new Error(`upstream ${res.status}`);
    const type = res.headers.get('content-type') || '';
    let buf = Buffer.from(await res.arrayBuffer());
    if (heicBrand(buf) || /image\/hei[cf]/i.test(type)) {
      buf = await convertHeicToJpeg(buf);
    }
    return buf;
  } catch (err) {
    console.error('[jellyfin] poster fetch failed:', (err && err.message) || err);
    return null;
  }
}

// ---------- 导出 ----------

export function jellyfinRouter(store) {
  const r = Router();

  function authorize(req, res) {
    const h = req.headers.authorization;
    if (h && h.startsWith('Basic ')) {
      let decoded = '';
      try {
        decoded = Buffer.from(h.slice(6).trim(), 'base64').toString('utf8');
      } catch {
        decoded = '';
      }
      const i = decoded.indexOf(':');
      const name = i >= 0 ? decoded.slice(0, i) : '';
      const pass = i >= 0 ? decoded.slice(i + 1) : '';
      const user = store.user(name);
      if (user && verifyPassword(pass, user.pass)) return name;
    }
    res.setHeader('WWW-Authenticate', 'Basic realm="hongguo-web"');
    res.status(401).type('text/plain').send('需要认证：请使用网页端注册的账号密码');
    return null;
  }

  r.get('/export.tar.gz', async (req, res) => {
    const user = authorize(req, res);
    if (!user) return;

    const favoritesOnly = req.query.mode === 'favorites';
    const fmt = req.query.fmt === 'ts' ? 'ts' : 'mp4';
    const ids = new Map();
    for (const f of store.favoritesList(user)) {
      if (f.seriesId) ids.set(String(f.seriesId), f.title || '');
    }
    if (!favoritesOnly) {
      for (const w of store.watchList(user)) {
        if (w.seriesId && !ids.has(String(w.seriesId))) ids.set(String(w.seriesId), w.title || '');
      }
    }
    if (!ids.size) {
      return res
        .status(404)
        .type('text/plain')
        .send(
          favoritesOnly
            ? '没有收藏的短剧，先在网页端点星收藏（或在同步脚本里去掉 ?mode=favorites 改为收藏+历史）'
            : '没有收藏或播放历史，先在网页端收藏或观看短剧'
        );
    }

    const entries = [];
    const usedFolders = new Map(); // folderName -> seriesId
    let failed = 0;

    for (const [seriesId] of ids) {
      try {
        const { series, episodes } = await getSeriesWithEpisodes(seriesId);
        if (!series || !series.title) throw new Error('series data empty');

        let folder = sanitizeName(truncateUtf8(series.title, 120));
        if (usedFolders.has(folder) && usedFolders.get(folder) !== seriesId) {
          folder = sanitizeName(truncateUtf8(series.title, 70) + ' ' + seriesId);
        }
        usedFolders.set(folder, seriesId);

        entries.push(tarEntry(`${folder}/tvshow.nfo`, tvshowNfo(series)));

        const poster = await fetchPoster(series.cover_url);
        if (poster) entries.push(tarEntry(`${folder}/poster.jpg`, poster));

        const fileTitle = sanitizeName(truncateUtf8(series.title, 60));
        const usable = (episodes || []).filter((e) => e && e.id && e.number && e.playable !== false);
        usable.sort((a, b) => a.number - b.number);
        // 补零宽度随集数规模变化：<100 → S01E05；100~999 → S001E100；≥1000 → S0001E1000
        const maxEp = usable.length ? usable[usable.length - 1].number : 0;
        const w = maxEp >= 1000 ? 4 : maxEp >= 100 ? 3 : 2;
        for (const ep of usable) {
          const base = `${fileTitle} - S${String(1).padStart(w, '0')}E${String(ep.number).padStart(w, '0')}`;
          entries.push(tarEntry(`${folder}/${base}.nfo`, episodeNfo(ep, series)));
          entries.push(tarEntry(`${folder}/${base}.strm`, strmContent(ep, fmt)));
        }
      } catch (err) {
        failed++;
        console.error(`[jellyfin] export series ${seriesId} failed:`, err && err.message);
      }
    }

    if (!entries.length) {
      return res.status(502).type('text/plain').send(`导出失败：${failed} 部剧的上游数据拉取均失败`);
    }

    entries.push(Buffer.alloc(1024)); // tar 结束块
    const gz = zlib.gzipSync(Buffer.concat(entries), { level: 6 });
    res.setHeader('content-type', 'application/gzip');
    res.setHeader('content-disposition', 'attachment; filename="hongguo-jellyfin.tar.gz"');
    res.end(gz);
    console.log(`[jellyfin] user=${user} shows=${usedFolders.size} files=${entries.length / 2} failed=${failed}`);
  });

  return r;
}
