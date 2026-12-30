// Cloudflare Pages Functions middleware for https://machd.pages.dev/
// Handles:
//   1. X-Robots-Tag: noindex, nofollow on non-canonical preview hosts
//   2. Accept: text/markdown content negotiation on / (returns /index.md)
//   3. Standard AI/SEO headers (Vary: Accept, alternate Link, Content-Signal, security)
//   4. Edge metadata injection for clean routes /club/:id, /run/:id, /u/:handle

const CANONICAL_HOST = 'machd.pages.dev';
const CANONICAL_ORIGIN = `https://${CANONICAL_HOST}`;
const CONTENT_SIGNAL = 'ai-train=yes, search=yes, ai-input=yes';

const SUPABASE_URL = 'https://fesoquybttwolzvadtjf.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_-jXo6Mb_0whH6jPn9ZkS-Q__FNVX9je';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HANDLE_RE = /^[a-z0-9_]{3,20}$/;

const STATIC_EXACT_PATHS = new Set([
  '/robots.txt',
  '/sitemap.xml',
  '/llms.txt',
  '/index.md',
  '/manifest.json',
  '/favicon.ico',
  '/og-card.png',
  '/version.json',
]);

const STATIC_PREFIXES = ['/assets/', '/canvaskit/', '/icons/'];
const STATIC_EXT_RE = /\.(?:js|mjs|wasm|css|png|jpg|jpeg|webp|ico|json|map|svg|ttf|otf|woff2?)$/i;

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'DENY',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains; preload',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
};

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Quality-aware Accept header check for text/markdown content negotiation.
 * Returns true only when text/markdown is explicitly requested with a higher
 * quality factor than text/html (or equal when text/html is not explicitly preferred).
 */
export function acceptsMarkdown(acceptHeader) {
  if (!acceptHeader || typeof acceptHeader !== 'string') return false;
  let mdQ = -1;
  let htmlQ = -1;

  for (const part of acceptHeader.split(',')) {
    const trimmed = part.trim().toLowerCase();
    if (!trimmed) continue;
    const [mediaRaw, ...params] = trimmed.split(';');
    const media = mediaRaw.trim();
    if (media !== 'text/markdown' && media !== 'text/html') continue;
    let q = 1;
    for (const p of params) {
      const m = p.trim().match(/^q\s*=\s*([0-9]*\.?[0-9]+)$/);
      if (m) {
        q = Number.parseFloat(m[1]);
        if (!Number.isFinite(q)) q = 0;
      }
    }
    if (media === 'text/markdown') mdQ = Math.max(mdQ, q);
    if (media === 'text/html') htmlQ = Math.max(htmlQ, q);
  }

  if (mdQ <= 0) return false;
  if (htmlQ < 0) return true;
  return mdQ >= htmlQ;
}

function isStaticAsset(pathname) {
  if (STATIC_EXACT_PATHS.has(pathname)) return true;
  if (STATIC_PREFIXES.some((prefix) => pathname.startsWith(prefix))) return true;
  return STATIC_EXT_RE.test(pathname);
}

function applySecurityHeaders(headers) {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    if (!headers.has(k)) headers.set(k, v);
  }
}

function appendVary(headers, value) {
  const current = headers.get('Vary');
  if (!current) {
    headers.set('Vary', value);
    return;
  }
  const items = current.split(',').map((s) => s.trim().toLowerCase());
  if (!items.includes(value.toLowerCase())) {
    headers.set('Vary', `${current}, ${value}`);
  }
}

function applyHtmlDiscoveryHeaders(headers, isCanonicalHost, robotsTag) {
  applySecurityHeaders(headers);
  appendVary(headers, 'Accept');
  headers.set('Link', '</index.md>; rel="alternate"; type="text/markdown"');
  headers.set('Content-Signal', CONTENT_SIGNAL);
  if (!isCanonicalHost) {
    headers.set('X-Robots-Tag', 'noindex, nofollow');
  } else if (robotsTag) {
    headers.set('X-Robots-Tag', robotsTag);
  }
}

function replaceMetaByName(html, name, content) {
  const re = new RegExp(`<meta\\s+name="${name}"\\s+content="[^"]*"\\s*\\/?>`, 'i');
  const tag = `<meta name="${name}" content="${escapeHtml(content)}">`;
  return re.test(html) ? html.replace(re, tag) : html;
}

