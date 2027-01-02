import { z } from 'zod';

export const WeatherForecastPointSchema = z.object({
  label: z.string(),
  tempC: z.number().optional(),
  temp: z.number().optional(),
  high: z.number().optional(),
  low: z.number().optional(),
  condition: z.string().optional(),
  icon: z.string().optional(),
  precipChance: z.number().optional(),
}).passthrough();

export const WeatherCardDataSchema = z.object({
  location: z.string(),
  condition: z.string(),
  temp: z.number(),
  high: z.number().optional(),
  low: z.number().optional(),
  feelsLike: z.number().optional(),
  unit: z.enum(['C', 'F']).default('C'),
  humidityPct: z.number().optional(),
  windKph: z.number().optional(),
  aqi: z.number().optional(),
  icon: z.string().optional(),
  hourly: z.array(WeatherForecastPointSchema).optional(),
  daily: z.array(WeatherForecastPointSchema).optional(),
}).passthrough();

export const CalendarEventCardDataSchema = z.object({
  eventId: z.string().optional(),
  title: z.string(),
  startIso: z.string(),
  endIso: z.string().optional(),
  allDay: z.boolean().optional(),
  timeZone: z.string().optional(),
  location: z.string().optional(),
  meetingUrl: z.string().optional(),
  calendarName: z.string().optional(),
  status: z.enum(['confirmed', 'tentative', 'cancelled']).or(z.string()).optional(),
  attendees: z.array(z.object({
    name: z.string().optional(),
    email: z.string().optional(),
    responseStatus: z.string().optional(),
  }).passthrough()).optional(),
  notes: z.string().optional(),
}).passthrough();

export const FinanceQuoteDataSchema = z.object({
  symbol: z.string(),
  name: z.string().optional(),
  price: z.number(),
  change: z.number().optional(),
  changePct: z.number().optional(),
  currency: z.string().default('USD'),
  exchange: z.string().optional(),
  marketCap: z.string().optional(),
  volume: z.string().optional(),
  sparkline: z.array(z.number()).optional(),
  afterHoursPrice: z.number().optional(),
}).passthrough();

export const FinancePortfolioDataSchema = z.object({
  accountName: z.string().optional(),
  totalValue: z.number().optional(),
  currency: z.string().default('USD'),
  dayChange: z.number().optional(),
  dayChangePct: z.number().optional(),
  holdings: z.array(z.object({
    symbol: z.string(),
    name: z.string().optional(),
    shares: z.number().optional(),
    price: z.number().optional(),
    value: z.number().optional(),
    changePct: z.number().optional(),
  }).passthrough()).optional(),
  orders: z.array(z.object({
    id: z.string().optional(),
    symbol: z.string(),
    side: z.string(),
    qty: z.number().optional(),
    status: z.string().optional(),
    price: z.number().optional(),
    createdAtIso: z.string().optional(),
  }).passthrough()).optional(),
  transfers: z.array(z.object({
    id: z.string().optional(),
    direction: z.string().optional(),
    amount: z.number(),
    currency: z.string().optional(),
    status: z.string().optional(),
    counterparty: z.string().optional(),
    createdAtIso: z.string().optional(),
  }).passthrough()).optional(),
}).passthrough();

export const XPostCardDataSchema = z.object({
  postId: z.string().optional(),
  authorName: z.string(),
  authorHandle: z.string(),
  authorAvatarUrl: z.string().nullable().optional(),
  verified: z.boolean().optional(),
  text: z.string(),
  mediaUrls: z.array(z.string()).optional(),
  createdAtIso: z.string().optional(),
  url: z.string().optional(),
  likes: z.number().int().nonnegative().optional(),
  reposts: z.number().int().nonnegative().optional(),
  replies: z.number().int().nonnegative().optional(),
  views: z.number().int().nonnegative().optional(),
  followersCount: z.number().int().nonnegative().optional(),
  messages: z.array(z.object({
    sender: z.string(),
    text: z.string(),
    timestamp: z.string().optional(),
  }).passthrough()).optional(),
}).passthrough();

