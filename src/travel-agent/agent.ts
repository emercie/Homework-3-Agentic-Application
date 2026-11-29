import OpenAI from 'openai';
import { zodResponsesFunction, zodTextFormat } from 'openai/helpers/zod';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {
  AssembleItineraryArgs, LookupAttractionsArgs, LookupFlightsArgs, LookupLodgingArgs, LookupWeatherArgs,
  PlanSchema, TripInputSchema, type ToolResult, type TravelPlan,
} from './models.ts';
import { assembleItinerary, inputToBudgetCents, lookupAttractions, lookupFlights, lookupLodging, lookupWeather, type ToolName } from './tools.ts';

export const TOOL_DEFINITIONS = [
  zodResponsesFunction({ name: 'lookup_weather', description: 'Get clearly labeled mock weather for exact travel dates.', parameters: LookupWeatherArgs }),
  zodResponsesFunction({ name: 'lookup_flights', description: 'Look up mock return-flight offers with total price for all travelers.', parameters: LookupFlightsArgs }),
  zodResponsesFunction({ name: 'lookup_lodging', description: 'Look up mock lodging only in the explicitly requested area. If no results, the model must make a separate call for another area.', parameters: LookupLodgingArgs }),
  zodResponsesFunction({ name: 'lookup_attractions', description: 'Return mock activities filtered by interests and trip pace.', parameters: LookupAttractionsArgs }),
  zodResponsesFunction({ name: 'assemble_itinerary', description: 'Validate selected catalog IDs, opening days, schedule feasibility, and compute the authoritative budget in integer cents. Never invent IDs or prices.', parameters: AssembleItineraryArgs }),
];
const FINAL_RESPONSE_FORMAT = zodTextFormat(PlanSchema, 'travel_plan');

const instructions = `You are a travel-planning agent. All travel facts and prices available through tools are deterministic MOCK data, never live data. Use the tools and choose a plan that fits the complete user budget. Currency is EUR only; if another currency is requested, ask one concrete clarification question and do not assume an exchange rate. Never invent offers, IDs, prices, opening hours, or weather.

You decide which tools to call and in what order. Inspect every tool result. Begin by looking up center lodging with a maximum total price no greater than one third of the trip budget. If center returns no_results, make a separate lookup_lodging call for outer before selecting it; this explicit replan includes higher local transport costs. Call assemble_itinerary after choosing IDs and a day schedule. If it reports a schedule or budget error, change the plan and call it again. A success answer is forbidden unless assemble_itinerary returned success and its programmatic validation passed. Echo the exact authoritative assembled plan, including all integer-cent amounts, dates, activities, meals, and mock weather. For unsupported destinations or unavailable essential options, use unable_to_plan with a clear reason. Do not expose hidden reasoning.`;

type FunctionCall = { type: 'function_call'; name: string; call_id: string; arguments: string };
type ModelResponse = { id: string; status: string; output: FunctionCall[]; outputText: string; refusal?: string };
type ToolOutput = { type: 'function_call_output'; call_id: string; output: string };
type ModelRequest = { model: string; instructions: string; tools: typeof TOOL_DEFINITIONS; text: { format: typeof FINAL_RESPONSE_FORMAT }; input: string | ToolOutput[]; previous_response_id?: string };
export interface ResponsesGateway { create(request: ModelRequest): Promise<ModelResponse> }

class MissingOpenAIAPIKeyError extends Error {
  constructor() {
    super('OPENAI_API_KEY is required. Set it in the environment or ignored .env file.');
    this.name = 'MissingOpenAIAPIKeyError';
  }
}

export class OpenAIResponsesGateway implements ResponsesGateway {
  private readonly client: OpenAI;

  constructor(client: OpenAI) {
    this.client = client;
  }

  async create(request: ModelRequest): Promise<ModelResponse> {
    const response = await this.client.responses.create(request);
    const calls = response.output.flatMap((item): FunctionCall[] => item.type === 'function_call'
      ? [{ type: 'function_call', name: item.name, call_id: item.call_id, arguments: item.arguments }]
      : []);
    const refusal = response.output.flatMap((item) => item.type === 'message'
      ? item.content.flatMap((content) => content.type === 'refusal' && content.refusal ? [content.refusal] : [])
      : [])[0];
    const normalized = { id: response.id, status: response.status ?? 'unknown', output: calls, outputText: response.output_text };
    return typeof refusal === 'string' ? { ...normalized, refusal } : normalized;
  }
}

