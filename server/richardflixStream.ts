/**
 * RichardFlix VOD — resuelve m3u8/mp4 nativo cuando se puede; si no, embed del host.
 */
import type { Request, Router } from "express";
import { vodCacheGet, vodCacheSet } from "./rfVodCache.js";

/** Mismo UA Safari que el POC de Apple TV (UnlimPlayResolver). */
const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";

const UNLIM = "https://unlimplay.com";
const UNLIM_MIRRORS = ["https://unlimplay.com", "https://www.unlimplay.com"] as const;

/** Si Unlim responde 403/licencia o timeout, no reintentar en cada película (era ~24s de espera). */
let unlimDownUntil = 0;
const UNLIM_DOWN_TTL_MS = 8 * 60 * 1000;

export type StreamLang = "latino" | "espanol" | "subtitulado";
export type StreamMediaType = "movie" | "tv";

/** Orden: native → verdes UnlimPlay (vidhide/filelions/earnvids) → resto. */
const HOST_PRIORITY = [
  "direct",
  "remux",
  "vidhide",
  "vidhide 2",
  "filelions",
  "earnvids",
  "earnvid",
  "streamwish",
  "streamwish 2",
  "voe",
  "voe 2",
  "voe 3",
  "filemoon",
  "filemoon 2",
  "netu",
  "netu 2",
  "netu2",
  "doodstream",
  "streamtape",
  "streamhg",
  "goodstream",
] as const;

/** Hosts que casi siempre son iframe con ads → último recurso. */
const IFRAME_ONLY_HOSTS = new Set([
  "doodstream",
  "dood",
  "streamtape",
  "streamhg",
  "goodstream",
  "vidsrc",
]);

function hostBase(name: string): string {
  return name.toLowerCase().replace(/[\s_-]+\d+$/, "").trim();
}

function isIframeOnlyHost(name: string): boolean {
  return IFRAME_ONLY_HOSTS.has(hostBase(name));
}

type EmbedsMap = Record<string, Record<string, string>>;

type ResolvedStream = {
  mode: "hls-direct" | "hls-proxy" | "mp4-direct" | "mp4-proxy" | "embed";
  url: string;
  referer: string;
  host: string;
  lang: StreamLang;
  validated: boolean;
};

type CacheEntry = { body: unknown; expiresAt: number };
const cache = new Map<string, CacheEntry>();
const CACHE_MAX_KEYS = 40;

function cacheGet<T>(key: string): T | null {
  const hit = cache.get(key);
  if (!hit || hit.expiresAt < Date.now()) {
    if (hit) cache.delete(key);
    return null;
  }
  return hit.body as T;
}

function cacheSet(key: string, body: unknown, ttlMs: number): void {
  if (cache.size >= CACHE_MAX_KEYS) {
    const now = Date.now();
    for (const [k, v] of cache) {
      if (v.expiresAt < now) cache.delete(k);
    }
    while (cache.size >= CACHE_MAX_KEYS) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }
  cache.set(key, { body, expiresAt: Date.now() + ttlMs });
}

function b64urlEncode(s: string): string {
  return Buffer.from(s, "utf8").toString("base64url");
}

function b64urlDecode(s: string): string {
  return Buffer.from(s, "base64url").toString("utf8");
}

/** Best-effort: pedir sin subs / max calidad en URLs de embed. */
function tuneEmbedUrl(url: string): string {
  try {
    const u = new URL(url);
    const set = (k: string, v: string) => {
      if (!u.searchParams.has(k)) u.searchParams.set(k, v);
    };
    set("sub", "0");
    set("subtitle", "0");
    set("subtitles", "0");
    set("captions", "0");
    set("ds_lang", "off");
    set("quality", "max");
    set("q", "max");
    return u.href;
  } catch {
    return url;
  }
}

/** Quita pistas SUBTITLES del master m3u8 cuando el proxy lo pide. */
function stripSubtitleRenditions(body: string): string {
  const lines = body.split("\n");
  const kept: string[] = [];
  for (const line of lines) {
    if (/TYPE=SUBTITLES/i.test(line)) continue;
    if (line.startsWith("#EXT-X-STREAM-INF")) {
      kept.push(line.replace(/SUBTITLES="[^"]*"\s*,?\s*/gi, ""));
      continue;
    }
    kept.push(line);
  }
  return kept.join("\n");
}

/** Unlim tiene buckets distintos (latino ≠ subtitulado) → confiar más en el track latino. */
function unlimLangBucketsDistinct(embeds: EmbedsMap): boolean {
  const keys = Object.keys(embeds).filter((k) => k !== "searched_names");
  if (keys.length < 2) return false;
  const lat = embeds.latino || embeds.espanol || embeds["español"];
  const sub = embeds.subtitulado;
  if (!lat || !sub) return true;
  const sig = (track: Record<string, string>) =>
    Object.entries(track)
      .filter(([h, u]) => h !== "searched_names" && typeof u === "string")
      .map(([h, u]) => `${h}:${u}`)
      .sort()
      .join("|");
  return sig(lat) !== sig(sub);
}

function isSpanishAudioLine(line: string): boolean {
  return (
    /LANGUAGE="es"/i.test(line) ||
    /NAME="[^"]*(Espa[nñ]ol|Latino|Spanish|Castellano|Mexican)[^"]*"/i.test(line)
  );
}

/**
 * Deja solo pistas AUDIO en español/latino y las marca DEFAULT.
 * Así el player no puede caer a English aunque ignore la selección de pista.
 */
function preferSpanishAudioRenditions(body: string): string {
  const lines = body.split("\n");
  const audioLines = lines.filter((l) => /TYPE=AUDIO/i.test(l));
  if (!audioLines.length) return body;

  const spanish = audioLines.filter(isSpanishAudioLine);
  if (!spanish.length) return body;

  spanish.sort((a, b) => {
    const score = (l: string) => (/latino|mexican|latam/i.test(l) ? 2 : 1);
    return score(b) - score(a);
  });

  const keepGroups = new Set<string>();
  for (const line of spanish) {
    const g = /GROUP-ID="([^"]+)"/i.exec(line)?.[1];
    if (g) keepGroups.add(g);
  }

  const primary = spanish[0]!;
  let primaryForced = primary
    .replace(/DEFAULT=(YES|NO)/gi, "DEFAULT=YES")
    .replace(/AUTOSELECT=(YES|NO)/gi, "AUTOSELECT=YES");
  if (!/DEFAULT=/i.test(primaryForced)) primaryForced += ",DEFAULT=YES";
  if (!/AUTOSELECT=/i.test(primaryForced)) primaryForced += ",AUTOSELECT=YES";

  const out: string[] = [];
  let injected = false;
  for (const line of lines) {
    if (/TYPE=AUDIO/i.test(line)) {
      if (!isSpanishAudioLine(line)) continue;
      if (!injected) {
        out.push(primaryForced);
        injected = true;
        continue;
      }
      if (line === primary || line === primaryForced) continue;
      let fixed = line
        .replace(/DEFAULT=(YES|NO)/gi, "DEFAULT=NO")
        .replace(/AUTOSELECT=(YES|NO)/gi, "AUTOSELECT=YES");
      out.push(fixed);
      continue;
    }
    if (line.startsWith("#EXT-X-STREAM-INF") && keepGroups.size) {
      let fixed = line;
      const ag = /AUDIO="([^"]+)"/i.exec(line)?.[1];
      if (ag && !keepGroups.has(ag)) {
        const first = [...keepGroups][0]!;
        fixed = fixed.replace(/AUDIO="[^"]*"/i, `AUDIO="${first}"`);
      }
      out.push(fixed);
      continue;
    }
    out.push(line);
  }
  return out.join("\n");
}

function embedPagePath(opts: {
  type: StreamMediaType;
  tmdbId: number;
  season?: number;
  episode?: number;
}): string {
  const { type, tmdbId, season = 1, episode = 1 } = opts;
  // Ruta histórica UnlimPlay / Apple TV.
  if (type === "movie") return `/play/embed/movie/${tmdbId}`;
  return `/play/embed/tv/${tmdbId}/${season}/${episode}`;
}

