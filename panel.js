// SVV Lens side panel. Reads the active tab's website, asks the SVV lookup
// service for the company snapshot and renders it. Page content is never read.

const $ = (id) => document.getElementById(id);
const memory = new Map(); // domain -> result, for this panel session
let token = null;
let shownDomain = null;
let autoLookup = true;
let autoTimer = null;
let latestRun = 0; // a newer lookup makes an older one's late answer irrelevant

const el = (tag, attrs = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null) continue;
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else node.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c) node.append(c);
  return node;
};
const link = (text, href) => el("a", { href, target: "_blank", rel: "noopener", text });

function domainOf(url) {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return null;
    return u.hostname.replace(/^www\./, "");
  } catch {
    return null;
  }
}

let activeTitle = "";
async function activeDomain() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  activeTitle = tab?.title || "";
  return tab?.url ? domainOf(tab.url) : null;
}

function setStatus(text) {
  $("status").hidden = !text;
  $("status").textContent = text || "";
}

function formatMonth(ym) {
  if (!ym) return "Date unknown";
  const [y, m] = String(ym).split("-");
  const names = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return m && names[Number(m) - 1] ? `${names[Number(m) - 1]} ${y}` : y;
}
function formatDate(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

// Quick facts arrive about half a second in, well before the funding analysis.
function renderPartial(p) {
  const root = $("result");
  root.replaceChildren(el("div", { class: "card" },
    el("h1", { text: p.name }),
    el("p", { class: "muted small-text" }, link(p.domain, `https://${p.domain}`),
      p.linkedinCompany ? " · " : null, p.linkedinCompany ? link("LinkedIn", p.linkedinCompany) : null),
    p.summary ? el("p", { text: p.summary }) : null,
    p.location ? el("p", { class: "muted small-text", text: p.location }) : null,
  ));
  if (p.rounds?.length) {
    root.append(el("div", { class: "card" }, el("h3", { text: "Funding (first look, from Apollo)" }),
      el("div", { class: "ladder" }, [...p.rounds].reverse().map((x) => el("div", { class: "step" },
        el("div", { class: "step-stage", text: x.stage || x.type || "Round" }),
        el("div", { class: "step-amount", text: x.amount || "Undisclosed" }),
        el("div", { class: "muted small-text", text: formatMonth(x.date) }))))));
  }
  root.append(el("div", { class: "card muted", text: "Checking the web for every round, lead investors, valuation, founders and Companies House..." }));
  root.hidden = false;
  setStatus("");
}

function render(r) {
  const root = $("result");
  root.replaceChildren();
  root.hidden = false;
  $("refresh").hidden = false;
  shownDomain = r.domain;

  // Header: name, what it does
  root.append(el("div", { class: "card" },
    el("h1", { text: r.name }),
    el("p", { class: "muted small-text" }, link(r.domain, `https://${r.domain}`),
      r.linkedinCompany ? " · " : null, r.linkedinCompany ? link("LinkedIn", r.linkedinCompany) : null),
    r.summary ? el("p", { text: r.summary }) : null,
  ));

  for (const w of r.warnings || []) root.append(el("div", { class: "warning", text: `Partial result: ${w}.` }));

  // Funding: stage reached first, then the ladder of rounds, then the money.
  const f = r.funding;
  const badge = f.hasRaised === true ? el("span", { class: "badge yes", text: "Has raised" })
    : f.hasRaised === false ? el("span", { class: "badge no", text: "No funding found" })
    : el("span", { class: "badge unknown", text: "Funding unknown" });
  const funding = el("div", { class: "card" },
    el("h3", { text: "Funding" }),
    el("div", { class: "headline" }, f.stage ? el("span", { class: "total", text: f.stage }) : null, badge),
  );
  const ladder = [...f.rounds].reverse().filter((x) => x.stage || x.amount);
  if (ladder.length > 1) {
    funding.append(el("div", { class: "ladder" }, ladder.map((x) => el("div", { class: "step" },
      el("div", { class: "step-stage", text: x.stage || (x.type ? x.type.replace(/\b[a-z]/, (c) => c.toUpperCase()) : "Round") }),
      el("div", { class: "step-amount", text: x.amount || "Undisclosed" }),
      el("div", { class: "muted small-text", text: formatMonth(x.date) })))));
  }
  const money = el("dl", { class: "facts" });
  if (f.total) money.append(el("dt", { text: "Total raised" }), el("dd", {}, f.total, el("span", { class: "muted", text: ` (${f.totalSource})` })));
  if (f.valuation) {
    const v = f.valuation;
    const src = v.sources?.find((x) => x.url);
    money.append(el("dt", { text: "Valuation" }), el("dd", {}, v.amount,
      el("span", { class: "muted", text: v.date ? ` as of ${formatMonth(v.date)}` : "" }),
      src ? " · " : null, src ? link(src.label, src.url) : null));
  }
  if (money.children.length) funding.append(money);
  if (!f.rounds.length || !f.stage) funding.append(el("p", { class: "muted small-text", text: f.basis }));
  if (f.rounds.length) funding.append(el("h3", { class: "sub", text: "Rounds" }));
  for (const round of f.rounds) {
    const others = round.investors.filter((i) => i !== round.lead);
    const sources = el("div", { class: "sources" }, "Source: ");
    round.sources.forEach((s, i) => {
      if (i) sources.append(", ");
      sources.append(s.url ? link(s.label, s.url) : s.label);
    });
    funding.append(el("div", { class: "round" },
      el("div", { class: "round-top" },
        el("span", {}, el("span", { class: "type", text: round.stage || round.type || "Round" }), ` · ${formatMonth(round.date)}`),
        el("span", { class: "amount", text: round.amount || "Undisclosed" })),
      round.valuation ? el("div", {}, el("span", { class: "muted", text: "Valuation " }), round.valuation) : null,
      round.lead ? el("div", {}, el("span", { class: "muted", text: "Led by " }), round.lead) : null,
      others.length ? el("div", {}, el("span", { class: "muted", text: round.lead ? "With " : "Investors: " }), others.join(", ")) : null,
      sources,
    ));
  }
  root.append(funding);

  // Company facts
  const ch = r.companiesHouse;
  const chTrusted = ch && ch.confidence !== "unverified";
  const facts = el("dl", { class: "facts" });
  const fact = (label, value) => { if (value) facts.append(el("dt", { text: label }), el("dd", {}, value)); };
  fact("Incorporated", chTrusted ? formatDate(ch.incorporatedOn) : (r.foundedYear ? `${r.foundedYear} (founded, per Apollo)` : null));
  fact("Location", r.location);
  if (chTrusted) {
    fact("Registered", ch.registeredOffice);
    fact("Legal entity", el("span", {}, link(`${ch.name} (${ch.number})`, ch.url), ch.status && ch.status !== "active" ? ` · ${ch.status}` : ""));
    if (ch.allotments.length) {
      fact("Share issues", `${ch.allotments.length} since incorporation, latest ${formatDate(ch.allotments[0])}`);
    }
  }
  fact("Team size", r.headcount ? `About ${r.headcount}` : null);
  const company = el("div", { class: "card" }, el("h3", { text: "Company" }), facts);
  if (ch && !chTrusted) {
    company.append(el("p", { class: "small-text muted" }, "Possible Companies House match, not confirmed: ",
      link(`${ch.name} (${ch.number})`, ch.url), `, incorporated ${formatDate(ch.incorporatedOn)}.`));
  } else if (!ch) {
    company.append(el("p", { class: "small-text muted", text: "No UK Companies House record matched. The company may be registered outside the UK or under a different name." }));
  }
  root.append(company);

  // Founders
  const people = el("div", { class: "card" }, el("h3", { text: "Founders" }));
  if (!r.founders.length) people.append(el("p", { class: "muted small-text", text: "No founders identified." }));
  for (const p of r.founders) {
    const search = `https://www.linkedin.com/search/results/people/?keywords=${encodeURIComponent(`${p.name} ${r.name}`)}`;
    people.append(el("div", { class: "person" },
      el("div", {}, el("div", { class: "name", text: p.name }), p.title ? el("div", { class: "muted small-text", text: p.title }) : null),
      p.linkedin ? link("LinkedIn", p.linkedin) : link("Search LinkedIn", search),
    ));
  }
  root.append(people);

  root.append(el("footer", {
    text: `${r.cached ? "Saved result" : "Fresh result"} from ${formatDate(r.fetchedAt)}. Sources: Companies House, Apollo, Google search. Check the source links before relying on a figure.`,
  }));
}

// force = the person clicked, so look it up even if it is an everyday platform
// (LinkedIn, GitHub, Airtable) that automatic lookups skip to save credits.
async function runLookup(domain, { refresh = false, force = false } = {}) {
  const run = ++latestRun;
  clearTimeout(autoTimer);
  $("switch").hidden = true;
  if (!domain) {
    $("result").hidden = true;
    $("refresh").hidden = true;
    setStatus("Open a company's website in this tab, then click Look up.");
    return;
  }
  if (!refresh && memory.has(domain)) {
    setStatus("");
    render(memory.get(domain));
    return;
  }
  $("result").hidden = true;
  $("refresh").hidden = true;
  setStatus(`Looking up ${domain}...`);
  try {
    const query = `domain=${encodeURIComponent(domain)}&title=${encodeURIComponent(activeTitle)}&stream=1${refresh ? "&refresh=1" : ""}${force ? "&force=1" : ""}`;
    const res = await fetch(`${API_BASE}/lookup?${query}`, { headers: { Authorization: `Bearer ${token}` } });
    if (res.status === 401) {
      setStatus("");
      showSetup("That access code was not recognised. Enter it again.");
      return;
    }
    // The reply is one JSON object per line: quick facts first, then the full result.
    let data = null;
    let buffer = "";
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines.filter((l) => l.trim())) {
        const msg = JSON.parse(line);
        if (run !== latestRun) continue;
        if (msg.partial) renderPartial(msg.partial);
        else data = msg;
      }
      if (done) break;
    }
    if (run !== latestRun) return;
    if (buffer.trim()) data = JSON.parse(buffer);
    if (!data) throw new Error("empty reply");
    if (!data.ok && data.skipped) {
      $("result").hidden = true;
      $("refresh").hidden = true;
      setStatus("");
      shownDomain = null;
      $("switchLabel").textContent = "Everyday site, skipped to save lookups: ";
      $("switchDomain").textContent = domain;
      $("switchGo").textContent = "Look up anyway";
      $("switch").hidden = false;
      return;
    }
    if (!data.ok) {
      $("result").hidden = true;
      setStatus(data.error || "The lookup failed. Try again in a moment.");
      return;
    }
    memory.set(data.domain, data);
    memory.set(domain, data);
    setStatus("");
    render(data);
  } catch (err) {
    if (run !== latestRun) return;
    setStatus(`Could not reach the lookup service (${err.message}). Check your connection and try again.`);
  }
}