export type TraceEvent = Record<string, unknown>;
export interface TraceWriter { write(event: TraceEvent): Promise<void> }
export class JsonlTraceWriter implements TraceWriter {
  private readonly path: string;

  constructor(path: string) {
    this.path = path;
  }
  async write(event: TraceEvent): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const line = `${JSON.stringify(scrub(event))}\n`;
    if (event.type === 'run_started') {
      await writeFile(this.path, line, 'utf8');
      return;
    }
    await appendFile(this.path, line, 'utf8');
  }
}

function scrub(value: unknown): unknown {
  if (typeof value === 'string') return value.replace(/sk-[A-Za-z0-9_-]{20,}/g, '[REDACTED_API_KEY]');
  if (Array.isArray(value)) return value.map(scrub);
  if (typeof value === 'object' && value !== null) return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, scrub(entry)]));
  return value;
}

function invokeTool(name: string, args: unknown): ToolResult {
  switch (name) {
    case 'lookup_weather': return lookupWeather(args);
    case 'lookup_flights': return lookupFlights(args);
    case 'lookup_lodging': return lookupLodging(args);
    case 'lookup_attractions': return lookupAttractions(args);
    case 'assemble_itinerary': return assembleItinerary(args);
    default: return { status: 'error', message: `Unknown tool: ${name}.`, suggestions: [] };
  }
}

function isToolName(name: string): name is ToolName {
  return Object.hasOwn(schemaNames, name);
}

function failurePlan(input: z.infer<typeof TripInputSchema>, status: 'needs_clarification' | 'unable_to_plan', message: string): TravelPlan {
  const cents = inputToBudgetCents(input) ?? 0;
  return PlanSchema.parse({ status, destination: input.destination, start_date: input.start_date, end_date: input.end_date, currency: input.currency.toUpperCase(), travelers: input.travelers,
    days: [], flight: null, lodging: null,
    cost_breakdown_cents: { flights: 0, lodging: 0, activities: 0, food: 0, local_transport: 0 }, total_cost_cents: 0, budget_cents: cents, remaining_cents: cents,
    clarification_question: status === 'needs_clarification' ? message : null, reason: status === 'unable_to_plan' ? message : null });
}

function verifyBusinessRules(plan: TravelPlan, assembled: TravelPlan): boolean {
  if (plan.status !== 'success' || assembled.status !== 'success') return false;
  if (plan.clarification_question !== null || plan.reason !== null) return false;
  if (plan.destination !== assembled.destination || plan.start_date !== assembled.start_date || plan.end_date !== assembled.end_date || plan.currency !== assembled.currency || plan.travelers !== assembled.travelers) return false;
  if (plan.total_cost_cents !== assembled.total_cost_cents || plan.budget_cents !== assembled.budget_cents || plan.remaining_cents !== assembled.remaining_cents) return false;
  if (!isDeepStrictEqual(plan.cost_breakdown_cents, assembled.cost_breakdown_cents)) return false;
  if (!isDeepStrictEqual(plan.days, assembled.days)) return false;
  if (!isDeepStrictEqual(plan.flight, assembled.flight) || !isDeepStrictEqual(plan.lodging, assembled.lodging)) return false;
  return plan.total_cost_cents <= plan.budget_cents && plan.remaining_cents === plan.budget_cents - plan.total_cost_cents;
}

