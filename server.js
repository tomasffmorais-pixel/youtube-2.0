const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const PORT = Number(process.env.PORT || 3000);
const HOST = '0.0.0.0';
const INDEX_FILE = path.join(__dirname, 'index.html');
let youtubePromise = null;
let providerStatus = 'a iniciar';
const searchSessions = new Map();
const channelSessions = new Map();

function send(res, status, body, contentType = 'application/json; charset=utf-8') {
  res.statusCode = status;
  res.setHeader('Content-Type', contentType);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.end(body);
}
function sendJson(res, status, value, hasNext = false) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Expose-Headers', 'X-PlayHub-Instance, X-PlayHub-Has-Next');
  res.setHeader('X-PlayHub-Instance', 'YouTube.js');
  res.setHeader('X-PlayHub-Has-Next', hasNext ? 'true' : 'false');
  res.end(JSON.stringify(value));
}
async function getYouTube() {
  if (!youtubePromise) {
    youtubePromise = (async () => {
      const library = await import('youtubei.js');
      return library.Innertube.create({
        lang: 'pt-PT', location: 'PT', enable_safety_mode: true,
        retrieve_player: false, generate_session_locally: true, enable_session_cache: true
      });
    })().catch(error => { youtubePromise = null; throw error; });
  }
  return youtubePromise;
}
function textOf(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value.text === 'string') return value.text;
  if (typeof value.toString === 'function') {
    const result = value.toString();
    if (result && result !== '[object Object]') return result;
  }
  return '';
}
function parseCount(value) {
  const raw = textOf(value).toLowerCase().replace(/\s+/g, ' ').trim();
  const match = raw.match(/([0-9][0-9.,]*)\s*(mil|mi|m|k|b)?/i);
  if (!match) return 0;
  let numberText = match[1];
  if (numberText.includes(',') && numberText.includes('.')) numberText = numberText.replace(/\./g, '').replace(',', '.');
  else numberText = numberText.replace(',', '.');
  const number = Number.parseFloat(numberText);
  if (!Number.isFinite(number)) return 0;
  const suffix = (match[2] || '').toLowerCase();
  const multiplier = suffix === 'mil' || suffix === 'k' ? 1000 :
    suffix === 'mi' || suffix === 'm' ? 1000000 : suffix === 'b' ? 1000000000 : 1;
  return Math.round(number * multiplier);
}
function firstText(...values) {
  for (const value of values) {
    const text = textOf(value);
    if (text) return text;
  }
  return '';
}
function collectStatusLabels(video) {
  const labels = [];
  const add = value => {
    const text = textOf(value);
    if (text) labels.push(text);
  };
  const overlays = [
    ...(Array.from(video.thumbnail_overlays || [])),
    ...(Array.from(video.content_image && video.content_image.overlays || []))
  ];
  for (const overlay of overlays) {
    add(overlay.text);
    for (const badge of Array.from(overlay.badges || [])) add(badge.text || badge.label);
  }
  for (const badge of Array.from(video.badges || [])) add(badge.text || badge.label);
  const rows = video.metadata && video.metadata.metadata && video.metadata.metadata.metadata_rows || [];
  for (const row of Array.from(rows)) {
    add(row.title);
    for (const item of Array.from(row.contents || [])) add(item);
  }
  return labels;
}
function normalizeVideo(video, channelFallback = {}, channelType = 'videos') {
  if (!video) return null;
  const videoId = String(video.video_id || video.id || video.content_id || video.endpoint?.payload?.videoId || '');
  if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId)) return null;
  const author = video.author && typeof video.author === 'object' ? video.author : {};
  const metadata = video.metadata || {};
  const thumbnailView = video.content_image && video.content_image.image;
  const thumbnails = Array.isArray(video.thumbnails) ? video.thumbnails :
    (thumbnailView ? Array.from(thumbnailView) : []);
  const authorThumbnails = Array.isArray(author.thumbnails) ? author.thumbnails :
    (Array.isArray(channelFallback.authorThumbnails) ? channelFallback.authorThumbnails : []);
  const durationValue = video.duration && Number(video.duration.seconds || 0);
  const title = firstText(video.title, metadata.title, video.headline, video.accessibility?.accessibilityData?.label);
  const authorName = firstText(author.name, video.author, video.author_name, channelFallback.name);
  const authorId = String(author.id || video.author_id || video.channel_id || channelFallback.id || '');
  const rawDuration = firstText(video.duration?.text, video.length_text, video.duration,
    ...(Array.isArray(video.content_image?.overlays) ? video.content_image.overlays.flatMap(x => Array.from(x.badges || []).map(b => b.text)) : []));
  const parsedDuration = rawDuration.match(/^(?:(\d+):)?(\d{1,2}):(\d{2})$/);
  const secondsFromText = parsedDuration ? (Number(parsedDuration[1] || 0) * 3600 + Number(parsedDuration[2]) * 60 + Number(parsedDuration[3])) : 0;
  // Use apenas os indicadores estruturados do YouTube.js.
  // Palavras soltas em metadados e o separador "Em direto" não provam que está ao vivo.
  const isLive = video.is_live === true;
  const isUpcoming = video.is_upcoming === true;
  const isPremiere = video.is_premiere === true;
  return {
    type: 'video', contentType: channelType, title: title || 'Vídeo sem título', videoId,
    author: authorName, authorId,
    authorUrl: String(author.url || (authorId ? '/channel/' + authorId : '')),
    authorThumbnails: authorThumbnails.map(item => ({ url: item.url })).filter(item => item.url),
    videoThumbnails: thumbnails.map(item => ({ quality: Number(item.width || 0) >= 1280 ? 'maxres' : Number(item.width || 0) >= 640 ? 'high' : 'medium', url: item.url })).filter(item => item.url),
    description: firstText(video.description, metadata.description) || '',
    viewCount: parseCount(video.view_count || video.short_view_count || video.views || metadata.view_count),
    publishedText: firstText(video.published, video.published_time, video.publishedText),
    lengthSeconds: Number.isFinite(durationValue) && durationValue > 0 ? durationValue : secondsFromText,
    liveNow: isLive,
    isUpcoming,
    isPremiere,
    // Um vídeo listado no separador Live pode ser uma gravação antiga.
    liveState: isLive ? 'live' : isUpcoming ? 'upcoming' : 'video'
  };
}
function normalizeVideos(nodes, channelFallback = {}, channelType = 'videos') {
  return Array.from(nodes || []).map(video => normalizeVideo(video, channelFallback, channelType)).filter(Boolean);
}
function trimSessions(map, maxEntries = 50) {
  while (map.size > maxEntries) map.delete(map.keys().next().value);
}
function mapChannel(channel) {
  const metadata = channel && channel.metadata ? channel.metadata : {};
  const header = channel && channel.header ? channel.header : {};
  const name = channel && channel.title || metadata.title || textOf(header.title) ||
    (header.author && header.author.name) || 'Canal';
  const avatarList = metadata.avatar || metadata.thumbnail || (header.avatar && header.avatar.thumbnails) || [];
  return {
    author: String(name), name: String(name), subCount: parseCount(metadata.subscriber_count || header.subscriber_count || channel.subscriber_count),
    description: String(metadata.description || ''),
    authorThumbnails: Array.from(avatarList).map(item => ({ url: item.url })).filter(item => item.url),
    verified: false, bannerUrl: '',
    tabs: {
      videos: Boolean(channel && channel.has_videos),
      shorts: Boolean(channel && channel.has_shorts),
      live: Boolean(channel && channel.has_live_streams)
    }
  };
}
async function searchVideos(query, page) {
  const client = await getYouTube();
  let state = searchSessions.get(query);
  if (page === 1 || !state) {
    const feed = await client.search(query);
    state = { feed, pages: [normalizeVideos(feed.videos)] };
    searchSessions.set(query, state);
    trimSessions(searchSessions);
  } else if (page > state.pages.length + 1) return { videos: [], hasNext: false };
  while (state.pages.length < page && state.feed && state.feed.has_continuation) {
    state.feed = await state.feed.getContinuation();
    state.pages.push(normalizeVideos(state.feed.videos));
  }
  const videos = state.pages[page - 1] || [];
  const hasNext = page < state.pages.length ||
    (page === state.pages.length && Boolean(state.feed && state.feed.has_continuation));
  providerStatus = 'disponível';
  return { videos, hasNext };
}
async function getChannel(channelId, page, type = 'videos') {
  const tabs = {
    videos: { method: 'getVideos', key: 'videos' },
    shorts: { method: 'getShorts', key: 'shorts' },
    live: { method: 'getLiveStreams', key: 'live' }
  };
  const selectedTab = tabs[type];
  if (!selectedTab) throw new Error('Separador de canal inválido.');
  const client = await getYouTube();
  const sessionKey = channelId + ':' + type;
  let state = channelSessions.get(sessionKey);
  if (page === 1 || !state) {
    const baseChannel = await client.getChannel(channelId);
    const channelInfo = mapChannel(baseChannel);
    channelInfo.id = channelId;
    if (!channelInfo.tabs[selectedTab.key]) {
      return { channel: channelInfo, videos: [], hasNext: false };
    }
    const feed = await baseChannel[selectedTab.method]();
    state = {
      channel: channelInfo,
      feed,
      pages: [normalizeVideos(feed.videos, channelInfo, type)]
    };
    channelSessions.set(sessionKey, state);
    trimSessions(channelSessions);
  } else if (page > state.pages.length + 1) {
    return { channel: state.channel, videos: [], hasNext: false };
  }
  while (state.pages.length < page && state.feed && state.feed.has_continuation) {
    state.feed = await state.feed.getContinuation();
    state.pages.push(normalizeVideos(state.feed.videos, state.channel, type));
  }
  const videos = state.pages[page - 1] || [];
  const hasNext = page < state.pages.length ||
    (page === state.pages.length && Boolean(state.feed && state.feed.has_continuation));
  providerStatus = 'disponível';
  return { channel: state.channel, videos, hasNext };
}
async function proxyApi(req, res, requestUrl) {
  if (req.method !== 'GET') return sendJson(res, 405, { error: 'Método não permitido.' });
  if (requestUrl.pathname === '/api/v1/search') {
    const query = String(requestUrl.searchParams.get('q') || '').trim().slice(0, 180);
    const page = Math.max(1, Math.min(20, Number(requestUrl.searchParams.get('page') || 1)));
    if (!query) return sendJson(res, 400, { error: 'Escreve o que queres pesquisar.' });
    try {
      const result = await searchVideos(query, page);
      return sendJson(res, 200, result, result.hasNext);
    } catch (error) {
      providerStatus = 'temporariamente indisponível';
      console.error('[YouTube.js] erro na pesquisa:', error && error.message ? error.message : error);
      return sendJson(res, 502, { error: 'A pesquisa está temporariamente indisponível. Tenta novamente mais tarde.' });
    }
  }
  const channelPrefix = '/api/v1/channels/';
  if (requestUrl.pathname.startsWith(channelPrefix)) {
    const channelId = requestUrl.pathname.slice(channelPrefix.length);
    if (!/^[a-zA-Z0-9_-]{10,64}$/.test(channelId)) return sendJson(res, 400, { error: 'Identificador de canal inválido.' });
    const page = Math.max(1, Math.min(100, Number(requestUrl.searchParams.get('page') || 1) || 1));
    const type = String(requestUrl.searchParams.get('type') || 'videos').toLowerCase();
    if (!['videos', 'shorts', 'live'].includes(type)) return sendJson(res, 400, { error: 'Separador de canal inválido.' });
    try {
      const result = await getChannel(channelId, page, type);
      return sendJson(res, 200, result, result.hasNext);
    } catch (error) {
      providerStatus = 'temporariamente indisponível';
      console.error('[YouTube.js] erro ao carregar canal:', error && error.message ? error.message : error);
      return sendJson(res, 502, { error: 'Não foi possível carregar este canal. Tenta novamente.' });
    }
  }
  return sendJson(res, 404, { error: 'Endpoint não encontrado.' });
}
const server = http.createServer(async (req, res) => {
  const requestUrl = new URL(req.url, 'http://localhost');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (requestUrl.pathname === '/healthz') {
    return sendJson(res, 200, { ok: true, service: 'playhub-search', provider: 'YouTube.js', providerStatus });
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
    } catch { return send(res, 500, 'Não foi possível carregar o site.', 'text/plain; charset=utf-8'); }
  }
  return send(res, 404, 'Not found', 'text/plain; charset=utf-8');
});
server.listen(PORT, HOST, () => {
  console.log('PlayHub a correr na porta ' + PORT + ' com YouTube.js');
  getYouTube().then(client => client.search('música')).then(feed => {
    const count = Array.from(feed.videos || []).length;
    providerStatus = count ? 'disponível' : 'sem resultados no teste inicial';
    console.log('[YouTube.js] teste inicial de pesquisa: ' + count + ' vídeos');
  }).catch(error => {
    providerStatus = 'temporariamente indisponível';
    console.error('[YouTube.js] teste inicial falhou:', error && error.message ? error.message : error);
  });

  // Diagnóstico temporário: confirmar o formato real que o separador Em direto devolve.
  const diagnosticChannels = [
    'UC7mujbslC-jQMK54HImE3GQ',
    'UCtpnpcN0iBupTk3MtWPzZrQ'
  ];
  getYouTube().then(async client => {
    for (const id of diagnosticChannels) {
      try {
        const channel = await client.getChannel(id);
        const liveFeed = await channel.getLiveStreams();
        const samples = Array.from(liveFeed.videos || []).slice(0, 12).map(item => {
          const overlays = Array.from(item.thumbnail_overlays || []).map(x => ({
            type: x.type, style: x.style, text: textOf(x.text), icon: x.icon_type
          }));
          const badges = Array.from(item.badges || []).map(x => ({
            type: x.type, style: x.style, label: x.label, text: textOf(x.text)
          }));
          const contentOverlays = Array.from(item.content_image?.overlays || []).map(x => ({
            type: x.type, style: x.style, text: textOf(x.text),
            badges: Array.from(x.badges || []).map(b => ({style:b.style,label:b.label,text:textOf(b.text)}))
          }));
          return {
            nodeType: item.type,
            id: item.video_id || item.content_id || item.id || '',
            title: textOf(item.title) || textOf(item.metadata?.title),
            is_live: item.is_live,
            is_upcoming: item.is_upcoming,
            content_type: item.content_type,
            duration: textOf(item.length_text || item.duration?.text),
            badges, overlays, contentOverlays,
            keys: Object.keys(item).slice(0, 35)
          };
        });
        let resolvedLive = null;
        try {
          const endpoint = await client.resolveURL('https://www.youtube.com/channel/' + id + '/live');
          const payload = endpoint && endpoint.payload || {};
          const videoId = payload.videoId || payload.watchEndpoint?.videoId || payload.reelWatchEndpoint?.videoId || '';
          let info = null;
          if (videoId) {
            try {
              const videoInfo = await client.getInfo(videoId);
              const basic = videoInfo.basic_info || {};
              info = {
                id: videoId,
                title: basic.title || '',
                is_live: basic.is_live,
                is_live_content: basic.is_live_content,
                is_upcoming: basic.is_upcoming,
                channel_id: basic.channel_id
              };
            } catch (infoError) {
              info = { id: videoId, error: infoError?.message || String(infoError) };
            }
          }
          resolvedLive = {
            type: endpoint?.type,
            keys: Object.keys(endpoint || {}),
            payload,
            url: endpoint?.url || '',
            info
          };
        } catch (resolveError) {
          resolvedLive = { error: resolveError?.message || String(resolveError) };
        }
        console.log('[LIVE_DIAGNOSTIC] ' + id + ' ' + JSON.stringify({ samples, resolvedLive }));
      } catch (error) {
        console.error('[LIVE_DIAGNOSTIC] ' + id + ' falhou: ' + (error?.message || error));
      }
    }
  }).catch(error => console.error('[LIVE_DIAGNOSTIC] inicialização falhou: ' + (error?.message || error)));
});
process.on('SIGTERM', () => server.close(() => process.exit(0)));
