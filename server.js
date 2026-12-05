import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { apiRouter } from './src/api.js';
import { imageRouter } from './src/images.js';
import { jellyfinRouter } from './src/jellyfin.js';
import { opdsRouter } from './src/opds.js';
import { Store } from './src/store.js';
import { mp4Router, playRouter, streamRouter, tsRouter } from './src/streams.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');

fs.mkdirSync(DATA_DIR, { recursive: true });
const store = new Store(path.join(DATA_DIR, 'db.json'));

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);
app.use(express.json({ limit: '256kb' }));

app.get('/healthz', (req, res) => res.json({ ok: true }));

app.use('/api', apiRouter(store));
app.use(imageRouter());
app.use('/jellyfin', jellyfinRouter(store));
app.use('/opds', opdsRouter(store));
app.use('/play', playRouter);
app.use('/stream', streamRouter);
app.use('/mp4', mp4Router);
app.use('/ts', tsRouter);

app.get('/vendor/hls.min.js', (req, res) => {
  res.sendFile(path.join(__dirname, 'node_modules', 'hls.js', 'dist', 'hls.min.js'));
});

app.use(express.static(path.join(__dirname, 'public'), { maxAge: '1h', index: 'index.html' }));

app.use((err, req, res, next) => {
  console.error('unhandled error:', err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'INTERNAL', message: String((err && err.message) || err) });
});

const server = app.listen(PORT, () => {
  console.log(`hongguo-web listening on http://0.0.0.0:${PORT}`);
  console.log(`data dir: ${DATA_DIR}`);
});

function shutdown() {
  try {
    store.save();
  } catch {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
