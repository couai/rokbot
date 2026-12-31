import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PluginStudioModal } from '@/components/plugins/PluginStudioModal';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

describe('Issue #736: Plugin Studio http.request tool builder', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useSessionStore.setState({
      lang: 'en',
      activeAccount: {
        id: 'acc-admin',
        label: 'Admin',
        gatewayUrl: 'http://127.0.0.1:18990',
        token: 'tok',
        user: { id: 'u1', username: 'admin', displayName: 'Admin', role: 'admin' },
      } as never,
    });
  });

  it('supports http.request op with connector dropdown, method, urlTemplate, bodyTemplate, parameters, and readOnlyHint override', async () => {
    vi.spyOn(api, 'listConnectors').mockResolvedValue([
      { id: 'my-gitea', name: 'My Gitea', kind: 'app', category: 'dev', enabled: true } as never,
    ]);
    vi.spyOn(api, 'getConnectorsCatalog').mockResolvedValue([
      { id: 'github', name: 'GitHub', category: 'dev' } as never,
    ]);
    const createSpy = vi.spyOn(api, 'createCustomPlugin').mockResolvedValue({ ok: true } as never);

    useUiStore.setState({ pluginStudioOpen: true });
    render(<PluginStudioModal />);

    await waitFor(() => expect(api.listConnectors).toHaveBeenCalled());

    fireEvent.click(screen.getByTestId('studio-tab-tools'));
    fireEvent.click(screen.getByTestId('studio-add-tool-btn'));

    // Switch op to http.request
    fireEvent.change(screen.getByTestId('studio-tool-name-0'), { target: { value: 'gitea_create_issue' } });
    fireEvent.change(screen.getByTestId('studio-tool-desc-0'), { target: { value: 'Create Gitea issue' } });
    fireEvent.change(screen.getByTestId('studio-tool-op-0'), { target: { value: 'http.request' } });

    // Connector dropdown shows installed + catalog connectors; select my-gitea
    const connSelect = screen.getByTestId('studio-tool-connector-0') as HTMLSelectElement;
    expect(Array.from(connSelect.options).map((o) => o.value)).toEqual(
      expect.arrayContaining(['', 'my-gitea', 'github', '__custom__']),
    );
    fireEvent.change(connSelect, { target: { value: 'my-gitea' } });

    // GET defaults readOnlyHint to true; switching to POST sets readOnlyHint to false
    expect((screen.getByTestId('studio-tool-readonly-0') as HTMLInputElement).checked).toBe(true);
    fireEvent.change(screen.getByTestId('studio-tool-method-0'), { target: { value: 'POST' } });
    expect((screen.getByTestId('studio-tool-readonly-0') as HTMLInputElement).checked).toBe(false);

    // Explicitly override readOnlyHint to true on POST (e.g. search POST endpoint)
    fireEvent.click(screen.getByTestId('studio-tool-readonly-0'));
    expect((screen.getByTestId('studio-tool-readonly-0') as HTMLInputElement).checked).toBe(true);

    fireEvent.change(screen.getByTestId('studio-tool-url-0'), {
      target: { value: '{{config.baseUrl}}/api/v1/repos/{{args.repo}}/issues' },
    });
    fireEvent.change(screen.getByTestId('studio-tool-body-0'), {
      target: { value: '{"title":"{{args.title}}","body":"{{args.body}}"}' },
    });
    fireEvent.change(screen.getByTestId('studio-tool-params-0'), {
      target: {
        value: JSON.stringify({
          type: 'object',
          required: ['repo', 'title'],
          properties: { repo: { type: 'string' }, title: { type: 'string' }, body: { type: 'string' } },
        }),
      },
    });

    fireEvent.click(screen.getByTestId('studio-submit-btn'));
    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1));

    const manifest = createSpy.mock.calls[0]![0]!.manifest as {
      permissions: string[];
      tools: Array<Record<string, unknown>>;
    };
    expect(manifest.permissions).toEqual(expect.arrayContaining(['tools:register', 'network:outbound']));
    expect(manifest.tools[0]).toEqual({
      name: 'gitea_create_issue',
      description: 'Create Gitea issue',
      readOnlyHint: true,
      parameters: {
        type: 'object',
        required: ['repo', 'title'],
        properties: { repo: { type: 'string' }, title: { type: 'string' }, body: { type: 'string' } },
      },
      handler: {
        op: 'http.request',
        connector: 'my-gitea',
        method: 'POST',
        urlTemplate: '{{config.baseUrl}}/api/v1/repos/{{args.repo}}/issues',
        bodyTemplate: { title: '{{args.title}}', body: '{{args.body}}' },
      },
    });
  });
});
