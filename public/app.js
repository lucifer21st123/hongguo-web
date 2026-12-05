const $view = document.getElementById('view');
const $toast = document.getElementById('toast');
const $searchInput = document.getElementById('search-input');
const $suggestList = document.getElementById('suggest-list');
const $userArea = document.getElementById('user-area');
const $modalRoot = document.getElementById('modal-root');

let me = null;
let config = { allowRegister: true, hasFfmpeg: false, opdsTokenSet: false };
let toastTimer = null;
let suggestTimer = null;
const seriesMemo = new Map();

function toast(msg) {
  document.getElementById('toast-text').textContent = msg;
  $toast.classList.add('is-show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $toast.classList.remove('is-show'), 2600);
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    ...opts,
  });
  let data = null;
  try {
    data = await res.json();
  } catch {}
  if (!res.ok) {
    const err = new Error((data && (data.error || data.message)) || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtCount(n) {
  n = Number(n) || 0;
  if (n >= 1e8) return (n / 1e8).toFixed(1) + '亿';
  if (n >= 1e4) return (n / 1e4).toFixed(1) + '万';
  return String(n);
}

function fmtTime(ms) {
  if (!ms) return '';
  const diff = Date.now() - ms;
  const m = Math.floor(diff / 60000);
  if (m < 1) return '刚刚';
  if (m < 60) return m + '分钟前';
  const h = Math.floor(m / 60);
  if (h < 24) return h + '小时前';
  const d = Math.floor(h / 24);
  if (d < 30) return d + '天前';
  return new Date(ms).toLocaleDateString('zh-CN');
}

function imgUrl(u) {
  if (!u) return '';
  return '/img?url=' + encodeURIComponent(u);
}

function cardHtml(item, opts = {}) {
  const coverSrc = item.cover ? imgUrl(item.cover) : `/api/cover/${encodeURIComponent(item.id)}`;
  const eps = opts.eps !== undefined ? opts.eps : item.episodeCount ? `${item.episodeCount}集` : '';
  const badge = opts.badge || '';
  const badgeCls = badge === '热播' ? ' badge--hot' : badge === '新剧' ? ' badge--new' : '';
  const rank = opts.rank;
  return `
  <div class="card history-item" data-href="${opts.href || `#/series/${esc(item.id)}`}">
    ${opts.deletable ? `<button class="card-del" data-del="${esc(item.id)}" title="移除">×</button>` : ''}
    <div class="cover">
      <img loading="lazy" src="${esc(coverSrc)}" alt="" onerror="this.classList.add('broken')">
      ${rank ? `<span class="card-rank card-rank--${rank <= 3 ? rank : ''}">${rank}</span>` : ''}
      ${badge ? `<span class="badge${badgeCls}">${esc(badge)}</span>` : ''}
      ${opts.desc ? `<span class="card-overlay"><p>${esc(opts.desc)}</p><span class="card-cta">▶ 立即播放</span></span>` : ''}
      ${eps ? `<span class="card-eps">${esc(eps)}</span>` : ''}
      ${progressHtml(opts.progress)}
    </div>
    <div class="card-title">${esc(item.title)}</div>
    ${opts.subline ? `<div class="card-sub">${opts.subline}</div>` : ''}
  </div>`;
}

function progressHtml(progress) {
  if (!progress) return '';
  return `<span class="progress-bar"><i style="width:${Math.min(100, Math.round(progress * 100))}%"></i></span>`;
}

function continueCardHtml(e) {
  const coverSrc = e.cover ? imgUrl(e.cover) : `/api/cover/${encodeURIComponent(e.seriesId)}`;
  return `
  <div class="continue-card" data-href="${`#/play/${encodeURIComponent(e.seriesId)}/${encodeURIComponent(e.episodeId)}`}" title="${esc(e.title)}">
    <div class="cover">
      <img loading="lazy" src="${esc(coverSrc)}" alt="" onerror="this.classList.add('broken')">
      <span class="continue-card__play"><span class="play-circle"></span></span>
      ${progressHtml(e.duration ? e.position / e.duration : null)}
    </div>
    <div class="continue-card__body">
      <p class="continue-card__title">${esc(e.title)}</p>
      <div class="continue-card__meta">看到第 ${e.epNumber} 集 · ${esc(fmtTime(e.updated))} <span>·</span> <b>继续看 →</b></div>
    </div>
  </div>`;
}

function bindCards(container) {
  container.querySelectorAll('.card[data-href], .continue-card[data-href], .hist-item[data-href]').forEach((el) => {
    el.addEventListener('click', (e) => {
      if (e.target.closest('[data-del]') || e.target.closest('[data-btn]')) return;
      location.hash = el.dataset.href;
    });
  });
  container.querySelectorAll('[data-del]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const id = btn.dataset.del;
      try {
        await api(`/api/history/${encodeURIComponent(id)}`, { method: 'DELETE' });
        btn.closest('[data-href]').remove();
        toast('已从历史移除');
      } catch (err) {
        toast(err.message);
      }
    });
  });
}

function renderUserArea() {
  if (me) {
    $userArea.innerHTML = `<span class="user-chip" id="user-chip">${esc(me)}</span>`;
    document.getElementById('user-chip').onclick = showUserMenu;
  } else {
    $userArea.innerHTML = `<button class="login-btn" id="login-btn">登录</button>`;
    document.getElementById('login-btn').onclick = () => showAuthModal('login');
  }
}

async function refreshMe() {
  try {
    const r = await api('/api/auth/me');
    me = r.user;
  } catch {
    me = null;
  }
  renderUserArea();
}

function showModal(html) {
  $modalRoot.innerHTML = `<div class="modal-mask" id="modal-mask"><div class="modal">${html}</div></div>`;
  document.getElementById('modal-mask').addEventListener('click', (e) => {
    if (e.target.id === 'modal-mask') closeModal();
  });
}
function closeModal() {
  $modalRoot.innerHTML = '';
}

function showAuthModal(mode) {
  const isLogin = mode === 'login';
  showModal(`
    <h3>${isLogin ? '登录' : '注册账号'}</h3>
    <div class="field"><label>用户名</label><input id="f-username" maxlength="24" autocomplete="username" placeholder="2-24 位字母、数字或中文"></div>
    <div class="field"><label>密码</label><input id="f-password" type="password" maxlength="128" autocomplete="${isLogin ? 'current-password' : 'new-password'}" placeholder="至少 6 位"></div>
    ${isLogin ? '' : '<div class="field"><label>确认密码</label><input id="f-password2" type="password" maxlength="128"></div>'}
    <div class="err" id="f-err"></div>
    <button class="btn primary" id="f-submit">${isLogin ? '登录' : '注册并登录'}</button>
    ${isLogin
      ? (config.allowRegister ? '<div class="switch" id="f-switch">没有账号？去注册</div>' : '')
      : '<div class="switch" id="f-switch">已有账号？去登录</div>'}
  `);
  const sw = document.getElementById('f-switch');
  if (sw) sw.onclick = () => showAuthModal(isLogin ? 'register' : 'login');
  document.getElementById('f-submit').onclick = async () => {
    const username = document.getElementById('f-username').value.trim();
    const password = document.getElementById('f-password').value;
    const errEl = document.getElementById('f-err');
    errEl.textContent = '';
    if (!isLogin) {
      const p2 = document.getElementById('f-password2').value;
      if (password !== p2) {
        errEl.textContent = '两次输入的密码不一致';
        return;
      }
    }
    try {
      await api(`/api/auth/${isLogin ? 'login' : 'register'}`, {
        method: 'POST',
        body: JSON.stringify({ username, password }),
      });
      closeModal();
      await refreshMe();
      toast(isLogin ? `欢迎回来，${username}` : `注册成功，欢迎 ${username}`);
      route();
    } catch (err) {
      errEl.textContent = err.message;
    }
  };
}

function showUserMenu() {
  const opdsUrl = `${location.origin}/opds`;
  showModal(`
    <h3>${esc(me)}</h3>
    <div class="menu-item" id="m-opds">OPDS 订阅说明</div>
    <div class="menu-item" id="m-logout">退出登录</div>
    <div id="m-opds-detail" class="hidden">
      <p style="font-size:13px;color:var(--fg2);margin:10px 0 4px">在 Infuse 等支持 OPDS 的播放器中添加目录：</p>
      <p class="opds-line">地址：<code>${esc(opdsUrl)}</code></p>
      <p class="opds-line">认证：本站账号密码（HTTP Basic）</p>
      <p class="opds-line">或 URL 带 token：<code>${esc(opdsUrl)}?token=你的TOKEN</code></p>
    </div>
  `);
  document.getElementById('m-logout').onclick = async () => {
    await api('/api/auth/logout', { method: 'POST' });
    me = null;
    renderUserArea();
    closeModal();
    route();
  };
  document.getElementById('m-opds').onclick = () => {
    document.getElementById('m-opds-detail').classList.toggle('hidden');
  };
}

async function getSeries(id) {
  if (seriesMemo.has(id)) return seriesMemo.get(id);
  const data = await api(`/api/series/${encodeURIComponent(id)}`);
  seriesMemo.set(id, data);
  return data;
}

const routes = [];

function route() {
  const hash = location.hash || '#/';
  const parts = hash.replace(/^#\//, '').split('/').map((p) => {
    try {
      return decodeURIComponent(p);
    } catch {
      return p;
    }
  });
  document.querySelectorAll('.nav a').forEach((a) => a.classList.remove('active'));
  const page = parts[0] || 'home';
  const navEl = document.querySelector(`.nav a[data-nav="${page === 'home' ? 'home' : page}"]`);
  if (navEl) navEl.classList.add('active');
  window.scrollTo(0, 0);
  if (page === '') viewHome();
  else if (page === 'search') viewSearch(parts[1] || '');
  else if (page === 'series') viewSeries(parts[1] || '');
  else if (page === 'play') viewPlayer(parts[1] || '', parts[2] || '');
  else if (page === 'history') viewHistory();
  else if (page === 'favorites') viewFavorites();
  else viewHome();
}

function setupInfinite(container, fetchPage) {
  let cursor = null;
  let hasMore = true;
  let loading = false;
  const sentinel = document.createElement('div');
  sentinel.className = 'loading hidden';
  sentinel.textContent = '加载中…';
  container.after(sentinel);
  async function load() {
    if (loading || !hasMore) return;
    loading = true;
    sentinel.classList.remove('hidden');
    try {
      const page = await fetchPage(cursor);
      hasMore = !!page.hasMore;
      cursor = page.cursor || null;
      if (page.html) {
        container.insertAdjacentHTML('beforeend', page.html);
        bindCards(container);
      } else {
        hasMore = false;
      }
      if (!hasMore) sentinel.classList.add('hidden');
    } catch (err) {
      toast(err.message);
      hasMore = false;
      sentinel.classList.add('hidden');
    }
    loading = false;
    if (hasMore) {
      io.unobserve(sentinel);
      io.observe(sentinel);
    }
  }
  const io = new IntersectionObserver((entries) => {
    if (entries.some((e) => e.isIntersecting)) load();
  }, { rootMargin: '400px' });
  io.observe(sentinel);
  load();
  return { load };
}

function moveTabIndicator() {
  const wrap = document.getElementById('home-tabs');
  if (!wrap) return;
  const active = wrap.querySelector('.tab.active');
  const ind = wrap.querySelector('.tab__indicator');
  if (!active || !ind) return;
  ind.style.width = active.offsetWidth + 'px';
  ind.style.transform = `translateX(${active.offsetLeft - 5}px)`;
}

async function renderFeature() {
  const host = document.getElementById('feature-sec');
  if (!host) return;
  try {
    const page = await api('/api/home?tab=rank');
    const it = page.items && page.items[0];
    if (!it) {
      host.remove();
      return;
    }
    const coverSrc = it.cover ? imgUrl(it.cover) : `/api/cover/${encodeURIComponent(it.id)}`;
    host.innerHTML = `
      <section class="feature">
        <div class="feature__copy">
          <span class="eyebrow">Editor's Pick · 本周精选</span>
          <h2 class="feature__title">${esc(it.title)}</h2>
          <p class="feature__desc">${esc(it.desc || '')}</p>
          <div class="feature__stats">
            ${it.episodeCount ? `<div class="stat"><b>${esc(String(it.episodeCount))}</b><span>全集合数</span></div>` : ''}
            <div class="stat"><b>NO.1</b><span>短剧热榜</span></div>
          </div>
          <div style="display:flex;gap:10px;flex-wrap:wrap">
            <button class="btn primary" id="feature-play">▶ 立即观看</button>
            <button class="btn ghost" id="feature-fav">+ 加入收藏</button>
          </div>
        </div>
        <div class="feature__art"><img src="${esc(coverSrc)}" alt="" onerror="this.style.display='none'"></div>
      </section>`;
    document.getElementById('feature-play').onclick = () => {
      location.hash = `#/series/${encodeURIComponent(it.id)}`;
    };
    const favBtn = document.getElementById('feature-fav');
    favBtn.onclick = async () => {
      if (!me) {
        showAuthModal('login');
        return;
      }
      try {
        await api(`/api/favorites/${encodeURIComponent(it.id)}`, {
          method: 'POST',
          body: JSON.stringify({ title: it.title, cover: it.cover, episodeCount: it.episodeCount }),
        });
        toast('已加入收藏夹');
      } catch (err) {
        toast(err.message);
      }
    };
  } catch {
    host.remove();
  }
}

