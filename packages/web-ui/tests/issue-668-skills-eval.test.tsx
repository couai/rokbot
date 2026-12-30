import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SkillsPanel } from '@/components/detail/SkillsPanel';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

describe('Issue #668: SkillsPanel pending eval draft cards', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useSessionStore.setState({ lang: 'en' });
    useUiStore.setState({ skillsReviewRevision: 0, toasts: [] });
  });

  it('renders pending eval draft cards with diff badges, flagged tool warnings, Publish, and Discard actions', async () => {
    const listSpy = vi.spyOn(api, 'listAgentSkills').mockResolvedValue({
      ok: true,
      skills: [
        {
          id: 'sk-draft-1',
          agentId: 'main',
          name: 'Auto-recorded Flow',
          description: 'Synthesized from teach recording',
          content: '# Steps',
          published: false,
          status: 'draft',
          eval: {
            status: 'completed',
            ran: 4,
            baselineToolCalls: 2,
            candidateToolCalls: 5,
            toolCallsDelta: 3,
            newTools: ['WebSearch', 'DeleteNote'],
            removedTools: [],
            flagged: ['DeleteNote'],
            updatedAtMs: Date.now(),
          },
          version: 1,
          authorType: 'teach',
          pendingReviewCount: 0,
          createdAtMs: Date.now(),
          updatedAtMs: Date.now(),
        },
        {
          id: 'sk-active-1',
          agentId: 'main',
          name: 'Active Helper',
          description: 'Already active',
          content: '# Steps',
          published: false,
          status: 'active',
          version: 1,
          authorType: 'user',
          pendingReviewCount: 0,
          createdAtMs: Date.now(),
          updatedAtMs: Date.now(),
        },
      ],
    });
    vi.spyOn(api, 'listSkillReviews').mockResolvedValue({ ok: true, reviews: [] });
    const publishSpy = vi.spyOn(api, 'publishSkill').mockResolvedValue({ ok: true });
    const deleteSpy = vi.spyOn(api, 'deleteSkill').mockResolvedValue({ ok: true });

    render(<SkillsPanel agentId="main" />);

    await waitFor(() => expect(screen.getByTestId('pending-eval-skills-section')).toBeInTheDocument());
    expect(screen.getByTestId('draft-skill-card-sk-draft-1')).toBeInTheDocument();
    expect(screen.getByText(/ran:4 · Δ\+3/)).toBeInTheDocument();
    expect(screen.getByText(/Flagged denied tools:/i)).toBeInTheDocument();
    expect(screen.getAllByText('DeleteNote').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByTestId('skill-item-sk-active-1')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('draft-skill-publish-sk-draft-1'));
    await waitFor(() => expect(publishSpy).toHaveBeenCalledWith('sk-draft-1'));

    fireEvent.click(screen.getByTestId('draft-skill-discard-sk-draft-1'));
    await waitFor(() => expect(deleteSpy).toHaveBeenCalledWith('sk-draft-1'));
    expect(listSpy).toHaveBeenCalled();
  });
});
