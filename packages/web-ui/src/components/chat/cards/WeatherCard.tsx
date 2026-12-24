import React, { useMemo, useState } from 'react';
import { Cloud, CloudFog, CloudLightning, CloudRain, Droplets, Snowflake, Sun, Wind } from 'lucide-react';

export interface WeatherTemperatureObject {
  current?: number | string;
  value?: number | string;
  temp?: number | string;
  high?: number | string;
  low?: number | string;
  unit?: string;
}

export interface WeatherForecastDay {
  label?: string;
  day?: string;
  temp?: string | number | WeatherTemperatureObject;
  high?: string | number;
  low?: string | number;
  condition?: string;
}

export interface WeatherCardData {
  location?: string;
  city?: string;
  temperature?: number | string | WeatherTemperatureObject;
  temp?: number | string | WeatherTemperatureObject;
  unit?: string;
  condition?: string | Record<string, unknown>;
  summary?: string | Record<string, unknown>;
  high?: number | string | Record<string, unknown>;
  low?: number | string | Record<string, unknown>;
  humidity?: string | number | Record<string, unknown>;
  wind?: string | Record<string, unknown>;
  forecast?: WeatherForecastDay[];
  daily?: WeatherForecastDay[];
}

function toScalarText(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const candidate = obj.current ?? obj.value ?? obj.temp ?? obj.label ?? obj.text ?? obj.name;
    if (candidate !== undefined && candidate !== value) {
      return toScalarText(candidate);
    }
  }
  return '';
}

function parseNumericTemp(raw: unknown): number | null {
  const s = toScalarText(raw).trim();
  if (!s) return null;
  const m = /-?\d+(?:\.\d+)?/.exec(s);
  if (!m) return null;
  const n = Number(m[0]);
  return Number.isFinite(n) ? n : null;
}

function convertTemp(value: number, fromUnit: 'C' | 'F', toUnit: 'C' | 'F'): number {
  if (fromUnit === toUnit) return Math.round(value);
  return toUnit === 'F' ? Math.round((value * 9) / 5 + 32) : Math.round(((value - 32) * 5) / 9);
}

function renderWeatherIcon(cond: string, className = 'w-5 h-5') {
  if (/thunder|storm|lightning|雷/i.test(cond)) return <CloudLightning className={className} />;
  if (/snow|blizzard|sleet|雪/i.test(cond)) return <Snowflake className={className} />;
  if (/rain|shower|drizzle|雨/i.test(cond)) return <CloudRain className={className} />;
  if (/fog|mist|haze|雾|霾/i.test(cond)) return <CloudFog className={className} />;
  if (/cloud|overcast|阴|多云/i.test(cond)) return <Cloud className={className} />;
  return <Sun className={className} />;
}

