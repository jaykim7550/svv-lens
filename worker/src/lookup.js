/**
 * SVV Lens: company snapshot by website domain.
 *
 * Replaces the Harmonic Chrome extension's lookup. Given a domain it returns
 * incorporation date, location, founders (with LinkedIn URLs where found) and
 * funding history, merged from sources SVV already pays for:
 *   - the company's own website (name, description, UK company number)
 *   - Apollo organisation enrichment (location, funding events)
 *   - Companies House (incorporation, address, directors, SH01 share allotments)
 *   - Serper Google search read by a low-cost model (rounds, leads, founders)
 *
 * Pure fetch + JSON, no Node APIs, so the same file runs in the Cloudflare
 * Worker and in the local test harness (test-local.js). Every leg is
 * best-effort: a failed source becomes a warning, never a failed lookup.
 */

const CH_API = "https://api.company-information.service.gov.uk";
const MODEL = "google/gemini-2.5-flash";
const TWO_LEVEL_TLDS = new Set(["co.uk", "org.uk", "ac.uk", "ltd.uk", "me.uk", "com.au", "co.nz", "co.in", "com.sg", "co.za", "com.br", "co.jp"]);
// Everyday platforms people have open for work rather than to research.
// Automatic lookups skip these to save credits. They are still real companies,
// so a deliberate click (force) looks them up like any other.
// With automatic lookup on, these are skipped without spending anything.
const GENERIC_HOSTS = new Set([
  "linkedin.com", "google.com", "google.co.uk", "crunchbase.com", "pitchbook.com", "twitter.com", "x.com",
  "github.com", "notion.so", "notion.site", "youtube.com", "medium.com", "substack.com", "facebook.com",
  "instagram.com", "service.gov.uk", "www.gov.uk", "gov.uk", "wikipedia.org", "affinity.co", "apollo.io", "gmail.com", "bing.com",
  "duckduckgo.com", "outlook.com", "office.com", "live.com", "microsoft.com", "sharepoint.com", "slack.com", "zoom.us",
  "clickup.com", "todoist.com", "discord.com", "whatsapp.com", "telegram.org", "chatgpt.com", "openai.com", "claude.ai",
  "anthropic.com", "perplexity.ai", "granola.ai", "calendly.com", "docusign.com", "dropbox.com", "figma.com", "canva.com",
  "apple.com", "icloud.com", "amazon.com", "amazon.co.uk", "netflix.com", "spotify.com", "reddit.com", "tiktok.com",
  "bbc.co.uk", "bbc.com", "ft.com", "theguardian.com", "techcrunch.com", "sifted.eu", "bloomberg.com", "reuters.com",
  "wsj.com", "nytimes.com", "tech.eu", "uktech.news", "dealroom.co", "tracxn.com", "harmonic.ai", "beauhurst.com",
  "cloudflare.com", "workers.dev", "vercel.app", "netlify.app", "herokuapp.com", "typeform.com", "airtable.com",
  "hubspot.com", "salesforce.com", "stripe.com", "paypal.com", "wise.com", "monzo.com", "revolut.com", "ycombinator.com",
  "producthunt.com", "eventbrite.com", "eventbrite.co.uk", "lu.ma", "luma.com", "meetup.com", "ebay.co.uk", "ebay.com",
]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (s) => String(s || "").toLowerCase()
  .replace(/\b(limited|ltd|plc|inc|llp|llc|the|technologies|technology|labs|group|holdings|uk|ai)\b/g, "")
  .replace(/[^a-z0-9]/g, "");

/** "https://www.app.foo.co.uk/x" -> "foo.co.uk". Returns null for junk. */
export function cleanDomain(input) {
  const host = String(input || "").trim().toLowerCase()
    .replace(/^[a-z]+:\/\//, "").split(/[/?#]/)[0].replace(/:\d+$/, "").replace(/^www\./, "");
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) return null;
  const parts = host.split(".");
  const keep = TWO_LEVEL_TLDS.has(parts.slice(-2).join(".")) ? 3 : 2;
  return parts.slice(-keep).join(".");
}

export function isGenericHost(domain) {
  return GENERIC_HOSTS.has(domain);
}

async function fetchT(url, opts = {}, timeoutMs = 8000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...opts, signal: ctl.signal });
  } finally {
    clearTimeout(timer);
  }
}

// ── Source 1: the company's own website ──────────────────────────────────────

const stripTags = (html) => html
  .replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, " ")
  .replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();