function replaceMetaByProperty(html, property, content) {
  const re = new RegExp(`<meta\\s+property="${property}"\\s+content="[^"]*"\\s*\\/?>`, 'i');
  const tag = `<meta property="${property}" content="${escapeHtml(content)}">`;
  return re.test(html) ? html.replace(re, tag) : html;
}

export function rewriteHtmlMetadata(html, meta) {
  let out = html;
  if (meta.title) {
    out = out.replace(/<title>[^<]*<\/title>/i, `<title>${escapeHtml(meta.title)}</title>`);
    out = replaceMetaByProperty(out, 'og:title', meta.ogTitle || meta.title);
    out = replaceMetaByName(out, 'twitter:title', meta.ogTitle || meta.title);
  }
  if (meta.description) {
    out = replaceMetaByName(out, 'description', meta.description);
    out = replaceMetaByProperty(out, 'og:description', meta.ogDescription || meta.description);
    out = replaceMetaByName(out, 'twitter:description', meta.ogDescription || meta.description);
  }
  if (meta.canonical) {
    out = out.replace(
      /<link\s+rel="canonical"\s+href="[^"]*"\s*\/?>/i,
      `<link rel="canonical" href="${escapeHtml(meta.canonical)}">`,
    );
    out = replaceMetaByProperty(out, 'og:url', meta.canonical);
  }
  if (meta.heading) {
    out = out.replace(
      /<h1[^>]*>[\s\S]*?<\/h1>/i,
      `<h1>${escapeHtml(meta.heading)}</h1>`,
    );
  }
  if (meta.lead) {
    out = out.replace(
      /<p class="md-lead">[\s\S]*?<\/p>/i,
      `<p class="md-lead">${escapeHtml(meta.lead)}</p>`,
    );
  }
  return out;
}

async function fetchSupabaseJson(pathAndQuery) {
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/${pathAndQuery}`, {
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(1800),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(rem)}` : `${m}:${pad(rem)}`;
}

function boardClassLabel(code) {
  const map = {
    'bike-150': 'Bike ≤150 cc',
    'bike-250': 'Bike 151–250 cc',
    'bike-251+': 'Bike 251+ cc',
    'car-1500': 'Car ≤1500 cc',
    'car-2500': 'Car 1501–2500 cc',
    'car-2501+': 'Car 2501+ cc',
  };
  return code && map[code] ? map[code] : null;
}

