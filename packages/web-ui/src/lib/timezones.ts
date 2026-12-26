export interface TimezoneEntry {
  id: string;
  region: string;
  city: string;
  offsetLabel: string;
  offsetMinutes: number;
  searchText: string;
}

export interface TimezoneGroup {
  region: string;
  labelZh: string;
  labelEn: string;
  entries: TimezoneEntry[];
}

const REGION_ORDER = [
  'Asia',
  'America',
  'Europe',
  'Pacific',
  'Australia',
  'Africa',
  'Atlantic',
  'Indian',
  'UTC',
  'Other',
] as const;

const REGION_LABELS: Record<string, { zh: string; en: string }> = {
  Asia: { zh: '亚洲', en: 'Asia' },
  America: { zh: '美洲', en: 'Americas' },
  Europe: { zh: '欧洲', en: 'Europe' },
  Pacific: { zh: '太平洋', en: 'Pacific' },
  Australia: { zh: '澳洲', en: 'Australia' },
  Africa: { zh: '非洲', en: 'Africa' },
  Atlantic: { zh: '大西洋', en: 'Atlantic' },
  Indian: { zh: '印度洋', en: 'Indian Ocean' },
  UTC: { zh: '协调世界时', en: 'UTC' },
  Other: { zh: '其他', en: 'Other' },
};

const FALLBACK_TIMEZONES = [
  'UTC',
  'Asia/Shanghai',
  'Asia/Hong_Kong',
  'Asia/Taipei',
  'Asia/Tokyo',
  'Asia/Seoul',
  'Asia/Singapore',
  'Asia/Bangkok',
  'Asia/Kolkata',
  'Asia/Dubai',
  'Europe/London',
  'Europe/Paris',
  'Europe/Berlin',
  'Europe/Amsterdam',
  'Europe/Madrid',
  'Europe/Rome',
  'Europe/Zurich',
  'Europe/Moscow',
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'America/Toronto',
  'America/Vancouver',
  'America/Sao_Paulo',
  'America/Mexico_City',
  'Australia/Sydney',
  'Australia/Melbourne',
  'Pacific/Auckland',
  'Pacific/Honolulu',
  'Africa/Johannesburg',
  'Africa/Cairo',
];

export function formatUtcOffset(offsetMinutes: number): string {
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(Math.round(offsetMinutes));
  const h = String(Math.floor(abs / 60)).padStart(2, '0');
  const m = String(abs % 60).padStart(2, '0');
  return `UTC${sign}${h}:${m}`;
}

export function getTimezoneOffsetMinutes(timeZone: string, date = new Date()): number {
  if (timeZone === 'UTC' || timeZone === 'Etc/UTC') return 0;
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      timeZoneName: 'shortOffset',
    }).formatToParts(date);
    const tzPart = parts.find((p) => p.type === 'timeZoneName')?.value ?? 'GMT';
    if (tzPart === 'GMT' || tzPart === 'UTC') return 0;
    const match = /^GMT([+-])(\d{1,2})(?::?(\d{2}))?$/.exec(tzPart);
    if (!match) return 0;
    const sign = match[1] === '-' ? -1 : 1;
    const hours = Number(match[2] ?? 0);
    const mins = Number(match[3] ?? 0);
    return sign * (hours * 60 + mins);
  } catch {
    return 0;
  }
}

export function getSupportedTimezones(): string[] {
  try {
    const intl = Intl as typeof Intl & { supportedValuesOf?: (key: string) => string[] };
    if (typeof intl.supportedValuesOf === 'function') {
      const list = intl.supportedValuesOf('timeZone');
      if (Array.isArray(list) && list.length > 0) {
        return list.includes('UTC') ? list : ['UTC', ...list];
      }
    }
  } catch {
    // fall through to curated list
  }
  return [...FALLBACK_TIMEZONES];
}

export function buildTimezoneGroups(
  rawZones: string[] = getSupportedTimezones(),
  date = new Date(),
): TimezoneGroup[] {
  const byRegion = new Map<string, TimezoneEntry[]>();
  const seen = new Set<string>();

  for (const raw of rawZones) {
    const id = raw.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const slash = id.indexOf('/');
    let region = 'Other';
    let city = id;
    if (id === 'UTC' || id === 'Etc/UTC') {
      region = 'UTC';
      city = 'UTC';
    } else if (slash > 0) {
      const prefix = id.slice(0, slash);
      region = REGION_LABELS[prefix] ? prefix : 'Other';
      city = id.slice(slash + 1).replace(/_/g, ' ').replace(/\//g, ' / ');
    }

    const offsetMinutes = getTimezoneOffsetMinutes(id, date);
    const offsetLabel = formatUtcOffset(offsetMinutes);
    const regionMeta = REGION_LABELS[region] ?? REGION_LABELS.Other!;
    const entry: TimezoneEntry = {
      id,
      region,
      city,
      offsetLabel,
      offsetMinutes,
      searchText: `${id} ${city} ${region} ${regionMeta.zh} ${regionMeta.en} ${offsetLabel}`.toLowerCase(),
    };
    const list = byRegion.get(region) ?? [];
    list.push(entry);
    byRegion.set(region, list);
  }

  const groups: TimezoneGroup[] = [];
  for (const region of REGION_ORDER) {
    const entries = byRegion.get(region);
    if (!entries || entries.length === 0) continue;
    entries.sort((a, b) => a.offsetMinutes - b.offsetMinutes || a.city.localeCompare(b.city));
    const meta = REGION_LABELS[region] ?? REGION_LABELS.Other!;
    groups.push({
      region,
      labelZh: meta.zh,
      labelEn: meta.en,
      entries,
    });
  }
  return groups;
}

export function filterTimezoneGroups(groups: TimezoneGroup[], query: string): TimezoneGroup[] {
  const q = query.trim().toLowerCase();
  if (!q) return groups;
  const out: TimezoneGroup[] = [];
  for (const g of groups) {
    const entries = g.entries.filter((e) => e.searchText.includes(q));
    if (entries.length > 0) {
      out.push({ ...g, entries });
    }
  }
  return out;
}
