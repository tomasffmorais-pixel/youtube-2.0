const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');

const PORT = Number(process.env.PORT || 3000);
const HOST = '0.0.0.0';

// Lista de servidores API publicada na documentação oficial do Piped.
const PIPED_INSTANCES = [
  'https://pipedapi.kavin.rocks',
  'https://pipedapi.leptons.xyz',
  'https://pipedapi.nosebs.ru',
  'https://pipedapi-libre.kavin.rocks',
  'https://piped-api.privacy.com.de',
  'https://pipedapi.adminforge.de',
  'https://api.piped.yt',
  'https://pipedapi.drgns.space'
];

const INDEX_FILE = path.join(__dirname, 'index.html');
const searchPages = new Map();
const channelPages = new Map();

function send(res, status, body, contentType = 'application/json; charset=utf-8') {
  res.statusCode = status;
  res.setHeader('Content-Type', contentType);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Expose-Headers', 'X-PlayHub-Instance, X-PlayHub-Has-Next');
  res.end(body);
}

function sendJson(res, status, value, instance = '', hasNext = false) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Expose-Headers', 'X-PlayHub-Instance, X-PlayHub-Has-Next');
  if (instance) res.setHeader('X-PlayHub-Instance', instance);
  res.setHeader('X-PlayHub-Has-Next', hasNext ? 'true' : 'false');
  res.end(JSON.stringify(value));
}

async function requestPiped(apiPath, preferredInstance = '') {
  const instances = preferredInstance
    ? [preferredInstance, ...PIPED_INSTANCES.filter(item => item !== preferredInstance)]
    : PIPED_INSTANCES;

  const errors = [];
  for (const base of instances) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 6500);

    try {
      const upstream = await fetch(base + apiPath, {
        method: 'GET',
        headers: {
          'Accept': 'application/json',
          'User-Agent': 'Mozilla/5.0 (compatible; PlayHub/2.0)'
        },
        signal: controller.signal
      });

      if (!upstream.ok) {
        errors.push(base + ' respondeu HTTP ' + upstream.status);
        clearTimeout(timeout);
        console.warn('[Piped] ' + base + ' respondeu HTTP ' + upstream.status + ' em ' + apiPath);
        continue;
      }

      const raw = await upstream.text();
      let data;
      try {
        data = JSON.parse(raw);
      } catch {
        errors.push(base + ' devolveu uma resposta que não é JSON');
        clearTimeout(timeout);
        console.warn('[Piped] resposta não JSON de ' + base + ' em ' + apiPath);
        continue;
      }

      if (!data || typeof data !== 'object' || data.error || data.message && !data.items && !data.relatedStreams && !data.videoStreams) {
        errors.push(base + ' devolveu um erro da API');
        clearTimeout(timeout);
        console.warn('[Piped] resposta de erro de ' + base + ' em ' + apiPath);
        continue;
      }

      clearTimeout(timeout);
      console.log('[Piped] ' + apiPath + ' -> ' + base);
      return { data, base };
    } catch (error) {
      clearTimeout(timeout);
      const reason = error.name === 'AbortError' ? 'timeout' : error.message;
      errors.push(base + ': ' + reason);
      console.warn('[Piped] ' + base + ' falhou em ' + apiPath + ': ' + reason);
    }
  }

  const error = new Error('Nenhum servidor público de pesquisa respondeu.');
  error.details = errors;
  throw error;
}

function channelIdFromUrl(value) {
  if (!value) return '';
  const parts = String(value).split('/').filter(Boolean);
  const channelIndex = parts.indexOf('channel');
  return channelIndex >= 0 ? (parts[channelIndex + 1] || '') : '';
}

function videoIdFromUrl(value) {
  if (!value) return '';
  try {
    const url = new URL(String(value), 'https://piped.invalid');
    const id = url.searchParams.get('v');
    if (id) return id;
    const parts = url.pathname.split('/').filter(Boolean);
    return parts.length ? parts[parts.length - 1] : '';
  } catch {
    const match = String(value).match(/[?&]v=([a-zA-Z0-9_-]{11})/);
    return match ? match[1] : '';
  }
}

function normalizeStream(item) {
  const videoId = videoIdFromUrl(item.url);
  if (!videoId || !/^[a-zA-Z0-9_-]{11}$/.test(videoId)) return null;

  const authorUrl = item.uploaderUrl || '';
  const authorId = channelIdFromUrl(authorUrl);
  const thumbnails = item.thumbnail ? [{ quality: 'high', url: item.thumbnail }] : [];
  const authorThumbnails = item.uploaderAvatar ? [{ url: item.uploaderAvatar }] : [];

  return {
    type: 'video',
    title: item.title || 'Vídeo sem título',
    videoId,
    author: item.uploaderName || '',
    authorId,
    authorUrl,
    authorThumbnails,
    videoThumbnails: thumbnails,
    description: item.shortDescription || '',
    viewCount: Number(item.views || 0),
    publishedText: item.uploadedDate || '',
    lengthSeconds: Number(item.duration || 0),
    liveNow: Number(item.duration || 0) === -1
  };
}

function normalizeStreams(items) {
  return Array.isArray(items) ? items.map(normalizeStream).filter(Boolean) : [];
}

