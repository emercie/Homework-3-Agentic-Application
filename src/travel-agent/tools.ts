import catalog from '../../data/mock-travel-data.json' with { type: 'json' };
import {
  AssembleItineraryArgs, LookupAttractionsArgs, LookupFlightsArgs, LookupLodgingArgs, LookupWeatherArgs,
  maxActivitiesPerDay, MILLISECONDS_PER_DAY, type ToolResult, type TripInput, PlanSchema,
} from './models.ts';

type Activity = (typeof catalog.cities.japan.attractions)[number];
type Lodging = (typeof catalog.cities.japan.lodging)[number];
type City = (typeof catalog.cities.japan);
const cities: Record<string, City> = catalog.cities;
const WEATHER_SOURCE = 'mock';
const FOOD_PER_TRAVELER_DAY_CENTS = 2_800;
const TRANSPORT_PER_TRAVELER_DAY_CENTS = 1_200;
const OUTER_AREA_TRANSPORT_EXTRA_CENTS = 600;
const MONEY_ROUNDING_TOLERANCE_CENTS = 0.00001;
const DEFAULT_ACTIVITY_START_HOUR = 9;
const MAX_ACTIVITY_END_HOUR = 20;
const SCHEDULE_BUFFER_HOURS = 1;

function cityFor(destination: string): City | undefined {
  return cities[destination.trim().toLowerCase()];
}

function datesBetween(startDate: string, endDate: string): string[] {
  const days: string[] = [];
  const start = Date.parse(`${startDate}T00:00:00Z`);
  const end = Date.parse(`${endDate}T00:00:00Z`);
  for (let timestamp = start; timestamp <= end; timestamp += MILLISECONDS_PER_DAY) {
    days.push(new Date(timestamp).toISOString().slice(0, 10));
  }
  return days;
}

function nightsBetween(startDate: string, endDate: string): number {
  return (Date.parse(`${endDate}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`)) / MILLISECONDS_PER_DAY;
}

function toCents(amount: number): number | undefined {
  if (!Number.isFinite(amount) || amount <= 0) return undefined;
  const cents = amount * 100;
  if (!Number.isSafeInteger(Math.round(cents)) || Math.round(cents) < 1 || Math.abs(cents - Math.round(cents)) > MONEY_ROUNDING_TOLERANCE_CENTS) return undefined;
  return Math.round(cents);
}

function invalid(message: string): ToolResult {
  return { status: 'invalid_input', message, suggestions: [] };
}

export function lookupWeather(raw: unknown): ToolResult {
  const parsed = LookupWeatherArgs.safeParse(raw);
  if (!parsed.success) return invalid('Weather arguments failed schema validation.');
  const city = cityFor(parsed.data.destination);
  if (!city) return { status: 'no_results', message: 'This destination is not in the local mock catalog.', suggestions: ['Try Japan or China.'] };
  const data = parsed.data.dates.map((date, index) => ({ date, source: WEATHER_SOURCE, description: city.weather[index % city.weather.length] }));
  return { status: 'success', data: { data_notice: catalog.data_notice, days: data } };
}

export function lookupFlights(raw: unknown): ToolResult {
  const parsed = LookupFlightsArgs.safeParse(raw);
  if (!parsed.success) return invalid('Flight arguments failed schema validation.');
  const city = cityFor(parsed.data.destination);
  if (!city) return { status: 'no_results', message: 'This destination is not in the local mock catalog.', suggestions: ['Try Japan or China.'] };
  if (parsed.data.origin.trim().toLowerCase() !== 'prague') return { status: 'no_results', message: 'The mock flight catalog currently supports Prague as the departure city.', suggestions: ['Use Prague as origin or request clarification.'] };
  const offers = city.flights.map((offer) => ({ ...offer, total_price_cents: offer.total_cents_per_traveler * parsed.data.travelers }));
  if (offers.some((offer) => !Number.isSafeInteger(offer.total_price_cents))) return invalid('Traveler count makes the mock flight total exceed safe integer cents.');
  return { status: 'success', data: { source: 'mock catalog', currency: 'EUR', travelers: parsed.data.travelers, offers: offers.map(({ total_cents_per_traveler: _unitPrice, ...offer }) => offer) } };
}