const metaTag = (html, key) => {
  const m = html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${key}["'][^>]*content=["']([^"']+)["']`, "i")) ||
    html.match(new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name)=["']${key}["']`, "i"));
  return m ? m[1].trim() : null;
};

/** UK company numbers quoted in page text, most explicit phrasing first. */
export function findCompanyNumbers(text) {
  const found = [];
  const patterns = [
    /(?:company|registration|registered|reg\.?)\s*(?:registration\s*)?(?:number|no\.?|#)\s*[:.]?\s*((?:SC|NI|OC|SO)\d{6}|\d{8})\b/gi,
    /(?:england|wales|scotland|northern ireland)[^.]{0,90}?\b((?:SC|NI|OC|SO)\d{6}|\d{8})\b/gi,
  ];
  for (const re of patterns) {
    for (const m of text.matchAll(re)) {
      const n = m[1].toUpperCase();
      if (!found.includes(n)) found.push(n);
    }
  }
  return found.slice(0, 3);
}

async function fetchPage(url) {
  const res = await fetchT(url, {
    redirect: "follow",
    headers: { "User-Agent": "Mozilla/5.0 (compatible; SVVLens/0.1)", Accept: "text/html" },
  }, 7000);
  if (!res.ok) return null;
  return (await res.text()).slice(0, 400_000);
}

async function readSite(domain) {
  const out = { name: null, description: null, text: null, companyNumbers: [], linkedinCompany: null };
  const html = await fetchPage(`https://${domain}`).catch(() => null);
  if (!html) return out;
  const title = (html.match(/<title[^>]*>([^<]*)<\/title>/i) || [])[1];
  out.name = metaTag(html, "og:site_name") || (title ? title.split(/\s[|:·•]\s|\s-\s/)[0].trim() : null);
  out.description = metaTag(html, "og:description") || metaTag(html, "description");
  const text = stripTags(html);
  out.text = text.slice(0, 1200);
  out.linkedinCompany = (html.match(/https?:\/\/(?:[a-z]+\.)?linkedin\.com\/company\/[A-Za-z0-9_%-]+/i) || [])[0] || null;
  out.companyNumbers = findCompanyNumbers(text);

  // UK sites usually quote the company number on the privacy or terms page.
  if (!out.companyNumbers.length) {
    const links = [...html.matchAll(/href=["']([^"'#]+)["']/gi)].map((m) => m[1])
      .filter((h) => /privacy|terms|legal|imprint|contact/i.test(h))
      .map((h) => { try { return new URL(h, `https://${domain}`).href; } catch { return null; } })
      .filter((u) => u && cleanDomain(u) === domain);
    const pages = await Promise.all([...new Set(links)].slice(0, 2).map((u) => fetchPage(u).catch(() => null)));
    for (const p of pages) {
      if (!p) continue;
      for (const n of findCompanyNumbers(stripTags(p))) if (!out.companyNumbers.includes(n)) out.companyNumbers.push(n);
    }
  }
  return out;
}

// ── Source 2: Apollo ─────────────────────────────────────────────────────────

async function apolloOrg(domain, env) {
  if (!env.APOLLO_API_KEY) return null;
  const res = await fetchT(`https://api.apollo.io/api/v1/organizations/enrich?domain=${encodeURIComponent(domain)}`, {
    headers: { "Content-Type": "application/json", "X-Api-Key": env.APOLLO_API_KEY },
  });
  if (!res.ok) throw new Error(`Apollo HTTP ${res.status}`);
  const org = (await res.json()).organization;
  if (!org) return null;
  return {
    name: org.name || null,
    foundedYear: org.founded_year || null,
    location: [org.city, org.state, org.country].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(", ") || null,
    country: org.country || null,
    description: org.short_description || null,
    linkedin: org.linkedin_url || null,
    headcount: org.estimated_num_employees || null,
    totalFundingUsd: org.total_funding || null,
    events: (org.funding_events || []).map((e) => ({
      date: (e.date || "").slice(0, 7) || null,
      type: e.type || null,
      amount: e.amount ? `${e.currency || ""}${e.amount}` : null,
      investors: e.investors || null,
      url: e.news_url || null,
    })),
  };
}

// ── Source 3: Companies House ────────────────────────────────────────────────

async function ch(path, env) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetchT(`${CH_API}${path}`, { headers: { Authorization: `Basic ${btoa(`${env.CH_API_KEY}:`)}` } });
    if (res.status === 429) { await sleep(1500 * (attempt + 1)); continue; }
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Companies House HTTP ${res.status}`);
    return res.json();
  }
  throw new Error("Companies House rate limited");
}

/**
 * Resolve the domain to a Companies House record. A number quoted on the
 * company's own website is the strong path. Name search is the weak path and
 * is only "likely" on an exact name match with a plausible incorporation year
 * (name-only matches were wrong 2 times in 14 in the 2026-10-02 trial).
 */
async function resolveCompaniesHouse({ site, apollo, domain }, env) {
  if (!env.CH_API_KEY) return null;
  const names = [...new Set([apollo?.name, site.name, domain.split(".")[0]].filter(Boolean))];

  for (const number of site.companyNumbers) {
    const profile = await ch(`/company/${number}`, env);
    if (!profile) continue;
    const related = names.some((n) => norm(n) && (norm(profile.company_name).includes(norm(n)) || norm(n).includes(norm(profile.company_name))));
    return { profile, confidence: related ? "confirmed" : "likely", basis: "Company number quoted on the website" };
  }

  let best = null;
  for (const name of names.slice(0, 2)) {
    const res = await ch(`/search/companies?q=${encodeURIComponent(name)}&items_per_page=10`, env);
    for (const item of res?.items || []) {
      if (norm(item.title) !== norm(name) || !norm(name)) continue;
      let score = 1;
      if (item.company_status === "active") score += 1;
      const year = Number((item.date_of_creation || "").slice(0, 4));
      const yearOk = apollo?.foundedYear && year && Math.abs(year - apollo.foundedYear) <= 2;
      if (yearOk) score += 2;
      if (!best || score > best.score) best = { item, score, yearOk };
    }
    if (best) break;
  }
  if (!best) return null;
  const profile = await ch(`/company/${best.item.company_number}`, env);
  if (!profile) return null;
  return {
    profile,
    confidence: best.yearOk ? "likely" : "unverified",
    basis: best.yearOk ? "Exact name match and founding year agrees" : "Name match only",
  };
}

async function companiesHouseDetail(number, incorporatedOn, env) {
  const [officers, filings] = await Promise.all([
    ch(`/company/${number}/officers?items_per_page=35`, env).catch(() => null),
    ch(`/company/${number}/filing-history?category=capital&items_per_page=50`, env).catch(() => null),
  ]);
  const directors = (officers?.items || [])
    .filter((o) => !o.resigned_on && /director/i.test(o.officer_role || "") && !/corporate/i.test(o.officer_role || ""))
    .map((o) => {
      const [last, first] = String(o.name || "").split(",").map((s) => s.trim());
      const title = (s) => s.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase());
      return { name: first ? `${title(first.split(" ")[0])} ${title(last)}` : title(last), appointedOn: o.appointed_on || null };
    });
  // Allotments in the first 90 days are the founders' own shares, not a raise.
  const cutoff = incorporatedOn ? Date.parse(incorporatedOn) + 90 * 86400000 : 0;
  const allotments = (filings?.items || [])
    .filter((f) => String(f.type || "").toUpperCase() === "SH01" || String(f.description || "").includes("capital-allotment-shares"))
    .map((f) => f.action_date || f.date)
    .filter((d) => d && Date.parse(d) > cutoff)
    .sort().reverse();
  return { directors, allotments };
}

// ── Source 4: Google search (Serper) read by a low-cost model ────────────────

async function serper(q, env) {
  if (!env.SERPER_API_KEY) return [];
  const res = await fetchT("https://google.serper.dev/search", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-API-KEY": env.SERPER_API_KEY },
    body: JSON.stringify({ q, num: 10, gl: "uk" }),
  });
  if (!res.ok) throw new Error(`Serper HTTP ${res.status}`);
  return ((await res.json()).organic || []).map((r) => ({ title: r.title || "", url: r.link || "", snippet: r.snippet || "", date: r.date || null }));
}

// Three funding angles plus one people search, fired at once. The stage and
// "to date" query exists because launch-day coverage of the latest round
// crowds earlier rounds out of a single search (Instinct: Series A missed).
// Four, not more: with the website and Apollo fetches that makes six, the most
// connections a Cloudflare Worker may hold open at once. Serper's batch
// endpoint is no way round that, it runs the queries one after another (4-10s).
const searchQueries = (name, domain) => [
  `"${name}" ${domain} funding round raised investors`,
  `"${name}" raises OR raised OR secures seed OR "pre-seed" OR investment`,
  `"${name}" "Series A" OR "seed round" OR "pre-seed" OR valuation total funding to date`,
  `site:linkedin.com/in "${name}" founder OR "co-founder" OR CEO`,
];

// Serper answers in 1 to 5 seconds per query with a long tail, so the lookup
// moves on at the deadline with whatever has arrived instead of waiting for
// the slowest query.
const SEARCH_DEADLINE_MS = 2600;
async function runSearches(name, domain, env) {
  const sets = [];
  let lastError = null;
  const calls = searchQueries(name, domain).map((q, i) =>
    serper(q, env).then((r) => { sets[i] = r; }, (e) => { lastError = e; }));
  await Promise.race([Promise.all(calls), sleep(SEARCH_DEADLINE_MS)]);
  if (!sets.some(Boolean)) await Promise.race(calls); // nothing yet: wait for the first answer
  const seen = new Set();
  const results = sets.filter(Boolean).flat().filter((r) => r.url && !seen.has(r.url) && seen.add(r.url));
  if (!results.length && lastError) throw lastError;
  return results;
}

const SYSTEM = `You are a venture funding researcher building a factual snapshot of ONE company for an investor.
Use ONLY the facts and numbered search results provided. Never guess, never use outside knowledge.
Many companies share similar names. Discard any search result that is about a different company: check it against the website domain, what the company does, its location, its incorporation date and its directors. A round for a company in a different business or country, with different founders, or dated before this company existed, belongs to a different company.
Reply with a single JSON object and nothing else.`;

function buildPrompt({ domain, name, site, apollo, chRecord, chDetail, results }) {
  const facts = [
    `Website: ${domain}`,
    `Name: ${name}`,
    site.description || apollo?.description ? `What it does: ${site.description || apollo.description}` : null,
    site.text ? `Homepage text: ${site.text.slice(0, 600)}` : null,
    apollo?.location ? `Location (Apollo): ${apollo.location}` : null,
    apollo?.foundedYear ? `Founded (Apollo): ${apollo.foundedYear}` : null,
    chRecord ? `Companies House (${chRecord.confidence} match): ${chRecord.profile.company_name}, incorporated ${chRecord.profile.date_of_creation}` : null,
    chDetail?.directors?.length ? `Current directors (Companies House): ${chDetail.directors.map((d) => d.name).join(", ")}` : null,
  ].filter(Boolean).join("\n");
  const apolloEvents = (apollo?.events || []).map((e, i) =>
    `[A${i + 1}] ${e.date || "?"} ${e.type || "?"} ${e.amount || "undisclosed"}; investors: ${e.investors || "not named"}`).join("\n");
  const web = results.map((r, i) => `[${i + 1}] ${r.title} (${r.url})${r.date ? ` ${r.date}` : ""}\n${r.snippet}`).join("\n\n");
  return `COMPANY FACTS
${facts}

APOLLO FUNDING RECORDS (keyed to this exact website, trusted, but often missing early rounds)
${apolloEvents || "none"}

SEARCH RESULTS
${web || "none"}

Return JSON:
{"other_companies_with_this_name": ["<each DIFFERENT company in the search results that shares the name: what it does and where, so its rounds and people can be excluded>"],
 "summary": "<one plain sentence on what the company does>",
 "founders": [{"name": "", "title": "", "linkedin": "<linkedin.com/in URL copied exactly from a search result, or null>"}],
 "total_raised": "<total raised to date across all rounds as a source states it, with currency, or null>",
 "valuation": {"amount": "<latest valuation with currency, or null>", "date": "YYYY-MM", "sources": [3]},
 "rounds": [{"date": "YYYY-MM", "type": "pre-seed|seed|series A|series B|series C|series D|IPO|grant|angel|debt|other", "amount": "<amount with currency or null>", "valuation": "<post-money valuation at this round with currency, or null>", "lead": "<lead investor or null>", "investors": [""], "sources": ["A1", 3]}]}
Rules:
- List EVERY round the company has raised, newest first, one entry per real round. Work back through the stages: if you list a Series B, look for the Series A, seed and pre-seed too.
- Include earlier rounds that a source only mentions in passing (for example "following its $20M Series A in March"), even when no result is dedicated to that round. Use null for details the source does not give.
- If Apollo and a search result describe the same round, merge them and list both sources.
- Every round needs at least one source. "lead" only when a source says who led.
- Valuations only when a news source explicitly reports one for a round (for example "at a $10B valuation"). Ignore estimated or modelled valuations from database, comparison or data-aggregator sites.
- Founders: people a source describes as founder, co-founder or CEO of THIS company. Never people from the other companies you listed.
- At most 6 investors per round, lead first.`;
}

async function askModel(prompt, env) {
  const res = await fetchT("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.OPENROUTER_API_KEY}`,
      "Content-Type": "application/json",
      "HTTP-Referer": "https://svv.ai",
      "X-Title": "SVV Lens",
    },
    body: JSON.stringify({
      model: env.LENS_MODEL || MODEL, max_tokens: 2500, temperature: 0,
      response_format: { type: "json_object" },
      provider: { sort: "throughput" },
      messages: [{ role: "system", content: SYSTEM }, { role: "user", content: prompt }],
    }),
  }, 30000);
  if (!res.ok) throw new Error(`OpenRouter HTTP ${res.status}`);
  const text = (await res.json()).choices?.[0]?.message?.content || "";
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) throw new Error("Model returned no JSON");
  return JSON.parse(m[0]);
}

