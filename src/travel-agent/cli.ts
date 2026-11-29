import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createOpenAIGateway, JsonlTraceWriter, runTravelAgent } from './agent.ts';
import { PlanSchema } from './models.ts';

function optionValue(args: string[], name: string): string | undefined {
  const position = args.indexOf(name);
  return position >= 0 ? args[position + 1] : undefined;
}

function formatMoney(cents: number): string {
  return `${(cents / 100).toFixed(2)} EUR`;
}

function printPlan(plan: ReturnType<typeof PlanSchema.parse>): void {
  console.log(`\n${plan.status.toUpperCase()}: ${plan.destination} | ${plan.start_date} – ${plan.end_date} | ${plan.travelers} traveler(s)`);
  if (plan.status === 'needs_clarification') console.log(`Question: ${plan.clarification_question}`);
  if (plan.status === 'unable_to_plan') console.log(`Reason: ${plan.reason}`);
  if (plan.days.length > 0) {
    for (const day of plan.days) {
      console.log(`\n${day.date} — ${day.weather.description} [${day.weather.source}]`);
      for (const item of day.schedule) console.log(`  ${item.start}–${item.end} ${item.activity}`);
      console.log(`  Meals: ${day.meals}`);
      console.log(`  Daily estimate: ${formatMoney(day.daily_cost_cents)}`);
    }
    console.log(`\nFlight: ${plan.flight?.description ?? 'not selected'} (${plan.flight?.outbound_departure_time ?? '—'} outbound, ${plan.flight?.return_departure_time ?? '—'} return; ${formatMoney(plan.cost_breakdown_cents.flights)})`);
    console.log(`Lodging: ${plan.lodging?.name ?? 'not selected'} (${formatMoney(plan.cost_breakdown_cents.lodging)})`);
    console.log(`Activities: ${formatMoney(plan.cost_breakdown_cents.activities)}`);
    console.log(`Food: ${formatMoney(plan.cost_breakdown_cents.food)}; local transport: ${formatMoney(plan.cost_breakdown_cents.local_transport)}`);
    console.log(`Total: ${formatMoney(plan.total_cost_cents)} / ${formatMoney(plan.budget_cents)}; remaining: ${formatMoney(plan.remaining_cents)}`);
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const inputPath = optionValue(args, '--input');
  const tracePath = optionValue(args, '--trace');
  const outputPath = optionValue(args, '--output');
  if (!inputPath) throw new Error('Usage: npm run plan -- --input examples/trip-normal.json [--trace traces/run_1.jsonl] [--output plan.json]');
  const input = JSON.parse(await readFile(resolve(inputPath), 'utf8')) as unknown;
  const model = process.env.OPENAI_MODEL?.trim() || 'gpt-5-mini';
  const plan = await runTravelAgent(input, createOpenAIGateway(), { model, ...(tracePath ? { trace: new JsonlTraceWriter(resolve(tracePath)) } : {}) });
  printPlan(plan);
  if (outputPath) await writeFile(resolve(outputPath), `${JSON.stringify(plan, null, 2)}\n`, 'utf8');
  if (plan.status !== 'success') process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Travel planner failed.');
  process.exitCode = 1;
});