export function lookupLodging(raw: unknown): ToolResult {
  const parsed = LookupLodgingArgs.safeParse(raw);
  if (!parsed.success) return invalid('Lodging arguments failed schema validation.');
  const city = cityFor(parsed.data.destination);
  if (!city) return { status: 'no_results', message: 'This destination is not in the local mock catalog.', suggestions: ['Try Japan or China.'] };
  const nights = nightsBetween(parsed.data.start_date, parsed.data.end_date);
  if (!Number.isInteger(nights) || nights < 1) return invalid('The end date must be after the start date.');
  const offers = city.lodging
    .filter((offer) => offer.area === parsed.data.area && offer.max_travelers >= parsed.data.travelers)
    .map((offer) => ({ ...offer, nights, total_price_cents: offer.total_cents_per_night * nights }))
    .filter((offer) => offer.total_price_cents <= parsed.data.max_total_price_cents);
  if (offers.length === 0) {
    return { status: 'no_results', message: `No ${parsed.data.area} lodging offer fits the requested capacity and total price cap. The requested area was not changed.`, suggestions: parsed.data.area === 'center' ? ['Retry explicitly with area "outer".', 'Increase max_total_price_cents.', 'The catalog room capacity is at most two travelers.'] : ['Increase max_total_price_cents.', 'The catalog room capacity is at most two travelers.'] };
  }
  return { status: 'success', data: { source: 'mock catalog', currency: 'EUR', offers: offers.map(({ total_cents_per_night: _unitPrice, ...offer }) => offer) } };
}

export function lookupAttractions(raw: unknown): ToolResult {
  const parsed = LookupAttractionsArgs.safeParse(raw);
  if (!parsed.success) return invalid('Attraction arguments failed schema validation.');
  const city = cityFor(parsed.data.destination);
  if (!city) return { status: 'no_results', message: 'This destination is not in the local mock catalog.', suggestions: ['Try Japan or China.'] };
  const interests = new Set(parsed.data.interests.map((interest) => interest.toLowerCase()));
  const matches = city.attractions.filter((activity) => interests.size === 0 || activity.interests.some((interest) => interests.has(interest)));
  if (matches.length === 0) return { status: 'no_results', message: 'No catalog activities match the requested interests.', suggestions: ['Try broader interests such as history, walking, food, or nature.'] };
  const activities = matches.map((activity) => {
    const { price_cents_per_traveler: unitPrice, ...details } = activity;
    return { ...details, total_price_cents: unitPrice * parsed.data.travelers };
  });
  if (activities.some((activity) => !Number.isSafeInteger(activity.total_price_cents))) return invalid('Traveler count makes activity totals exceed safe integer cents.');
  const paceLimit = maxActivitiesPerDay(parsed.data.pace);
  return { status: 'success', data: { source: 'mock catalog', currency: 'EUR', travelers: parsed.data.travelers, pace_daily_activity_limit: paceLimit, activities } };
}

function weekday(date: string): number {
  return new Date(`${date}T00:00:00Z`).getUTCDay();
}

function formatHour(hour: number): string {
  return `${String(hour).padStart(2, '0')}:00`;
}

function mealSuggestion(dayIndex: number, dietary: string[]): string {
  const preferences = dietary.map((preference) => preference.toLowerCase());
  const isVegan = preferences.some((preference) => preference.includes('vegan'));
  const isVegetarian = isVegan || preferences.some((preference) => preference.includes('vegetarian'));
  const veganMenus = ['Oat and fruit breakfast, lentil salad lunch, vegetable couscous dinner.', 'Toast and fruit breakfast, chickpea bowl lunch, vegetable pasta dinner.'];
  const vegetarianMenus = ['Yogurt and fruit breakfast, market salad lunch, vegetable tart dinner.', 'Egg breakfast, cheese and tomato lunch, mushroom risotto dinner.'];
  const generalMenus = ['Fruit breakfast, market lunch, and a local-style dinner.', 'Bakery breakfast, café lunch, and a seasonal dinner.'];
  const menus = isVegan ? veganMenus : isVegetarian ? vegetarianMenus : generalMenus;
  const requestNote = dietary.length > 0 ? ` Dietary requests noted: ${dietary.join(', ')}; restaurant compliance is not verified.` : '';
  return `Mock meal ideas: ${menus[dayIndex % menus.length]}${requestNote}`;
}