function showSetup(message) {
  $("setup").hidden = false;
  $("result").hidden = true;
  $("switch").hidden = true;
  $("refresh").hidden = true;
  if (message) setStatus(message);
  $("token").focus();
}

// When the tab moves to a different site, offer a lookup instead of running
// one automatically, so browsing never spends lookups nobody asked for.
async function onTabChange() {
  if (!token || !$("setup").hidden) return;
  const domain = await activeDomain();
  if (!domain || domain === shownDomain || memory.get(domain)?.domain === shownDomain) {
    $("switch").hidden = true;
    return;
  }
  if (memory.has(domain)) {
    runLookup(domain);
    return;
  }
  if (autoLookup) {
    // Wait a moment so tabs you are only passing through are not looked up.
    clearTimeout(autoTimer);
    autoTimer = setTimeout(async () => {
      if ((await activeDomain()) === domain) runLookup(domain);
    }, 1000);
    return;
  }
  $("switchLabel").textContent = "You are now on ";
  $("switchDomain").textContent = domain;
  $("switchGo").textContent = "Look up";
  $("switch").hidden = false;
}

$("saveToken").addEventListener("click", async () => {
  const value = $("token").value.trim();
  if (!value) return;
  token = value;
  await chrome.storage.local.set({ token });
  $("setup").hidden = true;
  setStatus("");
  runLookup(await activeDomain());
});
$("token").addEventListener("keydown", (e) => { if (e.key === "Enter") $("saveToken").click(); });
$("settings").addEventListener("click", () => {
  if ($("setup").hidden) showSetup();
  else if (token) { $("setup").hidden = true; setStatus(""); activeDomain().then((d) => runLookup(d)); }
});
$("auto").addEventListener("change", async () => {
  autoLookup = $("auto").checked;
  await chrome.storage.local.set({ auto: autoLookup });
});
$("refresh").addEventListener("click", () => shownDomain && runLookup(shownDomain, { refresh: true, force: true }));
$("switchGo").addEventListener("click", async () => runLookup(await activeDomain(), { force: true }));
chrome.tabs.onActivated.addListener(onTabChange);
chrome.tabs.onUpdated.addListener((_id, change, tab) => { if (change.url && tab.active) onTabChange(); });

(async () => {
  const saved = await chrome.storage.local.get(["token", "auto"]);
  token = saved.token || null;
  autoLookup = saved.auto !== false;
  $("auto").checked = autoLookup;
  if (!token) {
    showSetup();
    return;
  }
  runLookup(await activeDomain());
})();
