# SVV Lens lookup service

Cloudflare Worker behind the SVV Lens Chrome side panel (`extension/svv-lens`).
It holds the API keys, checks each person's access code, runs the lookup and
remembers every company for 14 days.

`GET /lookup?domain=example.com[&refresh=1][&title=<tab title>][&stream=1]` with `Authorization: Bearer <access code>`. With `stream=1` the quick facts arrive first as `{"partial": ...}`, then the full result, one JSON object per line.

## Sources, in order

1. The company's own website: name, description, UK company number if quoted.
2. Apollo organisation enrichment: location, funding events (1 credit).
3. Companies House: incorporation, address, directors, SH01 share allotments (free).
4. Four Google searches via Serper, read by Gemini 2.5 Flash through OpenRouter: rounds, lead investors, valuation, founders and LinkedIn URLs. A targeted follow-up search runs when a lettered round is missing below the latest stage.

About a third of a cent per new company plus one Apollo credit.

## Deploy (once)

```
cd worker/company-lens
npx wrangler login
npx wrangler kv namespace create CACHE     # paste the id into wrangler.toml
npx wrangler secret put APOLLO_API_KEY
npx wrangler secret put CH_API_KEY
npx wrangler secret put SERPER_API_KEY
npx wrangler secret put OPENROUTER_API_KEY
npx wrangler secret put TEAM_TOKENS         # "jay:code1,barry:code2"
npx wrangler deploy
```

Then put the Worker address in `extension/svv-lens/config.js`.

## Add or remove a team member

Run `npx wrangler secret put TEAM_TOKENS` again with the full new list. Removing
a person's entry cuts off their access immediately.

## Test locally

- `node worker/company-lens/test-local.js nexcade.ai` runs the lookup against real APIs using the repo `.env`.
- `npx wrangler dev` runs the whole service on localhost:8787 using `.dev.vars` (gitignored).
- `npx wrangler tail svv-company-lens` shows who looked up what.