export function assembleItinerary(raw: unknown): ToolResult {
  const parsed = AssembleItineraryArgs.safeParse(raw);
  if (!parsed.success) return invalid('Itinerary arguments failed schema validation.');
  const input = parsed.data;
  const city = cityFor(input.destination);
  if (!city) return { status: 'no_results', message: 'This destination is not in the local mock catalog.', suggestions: ['Try Japan or China.'] };
  if (input.origin.trim().toLowerCase() !== 'prague') return { status: 'no_results', message: 'The mock flight catalog currently supports Prague as the departure city.', suggestions: ['Use Prague as origin or request clarification.'] };
  const days = datesBetween(input.start_date, input.end_date);
  const nights = nightsBetween(input.start_date, input.end_date);
  if (days.length < 2 || nights !== days.length - 1) return invalid('The selected dates do not form a valid trip with at least one night.');
  const flight = city.flights.find((offer) => offer.id === input.flight_id);
  const lodging = city.lodging.find((offer) => offer.id === input.lodging_id && offer.area === input.lodging_area && offer.max_travelers >= input.travelers);
  if (!flight || !lodging) return invalid('Selected flight or lodging ID is not available for this destination and area.');

  const scheduledDates = new Set<string>();
  for (const day of input.activity_ids_by_day) {
    if (!days.includes(day.date) || scheduledDates.has(day.date)) return invalid('Activity schedule contains a date outside the trip or a duplicate date.');
    scheduledDates.add(day.date);
  }
  const activityMap = new Map(city.attractions.map((activity) => [activity.id, activity]));
  const selectedIds = input.activity_ids_by_day.flatMap((day) => day.activity_ids);
  if (new Set(selectedIds).size !== selectedIds.length) return invalid('An activity may only be scheduled once.');
  const paceLimit = maxActivitiesPerDay(input.pace);
  let activityCostCents = 0;
  let dayPlans: ReturnType<typeof buildDayPlans>;
  try {
    dayPlans = buildDayPlans(days, input, city, activityMap, paceLimit, (amount) => { activityCostCents += amount; });
  } catch (error) {
    return { status: 'error', message: error instanceof Error ? error.message : 'Schedule validation failed.', suggestions: ['Choose different activity IDs or schedule them on another date.'] };
  }
  const flightCost = flight.total_cents_per_traveler * input.travelers;
  const lodgingCost = lodging.total_cents_per_night * nights;
  const foodCost = FOOD_PER_TRAVELER_DAY_CENTS * input.travelers * days.length;
  const localTransportCost = (TRANSPORT_PER_TRAVELER_DAY_CENTS + (input.lodging_area === 'outer' ? OUTER_AREA_TRANSPORT_EXTRA_CENTS : 0)) * input.travelers * days.length;
  const totalCost = flightCost + lodgingCost + activityCostCents + foodCost + localTransportCost;
  const dailyCostTotal = dayPlans.reduce((sum, day) => sum + day.daily_cost_cents, 0);
  if (dailyCostTotal !== foodCost + localTransportCost + activityCostCents) {
    return { status: 'error', message: 'The daily cost total does not match the category cost breakdown.', suggestions: ['Retry with the same selected IDs so the application can rebuild the plan.'] };
  }
  if (![flightCost, lodgingCost, activityCostCents, foodCost, localTransportCost, totalCost, ...dayPlans.map((day) => day.daily_cost_cents)].every(Number.isSafeInteger)) {
    return { status: 'error', message: 'Calculated trip costs exceed safe integer cents.', suggestions: ['Reduce the number of travelers or use a supported group size.'] };
  }
  const plan = PlanSchema.parse({
    status: totalCost <= input.budget_cents ? 'success' : 'unable_to_plan',
    destination: city.display_name, start_date: input.start_date, end_date: input.end_date, currency: 'EUR', travelers: input.travelers,
    days: dayPlans,
    flight: { id: flight.id, description: flight.description, outbound_departure_time: flight.outbound_departure_time, return_departure_time: flight.return_departure_time, total_cost_cents: flightCost },
    lodging: { id: lodging.id, name: lodging.name, area: lodging.area, travelers_covered: input.travelers, total_cost_cents: lodgingCost },
    cost_breakdown_cents: { flights: flightCost, lodging: lodgingCost, activities: activityCostCents, food: foodCost, local_transport: localTransportCost },
    total_cost_cents: totalCost, budget_cents: input.budget_cents, remaining_cents: input.budget_cents - totalCost,
    clarification_question: null,
    reason: totalCost <= input.budget_cents ? null : `The selected plan exceeds the budget by ${totalCost - input.budget_cents} cents. Choose cheaper offers or fewer paid activities.`,
  });
  const validation = { passed: plan.status === 'success' && totalCost <= input.budget_cents, day_count_inclusive: days.length, night_count: nights, arithmetic: 'All costs are calculated in integer euro cents.' };
  if (!validation.passed) {
    return { status: 'error', message: `The selected plan costs ${totalCost} cents, exceeding the ${input.budget_cents} cent budget.`, suggestions: ['Choose cheaper flight or lodging offers.', 'Remove a paid activity.', 'Try outer lodging and include its higher transport allowance.'], details: { plan, validation } };
  }
  return { status: 'success', data: { plan, validation } };
}