async function viewHome() {
  const tabs = [
    { key: 'recommend', label: '推荐', badge: '' },
    { key: 'hot', label: '热门', badge: '热播' },
    { key: 'new', label: '上新', badge: '新剧' },
    { key: 'rank', label: '排行', badge: '' },
  ];
  $view.innerHTML = `
    <div id="continue-sec"></div>
    <div id="feature-sec"></div>
    <div class="section-title">发现好剧</div>
    <div class="tabs" id="home-tabs">
      <span class="tab__indicator" aria-hidden="true"></span>
      ${tabs.map((t) => `<span class="tab${t.key === 'recommend' ? ' active' : ''}" data-tab="${t.key}">${t.label}</span>`).join('')}
    </div>
    <div class="grid" id="home-grid"></div>
  `;
  const grid = document.getElementById('home-grid');
  let current = null;
  let itemCount = 0;

  function switchTab(key) {
    if (current) current = null;
    grid.innerHTML = '';
    itemCount = 0;
    let next = grid.nextElementSibling;
    while (next && next.classList.contains('loading')) {
      const n = next.nextElementSibling;
      next.remove();
      next = n;
    }
    document.querySelectorAll('#home-tabs .tab').forEach((el) => {
      el.classList.toggle('active', el.dataset.tab === key);
    });
    moveTabIndicator();
    const meta = tabs.find((t) => t.key === key) || {};
    current = setupInfinite(grid, async (cursor) => {
      const page = await api(`/api/home?tab=${key}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      return {
        hasMore: page.hasMore,
        cursor: page.cursor,
        html: page.items
          .map((it) => {
            itemCount += 1;
            return cardHtml(it, {
              desc: it.desc,
              badge: meta.badge,
              rank: key === 'rank' ? itemCount : undefined,
            });
          })
          .join(''),
      };
    });
  }

  document.querySelectorAll('#home-tabs .tab').forEach((el) => {
    el.onclick = () => switchTab(el.dataset.tab);
  });
  if (!window._tabResizeBound) {
    window._tabResizeBound = true;
    window.addEventListener('resize', moveTabIndicator);
  }
  requestAnimationFrame(moveTabIndicator);
  switchTab('recommend');

  renderFeature();

  const cont = document.getElementById('continue-sec');
  if (me) {
    try {
      const r = await api('/api/history');
      if (r.items.length) {
        cont.innerHTML = `
          <div class="section-title">继续观看<a class="more" href="#/history">全部历史 ›</a></div>
          <div class="continue-rail" id="continue-grid"></div>`;
        const cg = document.getElementById('continue-grid');
        cg.innerHTML = r.items.slice(0, 12).map((e) => continueCardHtml(e)).join('');
        bindCards(cg);
      }
    } catch {}
  }
}

async function viewSearch(q) {
  $searchInput.value = q;
  $view.innerHTML = `
    ${q ? '' : '<div class="hotwords" id="hotwords"></div>'}
    <div class="grid" id="search-grid"></div>
    <div id="search-empty"></div>
  `;
  if (!q) {
    const hw = document.getElementById('hotwords');
    try {
      const r = await api('/api/hotwords');
      hw.innerHTML = r.words.map((w) => `<span>${esc(w)}</span>`).join('');
      hw.querySelectorAll('span').forEach((el) => {
        el.onclick = () => {
          location.hash = `#/search/${encodeURIComponent(el.textContent)}`;
        };
      });
    } catch {}
    return;
  }
  const grid = document.getElementById('search-grid');
  setupInfinite(grid, async (cursor) => {
    const page = await api(`/api/search?q=${encodeURIComponent(q)}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    if (!page.items.length && !cursor) {
      document.getElementById('search-empty').innerHTML = `<div class="empty"><h3>没有找到相关短剧</h3><p>换个关键词试试，或浏览其他分类</p></div>`;
    }
    return {
      hasMore: page.hasMore,
      cursor: page.cursor,
      html: page.items.map((it) => cardHtml(it)).join(''),
    };
  });
}

async function viewSeries(id) {
  $view.innerHTML = '<div class="loading">加载中…</div>';
  let data;
  try {
    data = await getSeries(id);
  } catch (err) {
    $view.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
    return;
  }
  const { series, episodes, related, watch, favorite } = data;
  const usableRows = (series.rows || []).filter((r) => [0, 3, 4, 9, 11, 33, 40].includes(r.kind)).map((r) => r.text);
  const playable = episodes.filter((e) => e.playable);
  const firstEp = playable[0] || episodes[0];
  const resumeEp = watch && playable.find((e) => e.id === watch.episodeId) ? watch.episodeId : null;
  const playTarget = resumeEp || (firstEp ? firstEp.id : '');
  const pct = watch && watch.duration ? Math.round((watch.position / watch.duration) * 100) : null;

  $view.innerHTML = `
    <div class="detail">
      <div class="cover"><img src="${esc(series.cover_url ? imgUrl(series.cover_url) : `/api/cover/${encodeURIComponent(series.id)}`)}" alt="" onerror="this.classList.add('broken')"></div>
      <div class="info">
        <h1>${esc(series.title)}</h1>
        <div class="chips">
          ${series.right_text ? `<span class="chip">${esc(series.right_text)}</span>` : (series.episode_count ? `<span class="chip">全${series.episode_count}集</span>` : '')}
          ${series.heat ? `<span class="chip chip--heat">🔥 热度 ${fmtCount(series.heat)}</span>` : ''}
          ${usableRows.map((r) => `<span class="chip">${esc(r)}</span>`).join('')}
          ${(series.subtitles || []).map((s) => `<span class="chip">${esc(s)}</span>`).join('')}
        </div>
        <div class="desc">${esc(series.description || '')}</div>
        <div class="actions">
          ${playTarget ? `<button class="btn primary" id="btn-play">▶ ${resumeEp ? `续播 第${watch.epNumber}集${pct !== null ? `（${pct}%）` : ''}` : '开始播放'}</button>` : ''}
          <button class="btn ghost" id="btn-fav">${favorite ? '★ 已收藏' : '☆ 收藏'}</button>
        </div>
      </div>
    </div>
    <div class="section-title">选集（${episodes.length}集）</div>
    <div class="ep-grid" id="ep-grid">
      ${episodes
        .map(
          (e) =>
            `<span class="ep${e.id === playTarget ? ' current' : ''}${e.playable ? '' : ' disabled'}" data-ep="${esc(e.id)}" title="${esc(e.title || '')}">${e.number}</span>`
        )
        .join('')}
    </div>
    ${related.length ? `<div class="section-title">相关推荐</div><div class="grid" id="rel-grid"></div>` : ''}
  `;

  const play = (epId) => {
    if (!epId) return;
    location.hash = `#/play/${encodeURIComponent(id)}/${encodeURIComponent(epId)}`;
  };
  document.getElementById('btn-play') && (document.getElementById('btn-play').onclick = () => play(playTarget));
  document.querySelectorAll('#ep-grid .ep').forEach((el) => {
    el.onclick = () => {
      if (el.classList.contains('disabled')) return;
      play(el.dataset.ep);
    };
  });
  const favBtn = document.getElementById('btn-fav');
  favBtn.onclick = async () => {
    if (!me) {
      showAuthModal('login');
      return;
    }
    try {
      if (data.favorite) {
        await api(`/api/favorites/${encodeURIComponent(id)}`, { method: 'DELETE' });
        data.favorite = false;
        favBtn.textContent = '☆ 收藏';
      } else {
        await api(`/api/favorites/${encodeURIComponent(id)}`, {
          method: 'POST',
          body: JSON.stringify({ title: series.title, cover: series.cover_url, episodeCount: series.episode_count }),
        });
        data.favorite = true;
        favBtn.textContent = '★ 已收藏';
      }
    } catch (err) {
      toast(err.message);
    }
  };
  if (related.length) {
    const rg = document.getElementById('rel-grid');
    rg.innerHTML = related.map((it) => cardHtml(it)).join('');
    bindCards(rg);
  }
}

function cleanupPlayer() {
  const v = document.getElementById('video');
  if (v) {
    v.pause();
    v.removeAttribute('src');
    v.load();
  }
  if (window._hls) {
    window._hls.destroy();
    window._hls = null;
  }
  if (window._progressTimer) {
    clearInterval(window._progressTimer);
    window._progressTimer = null;
  }
}

async function viewPlayer(seriesId, episodeId) {
  cleanupPlayer();
  $view.innerHTML = '<div class="loading">加载中…</div>';
  let data, play;
  try {
    [data, play] = await Promise.all([getSeries(seriesId), api(`/api/play/${encodeURIComponent(episodeId)}`)]);
  } catch (err) {
    $view.innerHTML = `<div class="empty">${esc(err.message)}<br><a href="#/series/${esc(seriesId)}">返回详情</a></div>`;
    return;
  }
  const { series, episodes } = data;
  let idx = episodes.findIndex((e) => e.id === episodeId);
  let ep = episodes[idx] || { number: 1, title: '', id: episodeId };
  let prev = episodes[idx - 1];
  let next = episodes[idx + 1];
  const watch = data.watch;
  let resumePos =
    watch && watch.episodeId === episodeId && watch.position > 5 && (!watch.duration || watch.position < watch.duration * 0.95)
      ? watch.position
      : 0;

  let playableStreams = play.streams.filter((s) => s.url);
  const msgStream = play.streams.find((s) => s.type === 'drm');
  let switching = false;

  $view.innerHTML = `
    <div class="player-wrap">
      <div class="player-box"><video id="video" playsinline controls preload="auto" ${play.protected ? '' : 'crossorigin="anonymous"'}></video></div>
      ${msgStream ? `<div class="player-msg">本集为加密内容，服务器未安装 ffmpeg，无法在线解密。<br>解密密钥（可用 ffmpeg -decryption_key）：<code>${esc(play.key || '不可用')}</code></div>` : ''}
      <div class="player-bar">
        <button class="btn ghost" id="pb-prev" ${prev ? '' : 'disabled'}>‹ 上一集</button>
        <h2 id="pb-title">${esc(series.title)} · 第${ep.number}集${ep.title && ep.title !== `第${ep.number}集` ? ' ' + esc(ep.title) : ''}</h2>
        <select id="pb-quality" ${playableStreams.length > 1 ? '' : 'hidden'}>
          ${playableStreams.map((s, i) => `<option value="${i}">${esc(s.definition || s.type)}${s.height ? ` (${s.height}p)` : ''}</option>`).join('')}
        </select>
        <button class="btn ghost" id="pb-next" ${next ? '' : 'disabled'}>下一集 ›</button>
      </div>
      <div class="ep-grid" id="pb-eps">
        ${episodes
          .map(
            (e) =>
              `<span class="ep${e.id === episodeId ? ' current' : ''}${e.playable ? '' : ' disabled'}" data-ep="${esc(e.id)}">${e.number}</span>`
          )
          .join('')}
      </div>
    </div>
  `;

  const video = document.getElementById('video');
  const go = (epId) => {
    cleanupPlayer();
    location.hash = `#/play/${encodeURIComponent(seriesId)}/${encodeURIComponent(epId)}`;
  };
  document.getElementById('pb-prev').onclick = () => prev && go(prev.id);
  document.getElementById('pb-next').onclick = () => next && go(next.id);
  document.querySelectorAll('#pb-eps .ep').forEach((el) => {
    el.onclick = () => {
      if (!el.classList.contains('disabled')) go(el.dataset.ep);
    };
  });

  let saveTimer = null;
  let currentTime = resumePos;
  const doSave = () => {
    if (!me || switching) return;
    currentTime = video.currentTime || currentTime;
    const body = {
      seriesId,
      episodeId,
      title: series.title,
      cover: series.cover_url,
      epNumber: ep.number,
      epTitle: ep.title,
      position: currentTime,
      duration: video.duration || play.duration || null,
    };
    if (document.visibilityState === 'visible' && navigator.sendBeacon) {
      navigator.sendBeacon('/api/progress', new Blob([JSON.stringify(body)], { type: 'application/json' }));
    } else {
      fetch('/api/progress', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        keepalive: true,
        credentials: 'same-origin',
      }).catch(() => {});
    }
  };

  let metaTimer = null;
  let prefetchedId = null;

  function attach(streamIndex, at) {
    const s = playableStreams[streamIndex] || playableStreams[0];
    if (!s) return;
    const wasAt = at !== undefined ? at : video.currentTime || resumePos;
    if (window._hls) {
      window._hls.destroy();
      window._hls = null;
    }
    if (metaTimer) {
      clearTimeout(metaTimer);
      metaTimer = null;
    }
    if (s.type === 'hls') {
      if (window.Hls && Hls.isSupported()) {
        const hls = new Hls({ maxBufferLength: 30 });
        window._hls = hls;
        hls.loadSource(s.url);
        hls.attachMedia(video);
        hls.on(Hls.Events.ERROR, (_e, d) => {
          if (d.fatal) toast('播放出错：' + d.details);
        });
      } else {
        video.src = s.url;
      }
    } else {
      metaTimer = setTimeout(() => toast('正在解密缓存，首次约需 10-30 秒…'), 3000);
      video.src = s.url;
    }
    if (wasAt > 0) video.currentTime = wasAt;
  }

  document.getElementById('pb-quality').onchange = (e) => attach(Number(e.target.value));
  attach(0);

  const updatePlayerUi = () => {
    document.getElementById('pb-title').textContent = `${series.title} · 第${ep.number}集${ep.title && ep.title !== `第${ep.number}集` ? ' ' + ep.title : ''}`;
    document.getElementById('pb-prev').disabled = !prev;
    document.getElementById('pb-next').disabled = !next;
    document.querySelectorAll('#pb-eps .ep').forEach((el) => el.classList.toggle('current', el.dataset.ep === episodeId));
    const qs = document.getElementById('pb-quality');
    qs.innerHTML = playableStreams.map((s, i) => `<option value="${i}">${esc(s.definition || s.type)}${s.height ? ` (${s.height}p)` : ''}</option>`).join('');
    qs.hidden = playableStreams.length <= 1;
    qs.value = '0';
  };

  const switchEpisode = async (epId) => {
    try {
      const np = await api(`/api/play/${encodeURIComponent(epId)}`);
      const streams = (np.streams || []).filter((s) => s.url);
      if (!streams.length) {
        toast('下一集暂时无法解析');
        return;
      }
      switching = true;
      const nidx = episodes.findIndex((e) => e.id === epId);
      episodeId = epId;
      idx = nidx;
      ep = episodes[nidx] || { number: 1, title: '', id: epId };
      prev = episodes[nidx - 1];
      next = episodes[nidx + 1];
      resumePos = 0;
      currentTime = 0;
      playableStreams = streams;
      prefetchedId = null;
      updatePlayerUi();
      attach(0, 0);
      history.replaceState(null, '', `#/play/${encodeURIComponent(seriesId)}/${encodeURIComponent(epId)}`);
      await video.play();
      switching = false;
    } catch (err) {
      switching = false;
      toast('加载下一集失败：' + err.message);
    }
  };

  const prefetchNext = () => {
    if (!next || prefetchedId === next.id) return;
    prefetchedId = next.id;
    api(`/api/play/${encodeURIComponent(next.id)}`)
      .then((p) => {
        const st = (p.streams || []).find((x) => x.url);
        if (st) fetch(st.url, { method: 'HEAD' }).catch(() => {});
      })
      .catch(() => {});
  };

  video.addEventListener('loadedmetadata', () => {
    if (metaTimer) {
      clearTimeout(metaTimer);
      metaTimer = null;
    }
    if (resumePos > 0 && Math.abs(video.currentTime - resumePos) > 2) {
      video.currentTime = resumePos;
    }
  });
  video.addEventListener('play', () => {
    prefetchNext();
    if (!window._progressTimer) {
      window._progressTimer = setInterval(() => {
        if (!video.paused) doSave();
      }, 5000);
    }
  });
  video.addEventListener('pause', doSave);
  video.addEventListener('ended', () => {
    doSave();
    if (next) switchEpisode(next.id);
    else toast('已经是最后一集');
  });
  video.addEventListener('timeupdate', () => {
    currentTime = video.currentTime;
  });
  window.addEventListener('pagehide', () => doSave(), { once: true });
  video.play().catch(() => {});
}

