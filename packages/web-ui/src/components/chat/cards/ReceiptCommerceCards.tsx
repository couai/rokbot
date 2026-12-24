import React from 'react';
import { Package, Receipt, Ticket, Utensils } from 'lucide-react';

export interface ReceiptCommerceData {
  merchant?: string;
  orderNumber?: string;
  status?: string;
  total?: string | number;
  currency?: string;
  date?: string;
  items?: Array<{ name: string; qty?: number | string; price?: string | number }>;
  carrier?: string;
  trackingNumber?: string;
  eta?: string;
  venue?: string;
  seat?: string;
  partySize?: number | string;
  time?: string;
}

export const ReceiptCommerceCard: React.FC<{
  cardType: string;
  title?: string;
  subtitle?: string;
  data: ReceiptCommerceData;
}> = ({ cardType, title, subtitle, data }) => {
  const isShipment = cardType === 'shipment';
  const isTicket = cardType === 'event-ticket';
  const isReservation = cardType === 'reservation';

  const Icon = isShipment ? Package : isTicket ? Ticket : isReservation ? Utensils : Receipt;
  const heading = data.merchant || data.venue || data.carrier || title || cardType;
  const lineItems = Array.isArray(data.items) ? data.items : [];

  return (
    <div
      data-testid={`rich-card-${cardType}`}
      className="rok-tier-elevated rounded-[18px] p-4 w-full max-w-[390px] text-[var(--rok-text-primary)] space-y-3"
    >
      <div className="flex items-start justify-between gap-2.5">
        <div className="flex items-start gap-2.5 min-w-0">
          <div className="w-9 h-9 rounded-[11px] bg-amber-500/14 text-amber-600 dark:text-amber-300 flex items-center justify-center shrink-0">
            <Icon className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <div className="text-[14px] font-semibold truncate">{heading}</div>
            <div className="text-[11.5px] text-[var(--rok-text-muted)] truncate">
              {data.orderNumber
                ? `#${data.orderNumber}`
                : data.trackingNumber || data.date || data.time || subtitle || ''}
            </div>
          </div>
        </div>
        {data.status && (
          <span className="text-[10.5px] px-2 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)] font-semibold shrink-0">
            {data.status}
          </span>
        )}
      </div>

      {isShipment && (data.eta || data.trackingNumber) && (
        <div className="p-2.5 rounded-[12px] bg-[var(--rok-bg-surface-2)]/70 text-[12px] space-y-1">
          {data.eta && (
            <div>
              <span className="text-[var(--rok-text-muted)]">ETA: </span>
              <span className="font-semibold">{data.eta}</span>
            </div>
          )}
          {data.trackingNumber && (
            <div className="font-mono text-[11.5px] text-[var(--rok-text-secondary)]">
              {data.trackingNumber}
            </div>
          )}
        </div>
      )}

      {(isTicket || isReservation) && (
        <div className="grid grid-cols-2 gap-2 text-[12px] p-2.5 rounded-[12px] bg-[var(--rok-bg-surface-2)]/60">
          {(data.date || data.time) && (
            <div>
              <div className="text-[10.5px] text-[var(--rok-text-muted)]">When</div>
              <div className="font-medium">{[data.date, data.time].filter(Boolean).join(' ')}</div>
            </div>
          )}
          {(data.seat || data.partySize !== undefined) && (
            <div>
              <div className="text-[10.5px] text-[var(--rok-text-muted)]">
                {isTicket ? 'Seat' : 'Party'}
              </div>
              <div className="font-medium">{data.seat || `${data.partySize} guests`}</div>
            </div>
          )}
        </div>
      )}

      {lineItems.length > 0 && (
        <div className="divide-y divide-[var(--rok-hairline-ring)] border-t border-[var(--rok-hairline-ring)] pt-1">
          {lineItems.slice(0, 5).map((item, idx) => (
            <div key={idx} className="py-1.5 flex items-center justify-between gap-2 text-[12.5px]">
              <span className="truncate">
                {item.name}
                {item.qty ? ` ×${item.qty}` : ''}
              </span>
              {item.price !== undefined && <span className="font-mono shrink-0">{item.price}</span>}
            </div>
          ))}
        </div>
      )}

      {data.total !== undefined && (
        <div className="pt-2 border-t border-[var(--rok-hairline-ring)] flex items-center justify-between text-[13.5px] font-bold">
          <span>Total</span>
          <span className="tabular-nums">
            {data.currency || '$'}
            {data.total}
          </span>
        </div>
      )}
    </div>
  );
};