async function resolveRouteMetadata(pathname) {
  const clubMatch = pathname.match(/^\/club\/([^/]+)\/?$/);
  if (clubMatch) {
    const clubId = decodeURIComponent(clubMatch[1]).trim();
    const canonical = `${CANONICAL_ORIGIN}/club/${encodeURIComponent(clubId)}`;
    if (!UUID_RE.test(clubId)) {
      return {
        robotsTag: 'noindex, follow',
        meta: {
          title: 'Club — Mach Daemon | Tungsten Icarus Racing',
          description:
            'Join a distance-only club in Mach Daemon, the free Android race telemetry app by Tungsten Icarus Racing.',
          canonical,
          heading: 'Mach Daemon Club',
          lead: 'This club link could not be found. Mach Daemon is a free Android race telemetry app by Tungsten Icarus Racing.',
        },
      };
    }

    const rows = await fetchSupabaseJson(
      `clubs?select=id,name&id=eq.${encodeURIComponent(clubId)}&limit=1`,
    );
    const club = rows && rows[0];
    if (club && club.name) {
      const name = String(club.name).trim();
      const desc = `Join ${name} on Mach Daemon — a distance-only club tracking total distance (speed does not count; only the club total is shown). Free Android app by Tungsten Icarus Racing.`;
      return {
        robotsTag: null,
        meta: {
          title: `${name} — Distance Club | Mach Daemon`,
          description: desc,
          ogTitle: `${name} — Mach Daemon Distance Club`,
          ogDescription: desc,
          canonical,
          heading: `${name} — Mach Daemon Distance Club`,
          lead: `Join ${name} on Mach Daemon. Only distance counts toward the club total — speed does not count, and individual runs stay private unless a rider chooses to share them.`,
        },
      };
    }

    // Either club does not exist or Supabase lookup timed out — fail safe.
    const isLookupUnavailable = rows === null;
    return {
      robotsTag: isLookupUnavailable ? null : 'noindex, follow',
      meta: {
        title: 'Distance Club — Mach Daemon | Tungsten Icarus Racing',
        description:
          'Distance-only club on Mach Daemon, the free Android race telemetry app by Tungsten Icarus Racing. Speed does not count; only the club total is shown.',
        canonical,
        heading: 'Mach Daemon Distance Club',
        lead: 'Join a distance-only club on Mach Daemon. Speed does not count, and only the club total is shown. Free Android app by Tungsten Icarus Racing.',
      },
    };
  }

  const runMatch = pathname.match(/^\/run\/([^/]+)\/?$/);
  if (runMatch) {
    const runId = decodeURIComponent(runMatch[1]).trim();
    const canonical = `${CANONICAL_ORIGIN}/run/${encodeURIComponent(runId)}`;
    const privateFallback = {
      robotsTag: 'noindex, nofollow',
      meta: {
        title: 'Run — Mach Daemon | Tungsten Icarus Racing',
        description:
          'Shared run link on Mach Daemon. Runs start private by default and are only visible if the rider chooses to make them public.',
        ogTitle: 'Mach Daemon Run',
        ogDescription:
          'Runs start private by default in Mach Daemon, the free Android race telemetry app by Tungsten Icarus Racing.',
        canonical,
        heading: 'Mach Daemon Run',
        lead: 'This run is private or unavailable. In Mach Daemon, runs start private by default and only appear when the rider chooses to make them public.',
      },
    };

    if (!UUID_RE.test(runId)) return privateFallback;

    const query =
      `runs?select=id,started_at,distance_m,duration_s,class,visibility,profiles!runs_owner_fkey(handle),vehicles(name,kind)` +
      `&id=eq.${encodeURIComponent(runId)}&visibility=eq.public&limit=1`;
    const rows = await fetchSupabaseJson(query);
    const run = rows && rows[0];
    if (!run || run.visibility !== 'public') {
      return privateFallback;
    }

    const handle = run.profiles && run.profiles.handle ? `@${run.profiles.handle}` : 'Rider';
    const vehicleName = run.vehicles && run.vehicles.name ? String(run.vehicles.name).trim() : null;
    const classLabel = boardClassLabel(run.class);
    const stats = [];
    if (typeof run.distance_m === 'number' && run.distance_m > 0) {
      stats.push(`${(run.distance_m / 1000).toFixed(1)} km`);
    }
    const dur = formatDuration(run.duration_s);
    if (dur) stats.push(dur);
    if (vehicleName) stats.push(vehicleName);
    if (classLabel) stats.push(classLabel);

    const detail = stats.length > 0 ? stats.join(' · ') : 'Public phone-only telemetry run';
    const desc = `${handle} public run on Mach Daemon — ${detail}. Recorded using Android phone sensors only.`;

    return {
      robotsTag: null,
      meta: {
        title: `${handle} Run — Mach Daemon`,
        description: desc,
        ogTitle: `${handle} — Mach Daemon Public Run`,
        ogDescription: desc,
        canonical,
        heading: `${handle} — Mach Daemon Public Run`,
        lead: desc,
      },
    };
  }

  const profileMatch = pathname.match(/^\/u\/([^/]+)\/?$/);
  if (profileMatch) {
    const handle = decodeURIComponent(profileMatch[1]).trim().toLowerCase();
    const canonical = `${CANONICAL_ORIGIN}/u/${encodeURIComponent(handle)}`;
    if (!HANDLE_RE.test(handle)) {
      return {
        robotsTag: 'noindex, follow',
        meta: {
          title: 'Rider Profile — Mach Daemon',
          description:
            'Rider profiles on Mach Daemon, the free Android race telemetry app by Tungsten Icarus Racing.',
          canonical,
          heading: 'Mach Daemon Rider Profile',
          lead: 'This profile link could not be found.',
        },
      };
    }

    const rows = await fetchSupabaseJson(
      `profiles?select=handle&handle=eq.${encodeURIComponent(handle)}&limit=1`,
    );
    const profile = rows && rows[0];
    if (profile && profile.handle) {
      const h = String(profile.handle);
      const desc = `Public garage, personal bests, and shared runs for @${h} on Mach Daemon — free Android race telemetry app by Tungsten Icarus Racing.`;
      return {
        robotsTag: null,
        meta: {
          title: `@${h} — Rider Profile | Mach Daemon`,
          description: desc,
          ogTitle: `@${h} on Mach Daemon`,
          ogDescription: desc,
          canonical,
          heading: `@${h} — Mach Daemon Rider`,
          lead: desc,
        },
      };
    }

    return {
      robotsTag: rows === null ? null : 'noindex, follow',
      meta: {
        title: `@${handle} — Rider Profile | Mach Daemon`,
        description:
          'Public rider profile on Mach Daemon, the free Android race telemetry app by Tungsten Icarus Racing.',
        canonical,
        heading: `@${handle} — Mach Daemon Rider`,
        lead: 'Public rider profile on Mach Daemon by Tungsten Icarus Racing.',
      },
    };
  }

  return null;
}