export async function runTravelAgent(rawInput: unknown, gateway: ResponsesGateway, options: { model: string; trace?: TraceWriter; maxTurns?: number }): Promise<TravelPlan> {
  const parsed = TripInputSchema.safeParse(rawInput);
  if (!parsed.success) throw new Error(`Invalid trip input: ${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`);
  const input = parsed.data;
  const budgetCents = inputToBudgetCents(input);
  if (budgetCents === undefined) throw new Error('Budget must be a positive EUR amount with no more than two decimal places.');
  const startedAt = new Date().toISOString();
  await options.trace?.write({ type: 'run_started', at: startedAt, model: options.model, input });
  if (input.currency.toUpperCase() !== 'EUR') {
    const plan = failurePlan(input, 'needs_clarification', `Only EUR mock prices are supported. Would you like to continue with EUR?`);
    await options.trace?.write({ type: 'run_finished', at: new Date().toISOString(), plan, validation: 'local clarification', reason: 'unsupported currency' });
    return plan;
  }

  const maxTurns = options.maxTurns ?? 12;
  let previousResponseId: string | undefined;
  let nextInput: string | ToolOutput[] = JSON.stringify({ ...input, budget_cents: budgetCents, default_values: { origin: 'Prague', travelers: 1, currency: 'EUR' } });
  const failedCallFingerprints = new Set<string>();
  let assembledPlan: TravelPlan | undefined;

  for (let turn = 1; turn <= maxTurns; turn += 1) {
    let response: ModelResponse;
    try {
      response = await gateway.create({ model: options.model, instructions, tools: TOOL_DEFINITIONS, text: { format: FINAL_RESPONSE_FORMAT }, input: nextInput, ...(previousResponseId === undefined ? {} : { previous_response_id: previousResponseId }) });
    } catch (error) {
      const errorType = error instanceof Error ? error.name : 'UnknownError';
      const message = error instanceof MissingOpenAIAPIKeyError
        ? error.message
        : 'OpenAI API request failed. Check connectivity, API access, and model availability.';
      await options.trace?.write({ type: 'api_error', turn, error_type: errorType, message });
      const plan = failurePlan(input, 'unable_to_plan', message);
      await options.trace?.write({ type: 'run_finished', at: new Date().toISOString(), plan, reason: 'api_error' });
      return plan;
    }
    previousResponseId = response.id;
    await options.trace?.write({ type: 'model_response', turn, response_id: response.id, status: response.status, function_calls: response.output, refusal: response.refusal ?? null });
    if (response.status !== 'completed') {
      const plan = failurePlan(input, 'unable_to_plan', `Model response ended with status ${response.status}.`);
      await options.trace?.write({ type: 'run_finished', at: new Date().toISOString(), plan, reason: 'incomplete_response' });
      return plan;
    }
    if (response.refusal) {
      const plan = failurePlan(input, 'unable_to_plan', 'The model refused to plan this trip.');
      await options.trace?.write({ type: 'run_finished', at: new Date().toISOString(), plan, reason: 'model_refusal' });
      return plan;
    }

    if (response.output.length === 0) {
      try {
        const candidate = PlanSchema.parse(JSON.parse(response.outputText) as unknown);
        await options.trace?.write({ type: 'final_model_output', output: candidate });
        if (candidate.status === 'success') {
          const valid = assembledPlan !== undefined && verifyBusinessRules(candidate, assembledPlan);
          await options.trace?.write({ type: 'final_validation', passed: valid, assembled_plan_present: assembledPlan !== undefined, total_cost_cents: candidate.total_cost_cents });
          if (!valid) {
            const plan = failurePlan(input, 'unable_to_plan', 'The model response did not match the programmatically validated itinerary.');
            await options.trace?.write({ type: 'run_finished', at: new Date().toISOString(), plan, reason: 'business_validation_failed' });
            return plan;
          }
          await options.trace?.write({ type: 'run_finished', at: new Date().toISOString(), plan: candidate, reason: 'success' });
          return candidate;
        }
        if (candidate.status === 'needs_clarification' && candidate.clarification_question?.trim()) {
          const plan = failurePlan(input, 'needs_clarification', candidate.clarification_question);
          await options.trace?.write({ type: 'final_validation', passed: true, reason: 'clarification response' });
          await options.trace?.write({ type: 'run_finished', at: new Date().toISOString(), plan, reason: 'needs_clarification' });
          return plan;
        }
        if (candidate.status === 'unable_to_plan' && candidate.reason?.trim()) {
          const plan = failurePlan(input, 'unable_to_plan', candidate.reason);
          await options.trace?.write({ type: 'final_validation', passed: true, reason: 'unable_to_plan response' });
          await options.trace?.write({ type: 'run_finished', at: new Date().toISOString(), plan, reason: 'unable_to_plan' });
          return plan;
        }
        const plan = failurePlan(input, 'unable_to_plan', 'The model returned a final status without its required question or reason.');
        await options.trace?.write({ type: 'final_validation', passed: false, reason: 'missing question or failure reason' });
        await options.trace?.write({ type: 'run_finished', at: new Date().toISOString(), plan, reason: 'invalid_final_status' });
        return plan;
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Invalid final response.';
        await options.trace?.write({ type: 'final_validation', passed: false, message });
        const plan = failurePlan(input, 'unable_to_plan', `The model returned an invalid final response: ${message}`);
        await options.trace?.write({ type: 'run_finished', at: new Date().toISOString(), plan, reason: 'invalid_final_response' });
        return plan;
      }
    }

    const outputs: ToolOutput[] = [];
    for (const call of response.output) {
      let args: unknown;
      let result: ToolResult;
      try {
        args = JSON.parse(call.arguments) as unknown;
      } catch {
        const fingerprint = `${call.name}:${call.arguments}`;
        result = failedCallFingerprints.has(fingerprint)
          ? { status: 'error', message: 'This exact unsuccessful tool call was already attempted; change the arguments before retrying.', suggestions: [] }
          : { status: 'invalid_input', message: 'Tool arguments were not valid JSON.', suggestions: ['Return valid JSON matching the tool schema.'] };
        failedCallFingerprints.add(fingerprint);
        outputs.push({ type: 'function_call_output', call_id: call.call_id, output: JSON.stringify(result) });
        await options.trace?.write({ type: 'tool_result', turn, tool: call.name, call_id: call.call_id, arguments: '[invalid JSON]', result });
        continue;
      }
      const fingerprint = `${call.name}:${JSON.stringify(args)}`;
      if (!isToolName(call.name)) {
        result = { status: 'error', message: `Unknown tool: ${call.name}.`, suggestions: [] };
        failedCallFingerprints.add(fingerprint);
      } else if (failedCallFingerprints.has(fingerprint)) {
        result = { status: 'error', message: 'This exact unsuccessful tool call was already attempted; change the arguments before retrying.', suggestions: [] };
      } else {
        try {
          result = invokeTool(call.name, args);
        } catch (error) {
          result = { status: 'error', message: error instanceof Error ? error.message : 'Tool execution failed.', suggestions: [] };
        }
        if (result.status !== 'success') failedCallFingerprints.add(fingerprint);
        if (call.name === 'assemble_itinerary' && result.status === 'success') {
          const data = z.strictObject({ plan: PlanSchema, validation: z.strictObject({ passed: z.boolean(), day_count_inclusive: z.number().int(), night_count: z.number().int(), arithmetic: z.string() }) }).parse(result.data);
          if (data.validation.passed) assembledPlan = data.plan;
        }
      }
      outputs.push({ type: 'function_call_output', call_id: call.call_id, output: JSON.stringify(result) });
      await options.trace?.write({ type: 'tool_result', turn, tool: call.name, call_id: call.call_id, arguments: args, result });
    }
    nextInput = outputs;
  }
  const plan = failurePlan(input, 'unable_to_plan', `Agent reached its ${maxTurns}-turn limit before completing a validated itinerary.`);
  await options.trace?.write({ type: 'run_finished', at: new Date().toISOString(), plan, reason: 'turn_limit' });
  return plan;
}

const schemaNames: Record<ToolName, true> = {
  lookup_weather: true,
  lookup_flights: true,
  lookup_lodging: true,
  lookup_attractions: true,
  assemble_itinerary: true,
};

export function createOpenAIGateway(): ResponsesGateway {
  let gateway: OpenAIResponsesGateway | undefined;
  return {
    create(request) {
      if (!gateway) {
        const apiKey = process.env.OPENAI_API_KEY;
        if (!apiKey) throw new MissingOpenAIAPIKeyError();
        gateway = new OpenAIResponsesGateway(new OpenAI({ apiKey }));
      }
      return gateway.create(request);
    },
  };
}