function buildDayPlans(days: string[], input: ReturnType<typeof AssembleItineraryArgs.parse>, city: City, activityMap: Map<string, Activity>, paceLimit: number, addActivityCost: (amount: number) => void): Array<{
  date: string;
  weather: { source: 'mock'; description: string };
  schedule: Array<{ start: string; end: string; activity_id: string; activity: string }>;
  meals: string;
  daily_cost_cents: number;
}> {
  return days.map((date, dayIndex) => {
    const scheduled = input.activity_ids_by_day.find((day) => day.date === date)?.activity_ids ?? [];
    if (scheduled.length > paceLimit) throw new Error(`Pace limit exceeded on ${date}.`);
    let currentHour = DEFAULT_ACTIVITY_START_HOUR;
    let dailyActivityCostCents = 0;
    const schedule = scheduled.map((activityId) => {
      const activity = activityMap.get(activityId);
      if (!activity) throw new Error(`Unknown activity ID: ${activityId}.`);
      if (!activity.open_weekdays.includes(weekday(date))) throw new Error(`${activity.name} is closed on ${date}.`);
      currentHour = Math.max(currentHour, activity.start_hour);
      const startHour = currentHour;
      const endHour = startHour + activity.duration_hours;
      if (endHour > activity.end_hour || endHour > MAX_ACTIVITY_END_HOUR) throw new Error(`The schedule does not fit ${activity.name} opening hours on ${date}.`);
      currentHour = endHour + SCHEDULE_BUFFER_HOURS;
      dailyActivityCostCents += activity.price_cents_per_traveler * input.travelers;
      return { start: formatHour(startHour), end: formatHour(endHour), activity_id: activity.id, activity: activity.name };
    });
    addActivityCost(dailyActivityCostCents);
    const food = FOOD_PER_TRAVELER_DAY_CENTS * input.travelers;
    const localTransport = (TRANSPORT_PER_TRAVELER_DAY_CENTS + (input.lodging_area === 'outer' ? OUTER_AREA_TRANSPORT_EXTRA_CENTS : 0)) * input.travelers;
    return {
      date,
      weather: { source: 'mock' as const, description: city.weather[dayIndex % city.weather.length] ?? 'Mock weather unavailable.' },
      schedule,
      meals: mealSuggestion(dayIndex, input.dietary),
      daily_cost_cents: food + localTransport + dailyActivityCostCents,
    };
  });
}

export const toolHandlers = {
  lookup_weather: lookupWeather,
  lookup_flights: lookupFlights,
  lookup_lodging: lookupLodging,
  lookup_attractions: lookupAttractions,
  assemble_itinerary: assembleItinerary,
} as const;

export type ToolName = keyof typeof toolHandlers;

export function inputToBudgetCents(input: TripInput): number | undefined {
  return toCents(input.budget);
}
