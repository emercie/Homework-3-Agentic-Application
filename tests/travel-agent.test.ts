import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { PlanSchema, TripInputSchema } from '../src/travel-agent/models.ts';
import { assembleItinerary, lookupAttractions, lookupLodging } from '../src/travel-agent/tools.ts';
import { JsonlTraceWriter, runTravelAgent, TOOL_DEFINITIONS, type ResponsesGateway, type TraceEvent } from '../src/travel-agent/agent.ts';

const recoveryInput = {
  destination: 'China', start_date: '2027-06-12', end_date: '2027-06-14', budget: 1200,
  preferences: { pace: 'relaxed', interests: ['walking', 'architecture', 'nature'], dietary: ['vegetarian'] },
};

const assembleArgs = {
  destination: 'China', start_date: '2027-06-12', end_date: '2027-06-14', origin: 'Prague', travelers: 1, budget_cents: 120_000,
  flight_id: 'chn-pek-value', lodging_id: 'chn-outer-1', lodging_area: 'outer' as const,
  activity_ids_by_day: [{ date: '2027-06-12', activity_ids: ['chn-hutong'] }, { date: '2027-06-13', activity_ids: ['chn-temple'] }, { date: '2027-06-14', activity_ids: [] }],
  pace: 'relaxed' as const, dietary: ['vegetarian'],
};

function functionCall(name: string, callId: string, args: unknown): { type: 'function_call'; name: string; call_id: string; arguments: string } {
  return { type: 'function_call', name, call_id: callId, arguments: JSON.stringify(args) };
}

class QueueGateway implements ResponsesGateway {
  requests: Parameters<ResponsesGateway['create']>[0][] = [];
  private readonly responses: Awaited<ReturnType<ResponsesGateway['create']>>[];

  constructor(responses: Awaited<ReturnType<ResponsesGateway['create']>>[]) {
    this.responses = responses;
  }
  async create(request: Parameters<ResponsesGateway['create']>[0]): Promise<Awaited<ReturnType<ResponsesGateway['create']>>> {
    this.requests.push(request);
    const response = this.responses.shift();
    if (!response) throw new Error('No fake response remains.');
    return response;
  }
}

