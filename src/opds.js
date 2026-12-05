import { Router } from 'express';
import { verifyPassword } from './auth.js';
import { getClient, getSeriesWithEpisodes, errorStatus } from './hongguo.js';

const ACQ_TYPE = 'application/atom+xml;profile=opds-catalog;kind=acquisition';

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function baseUrl(req) {
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost';
  return `${proto}://${host}`;
}

function feedXml({ id, title, self, search, entries, links = [] }) {
  const now = new Date().toISOString();
  const parts = ['<?xml version="1.0" encoding="UTF-8"?>'];
  parts.push('<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opds="http://opds-spec.org/2010/catalog">');
  parts.push(`<id>${esc(id)}</id>`);
  parts.push(`<title>${esc(title)}</title>`);
  parts.push(`<updated>${now}</updated>`);
  parts.push(`<link rel="self" href="${esc(self)}" type="application/atom+xml;profile=opds-catalog;kind=navigation"/>`);
  if (search) {
    parts.push(`<link rel="search" href="${esc(search)}" type="application/opensearchdescription+xml"/>`);
  }
  for (const l of links) {
    parts.push(`<link rel="${esc(l.rel)}" href="${esc(l.href)}" type="${esc(l.type)}"/>`);
  }
  for (const e of entries) parts.push(e);
  parts.push('</feed>');
  return parts.join('');
}

function navEntry({ id, title, content, href, type = ACQ_TYPE }) {
  const now = new Date().toISOString();
  return (
    `<entry><id>${esc(id)}</id><title>${esc(title)}</title><updated>${now}</updated>` +
    (content ? `<content type="text">${esc(content)}</content>` : '') +
    `<link rel="subsection" href="${esc(href)}" type="${esc(type)}"/></entry>`
  );
}

function seriesEntry({ id, title, content, cover, href, base }) {
  const now = new Date().toISOString();
  const coverHref = cover && base ? `${base}/img?url=${encodeURIComponent(cover)}` : null;
  return (
    `<entry><id>hg:series:${esc(id)}</id><title>${esc(title)}</title><updated>${now}</updated>` +
    (content ? `<content type="text">${esc(content)}</content>` : '') +
    (coverHref ? `<link rel="http://opds-spec.org/image" href="${esc(coverHref)}"/>` : '') +
    `<link rel="subsection" href="${esc(href)}" type="${ACQ_TYPE}"/></entry>`
  );
}

function episodeEntry({ id, title, content, href }) {
  const now = new Date().toISOString();
  return (
    `<entry><id>hg:episode:${esc(id)}</id><title>${esc(title)}</title><updated>${now}</updated>` +
    (content ? `<content type="text">${esc(content)}</content>` : '') +
    `<link rel="http://opds-spec.org/acquisition" href="${esc(href)}" type="video/mp4"/></entry>`
  );
}

function summaryCard(s) {
  return {
    id: s.id,
    title: s.title,
    content: [s.description, s.episode_count ? `全${s.episode_count}集` : '']
      .filter(Boolean)
      .join(' — '),
    cover: s.cover_url || null,
  };
}

