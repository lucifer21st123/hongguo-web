import fs from 'node:fs';
import path from 'node:path';
import { createClient } from 'openhongguo';

let clientPromise = null;

export function getClient() {
  if (!clientPromise) {
    const dir = process.env.DATA_DIR || './data';
    fs.mkdirSync(dir, { recursive: true });
    clientPromise = createClient({
      profile: path.join(dir, 'anonymous.json'),
      log: process.env.DEBUG ? (line) => console.log('[ohg]', line) : undefined,
      // 设置 SIGNER_URL 时改用 openhongguo-signer 签名服务（真机签名，内置签名被风控时必需）
      ...(process.env.SIGNER_URL
        ? { signerUrl: process.env.SIGNER_URL, signerToken: process.env.SIGNER_TOKEN }
        : {}),
    });
  }
  return clientPromise;
}

const seriesCache = new Map();
const seriesOnlyCache = new Map();
const playbackCache = new Map();
const SERIES_TTL = 10 * 60 * 1000;
// 播放模型上游给约 6 小时有效期：距过期 >1h 直接用缓存，<1h 提前续期；解析失败时兜底到过期前 5 分钟
const STALE_MARGIN = 60 * 60 * 1000;
const FALLBACK_MARGIN = 5 * 60 * 1000;

export async function getSeriesCached(seriesId) {
  const hit = seriesOnlyCache.get(seriesId);
  if (hit && Date.now() - hit.at < SERIES_TTL) return hit.value;
  const client = await getClient();
  const series = await client.getSeries(seriesId);
  seriesOnlyCache.set(seriesId, { at: Date.now(), value: series });
  return series;
}

export async function getSeriesWithEpisodes(seriesId) {
  const hit = seriesCache.get(seriesId);
  if (hit && Date.now() - hit.at < SERIES_TTL) return hit.value;
  const client = await getClient();
  const [series, page1] = await Promise.all([
    client.getSeries(seriesId),
    client.listEpisodes(seriesId, { pageSize: 100 }),
  ]);
  const episodes = [...page1.items];
  let cursor = page1.cursor;
  let hasMore = page1.has_more;
  let guard = 0;
  while (hasMore && cursor && guard < 20) {
    const page = await client.listEpisodes(seriesId, { pageSize: 100, cursor });
    episodes.push(...page.items);
    cursor = page.cursor;
    hasMore = page.has_more;
    guard++;
  }
  const value = { series, episodes };
  seriesCache.set(seriesId, { at: Date.now(), value });
  return value;
}

export async function resolvePlaybackCached(episodeId) {
  const hit = playbackCache.get(episodeId);
  const hitExp = hit && hit.value && hit.value.playback && hit.value.playback.expires_at
    ? hit.value.playback.expires_at * 1000 : 0;
  // 模型距过期还早：直接用缓存
  if (hit && hitExp > Date.now() + STALE_MARGIN) return hit.value;
  const client = await getClient();
  let result = null;
  for (let attempt = 0; ; attempt++) {
    try {
      result = await client.resolvePlayback(episodeId);
      break;
    } catch (err) {
      if (attempt >= 2) {
        // 上游瞬时失败（限流/风控窗口）：旧模型过期前兜底（签名通常仍有效），过期超 2 小时也放弃
        if (hit && (hitExp > Date.now() + FALLBACK_MARGIN || Date.now() - hit.at < 2 * 3600 * 1000)) return hit.value;
        throw err;
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  playbackCache.set(episodeId, { at: Date.now(), value: result });
  return result;
}

const STATUS_BY_CODE = {
  RATE_LIMITED: 429,
  TRANSPORT: 502,
  CONTENT_UNAVAILABLE: 404,
  PARAM_INVALID: 400,
  INVALID_OPTIONS: 400,
  AUTHENTICATION_REQUIRED: 403,
  CHALLENGE_REQUIRED: 403,
  DEVICE_REJECTED: 503,
  SIGNATURE_REJECTED: 503,
  ANONYMOUS_LIMITED: 429,
  END_OF_LIST: 404,
  ALBUM_UNAVAILABLE: 404,
  PROFILE_NOT_FOUND: 500,
};

export function errorStatus(err) {
  if (err && typeof err.code === 'string' && STATUS_BY_CODE[err.code]) {
    return STATUS_BY_CODE[err.code];
  }
  return 500;
}

export function pickStream(playback) {
  const list = [...(playback.streams || [])];
  list.sort((a, b) => (b.height || 0) - (a.height || 0));
  return list;
}

export async function homeTab(tab, cursor) {
  const client = await getClient();
  if (tab === 'hot') {
    const hot = await client.hotSearch();
    const items = [];
    for (const g of hot.guesses || []) {
      if (g.series_id) {
        items.push({
          id: g.series_id,
          title: g.title,
          cover: g.cover_url,
          episodeCount: g.episode_count,
          desc: [g.tag, g.search_score, g.heat].filter(Boolean).join(' · '),
        });
      }
    }
    for (const board of hot.boards || []) {
      for (const it of board.items || []) {
        if (it.series_id) {
          items.push({
            id: it.series_id,
            title: it.title,
            cover: it.cover_url,
            episodeCount: it.episode_count,
            desc: [board.name, it.tag, it.search_score, it.heat].filter(Boolean).join(' · '),
          });
        }
      }
    }
    const seen = new Set();
    return { items: items.filter((i) => (seen.has(i.id) ? false : seen.add(i.id))), hasMore: false };
  }
  if (tab === 'new') {
    const page = await client.newReleases(cursor ? { cursor } : {});
    const items = (page.items || [])
      .filter((i) => i.online)
      .map((i) => ({
        id: i.series_id,
        title: i.title,
        cover: i.cover_url,
        episodeCount: i.episode_count,
        desc: [i.heat, i.note, (i.categories || []).join('/')].filter(Boolean).join(' · '),
      }));
    return { items, cursor: page.cursor || null, hasMore: !!page.has_more };
  }
  if (tab === 'rank') {
    const page = await client.shortRank(cursor ? { cursor } : {});
    const items = (page.items || [])
      .filter((i) => i.series_id)
      .map((i) => ({
        id: i.series_id,
        title: i.title || '',
        cover: i.cover_url,
        episodeCount: i.episode_count,
        desc: [i.rank ? `#${i.rank}` : '', i.score, i.actor].filter(Boolean).join(' · '),
      }));
    return { items, cursor: page.cursor || null, hasMore: !!page.has_more };
  }
  const page = await client.discover(cursor ? { cursor } : {});
  const items = (page.items || []).map((s) => ({
    id: s.id,
    title: s.title,
    cover: s.cover_url,
    episodeCount: s.episode_count,
    desc: s.description || '',
  }));
  return { items, cursor: page.cursor || null, hasMore: !!page.has_more };
}
