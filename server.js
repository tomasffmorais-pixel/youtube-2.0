const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');

const PORT = Number(process.env.PORT || 3000);
const HOST = '0.0.0.0';

// Lista publicada na documentação oficial do Invidious.
// A instância com CAPTCHA fica por último.
const INSTANCES = [
  'https://invidious.nerdvpn.de',
  'https://yt.chocolatemoo53.com',
  'https://invidious.tiekoetter.com',
  'https://inv.nadeko.net'
];

const INDEX_FILE = path.join(__dirname, 'index.html');

function send(res, status, body, contentType = 'application/json; charset=utf-8') {
  res.statusCode = status;
  res.setHeader('Content-Type', contentType);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Expose-Headers', 'X-PlayHub-Instance');
  res.end(body);
}

async function proxyApi(req, res, requestUrl) {
  if (req.method !== 'GET') {
    return send(res, 405, JSON.stringify({ error: 'Method not allowed' }), 'application/json; charset=utf-8');
  }

  // Só encaminha os endpoints de API necessários; nunca aceita um host enviado pelo utilizador.
  if (!requestUrl.pathname.startsWith('/api/v1/')) {
    return send(res, 404, JSON.stringify({ error: 'Not found' }));
  }

  const targetPath = requestUrl.pathname + requestUrl.search;
  const errors = [];

  for (const base of INSTANCES) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 9000);

    try {
      const upstream = await fetch(base + targetPath, {
        method: 'GET',
        headers: {
          'Accept': 'application/json',
          'User-Agent': 'Mozilla/5.0 (compatible; PlayHub/1.0; +https://playhub-search.onrender.com)'
        },
        signal: controller.signal
      });

      if (!upstream.ok) {
        errors.push(base + ' respondeu HTTP ' + upstream.status);
        clearTimeout(timeout);
        continue;
      }

      const contentType = upstream.headers.get('content-type') || 'application/json; charset=utf-8';
      const payload = await upstream.text();
      try {
        JSON.parse(payload);
      } catch {
        clearTimeout(timeout);
        errors.push(base + ' devolveu uma resposta que não é JSON');
        console.warn('[proxy] ' + base + ' devolveu conteúdo inválido em ' + targetPath);
        continue;
      }

      clearTimeout(timeout);
      res.statusCode = 200;
      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('X-PlayHub-Instance', base);
      console.log('[proxy] ' + req.method + ' ' + targetPath + ' -> ' + base + ' (' + upstream.status + ')');
      return res.end(payload);
    } catch (error) {
      clearTimeout(timeout);
      const reason = error.name === 'AbortError' ? 'timeout' : error.message;
      console.warn('[proxy] ' + base + ' falhou em ' + targetPath + ': ' + reason);
      errors.push(base + ': ' + reason);
    }
  }

  return send(res, 502, JSON.stringify({
    error: 'Os serviços públicos de pesquisa estão temporariamente indisponíveis.',
    details: errors
  }));
}

const server = http.createServer(async (req, res) => {
  const requestUrl = new URL(req.url, 'http://localhost');

  res.setHeader('X-Content-Type-Options', 'nosniff');

  if (requestUrl.pathname === '/healthz') {
    return send(res, 200, JSON.stringify({ ok: true, service: 'playhub-search' }));
  }

  if (requestUrl.pathname.startsWith('/api/')) {
    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Accept, Content-Type');
      return res.end();
    }
    return proxyApi(req, res, requestUrl);
  }

  if (requestUrl.pathname === '/' || requestUrl.pathname === '/index.html') {
    try {
      const content = await fs.readFile(INDEX_FILE);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      return res.end(content);
    } catch (error) {
      return send(res, 500, 'Não foi possível carregar o site.', 'text/plain; charset=utf-8');
    }
  }

  return send(res, 404, 'Not found', 'text/plain; charset=utf-8');
});

server.listen(PORT, HOST, () => {
  console.log('PlayHub a correr na porta ' + PORT);
});

process.on('SIGTERM', () => server.close(() => process.exit(0)));