// ── Money and stages ─────────────────────────────────────────────────────────

/** "$2.5 million" / "£357,500" / "$1B" -> { cur: "$", value: 2500000 }. */
export function parseMoney(text) {
  const m = String(text || "").replace(/,/g, "").match(/([$£€])\s*([\d.]+)\s*(billion|bn|b|million|mn|m|thousand|k)?/i);
  if (!m) return null;
  const unit = (m[3] || "").toLowerCase();
  const mult = /^b/.test(unit) ? 1e9 : /^m/.test(unit) ? 1e6 : /^(k|t)/.test(unit) ? 1e3 : 1;
  const value = parseFloat(m[2]) * mult;
  return Number.isFinite(value) && value > 0 ? { cur: m[1], value } : null;
}

export function formatMoney(value, cur = "$") {
  const trim = (n, dp) => n.toFixed(dp).replace(/\.?0+$/, "");
  if (value >= 1e9) return `${cur}${trim(value / 1e9, 2)}B`;
  if (value >= 1e6) return `${cur}${trim(value / 1e6, value >= 1e7 ? 0 : 1)}M`;
  return `${cur}${Math.round(value / 1e3)}K`;
}

const STAGE_ORDER = ["angel", "pre-seed", "seed", "series a", "series b", "series c", "series d", "series e", "series f", "ipo"];
/** Normalised equity stage ("Series A"), or null for grants, debt and unlabelled rounds. */
function stageOf(type) {
  const t = String(type || "").toLowerCase().replace(/[_\s]+/g, " ").replace("preseed", "pre-seed").replace("pre seed", "pre-seed").trim();
  if (/\bipo\b|public offering|direct listing/.test(t)) return "IPO";
  const hit = STAGE_ORDER.find((s) => t === s || t.startsWith(`${s} `));
  if (!hit) return null;
  return hit.replace(/\b[a-z]/g, (c) => c.toUpperCase()).replace("Pre-Seed", "Pre-seed");
}

