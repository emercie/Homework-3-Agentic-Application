import { z } from 'zod';

export const MAX_TRIP_NIGHTS = 13;
export const MILLISECONDS_PER_DAY = 86_400_000;

export const PreferencesSchema = z.strictObject({
  pace: z.enum(['relaxed', 'balanced', 'intensive']),
  interests: z.array(z.string().trim().min(1)),
  dietary: z.array(z.string().trim().min(1)),
});

export const TripInputSchema = z.strictObject({
  destination: z.string().trim().min(1, 'Destination is required.'),
  start_date: z.iso.date(),
  end_date: z.iso.date(),
  budget: z.number().finite().positive(),
  currency: z.string().trim().length(3).default('EUR'),
  origin: z.string().trim().min(1).default('Prague'),
  travelers: z.number().int().positive().default(1),
  preferences: PreferencesSchema,
}).superRefine((input, context) => {
  const start = Date.parse(`${input.start_date}T00:00:00Z`);
  const end = Date.parse(`${input.end_date}T00:00:00Z`);
  const nights = (end - start) / MILLISECONDS_PER_DAY;
  if (!Number.isInteger(nights) || nights < 1) {
    context.addIssue({ code: 'custom', path: ['end_date'], message: 'End date must be after start date; trips need at least one night.' });
  }
  if (nights > MAX_TRIP_NIGHTS) {
    context.addIssue({ code: 'custom', path: ['end_date'], message: `Trips may be at most ${MAX_TRIP_NIGHTS + 1} calendar days long.` });
  }
});

export type TripInput = z.infer<typeof TripInputSchema>;
export type Preferences = z.infer<typeof PreferencesSchema>;

export function maxActivitiesPerDay(pace: Preferences['pace']): number {
  switch (pace) {
    case 'relaxed': return 2;
    case 'balanced': return 3;
    case 'intensive': return 4;
  }
}

export const PlanSchema = z.strictObject({
  status: z.enum(['success', 'needs_clarification', 'unable_to_plan']),
  destination: z.string(),
  start_date: z.string(),
  end_date: z.string(),
  currency: z.string(),
  travelers: z.number().int(),
  days: z.array(z.strictObject({
    date: z.string(),
    weather: z.strictObject({ source: z.literal('mock'), description: z.string() }),
    schedule: z.array(z.strictObject({ start: z.string(), end: z.string(), activity_id: z.string(), activity: z.string() })),
    meals: z.string(),
    daily_cost_cents: z.number().int().nonnegative(),
  })),
  flight: z.strictObject({ id: z.string(), description: z.string(), outbound_departure_time: z.string(), return_departure_time: z.string(), total_cost_cents: z.number().int().nonnegative() }).nullable(),
  lodging: z.strictObject({ id: z.string(), name: z.string(), area: z.enum(['center', 'outer']), travelers_covered: z.number().int().positive(), total_cost_cents: z.number().int().nonnegative() }).nullable(),
  cost_breakdown_cents: z.strictObject({ flights: z.number().int().nonnegative(), lodging: z.number().int().nonnegative(), activities: z.number().int().nonnegative(), food: z.number().int().nonnegative(), local_transport: z.number().int().nonnegative() }),
  total_cost_cents: z.number().int().nonnegative(),
  budget_cents: z.number().int().nonnegative(),
  remaining_cents: z.number().int(),
  clarification_question: z.string().nullable(),
  reason: z.string().nullable(),
});
export type TravelPlan = z.infer<typeof PlanSchema>;

export const LookupWeatherArgs = z.strictObject({ destination: z.string(), dates: z.array(z.iso.date()).min(1) });
export const LookupFlightsArgs = z.strictObject({ origin: z.string(), destination: z.string(), start_date: z.iso.date(), end_date: z.iso.date(), travelers: z.number().int().positive() });
export const LookupLodgingArgs = z.strictObject({ destination: z.string(), start_date: z.iso.date(), end_date: z.iso.date(), travelers: z.number().int().positive(), area: z.enum(['center', 'outer']), max_total_price_cents: z.number().int().nonnegative() });
export const LookupAttractionsArgs = z.strictObject({ destination: z.string(), dates: z.array(z.iso.date()).min(1), interests: z.array(z.string()), pace: z.enum(['relaxed', 'balanced', 'intensive']), travelers: z.number().int().positive() });
export const AssembleItineraryArgs = z.strictObject({
  destination: z.string(), start_date: z.iso.date(), end_date: z.iso.date(), origin: z.string(), travelers: z.number().int().positive(), budget_cents: z.number().int().nonnegative(),
  flight_id: z.string(), lodging_id: z.string(), lodging_area: z.enum(['center', 'outer']), activity_ids_by_day: z.array(z.strictObject({ date: z.iso.date(), activity_ids: z.array(z.string()) })).min(1), pace: z.enum(['relaxed', 'balanced', 'intensive']), dietary: z.array(z.string()),
});

export type ToolResult = { status: 'success'; data: unknown } | { status: 'no_results' | 'invalid_input' | 'error'; message: string; suggestions: string[]; details?: unknown };