function historyGroupLabel(updated) {
  const d = new Date(updated);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) return '今天';
  const diffDays = (now - d) / 86400000;
  if (diffDays < 7) return '本周';
  return '更早';
}

async function viewHistory() {
  if (!me) {
    $view.innerHTML = `<div class="empty">登录后可保存观看历史与续播进度<br><br><button class="btn primary" id="empty-login">去登录</button></div>`;
    document.getElementById('empty-login').onclick = () => showAuthModal('login');
    return;
  }
  $view.innerHTML = '<div class="loading">加载中…</div>';
  const r = await api('/api/history');
  if (!r.items.length) {
    $view.innerHTML = `<div class="empty"><h3>还没有观看记录</h3><p>看过的剧会在这里按时间整理好，方便接着看</p><a href="#/">去发现好剧 ›</a></div>`;
    return;
  }
  const items = r.items;
  const groups = ['今天', '本周', '更早'].filter((g) => items.some((e) => historyGroupLabel(e.updated) === g));
  $view.innerHTML = `
    <div class="section-title">观看历史<a class="more">共 ${items.length} 部</a></div>
    ${groups
      .map(
        (g) => `
      <div class="history-group">
        <h3 class="history-group__label">${g}</h3>
        <div class="hist-list">
          ${items
            .filter((e) => historyGroupLabel(e.updated) === g)
            .map((e) => {
              const pct = e.duration ? Math.round((e.position / e.duration) * 100) : null;
              const coverSrc = e.cover ? imgUrl(e.cover) : `/api/cover/${encodeURIComponent(e.seriesId)}`;
              return `
              <div class="hist-item" data-href="${`#/play/${encodeURIComponent(e.seriesId)}/${encodeURIComponent(e.episodeId)}`}" data-hist-id="${esc(e.seriesId)}">
                <div class="cover">
                  <img loading="lazy" src="${esc(coverSrc)}" alt="" onerror="this.classList.add('broken')">
                  ${progressHtml(e.duration ? e.position / e.duration : null)}
                </div>
                <div>
                  <h4 class="hist-item__title">${esc(e.title)}</h4>
                  <div class="hist-item__meta">
                    <span>看到第 ${e.epNumber} 集</span><span>·</span>
                    <span class="pct">${pct !== null ? pct + '%' : esc(fmtTime(e.updated))}</span>
                    ${pct !== null ? `<span>·</span><span>${esc(fmtTime(e.updated))}</span>` : ''}
                  </div>
                  <div class="hist-item__bar"><i style="width:${pct !== null ? pct : 0}%"></i></div>
                </div>
                <div class="hist-item__actions">
                  <button class="icon-btn" data-del="${esc(e.seriesId)}" title="从历史中移除">×</button>
                  <button class="btn primary" data-btn>继续观看</button>
                </div>
              </div>`;
            })
            .join('')}
        </div>
      </div>`
      )
      .join('')}`;
  $view.querySelectorAll('[data-del]').forEach((btn) => {
    btn.onclick = async (e) => {
      e.stopPropagation();
      try {
        await api(`/api/history/${encodeURIComponent(btn.dataset.del)}`, { method: 'DELETE' });
        const row = btn.closest('.hist-item');
        const group = row.closest('.history-group');
        row.remove();
        if (group && !group.querySelector('.hist-item')) group.remove();
        toast('已从历史中移除');
      } catch (err) {
        toast(err.message);
      }
    };
  });
  bindCards($view);
}

async function viewFavorites() {
  if (!me) {
    $view.innerHTML = `<div class="empty">登录后可收藏短剧<br><br><button class="btn primary" id="empty-login">去登录</button></div>`;
    document.getElementById('empty-login').onclick = () => showAuthModal('login');
    return;
  }
  $view.innerHTML = '<div class="loading">加载中…</div>';
  const r = await api('/api/favorites');
  if (!r.items.length) {
    $view.innerHTML = `<div class="empty"><h3>收藏夹还是空的</h3><p>遇到喜欢的剧，点一下收藏，随时回来接着看</p><a href="#/">去逛逛 ›</a></div>`;
    return;
  }
  $view.innerHTML = `<div class="section-title">我的收藏<a class="more">已收藏 ${r.items.length} 部</a></div><div class="grid" id="fav-grid"></div>`;
  const grid = document.getElementById('fav-grid');
  grid.innerHTML = r.items
    .map((f) =>
      cardHtml(
        { id: f.seriesId, title: f.title, cover: f.cover, episodeCount: f.episodeCount },
        {
          deletable: true,
          subline: f.added ? `收藏于 ${fmtTime(f.added)}` : '',
        }
      )
    )
    .join('');
  bindCards(grid);
  grid.querySelectorAll('[data-del]').forEach((btn) => {
    btn.onclick = async (e) => {
      e.stopPropagation();
      try {
        await api(`/api/favorites/${encodeURIComponent(btn.dataset.del)}`, { method: 'DELETE' });
        btn.closest('.card').remove();
        toast('已取消收藏');
      } catch (err) {
        toast(err.message);
      }
    };
  });
}

$searchInput.addEventListener('input', () => {
  clearTimeout(suggestTimer);
  const q = $searchInput.value.trim();
  if (!q) {
    $suggestList.classList.add('hidden');
    return;
  }
  suggestTimer = setTimeout(async () => {
    try {
      const list = await api(`/api/suggest?q=${encodeURIComponent(q)}`);
      if (!list.length || $searchInput.value.trim() !== q) return;
      $suggestList.innerHTML = list.map((s) => `<div>${esc(s)}</div>`).join('');
      $suggestList.classList.remove('hidden');
      $suggestList.querySelectorAll('div').forEach((el) => {
        el.onclick = () => {
          $suggestList.classList.add('hidden');
          location.hash = `#/search/${encodeURIComponent(el.textContent)}`;
        };
      });
    } catch {}
  }, 250);
});
$searchInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    const q = $searchInput.value.trim();
    $suggestList.classList.add('hidden');
    if (q) location.hash = `#/search/${encodeURIComponent(q)}`;
  }
});
document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    $searchInput.focus();
    $searchInput.select();
  }
});
document.addEventListener('click', (e) => {
  if (!e.target.closest('#searchbox')) $suggestList.classList.add('hidden');
});
window.addEventListener('hashchange', route);

(async function init() {
  try {
    config = { ...config, ...(await api('/api/config')) };
  } catch {}
  await refreshMe();
  if (!location.hash) location.hash = '#/';
  route();
})();
