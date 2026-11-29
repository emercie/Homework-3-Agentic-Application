# Homework 3 — Travel-Planner Agent

Option A is a TypeScript agent that plans a trip within a budget. It uses OpenAI's Responses API to choose tools; travel data are deterministic mock data, not live prices or forecasts.

## Architecture and agent loop

```mermaid
flowchart LR
  CLI --> Agent[Responses API loop]
  Agent --> Tools[Five mock tools]
  Tools --> Catalog[(Local catalog)]
  Tools --> Agent
  Agent --> Plan[Validated itinerary]
```

The agent sends the request and strict tool schemas to the model, executes every requested function call, then returns each result using its `call_id`. It continues with `previous_response_id` until it receives a final structured plan or reaches the 12-turn limit. A plan is marked `success` only after `assemble_itinerary` validates its schedule and budget.

## Tools

All prices are integer euro cents and totals cover all travelers. Every tool returns `success`, `no_results`, `invalid_input`, or `error`.

| Tool | Input | Output and error case |
| --- | --- | --- |
| `lookup_weather` | Destination, dates | Mock weather per date; unsupported cities return `no_results` |
| `lookup_flights` | Origin, destination, dates, travelers | Mock return flights, times, and total price; unsupported routes return `no_results` |
| `lookup_lodging` | Destination, dates, travelers, area, price limit | Offers for the requested area; `no_results` suggests a retry without changing the area |
| `lookup_attractions` | Destination, dates, interests, pace, travelers | Matching activities, opening days, duration, and total price; no matches return `no_results` |
| `assemble_itinerary` | Selected offer IDs and daily activity IDs | Day-by-day plan and verified costs; schedule or budget errors include repair suggestions |

## Setup and commands (PowerShell)

Requires Node.js 22.9+ and an OpenAI API key. Install dependencies and create a local ignored `.env` file:

```powershell
npm ci
notepad .env
```

Add `OPENAI_API_KEY` to `.env`. `OPENAI_MODEL` is optional and defaults to `gpt-5-mini`; set it to a model available to your account that supports function calling and Structured Outputs. API calls may incur charges. Never commit `.env`.

```powershell
npm run plan -- --input examples/trip-normal.json --trace traces/run_1.jsonl --output plan-normal.json
npm run plan -- --input examples/trip-recovery.json --trace traces/run_2.jsonl --output plan-recovery.json
npm test
npm run typecheck
```

Input examples are in [`examples/`](examples/). Defaults are Prague origin, one traveler, and EUR. Other currencies return `needs_clarification`; trips must be 1–14 calendar days. The catalog's Japan offers represent Tokyo and its China offers represent Beijing; flights depart from Prague. Lodging supports up to two travelers.

All prices are mock EUR estimates, not yen or yuan prices. Food is estimated at €28 per traveler per day. Local transport is €12 per traveler per day, plus €6 per day for outer-area lodging. Menus are mock suggestions; dietary compliance is not verified.

## Actual run traces

- [Japan normal run](traces/run_1.jsonl): Tokyo itinerary costs €1,047 of the €1,500 budget.
- [China recovery run](traces/run_2.jsonl): Beijing itinerary costs €1,116 of €1,200. Central lodging returns `no_results`; the agent retries with outer lodging and accounts for its added transport cost.

Traces contain inputs, model responses, tool calls and results, errors, final plans, and validation outcomes. They exclude model reasoning and redact API-key-like strings.
Each invocation starts a fresh trace; reusing a trace path replaces its previous contents.

## Output and limitations

The structured result uses `success`, `needs_clarification`, or `unable_to_plan`. It includes trip dates and travelers, daily weather, schedule and meals, selected flight and lodging, category costs, total, budget, and remaining amount. Clarifications include a question; failures include a reason. Amounts are calculated and validated in integer cents. All travel listings, weather, meals, and estimates are mock data; the application does not book travel or provide live availability, routing, or currency conversion.

