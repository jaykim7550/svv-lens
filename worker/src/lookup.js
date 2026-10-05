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
// Hosts that are platforms, not a company's own site.
const GENERIC_HOSTS = new Set([
  "linkedin.com", "google.com", "google.co.uk", "crunchbase.com", "pitchbook.com", "twitter.com", "x.com",
  "github.com", "notion.so", "notion.site", "youtube.com", "medium.com", "substack.com", "facebook.com",
  "instagram.com", "service.gov.uk", "wikipedia.org", "affinity.co", "apollo.io", "gmail.com", "bing.com",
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
    const pages = await Promise.all([...new Set(links)].slice(0, 3).map((u) => fetchPage(u).catch(() => null)));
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
    body: JSON.stringify({ q, num: 8, gl: "uk" }),
  });
  if (!res.ok) throw new Error(`Serper HTTP ${res.status}`);
  return ((await res.json()).organic || []).map((r) => ({ title: r.title || "", url: r.link || "", snippet: r.snippet || "", date: r.date || null }));
}

const SYSTEM = `You are a venture funding researcher building a factual snapshot of ONE company for an investor.
Use ONLY the facts and numbered search results provided. Never guess, never use outside knowledge.
Many companies share similar names. Discard any search result that is about a different company: check it against the website domain, what the company does, its location and its incorporation date. A funding round dated before the company existed, or for a company in a different business, is a different company.
Reply with a single JSON object and nothing else.`;

function buildPrompt({ domain, name, site, apollo, chRecord, chDetail, results }) {
  const facts = [
    `Website: ${domain}`,
    `Name: ${name}`,
    site.description || apollo?.description ? `What it does: ${site.description || apollo.description}` : null,
    site.text ? `Homepage text: ${site.text.slice(0, 600)}` : null,
    apollo?.location ? `Location (Apollo): ${apollo.location}` : null,
    chRecord ? `Companies House (${chRecord.confidence} match): ${chRecord.profile.company_name}, incorporated ${chRecord.profile.date_of_creation}` : null,
    chDetail?.directors?.length ? `Current directors (Companies House): ${chDetail.directors.map((d) => d.name).join(", ")}` : null,
  ].filter(Boolean).join("\n");
  const apolloEvents = (apollo?.events || []).map((e, i) =>
    `[A${i + 1}] ${e.date || "?"} ${e.type || "?"} ${e.amount || "undisclosed"}; investors: ${e.investors || "not named"}`).join("\n");
  const web = results.map((r, i) => `[${i + 1}] ${r.title} (${r.url})${r.date ? ` ${r.date}` : ""}\n${r.snippet}`).join("\n\n");
  return `COMPANY FACTS
${facts}

APOLLO FUNDING RECORDS (keyed to this exact website, trusted)
${apolloEvents || "none"}

SEARCH RESULTS
${web || "none"}

Return JSON:
{"summary": "<one plain sentence on what the company does>",
 "founders": [{"name": "", "title": "", "linkedin": "<linkedin.com/in URL copied exactly from a search result, or null>"}],
 "has_raised": true|false|null,
 "total_raised": "<amount with currency, or null>",
 "rounds": [{"date": "YYYY-MM", "type": "pre-seed|seed|series A|grant|angel|debt|other", "amount": "<amount with currency or null>", "lead": "<lead investor or null>", "investors": [""], "sources": ["A1", 3]}]}
Rules:
- One entry per real round, newest first. If Apollo and a search result describe the same round, merge them and list both sources.
- Every round needs at least one source. "lead" only when a source says who led.
- Founders: people a source describes as founder, co-founder or CEO of THIS company. Directors from Companies House count as likely founders only if a search result supports it.
- has_raised is null when there is no evidence either way.`;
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
      model: MODEL, max_tokens: 2000, temperature: 0,
      response_format: { type: "json_object" },
      messages: [{ role: "system", content: SYSTEM }, { role: "user", content: prompt }],
    }),
  }, 30000);
  if (!res.ok) throw new Error(`OpenRouter HTTP ${res.status}`);
  const text = (await res.json()).choices?.[0]?.message?.content || "";
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) throw new Error("Model returned no JSON");
  return JSON.parse(m[0]);
}

// ── Orchestration ────────────────────────────────────────────────────────────

const formatUsd = (n) => n >= 1e6 ? `$${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1).replace(/\.0$/, "")}M` : `$${Math.round(n / 1e3)}K`;
const surname = (name) => norm(String(name || "").trim().split(/\s+/).pop());