export const WeatherCard: React.FC<{
  title?: string;
  subtitle?: string;
  data: WeatherCardData;
}> = ({ title, subtitle, data }) => {
  const loc = toScalarText(data.location) || toScalarText(data.city) || title || 'Weather';
  const tempSource = data.temperature ?? data.temp;
  const tempRecord =
    tempSource && typeof tempSource === 'object' ? (tempSource as Record<string, unknown>) : null;
  const rawUnitText = toScalarText(data.unit ?? tempRecord?.unit) || '°C';
  const baseUnit: 'C' | 'F' = /f/i.test(rawUnitText) ? 'F' : 'C';
  const [displayUnit, setDisplayUnit] = useState<'C' | 'F'>(baseUnit);
  const [selectedDayIdx, setSelectedDayIdx] = useState<number>(0);

  const formatTemp = (raw: unknown, fallback = '--'): string => {
    const n = parseNumericTemp(raw);
    if (n === null) return toScalarText(raw) || fallback;
    return String(convertTemp(n, baseUnit, displayUnit));
  };

  const hasDirectTemp = tempSource !== undefined && tempSource !== null && formatTemp(tempSource, '') !== '';
  const highRaw = data.high ?? tempRecord?.high;
  const lowRaw = data.low ?? tempRecord?.low;
  const highText = highRaw !== undefined ? formatTemp(highRaw, '') : '';
  const lowText = lowRaw !== undefined ? formatTemp(lowRaw, '') : '';
  const temp = hasDirectTemp
    ? formatTemp(tempSource)
    : lowText && highText
      ? `${lowText}~${highText}`
      : highText || lowText || '--';
  const humidityText = data.humidity !== undefined ? toScalarText(data.humidity) : '';
  const windText = toScalarText(data.wind);
  const cond = toScalarText(data.condition) || toScalarText(data.summary) || subtitle || '';

  const days = useMemo(() => {
    const src = Array.isArray(data.forecast) && data.forecast.length > 0
      ? data.forecast
      : Array.isArray(data.daily)
        ? data.daily
        : [];
    return src.slice(0, 5);
  }, [data.forecast, data.daily]);

  const { minAll, maxSpan } = useMemo(() => {
    const lows: number[] = [];
    const highs: number[] = [];
    for (const d of days) {
      const l = parseNumericTemp(d.low);
      const h = parseNumericTemp(d.high ?? d.temp);
      if (l !== null) lows.push(l);
      if (h !== null) highs.push(h);
    }
    const minVal = lows.length ? Math.min(...lows) : 0;
    const maxVal = highs.length ? Math.max(...highs) : minVal + 1;
    return { minAll: minVal, maxSpan: Math.max(1, maxVal - minVal) };
  }, [days]);

  const selectedDay = days[selectedDayIdx];

  return (
    <div
      data-testid="rich-card-weather"
      className="rok-tier-elevated rounded-[18px] p-4 w-full max-w-[360px] bg-gradient-to-br from-sky-500/12 via-[var(--rok-surface-elevated)] to-indigo-500/10 text-[var(--rok-text-primary)] space-y-3"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-[14px] font-semibold truncate">{loc}</div>
          {cond && <div className="text-[12.5px] text-[var(--rok-text-secondary)] mt-0.5">{cond}</div>}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            data-testid="weather-unit-toggle"
            onClick={() => setDisplayUnit((u) => (u === 'C' ? 'F' : 'C'))}
            className="h-6 px-2 rounded-full bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-primary)] hover:opacity-80 text-[11px] font-semibold tabular-nums cursor-pointer"
          >
            °{displayUnit}
          </button>
          <div className="w-9 h-9 rounded-full bg-sky-500/15 text-sky-600 dark:text-sky-300 flex items-center justify-center">
            {renderWeatherIcon(cond, 'w-5 h-5')}
          </div>
        </div>
      </div>

      <div className="flex items-baseline justify-between gap-2">
        <div className="text-[32px] font-bold tracking-tight tabular-nums">
          {temp}
          <span className="text-[16px] font-medium ml-0.5 text-[var(--rok-text-secondary)]">°{displayUnit}</span>
        </div>
        {(highText || lowText) && (
          <div className="text-[12px] text-[var(--rok-text-secondary)] font-mono tabular-nums">
            H:{highText || '--'}° · L:{lowText || '--'}°
          </div>
        )}
      </div>

      {(humidityText || windText) && (
        <div className="flex items-center gap-3 text-[11.5px] text-[var(--rok-text-secondary)] pt-2 border-t border-[var(--rok-hairline-ring)]">
          {humidityText && (
            <span className="inline-flex items-center gap-1">
              <Droplets className="w-3.5 h-3.5 text-sky-500" />
              {humidityText}
            </span>
          )}
          {windText && (
            <span className="inline-flex items-center gap-1">
              <Wind className="w-3.5 h-3.5 text-sky-500" />
              {windText}
            </span>
          )}
        </div>
      )}

      {days.length > 0 && (
        <div className="space-y-1.5 pt-2 border-t border-[var(--rok-hairline-ring)]">
          {days.map((f, idx) => {
            const label = toScalarText(f.label) || toScalarText(f.day) || `D${idx + 1}`;
            const dayCond = toScalarText(f.condition);
            const loN = parseNumericTemp(f.low);
            const hiN = parseNumericTemp(f.high ?? f.temp);
            const leftPct = loN !== null ? Math.max(0, Math.min(85, ((loN - minAll) / maxSpan) * 100)) : 10;
            const widthPct =
              loN !== null && hiN !== null
                ? Math.max(14, Math.min(100 - leftPct, ((hiN - loN) / maxSpan) * 100))
                : 55;
            const active = idx === selectedDayIdx;
            return (
              <button
                key={idx}
                type="button"
                onClick={() => setSelectedDayIdx(idx)}
                className={`w-full rounded-[10px] px-2 py-1 flex items-center gap-2 text-[11.5px] text-left transition cursor-pointer ${
                  active ? 'bg-[var(--rok-bg-surface-2)] font-semibold' : 'hover:bg-[var(--rok-bg-surface-2)]/60'
                }`}
              >
                <span className="w-11 truncate text-[var(--rok-text-secondary)] shrink-0">{label}</span>
                <span className="text-sky-600 dark:text-sky-300 shrink-0">
                  {renderWeatherIcon(dayCond || cond, 'w-3.5 h-3.5')}
                </span>
                <span className="w-8 text-right tabular-nums text-[var(--rok-text-muted)] shrink-0">
                  {f.low !== undefined ? `${formatTemp(f.low)}°` : ''}
                </span>
                <div className="flex-1 h-1.5 rounded-full bg-black/8 dark:bg-white/10 relative overflow-hidden">
                  <div
                    className="absolute top-0 bottom-0 rounded-full bg-gradient-to-r from-sky-400 to-amber-400"
                    style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                  />
                </div>
                <span className="w-8 text-right tabular-nums shrink-0">
                  {formatTemp(f.high ?? f.temp)}°
                </span>
              </button>
            );
          })}
          {selectedDay && selectedDay.condition && (
            <div className="text-[11px] text-[var(--rok-text-muted)] px-1 pt-0.5">
              {(toScalarText(selectedDay.label) || toScalarText(selectedDay.day))}: {toScalarText(selectedDay.condition)}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