export const ReceiptLineItemSchema = z.object({
  name: z.string(),
  qty: z.number().optional(),
  price: z.number().optional(),
  subtitle: z.string().optional(),
}).passthrough();

export const OrderReceiptCardDataSchema = z.object({
  orderId: z.string().optional(),
  merchant: z.string(),
  status: z.string().optional(),
  total: z.number().optional(),
  currency: z.string().default('USD'),
  dateIso: z.string().optional(),
  billingCycle: z.string().optional(),
  nextRenewalIso: z.string().optional(),
  trackingNumber: z.string().optional(),
  carrier: z.string().optional(),
  etaIso: z.string().optional(),
  venue: z.string().optional(),
  seat: z.string().optional(),
  confirmationCode: z.string().optional(),
  partySize: z.number().int().optional(),
  items: z.array(ReceiptLineItemSchema).optional(),
  actionUrl: z.string().optional(),
}).passthrough();

export const TravelPlacesCardDataSchema = z.object({
  places: z.array(z.object({
    name: z.string(),
    category: z.string().optional(),
    rating: z.number().optional(),
    reviewCount: z.number().optional(),
    address: z.string().optional(),
    priceLevel: z.string().optional(),
    openNow: z.boolean().optional(),
    url: z.string().optional(),
  }).passthrough()).optional(),
  flights: z.array(z.object({
    airline: z.string(),
    flightNumber: z.string().optional(),
    origin: z.string(),
    destination: z.string(),
    departIso: z.string().optional(),
    arriveIso: z.string().optional(),
    price: z.number().optional(),
    currency: z.string().optional(),
    stops: z.number().int().optional(),
  }).passthrough()).optional(),
  hotels: z.array(z.object({
    name: z.string(),
    location: z.string().optional(),
    rating: z.number().optional(),
    nightlyRate: z.number().optional(),
    currency: z.string().optional(),
    checkInIso: z.string().optional(),
    checkOutIso: z.string().optional(),
  }).passthrough()).optional(),
  rentalCars: z.array(z.object({
    company: z.string(),
    vehicle: z.string(),
    pickupLocation: z.string().optional(),
    dailyRate: z.number().optional(),
    currency: z.string().optional(),
  }).passthrough()).optional(),
}).passthrough();

export const DraftMessageCardDataSchema = z.object({
  channel: z.string().optional(),
  to: z.string().optional(),
  subject: z.string().optional(),
  body: z.string(),
  status: z.enum(['draft', 'sent', 'cancelled']).or(z.string()).optional(),
}).passthrough();

export const McpAppCardDataSchema = z.object({
  appId: z.string().optional(),
  serverId: z.string().optional(),
  title: z.string(),
  subtitle: z.string().optional(),
  url: z.string().optional(),
  html: z.string().optional(),
  mode: z.enum(['static', 'interactive']).optional(),
  interactive: z.boolean().optional(),
  previewImagePath: z.string().optional(),
  previewImageUrl: z.string().optional(),
  previewWidth: z.number().int().positive().optional(),
  previewHeight: z.number().int().positive().optional(),
  snapshotEngine: z.string().optional(),
  props: z.record(z.string(), z.unknown()).optional(),
}).passthrough();

export const CardToneSchema = z.enum(['neutral', 'info', 'tip', 'important', 'success', 'warning', 'danger', 'caution']);
export type CardTone = z.infer<typeof CardToneSchema>;

export const CardMetricItemSchema = z.object({
  label: z.string(),
  value: z.union([z.string(), z.number()]),
  delta: z.string().optional(),
  trend: z.enum(['up', 'down', 'flat']).optional(),
  unit: z.string().optional(),
}).passthrough();
export type CardMetricItem = z.infer<typeof CardMetricItemSchema>;

export const CardFactItemSchema = z.object({
  label: z.string(),
  value: z.union([z.string(), z.number(), z.boolean()]),
}).passthrough();
export type CardFactItem = z.infer<typeof CardFactItemSchema>;

