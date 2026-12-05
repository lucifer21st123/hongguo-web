import { Router } from 'express';
import {
  SESSION_COOKIE,
  SESSION_TTL_MS,
  clearSessionCookie,
  hashPassword,
  parseCookies,
  sessionUser,
  setSessionCookie,
  verifyPassword,
} from './auth.js';
import {
  errorStatus,
  getClient,
  getSeriesCached,
  getSeriesWithEpisodes,
  homeTab,
} from './hongguo.js';
import { hasFfmpeg, streamsFor } from './streams.js';

const USERNAME_RE = /^[\w\-\u4e00-\u9fa5]{2,24}$/;
const loginAttempts = new Map();

function me(store, req) {
  return sessionUser(store, req);
}

function requireUser(store) {
  return (req, res, next) => {
    const user = me(store, req);
    if (!user) return res.status(401).json({ error: '需要登录' });
    req.user = user;
    next();
  };
}

function fail(res, err) {
  res.status(errorStatus(err) || 500).json({
    error: (err && err.code) || 'ERROR',
    message: (err && err.message) || String(err),
  });
}

function thumbHit(key, max, windowMs) {
  const now = Date.now();
  const rec = loginAttempts.get(key);
  if (!rec || now - rec.at > windowMs) {
    loginAttempts.set(key, { at: now, n: 1 });
    return false;
  }
  rec.n++;
  return rec.n > max;
}

