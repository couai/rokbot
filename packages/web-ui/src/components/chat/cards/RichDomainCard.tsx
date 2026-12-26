import React from 'react';
import { Sparkles } from 'lucide-react';
import { CalendarEventCard, type CalendarEventCardData } from './CalendarEventCard';
import { ConnectorAuthCard, type ConnectorAuthCardData } from './ConnectorAuthCard';
import { DraftMessageCard, type DraftMessageData } from './DraftMessageCard';
import {
  FinanceHoldingsCard,
  FinanceQuoteCard,
  type FinanceHoldingsData,
  type FinanceQuoteData,
} from './FinanceCards';
import { McpAppCard, type McpAppCardData } from './McpAppCard';
import { ReceiptCommerceCard, type ReceiptCommerceData } from './ReceiptCommerceCards';
import { TravelCard, type TravelCardData } from './TravelCards';
import { WeatherCard, type WeatherCardData } from './WeatherCard';
import { XPostCard, type XPostCardData } from './XPostCard';

export interface RichDomainCardProps {
  cardType: string;
  title?: string;
  subtitle?: string;
  summary?: string;
  data?: Record<string, unknown>;
}

class RichDomainCardBoundary extends React.Component<
  { fallback: React.ReactNode; children: React.ReactNode },
  { hasError: boolean }
> {
  override state = { hasError: false };
  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true };
  }
  override componentDidUpdate(prevProps: { children: React.ReactNode }) {
    if (this.state.hasError && prevProps.children !== this.props.children) {
      this.setState({ hasError: false });
    }
  }
  override render() {
    return this.state.hasError ? this.props.fallback : this.props.children;
  }
}

/**
 * Renders structured rich domain cards without ever falling back to raw JSON output.
 */
export const RichDomainCard: React.FC<RichDomainCardProps> = ({
  cardType,
  title,
  subtitle,
  summary,
  data = {},
}) => {
  const kind = cardType.toLowerCase();

  // Clean structured fallback (NEVER dumps raw JSON string)
  const readablePairs = Object.entries(data)
    .filter(([, v]) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')
    .slice(0, 6);

  const fallbackCard = (
    <div
      data-testid={`rich-card-${kind || 'generic'}`}
      className="rok-tier-elevated rounded-[18px] p-4 w-full max-w-[380px] text-[var(--rok-text-primary)] space-y-2"
    >
      <div className="flex items-center gap-2">
        <Sparkles className="w-4 h-4 text-[var(--rok-blue-accent)] shrink-0" />
        <div className="text-[13.5px] font-semibold truncate">{title || cardType}</div>
      </div>
      {(subtitle || summary) && (
        <div className="text-[12.5px] text-[var(--rok-text-secondary)]">{subtitle || summary}</div>
      )}
      {readablePairs.length > 0 && (
        <div className="divide-y divide-[var(--rok-hairline-ring)] pt-1">
          {readablePairs.map(([k, v]) => (
            <div key={k} className="py-1 flex items-center justify-between gap-2 text-[12px]">
              <span className="text-[var(--rok-text-muted)] capitalize">{k}</span>
              <span className="font-medium truncate max-w-[200px]">{String(v)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );

  let specialized: React.ReactNode = null;
  if (kind === 'weather') {
    specialized = <WeatherCard title={title} subtitle={subtitle ?? summary} data={data as WeatherCardData} />;
  } else if (kind === 'calendar-event' || kind === 'calendar') {
    specialized = <CalendarEventCard title={title} subtitle={subtitle ?? summary} data={data as CalendarEventCardData} />;
  } else if (kind === 'finance-quote') {
    specialized = <FinanceQuoteCard title={title} subtitle={subtitle ?? summary} data={data as FinanceQuoteData} />;
  } else if (
    kind === 'finance-holdings' ||
    kind === 'finance-transfers' ||
    kind === 'finance-orders' ||
    kind === 'finance'
  ) {
    specialized = (
      <FinanceHoldingsCard
        cardType={kind}
        title={title}
        subtitle={subtitle ?? summary}
        data={data as FinanceHoldingsData}
      />
    );
  } else if (kind === 'x-post' || kind === 'x-account' || kind === 'x-chat-thread' || kind === 'x') {
    specialized = <XPostCard cardType={kind} title={title} subtitle={subtitle ?? summary} data={data as XPostCardData} />;
  } else if (
    kind === 'order-receipt' ||
    kind === 'subscription-receipt' ||
    kind === 'shipment' ||
    kind === 'event-ticket' ||
    kind === 'reservation' ||
    kind === 'receipt'
  ) {
    specialized = (
      <ReceiptCommerceCard
        cardType={kind}
        title={title}
        subtitle={subtitle ?? summary}
        data={data as ReceiptCommerceData}
      />
    );
  } else if (kind === 'places' || kind === 'flights' || kind === 'hotels' || kind === 'rental-cars') {
    specialized = <TravelCard cardType={kind} title={title} subtitle={subtitle ?? summary} data={data as TravelCardData} />;
  } else if (kind === 'draft-message') {
    specialized = <DraftMessageCard title={title} subtitle={subtitle ?? summary} data={data as DraftMessageData} />;
  } else if (kind === 'mcp-app') {
    specialized = <McpAppCard title={title} subtitle={subtitle ?? summary} data={data as McpAppCardData} />;
  } else if (kind === 'connector-auth' || kind === 'connector_auth' || kind === 'oauth-connect') {
    specialized = <ConnectorAuthCard title={title} subtitle={subtitle ?? summary} data={data as ConnectorAuthCardData} />;
  }

  if (!specialized) return fallbackCard;
  return <RichDomainCardBoundary fallback={fallbackCard}>{specialized}</RichDomainCardBoundary>;
};