/** First part of the tab title that looks like the company name for this domain. */
function nameFromTitle(title, domain) {
  const label = norm(domain.split(".")[0]);
  for (const part of String(title || "").split(/\s[|:·•–—-]\s|\s*\|\s*/)) {
    const p = part.trim();
    const n = p.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (p.length <= 40 && n.length >= 3 && label && (label.includes(n) || n.includes(label))) return p;
  }
  return null;
}

/**
 * Apollo sometimes files a domain under the wrong company (airbnb.co.uk came
 * back as a one-person coaching firm). Its record is only trusted when its
 * name agrees with the domain, the site's own name or the tab title.
 */
function apolloNameFits(apolloName, domain, others) {
  const compact = (v) => String(v || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const a = compact(apolloName);
  if (!a) return false;
  const pool = [domain.split(".")[0], ...others].map(compact).filter((v) => v.length >= 3);
  if (pool.some((v) => v.includes(a) || a.includes(v))) return true;
  const words = String(apolloName).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !/^(limited|group|labs|technologies|technology|company|holdings)$/.test(w));
  return words.some((w) => pool.some((v) => v.includes(w)));
}

// ── Orchestration ────────────────────────────────────────────────────────────

const surname = (name) => norm(String(name || "").trim().split(/\s+/).pop());
const sameName = (a, b) => String(a || "").toLowerCase().replace(/[^a-z0-9]/g, "") === String(b || "").toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * @param {string} rawDomain
 * @param {object} env        API keys
 * @param {object} [opts]
 * @param {string} [opts.title]      tab title, used to guess the name so searches start at once
 * @param {function} [opts.onPartial] called with the quick facts (name, summary, location) as soon as they are known
 * @param {boolean} [opts.force]     look the domain up even if it is on the platform skip list
 */
