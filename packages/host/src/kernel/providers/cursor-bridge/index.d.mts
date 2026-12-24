export interface CursorAuthPluginInstance {
  auth: {
    provider: string;
    loader: (
      getAuth: () => Promise<Record<string, unknown>>,
    ) => Promise<{
      baseURL?: string;
      apiKey?: string;
      fetch?: typeof fetch;
    }>;
    usage: (
      getAuth: () => Promise<Record<string, unknown>>,
      provider?: { models?: Record<string, unknown> },
    ) => Promise<{
      windows?: Array<{
        name?: string;
        used?: number;
        display?: string;
        resets?: string | number | null;
        starts?: string | number | null;
        span?: number | null;
        aside?: boolean;
      }>;
      plan?: string;
      error?: string;
    }>;
  };
  provider: {
    id: string;
    models: (
      provider: { models?: Record<string, unknown> },
      opts?: { auth?: Record<string, unknown>; refresh?: boolean },
    ) => Promise<
      Record<
        string,
        {
          name?: string;
          limit?: { context?: number; output?: number };
          reasoning?: boolean;
          variants?: Record<string, unknown>;
          options?: Record<string, unknown>;
        }
      >
    >;
  };
}

export function CursorAuthPlugin(input?: unknown): Promise<CursorAuthPluginInstance>;