function response(id: string, output: Awaited<ReturnType<ResponsesGateway['create']>>['output'] = [], outputText = ''): Awaited<ReturnType<ResponsesGateway['create']>> {
  return { id, status: 'completed', output, outputText };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toolResultStatus(event: TraceEvent | undefined): string | undefined {
  if (!event || !isRecord(event.result)) return undefined;
  return typeof event.result.status === 'string' ? event.result.status : undefined;
}

function assertStrictSchema(schema: unknown): void {
  if (!isRecord(schema)) return;
  if (schema.type === 'object') {
    assert.equal(schema.additionalProperties, false);
    assert.ok(isRecord(schema.properties));
    assert.ok(Array.isArray(schema.required));
    assert.deepEqual([...schema.required].sort(), Object.keys(schema.properties).sort());
    Object.values(schema.properties).forEach(assertStrictSchema);
  }
  if (isRecord(schema.items)) assertStrictSchema(schema.items);
  if (Array.isArray(schema.anyOf)) schema.anyOf.forEach(assertStrictSchema);
}

test('all callable tools use strict schemas with required keys and closed objects', () => {
  assert.equal(TOOL_DEFINITIONS.length, 5);
  for (const tool of TOOL_DEFINITIONS) {
    assert.equal(tool.strict, true);
    assertStrictSchema(tool.parameters);
  }
});

test('a new trace run replaces stale events at the same path', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'travel-agent-trace-'));
  const tracePath = join(directory, 'run.jsonl');
  try {
    await writeFile(tracePath, '{"type":"old_run"}\n', 'utf8');
    const trace = new JsonlTraceWriter(tracePath);
    await trace.write({ type: 'run_started', model: 'test-model' });
    await trace.write({ type: 'run_finished', reason: 'test' });
    const lines = (await readFile(tracePath, 'utf8')).trim().split('\n');
    assert.equal(lines.length, 2);
    assert.equal(JSON.parse(lines[0] ?? '{}').type, 'run_started');
    assert.equal(JSON.parse(lines[1] ?? '{}').type, 'run_finished');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('rejects invalid trip dates, budgets, and traveler counts', () => {
  const base = { destination: 'Japan', start_date: '2027-05-08', end_date: '2027-05-10', budget: 10, preferences: { pace: 'balanced', interests: [], dietary: [] } };
  assert.equal(TripInputSchema.safeParse({ ...base, end_date: '2027-05-08' }).success, false);
  assert.equal(TripInputSchema.safeParse({ ...base, budget: 0 }).success, false);
  assert.equal(TripInputSchema.safeParse({ ...base, travelers: 0 }).success, false);
  assert.equal(TripInputSchema.parse(base).origin, 'Prague');
  assert.equal(TripInputSchema.parse(base).travelers, 1);
});

test('unsupported currency asks for clarification without calling OpenAI or inventing a rate', async () => {
  const gateway = new QueueGateway([]);
  const result = await runTravelAgent({ ...recoveryInput, currency: 'USD' }, gateway, { model: 'test-model' });
  assert.equal(result.status, 'needs_clarification');
  assert.match(result.clarification_question ?? '', /Only EUR/);
  assert.equal(gateway.requests.length, 0);
});

test('lodging lookup preserves requested area and reports no_results under cap', () => {
  const center = lookupLodging({ destination: 'China', start_date: '2027-06-12', end_date: '2027-06-14', travelers: 1, area: 'center', max_total_price_cents: 40_000 });
  assert.equal(center.status, 'no_results');
  if (center.status === 'no_results') assert.match(center.message, /requested area was not changed/);
  const outer = lookupLodging({ destination: 'China', start_date: '2027-06-12', end_date: '2027-06-14', travelers: 1, area: 'outer', max_total_price_cents: 40_000 });
  assert.equal(outer.status, 'success');
});

test('attraction lookup reports no_results when no preference matches the catalog', () => {
  const result = lookupAttractions({ destination: 'Japan', dates: ['2027-05-08'], interests: ['underwater basket weaving'], pace: 'balanced', travelers: 1 });
  assert.equal(result.status, 'no_results');
});

test('attraction preferences filter the catalog and return total party prices', () => {
  const result = lookupAttractions({ destination: 'Japan', dates: ['2027-05-08'], interests: ['art'], pace: 'balanced', travelers: 2 });
  assert.equal(result.status, 'success');
  if (result.status !== 'success') return;
  const data = z.strictObject({ activities: z.array(z.record(z.string(), z.unknown())) }).passthrough().parse(result.data);
  assert.equal(data.activities.length, 1);
  assert.equal(data.activities[0]?.total_price_cents, 6_400);
  assert.equal('price_cents_per_traveler' in (data.activities[0] ?? {}), false);
});

test('assembles inclusive travel days, nights, exact cents, and outer-area transport', () => {
  const result = assembleItinerary(assembleArgs);
  assert.equal(result.status, 'success');
  if (result.status !== 'success') return;
  const { plan, validation } = z.strictObject({ plan: PlanSchema, validation: z.strictObject({ passed: z.boolean(), day_count_inclusive: z.number(), night_count: z.number(), arithmetic: z.string() }) }).parse(result.data);
  assert.equal(validation.passed, true);
  assert.equal(validation.day_count_inclusive, 3);
  assert.equal(validation.night_count, 2);
  assert.equal(plan.days.length, 3);
  assert.equal(plan.cost_breakdown_cents.local_transport, 5_400);
  assert.equal(plan.cost_breakdown_cents.lodging, 29_000);
  const breakdownTotal = Object.values(plan.cost_breakdown_cents).reduce((sum, amount) => sum + amount, 0);
  assert.equal(plan.total_cost_cents, breakdownTotal);
  assert.ok(plan.total_cost_cents <= plan.budget_cents);
});

test('supports a Japan trip with central lodging inside budget', () => {
  const result = assembleItinerary({
    destination: 'Japan', start_date: '2027-05-08', end_date: '2027-05-10', origin: 'Prague', travelers: 1, budget_cents: 150_000,
    flight_id: 'jpn-nrt-value', lodging_id: 'jpn-center-1', lodging_area: 'center', pace: 'balanced', dietary: [],
    activity_ids_by_day: [
      { date: '2027-05-08', activity_ids: ['jpn-museum'] },
      { date: '2027-05-09', activity_ids: ['jpn-garden'] },
      { date: '2027-05-10', activity_ids: ['jpn-walk'] },
    ],
  });
  assert.equal(result.status, 'success');
  if (result.status !== 'success') return;
  const plan = z.strictObject({ plan: PlanSchema }).passthrough().parse(result.data).plan;
  assert.equal(plan.status, 'success');
  assert.equal(plan.days.length, 3);
  assert.equal(plan.flight?.outbound_departure_time, '11:20');
  assert.ok(plan.total_cost_cents <= 150_000);
});

test('an over-budget assembled plan returns a corrective error, not tool success', () => {
  const result = assembleItinerary({ ...assembleArgs, budget_cents: 30_000 });
  assert.equal(result.status, 'error');
  if (result.status === 'error') {
    assert.match(result.message, /exceeding/);
    assert.ok(result.details);
    assert.ok(result.suggestions.length > 0);
  }
});

test('agent explicitly retries lodging in outer area after center no_results', async () => {
  const args = assembleArgs;
  const assembled = assembleItinerary(args);
  assert.equal(assembled.status, 'success');
  if (assembled.status !== 'success') return;
  const plan = z.strictObject({ plan: PlanSchema }).passthrough().parse(assembled.data).plan;
  const gateway = new QueueGateway([
    response('r1', [functionCall('lookup_weather', 'w1', { destination: 'China', dates: ['2027-06-12', '2027-06-13', '2027-06-14'] }),
      functionCall('lookup_flights', 'f1', { origin: 'Prague', destination: 'China', start_date: '2027-06-12', end_date: '2027-06-14', travelers: 1 }),
      functionCall('lookup_lodging', 'l1', { destination: 'China', start_date: '2027-06-12', end_date: '2027-06-14', travelers: 1, area: 'center', max_total_price_cents: 40_000 })]),
    response('r2', [functionCall('lookup_lodging', 'l2', { destination: 'China', start_date: '2027-06-12', end_date: '2027-06-14', travelers: 1, area: 'outer', max_total_price_cents: 40_000 }), functionCall('lookup_attractions', 'a1', { destination: 'China', dates: ['2027-06-12', '2027-06-13', '2027-06-14'], interests: ['walking', 'nature'], pace: 'relaxed', travelers: 1 })]),
    response('r3', [functionCall('assemble_itinerary', 'i1', args)]),
    response('r4', [], JSON.stringify(plan)),
  ]);
  const events: TraceEvent[] = [];
  const result = await runTravelAgent(recoveryInput, gateway, { model: 'test-model', trace: { write: async (event) => { events.push(event); } } });
  assert.equal(result.status, 'success');
  assert.deepEqual(gateway.requests[1]?.previous_response_id, 'r1');
  assert.deepEqual(gateway.requests[1]?.instructions, gateway.requests[0]?.instructions);
  const lodgingResults = events.filter((event) => event.type === 'tool_result' && event.tool === 'lookup_lodging');
  assert.equal(lodgingResults.length, 2);
  assert.equal(lodgingResults[0]?.call_id, 'l1');
  assert.equal(toolResultStatus(lodgingResults[0]), 'no_results');
  assert.equal(lodgingResults[1]?.call_id, 'l2');
  assert.equal(toolResultStatus(lodgingResults[1]), 'success');
  assert.equal(events.some((event) => event.type === 'final_validation' && event.passed === true), true);
});

test('malformed tool JSON returns an error output and agent exits without success', async () => {
  const gateway = new QueueGateway([
    response('bad', [{ type: 'function_call', name: 'lookup_weather', call_id: 'bad-json', arguments: '{' }]),
    response('end', [], JSON.stringify(PlanSchema.parse({ status: 'unable_to_plan', destination: 'China', start_date: '2027-06-12', end_date: '2027-06-14', currency: 'EUR', travelers: 1, days: [], flight: null, lodging: null, cost_breakdown_cents: { flights: 0, lodging: 0, activities: 0, food: 0, local_transport: 0 }, total_cost_cents: 0, budget_cents: 120_000, remaining_cents: 120_000, clarification_question: null, reason: 'No assembly happened.' }))),
  ]);
  const events: TraceEvent[] = [];
  const plan = await runTravelAgent(recoveryInput, gateway, { model: 'test-model', trace: { write: async (event) => { events.push(event); } } });
  assert.equal(plan.status, 'unable_to_plan');
  assert.ok(gateway.requests[1]?.input instanceof Array);
  assert.equal(events.some((event) => event.type === 'tool_result' && event.call_id === 'bad-json'), true);
});

test('final structured plan schema rejects invalid arithmetic field types', () => {
  const result = assembleItinerary(assembleArgs);
  assert.equal(result.status, 'success');
  if (result.status !== 'success') return;
  const plan = z.strictObject({ plan: PlanSchema }).passthrough().parse(result.data).plan;
  assert.equal(PlanSchema.safeParse({ ...plan, total_cost_cents: 1.5 }).success, false);
});
