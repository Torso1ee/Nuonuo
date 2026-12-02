import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { UPLOAD_DIR } from './db.js';
import { createApi } from './api.js';
import { seedIfEmpty } from './seed.js';
import { repairMath } from './services/knowledge.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(here, '..', 'dist');
const PORT = Number(process.env.KB_PORT || 5170);
const HOST = process.env.KB_HOST || '127.0.0.1';

seedIfEmpty();
const repaired = repairMath();
if (repaired) console.log(`已修正 ${repaired} 条记录中的数学公式分隔符`);

const app = express();
app.disable('x-powered-by');
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  next();
});
app.use('/api/v1', createApi());
app.use(
  '/uploads',
  express.static(UPLOAD_DIR, {
    maxAge: '30d',
    setHeaders: (res) => res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox"),
  }),
);

if (fs.existsSync(DIST)) {
  app.use(express.static(DIST, { index: false, maxAge: '1h' }));
  app.get(/^(?!\/api\/).*/, (_req, res) => res.sendFile(path.join(DIST, 'index.html')));
} else {
  app.get('/', (_req, res) => res.type('text/plain; charset=utf-8').send('前端尚未构建。开发模式请运行 npm run dev，生产模式请先运行 npm run build。'));
}

app.listen(PORT, HOST, () => {
  console.log(`知识记忆系统已启动：http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
  console.log(`REST API：http://${HOST}:${PORT}/api/v1`);
});
