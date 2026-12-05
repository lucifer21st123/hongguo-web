import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const DEFAULTS = {
  users: {},
  sessions: {},
  watch: {},
  favorites: {},
};

export class Store {
  constructor(file) {
    this.file = file;
    this.data = structuredClone(DEFAULTS);
    this.timer = null;
    this.load();
  }

  load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.data = { ...structuredClone(DEFAULTS), ...raw };
    } catch {
      this.data = structuredClone(DEFAULTS);
    }
  }

  save() {
    const dir = path.dirname(this.file);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data));
    fs.renameSync(tmp, this.file);
  }

  flush() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      try {
        this.save();
      } catch (err) {
        console.error('store flush failed:', err && err.message);
      }
    }, 400);
  }

  user(name) {
    return this.data.users[name] || null;
  }

  watchList(user) {
    return this.data.watch[user] || [];
  }

  watchEntry(user, seriesId) {
    return this.watchList(user).find((e) => e.seriesId === seriesId) || null;
  }

  upsertWatch(user, entry) {
    const list = this.data.watch[user] || (this.data.watch[user] = []);
    const i = list.findIndex((e) => e.seriesId === entry.seriesId);
    if (i >= 0) list.splice(i, 1);
    list.unshift(entry);
    if (list.length > 100) list.length = 100;
    this.flush();
  }

  removeWatch(user, seriesId) {
    const list = this.data.watch[user];
    if (!list) return;
    const i = list.findIndex((e) => e.seriesId === seriesId);
    if (i >= 0) list.splice(i, 1);
    this.flush();
  }

  favoritesList(user) {
    const map = this.data.favorites[user] || {};
    return Object.values(map).sort((a, b) => (b.added || 0) - (a.added || 0));
  }

  isFavorite(user, seriesId) {
    const map = this.data.favorites[user];
    return !!(map && map[seriesId]);
  }

  addFavorite(user, item) {
    const map = this.data.favorites[user] || (this.data.favorites[user] = {});
    if (!map[item.seriesId]) {
      map[item.seriesId] = { ...item, added: Date.now() };
      this.flush();
    }
  }

  removeFavorite(user, seriesId) {
    const map = this.data.favorites[user];
    if (map && map[seriesId]) {
      delete map[seriesId];
      this.flush();
    }
  }

  session(token) {
    const s = this.data.sessions[token];
    if (!s) return null;
    if (s.expires < Date.now()) {
      delete this.data.sessions[token];
      this.flush();
      return null;
    }
    return s;
  }

  createSession(user, ttlMs) {
    let token;
    do {
      token = crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '');
    } while (this.data.sessions[token]);
    this.data.sessions[token] = { user, expires: Date.now() + ttlMs };
    this.flush();
    return token;
  }

  destroySession(token) {
    if (this.data.sessions[token]) {
      delete this.data.sessions[token];
      this.flush();
    }
  }
}