export function apiRouter(store) {
  const r = Router();

  r.get('/config', (req, res) => {
    res.json({
      allowRegister: process.env.ALLOW_REGISTER !== 'false',
      hasFfmpeg: hasFfmpeg(),
      opdsTokenSet: !!process.env.OPDS_TOKEN,
    });
  });

  r.post('/auth/register', (req, res) => {
    if (process.env.ALLOW_REGISTER === 'false') {
      return res.status(403).json({ error: '注册已关闭' });
    }
    const { username, password } = req.body || {};
    if (typeof username !== 'string' || !USERNAME_RE.test(username)) {
      return res.status(400).json({ error: '用户名需为 2-24 位字母、数字、下划线或中文' });
    }
    if (typeof password !== 'string' || password.length < 6 || password.length > 128) {
      return res.status(400).json({ error: '密码长度需为 6-128 位' });
    }
    if (store.user(username)) {
      return res.status(409).json({ error: '用户名已存在' });
    }
    store.data.users[username] = {
      name: username,
      pass: hashPassword(password),
      created: Date.now(),
    };
    store.flush();
    const token = store.createSession(username, SESSION_TTL_MS);
    setSessionCookie(res, token, Math.floor(SESSION_TTL_MS / 1000));
    res.json({ user: username });
  });

  r.post('/auth/login', (req, res) => {
    const { username, password } = req.body || {};
    if (thumbHit(`login:${req.ip}`, 15, 10 * 60 * 1000)) {
      return res.status(429).json({ error: '尝试过于频繁，请稍后再试' });
    }
    const user = typeof username === 'string' ? store.user(username) : null;
    if (!user || !verifyPassword(password, user.pass)) {
      return res.status(401).json({ error: '用户名或密码错误' });
    }
    const token = store.createSession(username, SESSION_TTL_MS);
    setSessionCookie(res, token, Math.floor(SESSION_TTL_MS / 1000));
    res.json({ user: username });
  });

  r.post('/auth/logout', (req, res) => {
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies[SESSION_COOKIE];
    if (token) store.destroySession(token);
    clearSessionCookie(res);
    res.json({ ok: true });
  });

  r.get('/auth/me', (req, res) => {
    res.json({ user: me(store, req) });
  });

  r.get('/home', async (req, res) => {
    try {
      const tab = ['recommend', 'hot', 'new', 'rank'].includes(String(req.query.tab))
        ? String(req.query.tab)
        : 'recommend';
      const page = await homeTab(tab, req.query.cursor ? String(req.query.cursor) : undefined);
      const user = me(store, req);
      res.json({ ...page, user });
    } catch (err) {
      fail(res, err);
    }
  });

  r.get('/search', async (req, res) => {
    try {
      const q = String(req.query.q || '').trim();
      if (!q) return res.json({ items: [], cursor: null, hasMore: false });
      const client = await getClient();
      const page = await client.search(q, {
        pageSize: 20,
        cursor: req.query.cursor ? String(req.query.cursor) : undefined,
      });
      res.json({
        items: (page.items || []).map((s) => ({
          id: s.id,
          title: s.title,
          cover: s.cover_url,
          episodeCount: s.episode_count,
          desc: s.description || '',
        })),
        cursor: page.cursor || null,
        hasMore: !!page.has_more,
      });
    } catch (err) {
      fail(res, err);
    }
  });

  r.get('/suggest', async (req, res) => {
    try {
      const q = String(req.query.q || '').trim();
      if (!q) return res.json([]);
      const client = await getClient();
      const list = await client.suggest(q);
      res.json(list.map((s) => s.text).slice(0, 10));
    } catch (err) {
      fail(res, err);
    }
  });

  r.get('/hotwords', async (req, res) => {
    try {
      const client = await getClient();
      const [hot, cues] = await Promise.all([client.hotSearch(), client.searchCues().catch(() => [])]);
      const words = [];
      for (const g of hot.guesses || []) if (g.title) words.push(g.title);
      for (const b of hot.boards || []) for (const it of b.items || []) if (it.title) words.push(it.title);
      const seen = new Set();
      res.json({
        words: words.filter((w) => (seen.has(w) ? false : seen.add(w))).slice(0, 12),
        cues: (cues || []).slice(0, 6),
      });
    } catch (err) {
      fail(res, err);
    }
  });

  r.get('/series/:id', async (req, res) => {
    try {
      const { series, episodes } = await getSeriesWithEpisodes(req.params.id);
      const client = await getClient();
      const related = await client
        .seriesRecommend(req.params.id)
        .then((rec) => rec.items || [])
        .catch(() => []);
      const user = me(store, req);
      res.json({
        series,
        episodes,
        related: related.map((s) => ({
          id: s.id,
          title: s.title,
          cover: s.cover_url,
          episodeCount: s.episode_count,
          desc: s.description || '',
        })),
        watch: user ? store.watchEntry(user, req.params.id) : null,
        favorite: user ? store.isFavorite(user, req.params.id) : false,
      });
    } catch (err) {
      fail(res, err);
    }
  });

  r.get('/cover/:id', async (req, res) => {
    try {
      const series = await getSeriesCached(req.params.id);
      if (series && series.cover_url) {
        return res.redirect(`/img?url=${encodeURIComponent(series.cover_url)}`);
      }
      res.status(404).end('no cover');
    } catch (err) {
      fail(res, err);
    }
  });

  r.get('/play/:episodeId', async (req, res) => {
    try {
      res.json(await streamsFor(req.params.episodeId));
    } catch (err) {
      fail(res, err);
    }
  });

  r.get('/history', requireUser(store), (req, res) => {
    res.json({ items: store.watchList(req.user) });
  });

  r.delete('/history/:seriesId', requireUser(store), (req, res) => {
    store.removeWatch(req.user, req.params.seriesId);
    res.json({ ok: true });
  });

  r.post('/progress', requireUser(store), (req, res) => {
    const b = req.body || {};
    const seriesId = String(b.seriesId || '');
    const episodeId = String(b.episodeId || '');
    if (!seriesId || !episodeId) return res.status(400).json({ error: '参数不完整' });
    const position = Number(b.position);
    const duration = Number(b.duration);
    if (!Number.isFinite(position) || position < 0) return res.status(400).json({ error: 'position 无效' });
    const entry = {
      seriesId,
      title: String(b.title || ''),
      cover: String(b.cover || ''),
      episodeId,
      epNumber: Number(b.epNumber) || 1,
      epTitle: String(b.epTitle || ''),
      position: Number.isFinite(duration) ? Math.min(position, Math.max(duration, 0)) : position,
      duration: Number.isFinite(duration) && duration > 0 ? duration : null,
      updated: Date.now(),
    };
    store.upsertWatch(req.user, entry);
    res.json({ ok: true });
  });

  r.get('/progress/:seriesId', (req, res) => {
    const user = me(store, req);
    if (!user) return res.json({ entry: null });
    res.json({ entry: store.watchEntry(user, req.params.seriesId) });
  });

  r.get('/favorites', requireUser(store), (req, res) => {
    res.json({ items: store.favoritesList(req.user) });
  });

  r.post('/favorites/:seriesId', requireUser(store), (req, res) => {
    const b = req.body || {};
    store.addFavorite(req.user, {
      seriesId: req.params.seriesId,
      title: String(b.title || ''),
      cover: String(b.cover || ''),
      episodeCount: Number(b.episodeCount) || null,
    });
    res.json({ ok: true, favorite: true });
  });

  r.delete('/favorites/:seriesId', requireUser(store), (req, res) => {
    store.removeFavorite(req.user, req.params.seriesId);
    res.json({ ok: true, favorite: false });
  });

  r.use((err, req, res, next) => {
    if (err && err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: '请求体不是合法 JSON' });
    }
    next(err);
  });

  return r;
}