export const CardActionItemSchema = z.object({
  label: z.string(),
  url: z.string().optional(),
  prompt: z.string().optional(),
  style: z.enum(['primary', 'secondary', 'ghost']).optional(),
}).passthrough();
export type CardActionItem = z.infer<typeof CardActionItemSchema>;

export const CardBulletItemSchema = z.union([
  z.string(),
  z.object({
    label: z.string().optional(),
    text: z.string(),
    icon: z.string().optional(),
  }).passthrough(),
]);
export type CardBulletItem = z.infer<typeof CardBulletItemSchema>;

export const CardStepItemSchema = z.object({
  title: z.string(),
  detail: z.string().optional(),
  status: z.enum(['done', 'active', 'pending', 'warning', 'error', 'skipped']).optional(),
  meta: z.string().optional(),
  duration: z.string().optional(),
}).passthrough();
export type CardStepItem = z.infer<typeof CardStepItemSchema>;

export const SummaryCardDataSchema = z.object({
  badge: z.string().optional(),
  tone: CardToneSchema.optional(),
  headline: z.string().optional(),
  body: z.string().optional(),
  metrics: z.array(CardMetricItemSchema).optional(),
  bullets: z.array(CardBulletItemSchema).optional(),
  facts: z.array(CardFactItemSchema).optional(),
  tags: z.array(z.string()).optional(),
  footer: z.string().optional(),
  actions: z.array(CardActionItemSchema).optional(),
}).passthrough();
export type SummaryCardData = z.infer<typeof SummaryCardDataSchema>;

export const ComparisonOptionSchema = z.object({
  id: z.string().optional(),
  name: z.string(),
  subtitle: z.string().optional(),
  badge: z.string().optional(),
  recommended: z.boolean().optional(),
  price: z.union([z.string(), z.number()]).optional(),
  score: z.union([z.string(), z.number()]).optional(),
  pros: z.array(z.string()).optional(),
  cons: z.array(z.string()).optional(),
  attributes: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
}).passthrough();
export type ComparisonOption = z.infer<typeof ComparisonOptionSchema>;

export const ComparisonCriteriaRowSchema = z.object({
  key: z.string(),
  label: z.string(),
  values: z.union([
    z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])),
    z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
  ]),
}).passthrough();
export type ComparisonCriteriaRow = z.infer<typeof ComparisonCriteriaRowSchema>;

export const ComparisonCardDataSchema = z.object({
  options: z.array(ComparisonOptionSchema).min(1),
  criteria: z.array(ComparisonCriteriaRowSchema).optional(),
  verdict: z.string().optional(),
  tags: z.array(z.string()).optional(),
}).passthrough();
export type ComparisonCardData = z.infer<typeof ComparisonCardDataSchema>;

export const StepsCardDataSchema = z.object({
  progressPct: z.number().min(0).max(100).optional(),
  currentStep: z.number().int().min(0).optional(),
  totalSteps: z.number().int().min(0).optional(),
  steps: z.array(CardStepItemSchema).min(1),
  footer: z.string().optional(),
}).passthrough();
export type StepsCardData = z.infer<typeof StepsCardDataSchema>;

export const CalloutCardDataSchema = z.object({
  tone: CardToneSchema.optional(),
  badge: z.string().optional(),
  body: z.string(),
  facts: z.array(CardFactItemSchema).optional(),
  tags: z.array(z.string()).optional(),
  actionLabel: z.string().optional(),
  actionUrl: z.string().optional(),
}).passthrough();
export type CalloutCardData = z.infer<typeof CalloutCardDataSchema>;