function mapChannel(channel) {
  return {
    author: channel.name || 'Canal',
    name: channel.name || 'Canal',
    subCount: Number(channel.subscriberCount || 0),
    description: channel.description || '',
    authorThumbnails: channel.avatarUrl ? [{ url: channel.avatarUrl }] : [],
    verified: Boolean(channel.verified),
    bannerUrl: channel.bannerUrl || ''
  };
}

async function searchVideos(query, page) {
  let state = searchPages.get(query);
  let result;

  if (page === 1 || !state) {
    result = await requestPiped('/search?q=' + encodeURIComponent(query) + '&filter=videos');
    state = { base: result.base, tokens: new Map() };
    searchPages.set(query, state);
  } else {
    const token = state.tokens.get(page);
    if (!token) {
      return { videos: [], hasNext: false, base: state.base };
    }
    result = await requestPiped(
      '/nextpage/search?nextpage=' + encodeURIComponent(token) +
      '&q=' + encodeURIComponent(query) + '&filter=videos',
      state.base
    );
  }

  const items = normalizeStreams(result.data.items);
  const nextToken = result.data.nextpage || null;
  if (nextToken) state.tokens.set(page + 1, nextToken);
  else state.tokens.delete(page + 1);

  return { videos: items, hasNext: Boolean(nextToken), base: result.base };
}

async function getChannel(channelId, page) {
  let state = channelPages.get(channelId);
  let result;

  if (page === 1 || !state) {
    result = await requestPiped('/channel/' + encodeURIComponent(channelId));
    state = {
      base: result.base,
      channel: mapChannel(result.data),
      tokens: new Map()
    };
    channelPages.set(channelId, state);
  } else {
    const token = state.tokens.get(page);
    if (!token) {
      return { channel: state.channel, videos: [], hasNext: false, base: state.base };
    }
    result = await requestPiped(
      '/nextpage/channel/' + encodeURIComponent(channelId) + '?nextpage=' + encodeURIComponent(token),
      state.base
    );
  }

  const videos = normalizeStreams(result.data.relatedStreams);
  const nextToken = result.data.nextpage || null;
  if (nextToken) state.tokens.set(page + 1, nextToken);
  else state.tokens.delete(page + 1);

  return {
    channel: state.channel,
    videos,
    hasNext: Boolean(nextToken),
    base: result.base
  };
}

async function proxyApi(req, res, requestUrl) {
  if (req.method !== 'GET') {
    return sendJson(res, 405, { error: 'Method not allowed' });
  }

  if (requestUrl.pathname === '/api/v1/search') {
    const query = String(requestUrl.searchParams.get('q') || '').trim().slice(0, 180);
    const page = Math.max(1, Math.min(20, Number(requestUrl.searchParams.get('page') || 1)));
    if (!query) return sendJson(res, 400, { error: 'Escreve o que queres pesquisar.' });

    try {
      const result = await searchVideos(query, page);
      return sendJson(res, 200, { videos: result.videos, hasNext: result.hasNext }, result.base, result.hasNext);
    } catch (error) {
      return sendJson(res, 502, {
        error: 'A pesquisa está temporariamente indisponível. Tenta novamente.',
        details: error.details || []
      });
    }
  }

  const channelPrefix = '/api/v1/channels/';
  if (requestUrl.pathname.startsWith(channelPrefix)) {
    const channelId = requestUrl.pathname.slice(channelPrefix.length);
    if (!/^[a-zA-Z0-9_-]{10,64}$/.test(channelId)) {
      return sendJson(res, 400, { error: 'Identificador de canal inválido.' });
    }
    const page = Math.max(1, Math.min(100, Number(requestUrl.searchParams.get('page') || 1) || 1));
    try {
      const result = await getChannel(channelId, page);
      return sendJson(res, 200, {
        channel: result.channel,
        videos: result.videos,
        hasNext: result.hasNext
      }, result.base, result.hasNext);
    } catch (error) {
      return sendJson(res, 502, {
        error: 'Não foi possível carregar este canal.',
        details: error.details || []
      });
    }
  }

  const streamPrefix = '/api/v1/streams/';
  if (requestUrl.pathname.startsWith(streamPrefix)) {
    const videoId = requestUrl.pathname.slice(streamPrefix.length);
    if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
      return sendJson(res, 400, { error: 'Identificador de vídeo inválido.' });
    }
    try {
      const result = await requestPiped('/streams/' + videoId);
      return sendJson(res, 200, result.data, result.base);
    } catch (error) {
      return sendJson(res, 502, {
        error: 'Não foi possível preparar este vídeo.',
        details: error.details || []
      });
    }
  }

  return sendJson(res, 404, { error: 'Endpoint não encontrado.' });
}

const server = http.createServer(async (req, res) => {
  const requestUrl = new URL(req.url, 'http://localhost');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  if (requestUrl.pathname === '/healthz') {
    return sendJson(res, 200, { ok: true, service: 'playhub-search', provider: 'Piped' });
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
    } catch {
      return send(res, 500, 'Não foi possível carregar o site.', 'text/plain; charset=utf-8');
    }
  }

  return send(res, 404, 'Not found', 'text/plain; charset=utf-8');
});

server.listen(PORT, HOST, () => {
  console.log('PlayHub a correr na porta ' + PORT + ' com a API Piped');
});

process.on('SIGTERM', () => server.close(() => process.exit(0)));