export async function onRequest(context) {
  const { request, env, next } = context;
  const url = new URL(request.url);
  const { pathname } = url;
  const isCanonicalHost = url.hostname === CANONICAL_HOST;
  const method = (request.method || 'GET').toUpperCase();

  // 1. Static assets pass straight through (only adding noindex on preview hosts).
  if (isStaticAsset(pathname)) {
    const res = await next();
    if (!isCanonicalHost) {
      const headers = new Headers(res.headers);
      headers.set('X-Robots-Tag', 'noindex, nofollow');
      return new Response(res.body, {
        status: res.status,
        statusText: res.statusText,
        headers,
      });
    }
    return res;
  }

  // 2. Markdown content negotiation on / and /index.html.
  if (
    (method === 'GET' || method === 'HEAD') &&
    (pathname === '/' || pathname === '/index.html') &&
    acceptsMarkdown(request.headers.get('Accept'))
  ) {
    const mdRes = await env.ASSETS.fetch(new Request(new URL('/index.md', url)));
    if (mdRes.ok) {
      const bodyText = await mdRes.text();
      const tokens = String(Math.max(1, Math.ceil(bodyText.length / 4)));
      const headers = new Headers();
      applySecurityHeaders(headers);
      headers.set('Content-Type', 'text/markdown; charset=utf-8');
      headers.set('Vary', 'Accept');
      headers.set('X-Markdown-Tokens', tokens);
      headers.set('Content-Signal', CONTENT_SIGNAL);
      headers.set('Link', `<${CANONICAL_ORIGIN}/>; rel="canonical"`);
      headers.set('Cache-Control', 'public, max-age=3600');
      if (!isCanonicalHost) {
        headers.set('X-Robots-Tag', 'noindex, nofollow');
      }
      return new Response(method === 'HEAD' ? null : bodyText, {
        status: 200,
        headers,
      });
    }
  }

  // 3. Dynamic edge metadata injection for /club/:id, /run/:id, and /u/:handle.
  const routeOverride =
    method === 'GET' || method === 'HEAD' ? await resolveRouteMetadata(pathname) : null;
  if (routeOverride) {
    const indexRes = await env.ASSETS.fetch(new Request(new URL('/index.html', url)));
    if (indexRes.ok) {
      const rawHtml = await indexRes.text();
      const html = rewriteHtmlMetadata(rawHtml, routeOverride.meta);
      const headers = new Headers(indexRes.headers);
      headers.set('Content-Type', 'text/html; charset=utf-8');
      headers.delete('Content-Length');
      headers.delete('ETag');
      applyHtmlDiscoveryHeaders(headers, isCanonicalHost, routeOverride.robotsTag);
      return new Response(method === 'HEAD' ? null : html, {
        status: 200,
        headers,
      });
    }
  }

  // 4. Default response (HTML shell for / and SPA fallback routes).
  const res = await next();
  const contentType = (res.headers.get('Content-Type') || '').toLowerCase();
  const headers = new Headers(res.headers);
  if (contentType.includes('text/html') || pathname === '/' || pathname === '/index.html') {
    applyHtmlDiscoveryHeaders(headers, isCanonicalHost, null);
  } else if (!isCanonicalHost) {
    headers.set('X-Robots-Tag', 'noindex, nofollow');
  }
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}
