import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};

// 默认仅监听本机回环地址 127.0.0.1，避免在校园网/公共 Wi-Fi 下向局域网暴露开发端口
const host = option('--host', '127.0.0.1');
const port = Number(option('--port', process.env.PORT || '7100'));

// 白名单机制：仅暴露前端运行所需的静态资源，禁止通过 Web 访问 supabase/、docs/、package.json 等工程文件
const ALLOWED_FILES = new Set([
  '/index.html',
  '/styles.css',
  '/config.js',
  '/app.js',
  '/logo.png',
  '/robots.txt',
  '/favicon.ico'
]);

const mime = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cache-Control': 'no-store'
};

const server = http.createServer(async (req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
    return;
  }

  try {
    const rawPathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    const normalized = rawPathname === '/' ? '/index.html' : rawPathname;

    if (!ALLOWED_FILES.has(normalized)) {
      res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }

    const file = path.resolve(root, `.${normalized}`);
    if (!file.startsWith(`${root}${path.sep}`)) {
      res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    const body = await readFile(file);
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': mime[path.extname(file)] || 'application/octet-stream'
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  } catch {
    res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  }
});

server.listen(port, host, () => {
  console.log(`GameBridge preview: http://${host}:${port}/`);
});
