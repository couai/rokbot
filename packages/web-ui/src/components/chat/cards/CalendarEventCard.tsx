import React from 'react';
import { Calendar, Clock, MapPin, Users, Video } from 'lucide-react';

export interface CalendarEventCardData {
  title?: string;
  start?: string;
  end?: string;
  date?: string;
  timeRange?: string;
  location?: string;
  meetingUrl?: string;
  organizer?: string;
  attendees?: Array<string | { name?: string; email?: string }>;
  status?: string;
  notes?: string;
}

function getSafeCalendarUrl(rawUrl: string | undefined): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const proto = parsed.protocol.toLowerCase();
    if (proto !== 'http:' && proto !== 'https:' && proto !== 'mailto:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export const CalendarEventCard: React.FC<{
  title?: string;
  subtitle?: string;
  data: CalendarEventCardData;
}> = ({ title, subtitle, data }) => {
  const eventTitle = data.title || title || 'Calendar Event';
  const timeText = data.timeRange || [data.start, data.end].filter(Boolean).join(' – ') || subtitle || '';
  const attendees = Array.isArray(data.attendees) ? data.attendees : [];
  const safeMeetingUrl = getSafeCalendarUrl(data.meetingUrl);

  return (
    <div
      data-testid="rich-card-calendar-event"
      className="rok-tier-elevated rounded-[18px] p-4 w-full max-w-[380px] text-[var(--rok-text-primary)] space-y-2.5"
    >
      <div className="flex items-start justify-between gap-2.5">
        <div className="flex items-start gap-2.5 min-w-0">
          <div className="w-9 h-9 rounded-[11px] bg-rose-500/14 text-rose-600 dark:text-rose-300 flex items-center justify-center shrink-0">
            <Calendar className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <div className="text-[14px] font-semibold leading-snug">{eventTitle}</div>
            {data.date && <div className="text-[12px] text-[var(--rok-text-secondary)]">{data.date}</div>}
          </div>
        </div>
        {data.status && (
          <span className="text-[10.5px] px-2 py-0.5 rounded-full bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 font-semibold shrink-0">
            {data.status}
          </span>
        )}
      </div>

      {timeText && (
        <div className="flex items-center gap-2 text-[12.5px] text-[var(--rok-text-secondary)]">
          <Clock className="w-3.5 h-3.5 text-[var(--rok-text-muted)] shrink-0" />
          <span className="truncate">{timeText}</span>
        </div>
      )}

      {data.location && (
        <div className="flex items-center gap-2 text-[12.5px] text-[var(--rok-text-secondary)]">
          <MapPin className="w-3.5 h-3.5 text-[var(--rok-text-muted)] shrink-0" />
          <span className="truncate">{data.location}</span>
        </div>
      )}

      {safeMeetingUrl && (
        <a
          href={safeMeetingUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1.5 h-7 px-3 rounded-full bg-[var(--rok-blue-accent)]/12 text-[var(--rok-blue-accent)] text-[12px] font-semibold"
        >
          <Video className="w-3.5 h-3.5" />
          <span>Join Meeting</span>
        </a>
      )}

      {attendees.length > 0 && (
        <div className="flex items-center gap-1.5 pt-2 border-t border-[var(--rok-hairline-ring)] text-[11.5px] text-[var(--rok-text-muted)]">
          <Users className="w-3.5 h-3.5 shrink-0" />
          <span className="truncate">
            {attendees
              .slice(0, 4)
              .map((a) => (typeof a === 'string' ? a : a.name || a.email || ''))
              .filter(Boolean)
              .join(', ')}
            {attendees.length > 4 ? ` +${attendees.length - 4}` : ''}
          </span>
        </div>
      )}
    </div>
  );
};