export async function lookup(rawDomain, env) {
  const domain = cleanDomain(rawDomain);
  if (!domain) return { ok: false, error: "That does not look like a website address." };
  if (isGenericHost(domain)) return { ok: false, error: `${domain} is a platform, not a company website. Open the company's own site and try again.` };

  const warnings = [];
  const leg = (label, p) => p.catch((e) => { warnings.push(`${label} unavailable (${e.message})`); return null; });

  const [siteRaw, apollo] = await Promise.all([
    leg("Website", readSite(domain)),
    leg("Apollo", apolloOrg(domain, env)),
  ]);
  const site = siteRaw || { name: null, description: null, text: null, companyNumbers: [], linkedinCompany: null };
  const name = apollo?.name || site.name || domain.split(".")[0];

  const [chRecord, fundingA, fundingB, people] = await Promise.all([
    leg("Companies House", resolveCompaniesHouse({ site, apollo, domain }, env)),
    leg("Search", serper(`"${name}" ${domain} funding round raised investors`, env)),
    leg("Search", serper(`"${name}" raises OR raised OR secures seed OR "pre-seed" OR investment`, env)),
    leg("Search", serper(`site:linkedin.com/in "${name}" founder OR "co-founder" OR CEO`, env)),
  ]);
  const chDetail = chRecord
    ? await leg("Companies House", companiesHouseDetail(chRecord.profile.company_number, chRecord.profile.date_of_creation, env))
    : null;

  const seen = new Set();
  const results = [...(fundingA || []), ...(fundingB || []), ...(people || [])]
    .filter((r) => r.url && !seen.has(r.url) && seen.add(r.url));

  let ai = null;
  if (env.OPENROUTER_API_KEY && (results.length || apollo?.events?.length)) {
    ai = await leg("Funding analysis", askModel(buildPrompt({ domain, name, site, apollo, chRecord, chDetail, results }), env));
  }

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
    for (const src of list) if (!byLabel.has(src.label)) byLabel.set(src.label, src);
    const social = (src) => /linkedin\.com|instagram\.com|x\.com|twitter\.com|facebook\.com/.test(src.label) ? 1 : 0;
    return [...byLabel.values()].sort((a, b) => social(a) - social(b)).slice(0, 3);
  };
  let rounds;
  if (ai?.rounds) {
    rounds = ai.rounds.map((r) => ({
      date: r.date || null, type: r.type || null, amount: r.amount || null, lead: r.lead || null,
      investors: (r.investors || []).filter(Boolean),
      sources: topSources((r.sources || []).map(sourceOf).filter(Boolean)),
    })).filter((r) => r.sources.length);
  } else {
    rounds = (apollo?.events || []).map((e) => ({
      date: e.date, type: e.type, amount: e.amount, lead: null,
      investors: e.investors ? e.investors.split(/,\s*/) : [],
      sources: [{ label: "Apollo", url: e.url || null }],
    }));
  }
  rounds.sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));

  // Founders: LinkedIn URLs are only kept when they really appear in a search
  // result, so a made-up profile link can never reach the panel.
  const linkedinUrls = results.map((r) => r.url).filter((u) => /linkedin\.com\/in\//i.test(u));
  // A founder with no stated role is usually an investor director the model
  // lifted from the Companies House list, so those are dropped.
  const founders = (ai?.founders || []).filter((f) => f?.name && f?.title).map((f) => {
    const slug = String(f.linkedin || "").match(/linkedin\.com\/in\/([^/?#]+)/i)?.[1]?.toLowerCase();
    const real = slug ? linkedinUrls.find((u) => u.toLowerCase().includes(`/in/${slug}`)) : null;
    return { name: f.name, title: f.title || null, linkedin: real || null };
  });

  // A director surname matching a founder found on the web confirms the
  // Companies House match. An unconfirmed name-only match is shown as a maybe.
  let companiesHouse = null;
  if (chRecord) {
    let { confidence, basis } = chRecord;
    const directorSurnames = (chDetail?.directors || []).map((d) => surname(d.name));
    if (confidence !== "confirmed" && founders.some((f) => directorSurnames.includes(surname(f.name)))) {
      confidence = "confirmed";
      basis = "A director matches a founder";
    }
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

  return {
    ok: true,
    domain,
    name,
    summary: ai?.summary || site.description || apollo?.description || null,
    location: apollo?.location || (chTrusted ? companiesHouse.registeredOffice : null),
    foundedYear: apollo?.foundedYear || null,
    headcount: apollo?.headcount || null,
    linkedinCompany: apollo?.linkedin || site.linkedinCompany || null,
    companiesHouse,
    founders,
    funding: {
      hasRaised,
      basis: raisedBasis,
      total: apollo?.totalFundingUsd ? formatUsd(apollo.totalFundingUsd) : (ai?.total_raised || null),
      totalSource: apollo?.totalFundingUsd ? "Apollo" : (ai?.total_raised ? "Web search" : null),
      rounds,
    },
    warnings,
    fetchedAt: new Date().toISOString(),
  };
}
