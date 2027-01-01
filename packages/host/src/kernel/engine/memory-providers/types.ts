import type { ExternalMemoryProviderKind } from '@rokbot/protocol';

export interface ExternalMemoryHit {
  id?: string;
  content: string;
  score?: number;
  category?: string;
  scope?: 'agent' | 'user';
  provider: ExternalMemoryProviderKind;
  metadata?: Record<string, unknown>;
}

export interface ExternalMemoryRetainItem {
  id?: string;
  content: string;
  category: string;
  title?: string;
  tags?: string[];
}

export interface ExternalMemoryProviderAdapter {
  kind: ExternalMemoryProviderKind;
  label?: string;
  testConnection(signal?: AbortSignal): Promise<{
    ok: boolean;
    latencyMs: number;
    statusCode?: number;
    detail: string;
  }>;
  recall(params: {
    userId: string;
    agentId: string;
    scope: 'agent' | 'user' | 'all';
    query: string;
    limit: number;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<ExternalMemoryHit[]>;
  retain(params: {
    userId: string;
    agentId: string;
    scope: 'agent' | 'user';
    items: ExternalMemoryRetainItem[];
    signal?: AbortSignal;
  }): Promise<{ ok: boolean; written: number; statusCode?: number; error?: string }>;
  prefetch?(params: {
    userId: string;
    agentId: string;
    scope: 'agent' | 'user' | 'all';
    query: string;
    limit: number;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<ExternalMemoryHit[]>;
  forget?(params: {
    userId: string;
    agentId: string;
    scope: 'agent' | 'user';
    itemId?: string;
    content?: string;
    signal?: AbortSignal;
  }): Promise<{ ok: boolean; deleted: number; statusCode?: number; error?: string }>;
  forgetOwner?(params: {
    scope: 'agent' | 'user';
    ownerId: string;
    userId?: string;
    agentId?: string;
    signal?: AbortSignal;
  }): Promise<{ ok: boolean; deleted: number; statusCode?: number; error?: string }>;
  syncTurn?(params: {
    userId: string;
    agentId: string;
    scope: 'agent' | 'user';
    userText: string;
    assistantText: string;
    signal?: AbortSignal;
  }): Promise<{ ok: boolean }>;
}
