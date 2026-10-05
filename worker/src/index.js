/**
 * SVV Lens Worker: the private lookup service behind the Chrome side panel.
 *
 *   GET /lookup?domain=example.com[&refresh=1][&force=1][&title=<tab title>][&stream=1]
 *   Authorization: Bearer <personal access code>
 *
 * With stream=1 the reply is newline-delimited JSON: first {"partial": {...}}
 * with the quick facts (about half a second in), then the full result.
 *
 * Holds the API keys (never shipped in the extension), checks the caller's
 * access code against TEAM_TOKENS, and caches each company in KV for 14 days
 * so the team never pays twice for the same lookup.
 */
import { lookup, cleanDomain, isGenericHost } from "./lookup.js";

const CACHE_TTL_SECONDS = 14 * 24 * 60 * 60;
const CACHE_VERSION = "v3";
// Fresh (uncached) lookups one person may run per day. Each costs one Apollo
// credit, and automatic lookup makes it easy to run a lot of them.
const DEFAULT_DAILY_CAP = 150;

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
  },
});

// TEAM_TOKENS is "jay:code1,barry:code2". Returns the person's name or null.
function whoIs(request, env) {
  const token = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!token) return null;
  for (const pair of String(env.TEAM_TOKENS || "").split(",")) {
    const [name, code] = pair.split(":").map((s) => s.trim());
    if (code && code === token) return name;
  }
  return null;
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") return json({});
    const url = new URL(request.url);
    if (url.pathname !== "/lookup") return json({ ok: false, error: "Not found" }, 404);

    const user = whoIs(request, env);
    if (!user) return json({ ok: false, error: "Access code missing or not recognised." }, 401);

    const domain = cleanDomain(url.searchParams.get("domain"));
    if (!domain) return json({ ok: false, error: "That does not look like a website address." }, 400);

    const key = `${CACHE_VERSION}:${domain}`;
    if (!url.searchParams.get("refresh")) {
      const cached = await env.CACHE.get(key, "json");
      if (cached) return json({ ...cached, cached: true });
    }

    const force = Boolean(url.searchParams.get("force"));
    if (isGenericHost(domain) && !force) {
      return json({ ok: false, skipped: true, domain, error: `${domain} was not looked up automatically.` }, 422);
    }
    const cap = Number(env.DAILY_CAP) || DEFAULT_DAILY_CAP;
    const countKey = `count:${user}:${new Date().toISOString().slice(0, 10)}`;
    const used = Number(await env.CACHE.get(countKey)) || 0;
    if (used >= cap) {
      return json({ ok: false, error: `You have used today's ${cap} new lookups. Saved companies still open. The limit resets at midnight UTC.` }, 429);
    }
    ctx.waitUntil(env.CACHE.put(countKey, String(used + 1), { expirationTtl: 2 * 24 * 60 * 60 }));

    const title = (url.searchParams.get("title") || "").slice(0, 200);
    const run = async (onPartial) => {
      const result = await lookup(domain, env, { title, onPartial, force });
      console.log(JSON.stringify({ user, domain, ok: result.ok, warnings: result.warnings?.length || 0, ms: result.timings?.total }));
      // A lookup where sources were down is not worth remembering for 14 days.
      if (result.ok && !result.warnings.length) {
        ctx.waitUntil(env.CACHE.put(key, JSON.stringify(result), { expirationTtl: CACHE_TTL_SECONDS }));
      }
      return { ...result, cached: false };
    };

    if (!url.searchParams.get("stream")) {
      const result = await run();
      return json(result, result.ok ? 200 : 422);
    }

    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();
    const encoder = new TextEncoder();
    const send = (obj) => writer.write(encoder.encode(`${JSON.stringify(obj)}\n`));
    ctx.waitUntil((async () => {
      try {
        await send(await run((partial) => send({ partial })));
      } catch (err) {
        await send({ ok: false, error: `The lookup failed (${err.message}). Try again in a moment.` });
      } finally {
        await writer.close();
      }
    })());
    return new Response(readable, {
      headers: { "Content-Type": "application/x-ndjson", "Cache-Control": "no-cache", "Access-Control-Allow-Origin": "*" },
    });
  },
};