export const BentoBlockSchema = z.union([
  z.object({
    type: z.literal('header'),
    title: z.string(),
    subtitle: z.string().optional(),
    badge: z.string().optional(),
    tone: CardToneSchema.optional(),
  }).passthrough(),
  z.object({
    type: z.literal('metrics'),
    items: z.array(CardMetricItemSchema),
  }).passthrough(),
  z.object({
    type: z.literal('kv'),
    items: z.array(CardFactItemSchema),
  }).passthrough(),
  z.object({
    type: z.literal('list'),
    items: z.array(CardBulletItemSchema),
    ordered: z.boolean().optional(),
  }).passthrough(),
  z.object({
    type: z.literal('callout'),
    tone: CardToneSchema.optional(),
    title: z.string().optional(),
    body: z.string(),
  }).passthrough(),
  z.object({
    type: z.literal('steps'),
    items: z.array(CardStepItemSchema),
  }).passthrough(),
  z.object({
    type: z.literal('tags'),
    items: z.array(z.string()),
  }).passthrough(),
  z.object({
    type: z.literal('text'),
    content: z.string(),
    muted: z.boolean().optional(),
  }).passthrough(),
  z.object({
    type: z.literal('divider'),
  }).passthrough(),
  z.object({
    type: z.literal('actions'),
    items: z.array(CardActionItemSchema),
  }).passthrough(),
]);
export type BentoBlock = z.infer<typeof BentoBlockSchema>;

export const BentoCardDataSchema = z.object({
  blocks: z.array(BentoBlockSchema).min(1),
}).passthrough();
export type BentoCardData = z.infer<typeof BentoCardDataSchema>;

export const HtmlCardDataSchema = z.object({
  title: z.string().optional(),
  subtitle: z.string().optional(),
  html: z.string(),
  mode: z.enum(['static', 'interactive']).optional(),
  interactive: z.boolean().optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  previewImagePath: z.string().optional(),
  previewImageUrl: z.string().optional(),
  previewWidth: z.number().int().positive().optional(),
  previewHeight: z.number().int().positive().optional(),
  snapshotEngine: z.string().optional(),
  canvasId: z.string().optional(),
  url: z.string().optional(),
  status: z.string().optional(),
}).passthrough();
export type HtmlCardData = z.infer<typeof HtmlCardDataSchema>;

export const DocumentCardDataSchema = z.object({
  path: z.string(),
  fileName: z.string(),
  mimeType: z.string().optional(),
  pageCount: z.number().int().nonnegative().optional(),
  sizeBytes: z.number().int().nonnegative().optional(),
  preset: z.string().optional(),
  pageSize: z.string().optional(),
  engine: z.string().optional(),
  usedCjkFont: z.string().nullable().optional(),
  excerpt: z.string().optional(),
  highlights: z.array(z.string()).optional(),
  caption: z.string().optional(),
  url: z.string().optional(),
  previewImagePath: z.string().optional(),
  previewImageUrl: z.string().optional(),
  previewWidth: z.number().int().positive().optional(),
  previewHeight: z.number().int().positive().optional(),
}).passthrough();
export type DocumentCardData = z.infer<typeof DocumentCardDataSchema>;

export const RichCardKindSchema = z.enum([
  'weather',
  'calendar-event',
  'calendar',
  'finance-quote',
  'finance-holdings',
  'finance-transfers',
  'finance-orders',
  'finance',
  'x-post',
  'x-account',
  'x-chat-thread',
  'x',
  'order-receipt',
  'subscription-receipt',
  'shipment',
  'event-ticket',
  'reservation',
  'receipt',
  'places',
  'flights',
  'hotels',
  'rental-cars',
  'draft-message',
  'mcp-app',
  'summary',
  'comparison',
  'steps',
  'callout',
  'bento',
  'html-card',
  'document-card',
]);
export type RichCardKind = z.infer<typeof RichCardKindSchema>;

export const RenderCardPayloadSchema = z.object({
  cardType: RichCardKindSchema.or(z.string().min(1)),
  title: z.string().optional(),
  subtitle: z.string().optional(),
  summary: z.string().optional(),
  data: z.record(z.string(), z.unknown()).default({}),
}).passthrough();
export type RenderCardPayload = z.infer<typeof RenderCardPayloadSchema>;