export function opdsRouter(store) {
  const r = Router();

  function authorize(req, res) {
    const token = req.query.token ? String(req.query.token) : null;
    if (process.env.OPDS_TOKEN && token && token === process.env.OPDS_TOKEN) {
      return { user: null, token: null };
    }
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
      if (user && verifyPassword(pass, user.pass)) {
        return { user: name, token: null };
      }
    }
    res.setHeader('WWW-Authenticate', 'Basic realm="hongguo-web"');
    res.status(401).type('text/plain').send('需要认证：请使用网页端注册的账号密码，或在 URL 中携带 token');
    return null;
  }

  function sendFeed(req, res, opts) {
    const xml = feedXml({ ...opts, self: `${baseUrl(req)}${req.originalUrl}` });
    res.type('application/atom+xml').send(xml);
  }

  r.get('/opensearch.xml', (req, res) => {
    const base = baseUrl(req);
    const token = req.query.token ? `?token=${encodeURIComponent(String(req.query.token))}` : '';
    const xml =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<OpenSearchDescription xmlns="http://a9.com/-/spec/opensearch/1.1/">' +
      '<ShortName>红果短剧</ShortName>' +
      `<Url type="application/atom+xml" template="${esc(`${base}/opds/search?query={searchTerms}${token}`)}"/>` +
      '</OpenSearchDescription>';
    res.type('application/opensearchdescription+xml').send(xml);
  });

  r.get('/', async (req, res) => {
    const auth = authorize(req, res);
    if (!auth) return;
    const base = baseUrl(req);
    const entries = [];
    if (auth.user) {
      const list = store.watchList(auth.user);
      if (list.length) {
        entries.push(
          navEntry({
            id: 'hg:continue',
            title: '继续观看',
            content: `上次看到：${list[0].title} 第${list[0].epNumber}集`,
            href: `${base}/opds/continue`,
          })
        );
      }
    }
    entries.push(
      navEntry({ id: 'hg:discover', title: '推荐', content: '编辑推荐短剧', href: `${base}/opds/discover` }),
      navEntry({ id: 'hg:hot', title: '热门', content: '猜你想搜与热搜榜', href: `${base}/opds/hot` }),
      navEntry({ id: 'hg:new', title: '上新', content: '近期上线的短剧', href: `${base}/opds/new` }),
      navEntry({ id: 'hg:rank', title: '排行榜', content: '短剧排行榜', href: `${base}/opds/rank` })
    );
    sendFeed(req, res, {
      id: 'hg:root',
      title: '红果短剧',
      search: `${base}/opds/opensearch.xml`,
      entries,
    });
  });

  r.get('/continue', async (req, res) => {
    const auth = authorize(req, res);
    if (!auth) return;
    const base = baseUrl(req);
    const list = auth.user ? store.watchList(auth.user).slice(0, 30) : [];
    const entries = list.map((e) =>
      seriesEntry({
        id: e.seriesId,
        title: e.title,
        content: `看到第${e.epNumber}集${e.duration ? ` · ${Math.round((e.position / e.duration) * 100)}%` : ''}`,
        cover: e.cover,
        base,
        href: `${base}/opds/series/${encodeURIComponent(e.seriesId)}`,
      })
    );
    sendFeed(req, res, { id: 'hg:continue', title: '继续观看', entries });
  });

  r.get('/discover', async (req, res) => {
    const auth = authorize(req, res);
    if (!auth) return;
    try {
      const client = await getClient();
      const page = await client.discover(req.query.cursor ? { cursor: String(req.query.cursor) } : {});
      const base = baseUrl(req);
      const entries = (page.items || []).map((s) => {
        const card = summaryCard(s);
        return seriesEntry({ ...card, base, href: `${base}/opds/series/${encodeURIComponent(s.id)}` });
      });
      const links = [];
      if (page.has_more && page.cursor) {
        links.push({ rel: 'next', href: `${base}/opds/discover?cursor=${encodeURIComponent(page.cursor)}`, type: ACQ_TYPE });
      }
      sendFeed(req, res, { id: 'hg:discover', title: '推荐', entries, links });
    } catch (err) {
      res.status(errorStatus(err) || 500).type('text/plain').send(String(err.message || err));
    }
  });

  r.get('/search', async (req, res) => {
    const auth = authorize(req, res);
    if (!auth) return;
    const q = String(req.query.query || req.query.q || '').trim();
    if (!q) {
      return sendFeed(req, res, { id: 'hg:search', title: `搜索：${q}`, entries: [] });
    }
    try {
      const client = await getClient();
      const page = await client.search(q, {
        pageSize: 30,
        cursor: req.query.cursor ? String(req.query.cursor) : undefined,
      });
      const base = baseUrl(req);
      const entries = (page.items || []).map((s) => {
        const card = summaryCard(s);
        return seriesEntry({ ...card, base, href: `${base}/opds/series/${encodeURIComponent(s.id)}` });
      });
      const links = [];
      if (page.has_more && page.cursor) {
        links.push({ rel: 'next', href: `${base}/opds/search?query=${encodeURIComponent(q)}&cursor=${encodeURIComponent(page.cursor)}`, type: ACQ_TYPE });
      }
      sendFeed(req, res, { id: `hg:search:${q}`, title: `搜索：${q}`, entries, links });
    } catch (err) {
      res.status(errorStatus(err) || 500).type('text/plain').send(String(err.message || err));
    }
  });

  r.get('/hot', async (req, res) => {
    const auth = authorize(req, res);
    if (!auth) return;
    try {
      const client = await getClient();
      const hot = await client.hotSearch();
      const base = baseUrl(req);
      const entries = [];
      for (const g of hot.guesses || []) {
        if (g.series_id) {
          entries.push(
            seriesEntry({
              id: g.series_id,
              title: g.title,
               content: [g.tag, g.search_score, g.heat, g.episode_count ? `全${g.episode_count}集` : ''].filter(Boolean).join(' · '),
               cover: g.cover_url,
               base,
               href: `${base}/opds/series/${encodeURIComponent(g.series_id)}`,
            })
          );
        }
      }
      for (const b of hot.boards || []) {
        for (const it of b.items || []) {
          if (it.series_id) {
            entries.push(
              seriesEntry({
                id: it.series_id,
                title: it.title,
                content: [b.name, it.tag, it.search_score, it.heat].filter(Boolean).join(' · '),
                cover: it.cover_url,
                base,
                href: `${base}/opds/series/${encodeURIComponent(it.series_id)}`,
              })
            );
          }
        }
      }
      sendFeed(req, res, { id: 'hg:hot', title: '热门', entries });
    } catch (err) {
      res.status(errorStatus(err) || 500).type('text/plain').send(String(err.message || err));
    }
  });

  r.get('/new', async (req, res) => {
    const auth = authorize(req, res);
    if (!auth) return;
    try {
      const client = await getClient();
      const page = await client.newReleases(req.query.cursor ? { cursor: String(req.query.cursor) } : {});
      const base = baseUrl(req);
      const entries = (page.items || [])
        .filter((i) => i.online && i.series_id)
        .map((i) =>
          seriesEntry({
            id: i.series_id,
            title: i.title,
            content: [i.heat, i.note, (i.categories || []).join('/'), i.episode_count ? `全${i.episode_count}集` : ''].filter(Boolean).join(' · '),
            cover: i.cover_url,
            base,
            href: `${base}/opds/series/${encodeURIComponent(i.series_id)}`,
          })
        );
      const links = [];
      if (page.has_more && page.cursor) {
        links.push({ rel: 'next', href: `${base}/opds/new?cursor=${encodeURIComponent(page.cursor)}`, type: ACQ_TYPE });
      }
      sendFeed(req, res, { id: 'hg:new', title: '上新', entries, links });
    } catch (err) {
      res.status(errorStatus(err) || 500).type('text/plain').send(String(err.message || err));
    }
  });

  r.get('/rank', async (req, res) => {
    const auth = authorize(req, res);
    if (!auth) return;
    try {
      const client = await getClient();
      const page = await client.shortRank(req.query.cursor ? { cursor: String(req.query.cursor) } : {});
      const base = baseUrl(req);
      const entries = (page.items || [])
        .filter((i) => i.series_id)
        .map((i) =>
          seriesEntry({
            id: i.series_id,
            title: i.title || '',
            content: [i.rank ? `第${i.rank}名` : '', i.score, i.actor].filter(Boolean).join(' · '),
            cover: i.cover_url,
            base,
            href: `${base}/opds/series/${encodeURIComponent(i.series_id)}`,
          })
        );
      const links = [];
      if (page.has_more && page.cursor) {
        links.push({ rel: 'next', href: `${base}/opds/rank?cursor=${encodeURIComponent(page.cursor)}`, type: ACQ_TYPE });
      }
      sendFeed(req, res, { id: 'hg:rank', title: '排行榜', entries, links });
    } catch (err) {
      res.status(errorStatus(err) || 500).type('text/plain').send(String(err.message || err));
    }
  });

  r.get('/series/:id', async (req, res) => {
    const auth = authorize(req, res);
    if (!auth) return;
    try {
      const { series, episodes } = await getSeriesWithEpisodes(req.params.id);
      const base = baseUrl(req);
      const desc = [series.description, series.right_text].filter(Boolean).join(' — ');
      const entries = episodes.map((ep) =>
        episodeEntry({
          id: ep.id,
          title: `第${ep.number}集${ep.title && ep.title !== `第${ep.number}集` ? ` ${ep.title}` : ''}`,
          content: ep.playable ? `${series.title} · ${series.right_text || ''}` : '该集暂不可播放',
          href: ep.playable ? `${base}/play/${encodeURIComponent(ep.id)}` : `${base}/opds/series/${encodeURIComponent(req.params.id)}`,
        })
      );
      sendFeed(req, res, {
        id: `hg:series:${req.params.id}`,
        title: `${series.title}（全${episodes.length}集）`,
        entries: [
          `<entry><id>hg:series-meta:${esc(req.params.id)}</id><title>${esc(series.title)}</title><updated>${new Date().toISOString()}</updated>` +
            (desc ? `<content type="text">${esc(desc)}</content>` : '') +
            (series.cover_url ? `<link rel="http://opds-spec.org/image" href="${esc(`${base}/img?url=${encodeURIComponent(series.cover_url)}`)}"/>` : '') +
            '</entry>',
          ...entries,
        ],
      });
    } catch (err) {
      res.status(errorStatus(err) || 500).type('text/plain').send(String(err.message || err));
    }
  });

  return r;
}
