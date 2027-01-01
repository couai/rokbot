import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SecretMetadata } from '@rokbot/protocol';
import { VaultSecretsPanel } from '@/components/settings/VaultSecretsPanel';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const SECRET_1: SecretMetadata = {
  id: 'sec-1',
  name: 'ALPHA_KEY',
  scope: 'global',
  description: 'First secret',
  hasValue: true,
  envVarName: 'ALPHA_KEY',
  maskedPreview: 'alp_***',
  createdAtMs: 1,
  updatedAtMs: 1,
};

const SECRET_2: SecretMetadata = {
  id: 'sec-2',
  name: 'BETA_KEY',
  scope: 'global',
  description: 'Second secret',
  hasValue: true,
  envVarName: 'BETA_KEY',
  maskedPreview: 'bet_***',
  createdAtMs: 2,
  updatedAtMs: 2,
};

describe('Wave 66 Web UI hardening', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useSessionStore.setState({
      lang: 'en',
    } as never);
    useRosterStore.setState({
      agents: [{ id: 'bot-a', name: 'Alpha', isGroup: false } as never],
    } as never);
    useUiStore.setState({
      toasts: [],
    } as never);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  describe('P2 #5 — VaultSecretsPanel.handleLoadCurrentValue race guard', () => {
    it('discards resolved value and busy state updates when switching to another secret in flight', async () => {
      vi.spyOn(api, 'listSecrets').mockResolvedValue({
        ok: true,
        secrets: [SECRET_1, SECRET_2],
      });
      const req1 = deferred<{ ok: true; secret: SecretMetadata; value: string }>();
      const req2 = deferred<{ ok: true; secret: SecretMetadata; value: string }>();
      vi.spyOn(api, 'revealSecret').mockImplementation((id) => {
        if (id === 'sec-1') return req1.promise;
        return req2.promise;
      });

      render(<VaultSecretsPanel />);
      await waitFor(() => expect(screen.getByTestId('vault-edit-sec-1')).toBeInTheDocument());

      // Start editing secret 1 and trigger load current value
      fireEvent.click(screen.getByTestId('vault-edit-sec-1'));
      const loadBtn1 = screen.getByTestId('vault-load-current-value-btn');
      fireEvent.click(loadBtn1);
      expect(loadBtn1).toBeDisabled();

      // Switch to editing secret 2 while secret 1 reveal is in flight
      fireEvent.click(screen.getByTestId('vault-edit-sec-2'));
      expect(screen.getByTestId('vault-name-input')).toHaveValue('BETA_KEY');
      expect(screen.getByTestId('vault-value-input')).toHaveValue('');
      expect(screen.getByTestId('vault-value-input')).toHaveAttribute('type', 'password');

      // Start loading secret 2's current value too
      const loadBtn2 = screen.getByTestId('vault-load-current-value-btn');
      expect(loadBtn2).not.toBeDisabled();
      fireEvent.click(loadBtn2);
      expect(loadBtn2).toBeDisabled();

      // Resolve stale secret 1 request: must NOT overwrite secret 2's value or clear its busy state
      await act(async () => {
        req1.resolve({ ok: true, secret: SECRET_1, value: 'secret-value-1' });
      });

      expect(screen.getByTestId('vault-value-input')).toHaveValue('');
      expect(screen.getByTestId('vault-value-input')).toHaveAttribute('type', 'password');
      expect(screen.getByTestId('vault-load-current-value-btn')).toBeDisabled();

      // Resolve active secret 2 request
      await act(async () => {
        req2.resolve({ ok: true, secret: SECRET_2, value: 'secret-value-2' });
      });

      expect(screen.getByTestId('vault-value-input')).toHaveValue('secret-value-2');
      expect(screen.getByTestId('vault-value-input')).toHaveAttribute('type', 'text');
      expect(screen.getByTestId('vault-load-current-value-btn')).not.toBeDisabled();
    });

    it('discards resolved value, error toast, and busy state when form closes or returns to same secret', async () => {
      vi.spyOn(api, 'listSecrets').mockResolvedValue({
        ok: true,
        secrets: [SECRET_1, SECRET_2],
      });
      const pushToastSpy = vi.fn();
      useUiStore.setState({ pushToast: pushToastSpy, toasts: [] } as never);

      const reqFirst = deferred<{ ok: true; secret: SecretMetadata; value: string }>();
      const reqSecond = deferred<{ ok: true; secret: SecretMetadata; value: string }>();
      let callCount = 0;
      vi.spyOn(api, 'revealSecret').mockImplementation(() => {
        callCount += 1;
        return callCount === 1 ? reqFirst.promise : reqSecond.promise;
      });

      render(<VaultSecretsPanel />);
      await waitFor(() => expect(screen.getByTestId('vault-edit-sec-1')).toBeInTheDocument());

      // Open sec-1 and start loading
      fireEvent.click(screen.getByTestId('vault-edit-sec-1'));
      fireEvent.click(screen.getByTestId('vault-load-current-value-btn'));
      expect(screen.getByTestId('vault-load-current-value-btn')).toBeDisabled();

      // Close form via Cancel while reveal is in flight
      fireEvent.click(screen.getByTestId('vault-cancel-btn'));
      expect(screen.queryByTestId('vault-edit-form')).toBeNull();

      // Rejecting the abandoned request must not trigger an error toast
      await act(async () => {
        reqFirst.reject(new Error('late failure'));
      });
      expect(pushToastSpy).not.toHaveBeenCalled();

      // Reopen sec-1, switch away to sec-2, then back to sec-1 before the second reveal resolves
      fireEvent.click(screen.getByTestId('vault-edit-sec-1'));
      fireEvent.click(screen.getByTestId('vault-load-current-value-btn'));
      expect(screen.getByTestId('vault-load-current-value-btn')).toBeDisabled();

      fireEvent.click(screen.getByTestId('vault-edit-sec-2'));
      fireEvent.click(screen.getByTestId('vault-edit-sec-1'));

      // Even though sec-1 is open again, the request from the earlier edit session must be discarded
      await act(async () => {
        reqSecond.resolve({ ok: true, secret: SECRET_1, value: 'stale-sec-1-value' });
      });

      expect(screen.getByTestId('vault-value-input')).toHaveValue('');
      expect(screen.getByTestId('vault-value-input')).toHaveAttribute('type', 'password');
      expect(screen.getByTestId('vault-load-current-value-btn')).not.toBeDisabled();
    });
  });
});