export async function lookup(rawDomain, env, { title, onPartial, force } = {}) {
  const t0 = Date.now();
  const timings = {};
  const mark = (k) => { timings[k] = Date.now() - t0; };
  const domain = cleanDomain(rawDomain);
  if (!domain) return { ok: false, error: "That does not look like a website address." };
  if (isGenericHost(domain) && !force) return { ok: false, skipped: true, error: `${domain} was not looked up automatically.` };

  const warnings = [];
  const leg = (label, p) => p.catch((e) => { warnings.push(`${label} unavailable (${e.message})`); return null; });

  // Everything that does not depend on another answer starts at time zero.
  // Searches use a guessed name (tab title or domain) and are only re-run if
  // Apollo or the site turn out to call the company something else.
  const label = domain.split(".")[0];
  const guess = nameFromTitle(title, domain) || label.charAt(0).toUpperCase() + label.slice(1);
  const sitePromise = leg("Website", readSite(domain));
  const apolloPromise = leg("Apollo", apolloOrg(domain, env));
  const firstSearch = runSearches(guess, domain, env);
  firstSearch.catch(() => {});

  const [siteRaw, apolloRaw] = await Promise.all([sitePromise, apolloPromise]);
  mark("basics");
  const site = siteRaw || { name: null, description: null, text: null, companyNumbers: [], linkedinCompany: null };
  const apollo = apolloRaw && apolloNameFits(apolloRaw.name, domain, [site.name, ...String(title || "").split(/\s[|:·•–—-]\s|\s*\|\s*/)]) ? apolloRaw : null;
  const name = apollo?.name || nameFromTitle(site.name, domain) || nameFromTitle(title, domain) || site.name || guess;
  const location = apollo?.location || null;
  if (onPartial) {
    await onPartial({
      domain, name, location,
      summary: site.description || apollo?.description || null,
      linkedinCompany: apollo?.linkedin || site.linkedinCompany || null,
      // Apollo's rounds are on hand already, so the panel can show them while the web check runs.
      rounds: (apollo?.events || []).map((e) => ({ date: e.date, stage: stageOf(e.type), type: e.type, amount: e.amount })),
    });
  }

  // Companies House runs alongside the searches.
  const chPromise = (async () => {
    const record = await leg("Companies House", resolveCompaniesHouse({ site, apollo, domain }, env));
    const detail = record
      ? await leg("Companies House", companiesHouseDetail(record.profile.company_number, record.profile.date_of_creation, env))
      : null;
    mark("companiesHouse");
    return { record, detail };
  })();

  const results = (await leg("Search", sameName(name, guess) ? firstSearch : runSearches(name, domain, env))) || [];
  mark("search");

  // Companies House is back long before the searches, so waiting for it here
  // costs nothing, and its name, date and directors are what stop the model
  // adopting a same-name company's rounds (the coefficient.ai collision).
  const { record: chRecord, detail: chDetail } = await chPromise;
  let ai = null;
  if (env.OPENROUTER_API_KEY && (results.length || apollo?.events?.length)) {
    ai = await leg("Funding analysis", askModel(buildPrompt({ domain, name, site, apollo, chRecord, chDetail, results }), env));
  }
  mark("model");

  // Rounds: the model's merged list, each tied back to real source links. If
  // the model leg failed, fall back to Apollo's records as they are.
  const sourceOf = (s) => {
    const key = String(s).trim();
    if (/^A\d+$/i.test(key)) {
      const e = apollo?.events?.[Number(key.slice(1)) - 1];
      return e ? { label: "Apollo", url: e.url || null } : null;
    }
    const r = results[Number(key) - 1];
    if (!r) return null;
    let host = r.url;
    try { host = new URL(r.url).hostname.replace(/^www\./, ""); } catch { /* keep url */ }
    return { label: host, url: r.url };
  };
  // Three links per round is enough to verify it: one per site, social posts last.
  const topSources = (list) => {
    const byLabel = new Map();
    for (const src of list || []) if (!byLabel.has(src.label)) byLabel.set(src.label, src);
    const social = (src) => /linkedin\.com|instagram\.com|x\.com|twitter\.com|facebook\.com/.test(src.label) ? 1 : 0;
    return [...byLabel.values()].sort((a, b) => social(a) - social(b)).slice(0, 3);
  };
  const cited = (list) => topSources((Array.isArray(list) ? list : []).map(sourceOf).filter(Boolean));
  const fromModel = (list) => (Array.isArray(list) ? list : []).map((r) => ({
    date: r.date || null, type: r.type || null, stage: stageOf(r.type), amount: r.amount || null,
    valuation: r.valuation || null, lead: r.lead || null,
    investors: (r.investors || []).filter(Boolean),
    sources: cited(r.sources),
  })).filter((r) => r.sources.length);
  let rounds;
  if (Array.isArray(ai?.rounds)) {
    rounds = fromModel(ai.rounds);

    // Gap check. News about a big late round buries the early ones, so when a
    // lettered round is missing below the latest stage (a Series C with no
    // Series A on the list), one targeted search goes looking for it. Costs
    // about 3 seconds and only fires for Series B and later companies.
    const stageIndex = (r) => STAGE_ORDER.indexOf(String(r.stage || "").toLowerCase());
    const have = new Set(rounds.filter((r) => r.stage).map(stageIndex));
    const latest = Math.max(-1, ...have);
    const missing = STAGE_ORDER.map((_, i) => i)
      .filter((i) => i >= STAGE_ORDER.indexOf("series a") && i < latest && i < Math.max(...[...have].filter((h) => h < STAGE_ORDER.indexOf("ipo")), -1) && !have.has(i));
    if (missing.length) {
      const label = (i) => STAGE_ORDER[i].replace("series", "Series").replace(/ ([a-z])$/, (m, c) => ` ${c.toUpperCase()}`);
      const known = new Set(results.map((r) => r.url));
      const extra = (await leg("Search", Promise.all(missing.slice(0, 2).map((i) =>
        serper(`"${name}" "${label(i)}" funding round raised led by`, env)))) || [])
        .flat().filter((r) => r.url && !known.has(r.url) && known.add(r.url));
      if (extra.length) {
        const offset = results.length;
        results.push(...extra);
        const gapPrompt = `COMPANY FACTS
Website: ${domain}
Name: ${name}
What it does: ${ai.summary || site.description || apollo?.description || "unknown"}
Location: ${location || "unknown"}

ROUNDS ALREADY KNOWN
${rounds.map((r) => `${r.date || "?"} ${r.type} ${r.amount || "undisclosed"}`).join("\n")}

SEARCH RESULTS
${extra.map((r, i) => `[${offset + i + 1}] ${r.title} (${r.url})${r.date ? ` ${r.date}` : ""}\n${r.snippet}`).join("\n\n")}

Find funding rounds this company raised that are not in the known list, in particular its ${missing.map(label).join(" and ")}.
Return JSON: {"rounds": [{"date": "YYYY-MM", "type": "pre-seed|seed|series A|series B|other", "amount": "<amount with currency or null>", "valuation": "<valuation with currency or null>", "lead": "<lead investor or null>", "investors": [""], "sources": [${offset + 1}]}]}
Only rounds a search result supports, each with its source numbers. Return {"rounds": []} if there are none.`;
        const gap = await leg("Funding analysis", askModel(gapPrompt, env));
        for (const r of fromModel(gap?.rounds)) {
          if (r.stage && !have.has(stageIndex(r)) && !rounds.some((x) => x.stage === r.stage)) rounds.push(r);
        }
      }
      mark("gapCheck");
    }
  } else {
    rounds = (apollo?.events || []).map((e) => ({
      date: e.date, type: e.type, stage: stageOf(e.type), amount: e.amount, valuation: null, lead: null,
      investors: e.investors ? e.investors.split(/,\s*/) : [],
      sources: [{ label: "Apollo", url: e.url || null }],
    }));
  }
  rounds.sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));

  // Total raised. Apollo's figure is sometimes just the latest round, so the
  // largest of three dollar figures wins: Apollo, the sum of the rounds found,
  // and a "to date" total stated in the press.
  const parsed = rounds.map((r) => parseMoney(r.amount));
  const priced = parsed.filter(Boolean);
  const oneCurrency = priced.length && priced.every((p) => p.cur === priced[0].cur) ? priced[0].cur : null;
  const sum = oneCurrency ? priced.reduce((n, p) => n + p.value, 0) : 0;
  const stated = parseMoney(ai?.total_raised);
  const candidates = [];
  if (apollo?.totalFundingUsd) candidates.push({ value: apollo.totalFundingUsd, cur: "$", source: "Apollo" });
  if (sum && (oneCurrency === "$" || !apollo?.totalFundingUsd)) {
    candidates.push({ value: sum, cur: oneCurrency, source: "sum of the rounds below", atLeast: priced.length < rounds.length });
  }
  if (stated && (stated.cur === "$" || !candidates.length)) candidates.push({ value: stated.value, cur: stated.cur, source: "stated in the press" });
  const best = candidates.sort((a, b) => b.value - a.value)[0] || null;
  const total = best ? `${best.atLeast ? "At least " : ""}${formatMoney(best.value, best.cur)}` : null;

  // Valuation: the model's latest figure if it is cited, else the newest round that carries one.
  let valuation = null;
  if (ai?.valuation?.amount && cited(ai.valuation.sources).length) {
    valuation = { amount: ai.valuation.amount, date: ai.valuation.date || null, sources: cited(ai.valuation.sources) };
  } else {
    const r = rounds.find((x) => x.valuation);
    if (r) valuation = { amount: r.valuation, date: r.date, sources: r.sources };
  }

  // Founders: LinkedIn URLs are only kept when they really appear in a search
  // result, so a made-up profile link can never reach the panel.
  const linkedinUrls = results.map((r) => r.url).filter((u) => /linkedin\.com\/in\//i.test(u));
  // A founder with no stated role is usually an investor director, so those are dropped.
  const founders = (Array.isArray(ai?.founders) ? ai.founders : []).filter((f) => f?.name && f?.title).map((f) => {
    const slug = String(f.linkedin || "").match(/linkedin\.com\/in\/([^/?#]+)/i)?.[1]?.toLowerCase();
    const real = slug ? linkedinUrls.find((u) => u.toLowerCase().includes(`/in/${slug}`)) : null;
    return { name: f.name, title: f.title || null, linkedin: real || null };
  });

  // A director surname matching a founder found on the web confirms the
  // Companies House match. An unconfirmed name-only match is shown as a maybe,
  // and not at all when Apollo places the company outside the UK and Ireland.
  let companiesHouse = null;
  if (chRecord) {
    let { confidence, basis } = chRecord;
    const directorSurnames = (chDetail?.directors || []).map((d) => surname(d.name));
    if (confidence !== "confirmed" && founders.some((f) => directorSurnames.includes(surname(f.name)))) {
      confidence = "confirmed";
      basis = "A director matches a founder";
    }
    const abroad = apollo?.country && !/united kingdom|ireland/i.test(apollo.country);
    if (!(confidence === "unverified" && abroad)) {
      const p = chRecord.profile;
      const a = p.registered_office_address || {};
      companiesHouse = {
        confidence, basis,
        number: p.company_number,
        name: p.company_name,
        status: p.company_status,
        incorporatedOn: p.date_of_creation || null,
        registeredOffice: [a.locality, a.postal_code, a.country].filter(Boolean).join(", ") || null,
        url: `https://find-and-update.company-information.service.gov.uk/company/${p.company_number}`,
        directors: chDetail?.directors || [],
        allotments: chDetail?.allotments || [],
      };
    }
  }
  const chTrusted = companiesHouse && companiesHouse.confidence !== "unverified";
  if (!founders.length && chTrusted) {
    for (const d of companiesHouse.directors.slice(0, 4)) founders.push({ name: d.name, title: "Director (Companies House)", linkedin: null });
  }

  const allotmentCount = chTrusted ? companiesHouse.allotments.length : 0;
  let hasRaised = null;
  let raisedBasis = "No evidence of funding found in Apollo, Google or Companies House.";
  if (rounds.length || apollo?.totalFundingUsd) {
    hasRaised = true;
    raisedBasis = `${rounds.length} round${rounds.length === 1 ? "" : "s"} found.`;
  } else if (allotmentCount) {
    hasRaised = true;
    raisedBasis = `No announced round, but Companies House shows ${allotmentCount} share allotment${allotmentCount === 1 ? "" : "s"} (latest ${companiesHouse.allotments[0]}). Shares were issued, so money was probably raised quietly.`;
  } else if (chTrusted) {
    hasRaised = false;
    raisedBasis = "No rounds found and no share allotments filed at Companies House since incorporation.";
  }

  // Latest stage = the furthest equity stage reached, not simply the newest
  // round (a grant after a seed does not make the company "grant stage").
  const staged = rounds.filter((r) => r.stage);
  const latestStage = staged.length
    ? staged.reduce((a, b) => STAGE_ORDER.indexOf(b.stage.toLowerCase()) > STAGE_ORDER.indexOf(a.stage.toLowerCase()) ? b : a).stage
    : null;

  mark("total");
  return {
    ok: true,
    domain,
    name,
    summary: ai?.summary || site.description || apollo?.description || null,
    location: location || (chTrusted ? companiesHouse.registeredOffice : null),
    foundedYear: apollo?.foundedYear || null,
    headcount: apollo?.headcount || null,
    linkedinCompany: apollo?.linkedin || site.linkedinCompany || null,
    companiesHouse,
    founders,
    funding: {
      hasRaised,
      basis: raisedBasis,
      stage: latestStage,
      total,
      totalSource: best?.source || null,
      valuation,
      rounds,
    },
    warnings,
    timings,
    fetchedAt: new Date().toISOString(),
  };
}