function embedPagePaths(opts: {
  type: StreamMediaType;
  tmdbId: number;
  season?: number;
  episode?: number;
}): string[] {
  const { type, tmdbId, season = 1, episode = 1 } = opts;
  // /f/embed suele traer finalizePlayer(); /play/embed a veces responde vacío y no hay que cortar ahí.
  if (type === "movie") {
    return [`/f/embed/movie/${tmdbId}`, `/play/embed/movie/${tmdbId}`, `/embed/movie/${tmdbId}`];
  }
  return [
    `/f/embed/tv/${tmdbId}/${season}/${episode}`,
    `/play/embed/tv/${tmdbId}/${season}/${episode}`,
    `/embed/tv/${tmdbId}/${season}/${episode}`,
  ];
}

function isUnlimDeadPage(status: number, text: string): boolean {
  if (status === 403 || status === 402) return true;
  const t = text.toLowerCase();
  return (
    t.includes("licencia multiembed") ||
    t.includes("ioncube") ||
    t.includes("license required") ||
    (text.length < 800 && t.includes("multiembed clean"))
  );
}

function orderedLangs(preferred: StreamLang, embeds: EmbedsMap): StreamLang[] {
  const extras = Object.keys(embeds).filter(
    (k) => k !== "searched_names" && !["latino", "espanol", "subtitulado", "español"].includes(k),
  );
  const raw = [preferred, "latino", "espanol", "subtitulado", ...extras];
  const seen = new Set<string>();
  const out: StreamLang[] = [];
  for (const lang of raw) {
    const key = lang.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (embeds[lang] || embeds[key]) out.push(lang as StreamLang);
  }
  return out.length ? out : [preferred];
}

function pickTrack(embeds: EmbedsMap, lang: StreamLang): Record<string, string> | null {
  const candidates = [lang, "latino", "espanol", "español", "subtitulado"];
  for (const key of candidates) {
    const track = embeds[key];
    if (track && typeof track === "object" && Object.keys(track).length) return track;
  }
  for (const [key, track] of Object.entries(embeds)) {
    if (key === "searched_names") continue;
    if (track && typeof track === "object" && Object.keys(track).length) return track;
  }
  return null;
}

function fallbackVidSrc(opts: {
  type: StreamMediaType;
  tmdbId: number;
  season?: number;
  episode?: number;
  lang: StreamLang;
}): { mode: "embed"; url: string; referer: string; host: string; lang: StreamLang } {
  const embeds = fallbackEmbedList(opts);
  const first = embeds[0]!;
  return {
    mode: "embed",
    url: first.url,
    referer: first.referer,
    host: first.host,
    lang: opts.lang,
  };
}

/** Params de idioma para embeds externos (Unlim a veces etiqueta mal el audio). */
function embedLangParams(lang: StreamLang): { multi: string; ds: string; vf: string } {
  if (lang === "subtitulado") return { multi: "english", ds: "en", vf: "en" };
  if (lang === "espanol") return { multi: "spanish", ds: "es", vf: "es" };
  // vidfast acepta lang=latino; multiembed lang=latino. No usar solo "es" (cae a castellano/EN).
  return { multi: "latino", ds: "es", vf: "latino" };
}

/** Hosts Unlim sin control real de audio (suelen ser el original en inglés). */
const LANG_UNRELIABLE_HOSTS = new Set([
  "vidhide",
  "filelions",
  "earnvids",
  "earnvid",
  "streamwish",
  "voe",
  "filemoon",
  "netu",
  "netu2",
  "doodstream",
  "dood",
  "streamtape",
  "streamhg",
  "goodstream",
  "vimeos",
  "videoapp",
]);

function isLangUnreliableHost(name: string): boolean {
  return LANG_UNRELIABLE_HOSTS.has(hostBase(name));
}

/** UnlimPlay cps/mf wrappers: ya no resuelven HLS (502). No servirlos como stream/embed. */
function isBrokenUnlimUrl(url: string): boolean {
  try {
    const u = new URL(url);
    if (!/unlimplay\.com$/i.test(u.hostname) && !/\.unlimplay\.com$/i.test(u.hostname)) {
      return false;
    }
    return /\/(cps|mf)\.php$/i.test(u.pathname) || u.pathname.includes("/cps.php");
  } catch {
    return /unlimplay\.com\/(cps|mf)\.php/i.test(url);
  }
}

