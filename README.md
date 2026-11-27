# SVV Lens

Company snapshot for whatever website you are on: funding rounds, lead investors, total raised, valuation when reported, incorporation, location, and founders with LinkedIn links. Built by SVV as an in-house replacement for the Harmonic Chrome extension.

Two parts:

| Folder | What it is |
| --- | --- |
| [`extension/`](extension/README.md) | The Chrome side panel people install. Holds no API keys; each person pastes a personal access code. |
| [`worker/`](worker/README.md) | The lookup service (Cloudflare Worker) the panel calls. Holds the API keys, checks access codes, caches each company for 14 days. |

## How a lookup works

1. The company's own website: name, description, UK company number if quoted.
2. Apollo organisation enrichment: location and funding events (1 credit).
3. Companies House: incorporation, directors, SH01 share allotments (free).
4. Google searches via Serper, read by Gemini 2.5 Flash through OpenRouter: rounds, investors, valuation, founders.

About a third of a cent plus one Apollo credit per new company, about 5 seconds, instant when cached.

## Running your own copy

1. `npm install`
2. Follow the deploy steps in [`worker/README.md`](worker/README.md) (Cloudflare account, KV namespace, four API keys, access codes).
3. Put your Worker address in `extension/config.js`, then load `extension/` in Chrome (steps in [`extension/README.md`](extension/README.md)).

Local test against real APIs: copy `.env.example` to `.env`, fill in the keys, then `npm run test:local example.com`.

Note: `worker/wrangler.toml` points at SVV's own Worker name and KV namespace. Change both if you deploy to a different Cloudflare account.
