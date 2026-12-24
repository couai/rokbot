import React from 'react';
import { Building2, Car, MapPin, Plane, Star } from 'lucide-react';

export interface TravelCardData {
  name?: string;
  address?: string;
  rating?: number | string;
  price?: string | number;
  origin?: string;
  destination?: string;
  flightNumber?: string;
  airline?: string;
  departureTime?: string;
  arrivalTime?: string;
  checkIn?: string;
  checkOut?: string;
  vehicleClass?: string;
  pickupLocation?: string;
  items?: Array<Record<string, unknown>>;
}

export const TravelCard: React.FC<{
  cardType: string;
  title?: string;
  subtitle?: string;
  data: TravelCardData;
}> = ({ cardType, title, subtitle, data }) => {
  const isFlight = cardType === 'flights';
  const isHotel = cardType === 'hotels';
  const isCar = cardType === 'rental-cars';
  const Icon = isFlight ? Plane : isHotel ? Building2 : isCar ? Car : MapPin;

  const list = Array.isArray(data.items) ? data.items : [];

  return (
    <div
      data-testid={`rich-card-${cardType}`}
      className="rok-tier-elevated rounded-[18px] p-4 w-full max-w-[400px] text-[var(--rok-text-primary)] space-y-3"
    >
      <div className="flex items-start justify-between gap-2.5">
        <div className="flex items-start gap-2.5 min-w-0">
          <div className="w-9 h-9 rounded-[11px] bg-indigo-500/14 text-indigo-600 dark:text-indigo-300 flex items-center justify-center shrink-0">
            <Icon className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <div className="text-[14px] font-semibold truncate">
              {data.name ||
                (data.origin && data.destination ? `${data.origin} → ${data.destination}` : title) ||
                cardType}
            </div>
            <div className="text-[11.5px] text-[var(--rok-text-muted)] truncate">
              {data.airline || data.address || data.vehicleClass || subtitle || ''}
            </div>
          </div>
        </div>
        {data.price !== undefined && (
          <span className="text-[13.5px] font-bold tabular-nums shrink-0">{data.price}</span>
        )}
      </div>

      {isFlight && (data.flightNumber || data.departureTime || data.arrivalTime) && (
        <div className="p-2.5 rounded-[12px] bg-[var(--rok-bg-surface-2)]/70 flex items-center justify-between gap-2 text-[12px]">
          <div>
            <div className="font-bold text-[14px]">{data.origin || 'DEP'}</div>
            <div className="text-[var(--rok-text-muted)]">{data.departureTime || '--:--'}</div>
          </div>
          <div className="text-center text-[11px] font-mono text-[var(--rok-text-secondary)]">
            {data.flightNumber || 'FLIGHT'}
          </div>
          <div className="text-right">
            <div className="font-bold text-[14px]">{data.destination || 'ARR'}</div>
            <div className="text-[var(--rok-text-muted)]">{data.arrivalTime || '--:--'}</div>
          </div>
        </div>
      )}

      {(data.rating !== undefined || data.checkIn || data.checkOut || data.pickupLocation) && (
        <div className="flex flex-wrap items-center gap-3 text-[12px] text-[var(--rok-text-secondary)]">
          {data.rating !== undefined && (
            <span className="inline-flex items-center gap-1 font-semibold">
              <Star className="w-3.5 h-3.5 text-amber-500 fill-current" />
              {data.rating}
            </span>
          )}
          {data.checkIn && <span>Check-in: {data.checkIn}</span>}
          {data.checkOut && <span>Check-out: {data.checkOut}</span>}
          {data.pickupLocation && <span>{data.pickupLocation}</span>}
        </div>
      )}

      {list.length > 0 && (
        <div className="divide-y divide-[var(--rok-hairline-ring)] border-t border-[var(--rok-hairline-ring)] pt-1">
          {list.slice(0, 4).map((item, idx) => (
            <div key={idx} className="py-1.5 flex items-center justify-between gap-2 text-[12.5px]">
              <span className="font-medium truncate">
                {String(item.name ?? item.title ?? item.airline ?? item.flightNumber ?? `Option ${idx + 1}`)}
              </span>
              {item.price !== undefined && (
                <span className="font-mono font-semibold shrink-0">{String(item.price)}</span>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