function trackHasPlayableExternal(track: Record<string, string>): boolean {
  for (const [host, url] of Object.entries(track)) {
    if (host === "searched_names" || host === "direct" || host === "remux") continue;
    if (typeof url !== "string" || !url.startsWith("http")) continue;
    if (isBrokenUnlimUrl(url)) continue;
    if (/unlimplay\.com/i.test(url) && /\/(f\/)?(play\/)?embed\//i.test(url)) continue;
    return true;
  }
  return false;
}

function embedsLookUsable(embeds: EmbedsMap): boolean {
  for (const [lang, track] of Object.entries(embeds)) {
    if (lang === "searched_names" || !track || typeof track !== "object") continue;
    if (typeof track.direct === "string" && track.direct.startsWith("http") && (!isBrokenUnlimUrl(track.direct) || /\/cps\.php/i.test(track.direct))) {
      return true;
    }
    if (typeof track.remux === "string" && track.remux.startsWith("http") && !isBrokenUnlimUrl(track.remux)) {
      return true;
    }
    if (trackHasPlayableExternal(track)) return true;
    // cps.php/mf.php solos no cuentan: hay que caer a embeds públicos.
  }
  return false;
}

function fallbackEmbedList(opts: {
  type: StreamMediaType;
  tmdbId: number;
  season?: number;
  episode?: number;
  lang: StreamLang;
}): Array<{ host: string; url: string; referer: string }> {
  const { multi, ds, vf } = embedLangParams(opts.lang);
  const id = opts.tmdbId;
  // multiembed / vidfast respetan idioma; el resto es respaldo.
  if (opts.type === "tv") {
    const s = opts.season ?? 1;
    const e = opts.episode ?? 1;
    return [
      {
        host: "multiembed",
        url: `https://multiembed.mov/?video_id=${id}&tmdb=1&s=${s}&e=${e}&lang=${multi}`,
        referer: "https://multiembed.mov/",
      },
      {
        host: "vidfast",
        url: `https://vidfast.pro/tv/${id}/${s}/${e}?lang=${vf}`,
        referer: "https://vidfast.pro/",
      },
      {
        host: "vidsrc",
        url: `https://vidsrc.to/embed/tv/${id}/${s}/${e}?ds_lang=${ds}&autoplay=1`,
        referer: "https://vidsrc.to/",
      },
      {
        host: "vidlink",
        url: `https://vidlink.pro/tv/${id}/${s}/${e}?lang=${vf}`,
        referer: "https://vidlink.pro/",
      },
      {
        host: "2embed",
        url: `https://www.2embed.cc/embedtv/${id}&s=${s}&e=${e}`,
        referer: "https://www.2embed.cc/",
      },
      {
        host: "autoembed",
        url: `https://autoembed.co/tv/tmdb/${id}-${s}-${e}`,
        referer: "https://autoembed.co/",
      },
      {
        host: "vidsrc-me",
        url: `https://vidsrc.me/embed/tv?tmdb=${id}&season=${s}&episode=${e}`,
        referer: "https://vidsrc.me/",
      },
    ];
  }
  return [
    {
      host: "multiembed",
      url: `https://multiembed.mov/?video_id=${id}&tmdb=1&lang=${multi}`,
      referer: "https://multiembed.mov/",
    },
    {
      host: "vidfast",
      url: `https://vidfast.pro/movie/${id}?lang=${vf}`,
      referer: "https://vidfast.pro/",
    },
    {
      host: "vidsrc",
      url: `https://vidsrc.to/embed/movie/${id}?ds_lang=${ds}&autoplay=1`,
      referer: "https://vidsrc.to/",
    },
    {
      host: "vidlink",
      url: `https://vidlink.pro/movie/${id}?lang=${vf}`,
      referer: "https://vidlink.pro/",
    },
    {
      host: "2embed",
      url: `https://www.2embed.cc/embed/${id}`,
      referer: "https://www.2embed.cc/",
    },
    {
      host: "autoembed",
      url: `https://autoembed.co/movie/tmdb/${id}`,
      referer: "https://autoembed.co/",
    },
    {
      host: "vidsrc-me",
      url: `https://vidsrc.me/embed/movie?tmdb=${id}`,
      referer: "https://vidsrc.me/",
    },
  ];
}

function embedReferer(opts: {
  type: StreamMediaType;
  tmdbId: number;
  season?: number;
  episode?: number;
}): string {
  return `${UNLIM}${embedPagePath(opts)}`;
}

async function fetchText(
  url: string,
  referer: string,
  timeoutMs = 5000,
): Promise<{ text: string; finalUrl: string; status: number }> {
  const res = await fetch(url, {
    headers: {
      "User-Agent": UA,
      Accept: "text/html,application/xhtml+xml,*/*",
      Referer: referer,
      "Accept-Language": "es-MX,es;q=0.9",
    },
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  return { text, finalUrl: res.url, status: res.status };
}

// UnlimPlay solo sirve el player a peticiones con contexto de iframe y empuja el
// mapa de embeds al final del stream (~20 s después del primer byte).
async function fetchUnlimPage(
  url: string,
  referer: string,
  timeoutMs = 24000,
): Promise<{ status: number; text: string; data: EmbedsMap | null; complete: boolean }> {
  const res = await fetch(url, {
    headers: {
      "User-Agent": UA,
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "es-MX,es;q=0.9",
      Referer: referer,
      "Sec-Fetch-Dest": "iframe",
      "Sec-Fetch-Mode": "navigate",
      "Sec-Fetch-Site": "cross-site",
      "Upgrade-Insecure-Requests": "1",
    },
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.body) return { status: res.status, text: "", data: null, complete: false };

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let complete = false;
  try {
    while (text.length < 2_000_000) {
      const { value, done } = await reader.read();
      if (done) {
        complete = true;
        break;
      }
      text += decoder.decode(value, { stream: true });
      if (res.status >= 400) continue;
      /* Seguir leyendo: MasterX / mmv lat a veces llegan después de finalizePlayer. */
    }
  } catch {
    /* timeout: se evalúa lo recibido */
  } finally {
    reader.cancel().catch(() => {});
  }
  let data = res.status < 400 ? parseEmbedsMap(text) : null;
  if (data) data = mergeEmbedsWithMmvLatFromHtml(data, text);
  return {
    status: res.status,
    text,
    data,
    complete,
  };
}

function mergeEmbedsWithMmvLatFromHtml(embeds: EmbedsMap, html: string): EmbedsMap {
  const urls = extractMmvLatUrlsFromHtml(html);
  if (!urls.length) return promoteLatinoMmvDirect(embeds);
  const lat = { ...(embeds.latino ?? {}), direct: urls[0] };
  return promoteLatinoMmvDirect({ ...embeds, latino: lat });
}

function extractMmvLatUrlsFromHtml(html: string): string[] {
  const found: string[] = [];
  const re = /https:\/\/unlimplay\.com\/mmv\.php\/[^"'\s\\]+\/lat\/[^"'\s\\]+\/index\.m3u8/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const u = m[0];
    if (!isBrokenUnlimUrl(u) && !found.includes(u)) found.push(u);
  }
  return found;
}

type UnlimEmbedsOpts = {
  type: StreamMediaType;
  tmdbId: number;
  season?: number;
  episode?: number;
};

export function unlimEmbedsKey(opts: UnlimEmbedsOpts): string {
  return `emb:${opts.type}:${opts.tmdbId}:${opts.season ?? 1}:${opts.episode ?? 1}`;
}

/** API JSON que la página de UnlimPlay consulta aparte para el stream "direct" latino. */
async function fetchVimeosDirect(opts: UnlimEmbedsOpts): Promise<string | null> {
  const qs =
    opts.type === "tv"
      ? `id=${opts.tmdbId}&season=${opts.season ?? 1}&episode=${opts.episode ?? 1}`
      : `id=${opts.tmdbId}`;
  try {
    const res = await fetch(`https://vimeos.unlimplay.com/?${qs}`, {
      headers: { "User-Agent": UA, Accept: "application/json", Referer: `${UNLIM}/`, Origin: UNLIM },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return null;
    const d = (await res.json()) as { embeds?: { latino?: { direct?: string } } };
    const direct = d?.embeds?.latino?.direct;
    return typeof direct === "string" && direct.includes(".m3u8") ? direct : null;
  } catch {
    return null;
  }
}

/** `cacheable`: respuesta completa de UnlimPlay (con o sin servidores), no un error/timeout. */
async function fetchUnlimEmbedsLive(
  opts: UnlimEmbedsOpts,
): Promise<{ data: EmbedsMap | null; cacheable: boolean }> {
  const directPromise = fetchVimeosDirect(opts);
  let page = await fetchUnlimEmbedsPage(opts);
  // A veces la página cierra sin mandar finalizePlayer aunque el título sí tenga servidores.
  if (!page.data && page.cacheable) page = await fetchUnlimEmbedsPage(opts);
  // Solo omitir Vimeos si ya hay un .m3u8 real; cps.php / basura no cuenta.
  const direct = usableDirectUrl(page.data?.latino?.direct) ? null : await directPromise;
  if (!page.data && !direct) return { data: null, cacheable: false };
  let data: EmbedsMap = { ...(page.data ?? {}) };
  // Vimeos al final para que pise cps.php / basura del scrape de página.
  if (direct) data.latino = { ...(data.latino ?? {}), direct };
  data = promoteLatinoMmvDirect(data);
  data = await promoteLatinoCpsDirect(data, embedReferer(opts));
  return { data, cacheable: page.cacheable || Boolean(direct) };
}

async function fetchUnlimEmbedsPage(
  opts: UnlimEmbedsOpts,
): Promise<{ data: EmbedsMap | null; cacheable: boolean }> {
  if (Date.now() < unlimDownUntil) return { data: null, cacheable: false };

  const season = opts.season ?? 1;
  const episode = opts.episode ?? 1;
  const paths = embedPagePaths({ ...opts, season, episode });

  for (const origin of UNLIM_MIRRORS) {
    const referer = `${origin}/`;
    for (const path of paths) {
      try {
        const { text, status, data, complete } = await fetchUnlimPage(
          `${origin}${path}`,
          referer,
        );
        if (data) return { data, cacheable: true };
        if (isUnlimDeadPage(status, text) && status !== 403) {
          unlimDownUntil = Date.now() + UNLIM_DOWN_TTL_MS;
          return { data: null, cacheable: false };
        }
        // Página OK sin EMBEDS: probar la siguiente ruta (/f/embed, etc.).
      } catch {
        /* next */
      }
    }
  }

  unlimDownUntil = Date.now() + UNLIM_DOWN_TTL_MS;
  return { data: null, cacheable: false };
}

async function promoteLatinoCpsDirect(embeds: EmbedsMap, referer: string): Promise<EmbedsMap> {
  const lat = embeds.latino;
  if (!lat || typeof lat !== "object") return embeds;
  if (typeof lat.direct === "string" && /\/mmv\.php\//i.test(lat.direct)) return embeds;
  const hosts = ["earnvids", "earnvid", "streamwish", "streamwish 2", "hls", "filelions", "vidhide"];
  const candidates = [
    ...hosts.map((h) => lat[h]).filter((u): u is string => typeof u === "string"),
    ...Object.values(lat).filter((u): u is string => typeof u === "string"),
  ];
  const seen = new Set<string>();
  for (const url of candidates) {
    if (seen.has(url) || !/\/cps\.php/i.test(url)) continue;
    seen.add(url);
    if (await isReachablePlaylist(url, referer)) {
      return { ...embeds, latino: { ...lat, direct: url } };
    }
  }
  return embeds;
}

async function ensureLatinoDirect(
  opts: UnlimEmbedsOpts,
  embeds: EmbedsMap,
): Promise<EmbedsMap> {
  const referer = embedReferer(opts);
  let promoted = promoteLatinoMmvDirect(embeds);
  promoted = await promoteLatinoCpsDirect(promoted, referer);
  if (usableDirectUrl(promoted.latino?.direct) || /\/cps\.php/i.test(String(promoted.latino?.direct || ""))) {
    return promoted;
  }
  const direct = await fetchVimeosDirect(opts);
  if (!direct) return promoted;
  return promoteLatinoMmvDirect({
    ...promoted,
    latino: { ...(promoted.latino ?? {}), direct },
  });
}

export async function fetchUnlimEmbeds(
  opts: UnlimEmbedsOpts,
  { fresh = false }: { fresh?: boolean } = {},
): Promise<EmbedsMap | null> {
  const key = unlimEmbedsKey(opts);
  if (!fresh) {
    const cached = cacheGet<EmbedsMap>(key);
    // Ignorar mapas en caché que solo traen cps.php/mf.php muertos.
    if (cached && embedsLookUsable(cached)) {
      const withDirect = await ensureLatinoDirect(opts, cached);
      if (withDirect !== cached) cacheSet(key, withDirect, 20 * 60 * 1000);
      return withDirect;
    }
    const stored = await vodCacheGet(key);
    if (stored?.data && embedsLookUsable(stored.data)) {
      const withDirect = await ensureLatinoDirect(opts, stored.data);
      cacheSet(key, withDirect, 20 * 60 * 1000);
      return withDirect;
    }
  }

  const { data, cacheable } = await fetchUnlimEmbedsLive(opts);
  if (data && embedsLookUsable(data)) cacheSet(key, data, 20 * 60 * 1000);
  // Solo persistir mapas útiles; no re-envenenar Firestore con cps.php.
  if (cacheable && data && embedsLookUsable(data)) await vodCacheSet(key, data);
  return data;
}

/** Para el precalentado: resultado explícito sin pasar por la caché. */
export async function warmUnlimEmbeds(
  opts: UnlimEmbedsOpts,
): Promise<"ok" | "empty" | "error" | "down"> {
  if (Date.now() < unlimDownUntil) return "down";
  const key = unlimEmbedsKey(opts);
  const { data, cacheable } = await fetchUnlimEmbedsLive(opts);
  if (data && embedsLookUsable(data)) {
    cacheSet(key, data, 20 * 60 * 1000);
    if (cacheable) await vodCacheSet(key, data);
    return "ok";
  }
  if (data && !embedsLookUsable(data)) {
    // Mapa solo cps/mf: no cachear; marca Unlim degradado un rato.
    unlimDownUntil = Date.now() + UNLIM_DOWN_TTL_MS;
    return "empty";
  }
  if (cacheable) return "empty";
  return Date.now() < unlimDownUntil ? "down" : "error";
}

function extractJsonObjectAfter(text: string, marker: string): string | null {
  let from = 0;
  while (from < text.length) {
    const idx = text.indexOf(marker, from);
    if (idx < 0) return null;
    const after = idx + marker.length;
    // Saltar espacios hasta el '{'
    let start = after;
    while (start < text.length && /\s/.test(text[start])) start++;
    if (text[start] !== "{") {
      from = after;
      continue;
    }
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inStr) {
        if (esc) {
          esc = false;
          continue;
        }
        if (ch === "\\") {
          esc = true;
          continue;
        }
        if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') {
        inStr = true;
        continue;
      }
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) return text.slice(start, i + 1);
      }
    }
    from = after;
  }
  return null;
}

function parseEmbedsMap(text: string): EmbedsMap | null {
  const candidates = [
    extractJsonObjectAfter(text, "finalizePlayer("),
    extractJsonObjectAfter(text, "const EMBEDS = "),
    extractJsonObjectAfter(text, "let EMBEDS = "),
    extractJsonObjectAfter(text, "var EMBEDS = "),
  ].filter(Boolean) as string[];

  for (const raw of candidates) {
    try {
      const data = JSON.parse(raw) as EmbedsMap;
      if (data && typeof data === "object" && !Array.isArray(data)) {
        const langs = Object.keys(data);
        if (
          langs.some(
            (k) => data[k] && typeof data[k] === "object" && !Array.isArray(data[k]),
          )
        ) {
          return data;
        }
      }
    } catch {
      /* try next */
    }
  }
  return null;
}

function extractM3u8(html: string): string | null {
  const hits = html.match(/https?:\/\/[^\s"'<>\\]+\.m3u8[^\s"'<>\\]*/g);
  if (!hits?.length) return null;
  // Preferir playlists que no parezcan ads/thumbnails
  const ranked = hits.sort((a, b) => scoreMediaUrl(b) - scoreMediaUrl(a));
  return ranked[0] ?? null;
}

function extractMp4(html: string): string | null {
  const hits = html.match(/https?:\/\/[^\s"'<>\\]+\.mp4[^\s"'<>\\]*/g);
  if (!hits?.length) return null;
  const filtered = hits.filter((u) => !u.includes("image.tmdb") && !/poster|thumb|preview/i.test(u));
  const ranked = (filtered.length ? filtered : hits).sort((a, b) => scoreMediaUrl(b) - scoreMediaUrl(a));
  return ranked[0] ?? null;
}

function scoreMediaUrl(url: string): number {
  let s = 0;
  if (/\.m3u8($|\?)/i.test(url)) s += 50;
  if (/\.mp4($|\?)/i.test(url)) s += 40;
  if (/master|index|playlist|hls/i.test(url)) s += 20;
  if (/1080|720|480/i.test(url)) s += 10;
  if (/ads?|preroll|banner|pixel|track/i.test(url)) s -= 80;
  return s;
}

/** Multi-señal: jwplayer sources, file:, hls:, JSON embebido. */
function extractJsMediaUrls(html: string): string[] {
  const out: string[] = [];
  const push = (u: string) => {
    if (!u.startsWith("http")) return;
    if (!/\.m3u8|\.mp4/i.test(u)) return;
    if (!out.includes(u)) out.push(u);
  };

  for (const re of [
    /["'](https?:\/\/[^"']+\.m3u8[^"']*)["']/gi,
    /["'](https?:\/\/[^"']+\.mp4[^"']*)["']/gi,
    /file\s*[:=]\s*["'](https?:\/\/[^"']+)["']/gi,
    /sources?\s*[:=]\s*\[\s*\{\s*file\s*:\s*["'](https?:\/\/[^"']+)["']/gi,
    /src\s*:\s*["'](https?:\/\/[^"']+\.(?:m3u8|mp4)[^"']*)["']/gi,
  ]) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(html))) {
      if (m[1]) push(m[1].replace(/\\u0026/g, "&").replace(/\\\//g, "/"));
    }
  }

  return out.sort((a, b) => scoreMediaUrl(b) - scoreMediaUrl(a));
}

function looksLikeAdPayload(text: string): boolean {
  const t = text.slice(0, 800).toLowerCase();
  if (t.includes("#extm3u") || t.includes("ftyp")) return false;
  if (t.includes("<!doctype html") || t.includes("<html")) return true;
  if (t.includes("cf-browser-verification") || t.includes("just a moment")) return true;
  return false;
}

async function resolveWaaw(embedUrl: string, referer: string): Promise<string | null> {
  const vid = embedUrl.match(/waaw\.to\/f\/([^/?]+)/i)?.[1];
  if (!vid) return null;
  const inner = `https://waaw.to/e/${vid}?http_referer=${encodeURIComponent(referer)}&autoplay=no&embed_from=embed_from`;
  const { text } = await fetchText(inner, `https://waaw.to/f/${vid}`);
  return extractM3u8(text);
}

async function resolveAjaxFileHost(embedUrl: string, referer: string): Promise<string | null> {
  const { text, finalUrl } = await fetchText(embedUrl, referer);
  if (looksLikeAdPayload(text) && !extractM3u8(text) && !extractMp4(text)) {
    /* sigue intentando APIs */
  }

  const jsHits = extractJsMediaUrls(text);
  const inline = jsHits[0] ?? extractM3u8(text) ?? extractMp4(text);
  if (inline) return inline;

  const fileCode =
    finalUrl.match(/\/(?:e|v|embed|f)\/([a-zA-Z0-9]+)/i)?.[1] ??
    text.match(/file_code\s*=\s*["']([^"']+)/i)?.[1] ??
    text.match(/["']file_code["']\s*:\s*["']([^"']+)/i)?.[1];
  if (!fileCode) return null;

  const host = new URL(finalUrl).hostname;
  const apis = [
    `https://${host}/ajax/embed/get?id=${fileCode}`,
    `https://${host}/ajax/b/embed/get?id=${fileCode}`,
    `https://${host}/api/source/${fileCode}`,
    `https://${host}/mediainfo/${fileCode}`,
    `https://${host}/dl`,
  ];

  for (const api of apis) {
    try {
      const res = await fetch(api, {
        method: "POST",
        headers: {
          "User-Agent": UA,
          Referer: finalUrl,
          "X-Requested-With": "XMLHttpRequest",
          Accept: "application/json, text/plain, */*",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: `id=${encodeURIComponent(fileCode)}`,
        signal: AbortSignal.timeout(8000),
      });
      const body = await res.text();
      if (looksLikeAdPayload(body)) continue;
      const fromJs = extractJsMediaUrls(body)[0];
      const fromText = fromJs ?? extractM3u8(body) ?? extractMp4(body);
      if (fromText) return fromText;
      try {
        const j = JSON.parse(body) as Record<string, unknown>;
        for (const k of ["file", "source", "url", "link", "hls", "src"]) {
          const v = j[k];
          if (typeof v === "string" && (v.includes(".m3u8") || v.includes(".mp4"))) return v;
        }
        const sources = j.sources;
        if (Array.isArray(sources)) {
          for (const s of sources) {
            if (s && typeof s === "object" && "file" in s && typeof (s as { file: string }).file === "string") {
              const f = (s as { file: string }).file;
              if (f.includes(".m3u8") || f.includes(".mp4")) return f;
            }
          }
        }
      } catch {
        /* ignore */
      }
    } catch {
      /* next api */
    }
  }
  return null;
}

/** Remux/UnlimPlay a menudo ignoran Range y mandan el archivo entero: leer pocos bytes y cancelar. */
async function readPrefixBytes(
  url: string,
  headers: Record<string, string>,
  maxBytes: number,
): Promise<{ status: number; buf: Buffer } | null> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 12000);
  try {
    const res = await fetch(url, {
      headers,
      redirect: "follow",
      signal: ac.signal,
    });
    if (!res.ok || !res.body) {
      return { status: res.status, buf: Buffer.alloc(0) };
    }
    const reader = res.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const need = maxBytes - total;
      chunks.push(Buffer.from(value.subarray(0, need)));
      total += Math.min(value.byteLength, need);
      if (total >= maxBytes) break;
    }
    try {
      await reader.cancel();
    } catch {
      /* ignore */
    }
    // No abortar el AbortController aquí: puede emitir 'error' no manejado en undici.
    return { status: res.status, buf: Buffer.concat(chunks).subarray(0, maxBytes) };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function isValidRemux(url: string): Promise<boolean> {
  const hit = await readPrefixBytes(
    url,
    {
      "User-Agent": UA,
      Referer: `${UNLIM}/`,
      Origin: UNLIM,
      Range: "bytes=0-2047",
      Accept: "*/*",
    },
    64,
  );
  if (!hit || hit.status >= 400 || hit.buf.length < 8) return false;
  return hit.buf.subarray(4, 8).toString("utf8") === "ftyp";
}

function isVimeosUrl(url: string): boolean {
  try {
    return /(^|\.)vimeos\.[a-z]+$/i.test(new URL(url).hostname);
  } catch {
    return /vimeos\./i.test(url);
  }
}

/** URL de HLS “direct” usable (no cps/mf). */
function usableDirectUrl(u: unknown): u is string {
  return typeof u === "string" && u.includes(".m3u8") && !isBrokenUnlimUrl(u);
}

/** MasterX del bucket latino: /lat/ o /auto/ (nunca /esp/ ni /sub/). */
function isTrustedLatinoMmvHls(url: string): boolean {
  if (!/\/mmv\.php\//i.test(url) || !/\.m3u8/i.test(url) || isBrokenUnlimUrl(url)) return false;
  if (/\/(esp|sub)\//i.test(url)) return false;
  return /\/(lat|auto)\//i.test(url);
}

function promoteLatinoMmvDirect(embeds: EmbedsMap): EmbedsMap {
  if (usableDirectUrl(embeds.latino?.direct)) return embeds;
  const lat = embeds.latino;
  if (!lat || typeof lat !== "object") return embeds;
  let direct: string | null = null;
  let fallback: string | null = null;
  for (const [name, url] of Object.entries(lat)) {
    if (typeof url !== "string" || !isTrustedLatinoMmvHls(url)) continue;
    if (/\/lat\//i.test(url)) {
      if (!direct || /master\s*x\s*1/i.test(name)) direct = url;
    } else if (!fallback || /master\s*x\s*1/i.test(name)) {
      fallback = url;
    }
  }
  const picked = direct || fallback;
  if (!picked) return embeds;
  return { ...embeds, latino: { ...lat, direct: picked } };
}

async function isReachablePlaylist(url: string, referer: string): Promise<boolean> {
  const probe = await probePlaylist(url, referer);
  return probe.ok;
}

/** Lee el master m3u8 y detecta si trae pista de audio en español/latino. */
async function probePlaylist(
  url: string,
  referer: string,
): Promise<{ ok: boolean; hasSpanishAudio: boolean; timedOut?: boolean }> {
  // Vimeos CDN: 403 si llega Referer/Origin de UnlimPlay.
  const headers: Record<string, string> = isVimeosUrl(url)
    ? { "User-Agent": UA, Accept: "*/*", Range: "bytes=0-8191" }
    : {
        "User-Agent": UA,
        Referer: referer,
        Origin: UNLIM,
        Accept: "*/*",
        Range: "bytes=0-8191",
      };
  const hit = await readPrefixBytes(url, headers, 8192);
  if (!hit || hit.status >= 400) return { ok: false, hasSpanishAudio: false };
  const text = hit.buf.toString("utf8");
  if (!text.includes("#EXTM3U")) return { ok: false, hasSpanishAudio: false };
  const hasSpanishAudio =
    /TYPE=AUDIO[^\n]*LANGUAGE="es"/i.test(text) ||
    /TYPE=AUDIO[^\n]*NAME="[^"]*(Espa[nñ]ol|Latino|Spanish|Castellano)[^"]*"/i.test(text);
  return { ok: true, hasSpanishAudio };
}

async function resolveHostStream(
  host: string,
  embedUrl: string,
  referer: string,
): Promise<{ streamUrl: string | null; kind: "hls" | "mp4" | "embed" }> {
  const unwrapNested = (raw: string): { streamUrl: string; kind: "hls" | "mp4" } | null => {
    try {
      const u = new URL(raw);
      const nested = u.searchParams.get("url");
      if (nested) {
        const deep = unwrapNested(nested);
        if (deep) return deep;
        if (/\.m3u8/i.test(nested)) return { streamUrl: nested, kind: "hls" };
        if (/\.mp4/i.test(nested)) return { streamUrl: nested, kind: "mp4" };
      }
    } catch {
      /* ignore */
    }
    if (/\.m3u8/i.test(raw)) return { streamUrl: raw, kind: "hls" };
    if (/\.mp4/i.test(raw)) return { streamUrl: raw, kind: "mp4" };
    return null;
  };

  if (host === "direct") {
    // cps.php a veces SÍ devuelve un master m3u8 (p. ej. Transformers 2007 latino).
    if (isBrokenUnlimUrl(embedUrl)) {
      if (/\/cps\.php/i.test(embedUrl) && (await isReachablePlaylist(embedUrl, referer))) {
        return { streamUrl: embedUrl, kind: "hls" };
      }
      const nested = unwrapNested(embedUrl);
      if (nested && !isBrokenUnlimUrl(nested.streamUrl)) return nested;
      return { streamUrl: null, kind: "embed" };
    }

    const unwrapped = unwrapNested(embedUrl);
    if (unwrapped && !isBrokenUnlimUrl(unwrapped.streamUrl)) return unwrapped;

    try {
      const { text, finalUrl } = await fetchText(embedUrl, referer);
      const fromHtml = extractM3u8(text) ?? extractMp4(text);
      if (fromHtml && !isBrokenUnlimUrl(fromHtml)) {
        return {
          streamUrl: fromHtml,
          kind: fromHtml.includes(".m3u8") ? "hls" : "mp4",
        };
      }
      const again = unwrapNested(finalUrl);
      if (again && !isBrokenUnlimUrl(again.streamUrl)) return again;
    } catch {
      /* fallthrough */
    }
    return { streamUrl: null, kind: "embed" };
  }

  if (host === "remux") {
    const unwrapped = unwrapNested(embedUrl);
    const candidate = unwrapped?.streamUrl || embedUrl;
    if (await isValidRemux(candidate)) {
      return { streamUrl: candidate, kind: "mp4" };
    }
    return { streamUrl: null, kind: "embed" };
  }

  if (host === "netu" || host === "netu2" || host === "netu 2" || /waaw\.to/i.test(embedUrl)) {
    const m3u8 = await resolveWaaw(embedUrl, referer);
    return { streamUrl: m3u8, kind: m3u8 ? "hls" : "embed" };
  }

  const streamUrl = await resolveAjaxFileHost(embedUrl, referer);
  if (!streamUrl) return { streamUrl: null, kind: "embed" };
  if (streamUrl.includes(".m3u8")) return { streamUrl, kind: "hls" };
  if (streamUrl.includes(".mp4")) return { streamUrl, kind: "mp4" };
  return { streamUrl: null, kind: "embed" };
}

async function validateStream(url: string, referer: string): Promise<boolean> {
  if (/\.mp4($|\?)/i.test(url) || url.includes("remux.unlimplay.com")) {
    return isValidRemux(url);
  }
  return isReachablePlaylist(url, referer);
}

function proxyUrlFor(
  target: string,
  referer: string,
  req: Request,
  opts?: { audioEs?: boolean },
): string {
  const xfProto = String(req.headers["x-forwarded-proto"] || "")
    .split(",")[0]
    .trim();
  let proto = xfProto || req.protocol || "https";
  const host = req.get("host") || "cmu-2027-assistant.onrender.com";
  // Render / Cloudflare: nunca devolver http:// en playlists (mixed content en web).
  if (host.includes("onrender.com") || host.includes("cloudflare")) {
    proto = "https";
  }
  const base = `${proto}://${host}/rf/stream/proxy`;
  const audio = opts?.audioEs ? "&audio=es" : "";
  return `${base}?u=${b64urlEncode(target)}&r=${b64urlEncode(referer)}&nosubs=1${audio}`;
}

function packResolved(
  streamUrl: string,
  kind: "hls" | "mp4",
  referer: string,
  host: string,
  lang: StreamLang,
  validated: boolean,
  req: Request,
): ResolvedStream {
  const isHls = kind === "hls";
  const audioEs = lang === "latino" || lang === "espanol";
  // El navegador no puede reproducir m3u8 cross-origin de UnlimPlay: siempre proxy HLS.
  if (isHls) {
    return {
      mode: "hls-proxy",
      url: proxyUrlFor(streamUrl, referer, req, { audioEs }),
      referer,
      host,
      lang,
      validated,
    };
  }
  return {
    mode: "mp4-proxy",
    url: proxyUrlFor(streamUrl, referer, req, { audioEs }),
    referer,
    host,
    lang,
    validated,
  };
}

/** Hosts cuya extracción nativa falló hace poco: se sirven directo como embed. */
const extractFailUntil = new Map<string, number>();
const EXTRACT_FAIL_TTL_MS = 60 * 60 * 1000;

function pickFallbackEmbed(
  opts: {
    type: StreamMediaType;
    tmdbId: number;
    season?: number;
    episode?: number;
    lang: StreamLang;
    hostIndex?: number;
  },
): { mode: "embed"; url: string; referer: string; host: string; lang: StreamLang } {
  const list = fallbackEmbedList(opts);
  const pick = list[Math.min(Math.max(0, opts.hostIndex ?? 0), list.length - 1)]!;
  return {
    mode: "embed",
    url: pick.url,
    referer: pick.referer,
    host: pick.host,
    lang: opts.lang,
  };
}

export async function resolvePlayableStream(
  req: Request,
  opts: {
    type: StreamMediaType;
    tmdbId: number;
    season?: number;
    episode?: number;
    lang: StreamLang;
    hostIndex?: number;
    /** Solo intentar HLS/mp4 nativo (direct/remux). Si falla → null. */
    forceNative?: boolean;
  },
): Promise<ResolvedStream | { mode: "embed"; url: string; referer: string; host: string; lang: StreamLang } | null> {
  const embedsRaw = await fetchUnlimEmbeds(opts);
  // Si el mapa solo trae cps.php/mf.php muertos, saltar a embeds públicos (salvo remux/direct validable).
  const onlyBrokenUnlim = Boolean(embedsRaw) && !embedsLookUsable(embedsRaw || {});
  const publicList = fallbackEmbedList(opts);
  const preferPublicLang = opts.lang === "latino" || opts.lang === "espanol";
  const idx = Math.max(0, opts.hostIndex ?? 0);
  const forceNative = Boolean(opts.forceNative);

  if (!embedsRaw) {
    if (forceNative) return null;
    return pickFallbackEmbed(opts);
  }

  // native=1 nunca debe devolver multiembed/vidsrc (suelen ser EN).

  const langs = orderedLangs(opts.lang, embedsRaw);
  const referer = embedReferer(opts);

  // idx 0 o forceNative: intentar HLS nativo. Para latino/español SOLO si el m3u8 trae pista ES.
  if (idx === 0 || forceNative) {
    for (const lang of langs) {
      const track = embedsRaw[lang] || pickTrack(embedsRaw, lang);
      if (!track) continue;
      const direct = track.direct;
      if (typeof direct === "string" && (usableDirectUrl(direct) || isBrokenUnlimUrl(direct))) {
        const { streamUrl, kind } = await resolveHostStream("direct", direct, referer);
        if (streamUrl && kind === "hls" && (!isBrokenUnlimUrl(streamUrl) || /\/cps\.php/i.test(streamUrl))) {
          const probe = await Promise.race([
            probePlaylist(streamUrl, referer),
            new Promise<{ ok: boolean; hasSpanishAudio: boolean; timedOut?: boolean }>((r) =>
              setTimeout(() => r({ ok: false, hasSpanishAudio: false, timedOut: true }), 10000),
            ),
          ]);
          if (probe.ok) {
            if (
              preferPublicLang &&
              !probe.hasSpanishAudio &&
              !isTrustedLatinoMmvHls(direct) &&
              !/\/cps\.php/i.test(direct)
            ) {
              // Direct sin audio ES → no usar (suele ser inglés).
              continue;
            }
            // Empaquetar con el idioma pedido (latino/español) para que el proxy
            // aplique audio=es aunque el m3u8 haya salido del bucket subtitulado.
            const packLang = preferPublicLang ? opts.lang : lang;
            return packResolved(streamUrl, "hls", referer, "direct", packLang, true, req);
          }
          // Probe lento (CDN): para latino aún servir — el proxy fuerza audio=es.
          if (preferPublicLang && probe.timedOut) {
            return packResolved(streamUrl, "hls", referer, "direct", opts.lang, true, req);
          }
        }
      }
    }

    if (!preferPublicLang || forceNative) {
      for (const lang of langs) {
        const track = embedsRaw[lang] || pickTrack(embedsRaw, lang);
        if (!track?.remux || typeof track.remux !== "string") continue;
        if (isBrokenUnlimUrl(track.remux)) continue;
        const { streamUrl, kind } = await resolveHostStream("remux", track.remux, referer);
        if (streamUrl && kind === "mp4") {
          return packResolved(streamUrl, "mp4", `${UNLIM}/`, "remux", lang, true, req);
        }
      }

      if (opts.type !== "tv") {
        const candidate = `https://remux.unlimplay.com/remux?id=${opts.tmdbId}`;
        if (await isValidRemux(candidate)) {
          return packResolved(candidate, "mp4", `${UNLIM}/`, "remux", opts.lang, true, req);
        }
      }
    }

    if (forceNative) return null;
  }

  if (onlyBrokenUnlim) {
    // Unlim mapa podrido → cadena pública (vidfast/vidsrc/…).
    unlimDownUntil = Date.now() + UNLIM_DOWN_TTL_MS;
    if (forceNative) return null;
    return pickFallbackEmbed(opts);
  }

  const track = pickTrack(embedsRaw, opts.lang);
  if (!track) return pickFallbackEmbed(opts);

  const ordered = HOST_PRIORITY.filter((h) => track[h]).map((h) => [h, track[h]] as const);
  const extras = Object.entries(track).filter(
    ([h]) => h !== "searched_names" && !HOST_PRIORITY.includes(h as (typeof HOST_PRIORITY)[number]),
  );
  // Si Unlim separa latino ≠ subtitulado, confiar en hosts del track latino (aunque sean “unreliable”).
  const trustUnlimLang = preferPublicLang && unlimLangBucketsDistinct(embedsRaw);
  const reliable = [...ordered, ...extras].filter(([h]) => !isLangUnreliableHost(h));
  const unreliable = [...ordered, ...extras].filter(([h]) => isLangUnreliableHost(h));
  const allHosts = trustUnlimLang
    ? [...ordered, ...extras]
    : preferPublicLang
      ? [...reliable, ...unreliable]
      : [...ordered, ...extras];

  // Latino sin HLS ES: si Unlim tiene buckets distintos, intentar hosts Unlim ANTES que multiembed (EN).
  if (preferPublicLang && !trustUnlimLang && idx < publicList.length) {
    return pickFallbackEmbed(opts);
  }

  const unlimIdx =
    preferPublicLang && !trustUnlimLang ? Math.max(0, idx - publicList.length) : idx;
  const slice = allHosts.slice(unlimIdx);

  // Intentar extracción limpia en pocos hosts (con tope de tiempo total).
  const deadline = Date.now() + 12000;
  for (const [host, embedUrl] of slice) {
    if (Date.now() > deadline) break;
    if (typeof embedUrl !== "string" || !embedUrl.startsWith("http")) continue;
    if (host === "direct" || host === "remux") continue;
    if (isBrokenUnlimUrl(embedUrl)) continue;
    if (isIframeOnlyHost(host)) continue;
    if (preferPublicLang && !trustUnlimLang && isLangUnreliableHost(host)) continue;
    const hostKey = host.replace(/\s*\d+$/, "");
    if ((extractFailUntil.get(hostKey) ?? 0) > Date.now()) continue;

    try {
      const { streamUrl, kind } = await Promise.race([
        resolveHostStream(host, embedUrl, referer),
        new Promise<{ streamUrl: null; kind: "embed" }>((resolve) =>
          setTimeout(() => resolve({ streamUrl: null, kind: "embed" }), 4000),
        ),
      ]);
      if (streamUrl && (kind === "hls" || kind === "mp4") && !isBrokenUnlimUrl(streamUrl)) {
        const ok = await Promise.race([
          validateStream(streamUrl, referer),
          new Promise<boolean>((r) => setTimeout(() => r(false), 2500)),
        ]);
        if (!ok) continue;
        extractFailUntil.delete(hostKey);
        return packResolved(streamUrl, kind, referer, host, opts.lang, true, req);
      }
    } catch {
      /* next host */
    }
    extractFailUntil.set(hostKey, Date.now() + EXTRACT_FAIL_TTL_MS);
  }

  for (const [host, embedUrl] of slice) {
    if (typeof embedUrl !== "string" || !embedUrl.startsWith("http")) continue;
    if (host === "direct" || host === "remux") continue;
    if (isBrokenUnlimUrl(embedUrl)) continue;
    if (/unlimplay\.com/i.test(embedUrl) && /\/(f\/)?(play\/)?embed\//i.test(embedUrl)) continue;
    if (preferPublicLang && !trustUnlimLang && isLangUnreliableHost(host)) continue;
    return { mode: "embed", url: tuneEmbedUrl(embedUrl), referer, host, lang: opts.lang };
  }

  if (preferPublicLang) {
    return pickFallbackEmbed({ ...opts, hostIndex: Math.min(idx, publicList.length - 1) });
  }

  for (const [host, embedUrl] of allHosts) {
    if (typeof embedUrl !== "string" || !embedUrl.startsWith("http")) continue;
    if (host === "direct" || host === "remux") continue;
    if (isBrokenUnlimUrl(embedUrl)) continue;
    if (/unlimplay\.com/i.test(embedUrl) && /\/(f\/)?(play\/)?embed\//i.test(embedUrl)) continue;
    return { mode: "embed", url: tuneEmbedUrl(embedUrl), referer, host, lang: opts.lang };
  }

  return pickFallbackEmbed(opts);
}

function rewriteM3u8(
  body: string,
  targetUrl: string,
  referer: string,
  req: Request,
  opts: { stripSubs?: boolean; audioEs?: boolean } = {},
): string {
  const base = new URL(targetUrl);
  const proxyOpts = opts.audioEs ? { audioEs: true } : undefined;

  /** Emby HLS: segmentos relativos pierden ?api_key=. NO copiar DeviceId/MediaSourceId al .ts (Emby → 400). */
  const resolveUri = (uri: string): string => {
    const abs = new URL(uri, base);
    const isSegment = /\.(ts|m4s|mp4)($|\?)/i.test(abs.pathname);
    if (!abs.searchParams.has("api_key") && base.searchParams.has("api_key")) {
      abs.searchParams.set("api_key", base.searchParams.get("api_key") || "");
    }
    if (!isSegment) {
      for (const key of ["DeviceId", "MediaSourceId", "PlaySessionId", "SegmentContainer"]) {
        if (!abs.searchParams.has(key) && base.searchParams.has(key)) {
          abs.searchParams.set(key, base.searchParams.get(key) || "");
        }
      }
    } else {
      abs.searchParams.delete("DeviceId");
      abs.searchParams.delete("MediaSourceId");
      abs.searchParams.delete("PlaySessionId");
      abs.searchParams.delete("SegmentContainer");
    }
    return abs.href;
  };

  let normalized = opts.stripSubs !== false ? stripSubtitleRenditions(body) : body;
  if (opts.audioEs) normalized = preferSpanishAudioRenditions(normalized);

  let out = normalized
    .split("\n")
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) {
        if (trimmed.startsWith("#") && trimmed.includes('URI="')) {
          return trimmed.replace(/URI="([^"]+)"/g, (_m, uri: string) => {
            return `URI="${proxyUrlFor(resolveUri(uri), referer, req, proxyOpts)}"`;
          });
        }
        return line;
      }
      return proxyUrlFor(resolveUri(trimmed), referer, req, proxyOpts);
    })
    .join("\n");

  // Live TV Emby a veces incluye ENDLIST en ventanas cortas; quitarlo para que el cliente refresque.
  if (/mxcuentas\.ddns\.net|\/emby\//i.test(targetUrl)) {
    out = out.replace(/#EXT-X-ENDLIST\s*/gi, "");
  }
  return out;
}
export function mountRichardflixStream(router: Router): void {
  router.get("/stream/sources", async (req, res) => {
    const type = req.query.type === "tv" ? "tv" : "movie";
    const tmdbId = Number(req.query.tmdb);
    const season = Number(req.query.season || 1);
    const episode = Number(req.query.episode || 1);
    const lang = (String(req.query.lang || "latino").toLowerCase() as StreamLang) || "latino";

    if (!tmdbId || Number.isNaN(tmdbId)) {
      res.status(400).json({ ok: false, error: "tmdb requerido" });
      return;
    }

    try {
      const embeds = await fetchUnlimEmbeds({ type, tmdbId, season, episode });
      const list = fallbackEmbedList({ type, tmdbId, season, episode, lang });
      if (!embeds || !embedsLookUsable(embeds)) {
        const track = Object.fromEntries(list.map((e) => [e.host, e.url]));
        res.setHeader("Cache-Control", "public, max-age=60");
        res.json({
          ok: true,
          lang,
          langs: [lang],
          hosts: list.map((e) => e.host),
          track,
          fallback: true,
        });
        return;
      }
      const track = pickTrack(embeds, lang) ?? embeds.latino ?? {};
      const ordered = HOST_PRIORITY.filter((h) => track[h] && !isBrokenUnlimUrl(String(track[h])));
      const extras = Object.keys(track).filter(
        (k) =>
          k !== "searched_names" &&
          !HOST_PRIORITY.includes(k as (typeof HOST_PRIORITY)[number]) &&
          !isBrokenUnlimUrl(String(track[k])),
      );
      const publicHosts = list.map((e) => e.host);
      const preferPublicLang = lang === "latino" || lang === "espanol";
      const trustUnlimLang = preferPublicLang && unlimLangBucketsDistinct(embeds);
      const unlimHosts = [...ordered, ...extras].filter(
        (h) => !publicHosts.includes(h),
      );
      const nativeHosts: string[] = [];
      if (usableDirectUrl(track.direct) || /\/cps\.php/i.test(String(track.direct || ""))) nativeHosts.push("direct");
      if (
        typeof track.remux === "string" &&
        track.remux.startsWith("http") &&
        !isBrokenUnlimUrl(track.remux)
      ) {
        nativeHosts.push("remux");
      }
      // Latino: HLS direct primero; si Unlim separa idiomas, hosts Unlim antes que multiembed (EN).
      const hosts = preferPublicLang
        ? trustUnlimLang
          ? [
              ...nativeHosts,
              ...unlimHosts.filter((h) => !nativeHosts.includes(h)),
              ...publicHosts,
            ]
          : [
              ...nativeHosts,
              ...publicHosts,
              ...unlimHosts.filter((h) => !isLangUnreliableHost(h) && !nativeHosts.includes(h)),
              ...unlimHosts.filter((h) => isLangUnreliableHost(h) && !nativeHosts.includes(h)),
            ]
        : [
            ...ordered,
            ...extras,
            ...publicHosts.filter((h) => !ordered.includes(h as (typeof HOST_PRIORITY)[number]) && !extras.includes(h)),
          ];
      const mergedTrack = {
        ...Object.fromEntries(
          Object.entries(track).filter(
            ([k, u]) =>
              typeof u === "string" &&
              (!isBrokenUnlimUrl(u) || (k === "direct" && /\/cps\.php/i.test(u))),
          ),
        ),
        ...Object.fromEntries(list.map((e) => [e.host, e.url])),
      };
      res.setHeader("Cache-Control", "public, max-age=300");
      res.json({
        ok: true,
        lang,
        langs: Object.keys(embeds).filter((k) => k !== "searched_names"),
        hosts,
        track: mergedTrack,
      });
    } catch (e) {
      res.status(502).json({ ok: false, error: e instanceof Error ? e.message : "sources error" });
    }
  });

  router.get("/stream/play", async (req, res) => {
    const type = req.query.type === "tv" ? "tv" : "movie";
    const tmdbId = Number(req.query.tmdb);
    const season = Number(req.query.season || 1);
    const episode = Number(req.query.episode || 1);
    const langRaw = String(req.query.lang || "latino").toLowerCase();
    const lang: StreamLang =
      langRaw === "espanol" || langRaw === "es" ? "espanol" : langRaw === "subtitulado" || langRaw === "sub" ? "subtitulado" : "latino";
    const hostIndex = Number(req.query.hostIndex || 0);
    const forceNative =
      req.query.native === "1" ||
      req.query.forceNative === "1" ||
      String(req.query.prefer || "").toLowerCase() === "native";

    if (!tmdbId || Number.isNaN(tmdbId)) {
      res.status(400).json({ ok: false, error: "tmdb requerido" });
      return;
    }

    try {
      const stream = await resolvePlayableStream(req, {
        type,
        tmdbId,
        season,
        episode,
        lang,
        hostIndex,
        forceNative,
      });
      if (!stream) {
        res.status(404).json({ ok: false, error: "no se pudo resolver stream" });
        return;
      }
      res.setHeader("Cache-Control", "public, max-age=120");
      res.json({ ok: true, ...stream, hostIndex });
    } catch (e) {
      res.status(502).json({ ok: false, error: e instanceof Error ? e.message : "play error" });
    }
  });

  router.get("/stream/proxy", async (req, res) => {
    const u = typeof req.query.u === "string" ? b64urlDecode(req.query.u) : "";
    const r = typeof req.query.r === "string" ? b64urlDecode(req.query.r) : UNLIM + "/";
    if (!u.startsWith("http")) {
      res.status(400).send("bad url");
      return;
    }

    const ac = new AbortController();
    const onClose = () => ac.abort();
    req.on("close", onClose);

    try {
      // Emby Live TV: headers Cinema SFA. VOD (UnlimPlay/etc.): exactamente como antes.
      const isEmby = /mxcuentas\.ddns\.net|\/emby\//i.test(u);
      const embyKey =
        process.env.EMBY_API_KEY || "37b39687d72e43cdbe1844635ca5fc5e";

      // vimeos (stream "direct" de UnlimPlay) responde 403 si llega Referer de unlimplay.
      const noReferer = /(^|\.)vimeos\.[a-z]+$/i.test(new URL(u).hostname);
      const unlimEmbed =
        /unlimplay\.com$/i.test(new URL(u).hostname) && /\/(f\/)?(play\/)?embed\//i.test(u);

      const headers: Record<string, string> = isEmby
        ? {
            "User-Agent": "CinemaSFA/1.0",
            Referer: "http://mxcuentas.ddns.net:8096/",
            Accept: "*/*",
            "X-Emby-Token": embyKey,
            "X-Emby-Authorization":
              'MediaBrowser Client="CinemaSFA", Device="RichardFlix", DeviceId="rf-proxy", Version="1.0.0"',
          }
        : noReferer
          ? { "User-Agent": UA, Accept: "*/*" }
          : unlimEmbed
            ? {
                "User-Agent": UA,
                Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
                "Accept-Language": "es-MX,es;q=0.9",
                Referer: r || `${UNLIM}/`,
                "Sec-Fetch-Dest": "iframe",
                "Sec-Fetch-Mode": "navigate",
                "Sec-Fetch-Site": "cross-site",
                "Upgrade-Insecure-Requests": "1",
              }
            : {
              "User-Agent": UA,
              Referer: r,
              Accept: "*/*",
              Origin: new URL(r).origin,
            };

      const upstream = await fetch(u, {
        headers,
        redirect: "follow",
        signal: ac.signal,
      });

      if (!upstream.ok) {
        res.status(upstream.status).send(`upstream ${upstream.status}`);
        return;
      }

      const ct = upstream.headers.get("content-type") || "";
      const looksPlaylist =
        ct.includes("mpegurl") || ct.includes("m3u8") || /\.m3u8($|\?)/i.test(u);

      // Solo bufferizar playlists (pequeñas). Media binaria: pipe streaming.
      if (looksPlaylist) {
        const text = await upstream.text();
        if (text.length > 2_000_000) {
          res.status(502).send("playlist too large");
          return;
        }
        if (text.includes("#EXTM3U") || text.includes("#EXT-X-")) {
          // Unlim mmv redirige al CDN; las rutas relativas (720.mp4/index.m3u8)
          // hay que resolverlas contra la URL final, no contra mmv.php.
          const playlistBase = upstream.url || u;
          const rewritten = rewriteM3u8(text, playlistBase, r, req, {
            stripSubs: req.query.nosubs !== "0",
            audioEs: req.query.audio === "es",
          });
          res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
          res.setHeader("Access-Control-Allow-Origin", "*");
          res.setHeader("Cache-Control", "no-cache");
          res.send(rewritten);
          return;
        }
      }

      res.setHeader("Content-Type", ct || "application/octet-stream");
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Cache-Control", unlimEmbed ? "no-store" : "public, max-age=3600");
      if (!upstream.body) {
        res.status(502).send("empty upstream");
        return;
      }

      const { Readable } = await import("node:stream");
      const nodeStream = Readable.fromWeb(upstream.body as import("node:stream/web").ReadableStream);
      // Sin esto, un "other side closed" del upstream tumba todo el proceso (exit 1).
      nodeStream.on("error", () => {
        if (!res.headersSent) res.status(502).end("upstream closed");
        else res.destroy();
      });
      res.on("error", () => {
        nodeStream.destroy();
      });
      nodeStream.pipe(res);
    } catch (e) {
      if (ac.signal.aborted) return;
      if (!res.headersSent) {
        res.status(502).send(e instanceof Error ? e.message : "proxy error");
      }
    } finally {
      req.off("close", onClose);
    }
  });
}
