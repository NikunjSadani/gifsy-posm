import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react';
import { WaterfallFunnel } from '../WaterfallFunnel';
import type { SummaryWaterfall } from '@/lib/analytics/api';

afterEach(cleanup);

const all: SummaryWaterfall = { totalSites: 20, recced: 18, approved: 15, hoApproved: 17, installed: 10, audited: 5 };
const manual: SummaryWaterfall = { totalSites: 20, recced: 2, approved: null, hoApproved: 2, installed: 1, audited: 0 };

describe('WaterfallFunnel — recce-mode toggle', () => {
  it('shows the toggle + the "Counts recces, not outlets" caption; toggling calls back', () => {
    const onModeChange = vi.fn();
    render(<WaterfallFunnel waterfall={all} mode="ALL" onModeChange={onModeChange} onStageClick={() => {}} />);
    expect(screen.getByText(/Counts recces, not outlets/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: 'App' }));
    expect(onModeChange).toHaveBeenCalledWith('APP');
  });

  it('no toggle when onModeChange is omitted (backward compatible)', () => {
    render(<WaterfallFunnel waterfall={all} />);
    expect(screen.queryByRole('radiogroup')).toBeNull();
  });

  it('shows "% of prev" above 100% unclamped (ALL: HO vs Recce)', () => {
    render(<WaterfallFunnel waterfall={{ ...all, hoApproved: 17, recced: 15 }} mode="ALL" />);
    expect(within(screen.getByTestId('funnel-count-hoApproved')).getByText('113% of prev')).toBeInTheDocument();
  });

  it('MANUAL: ASM approved stays in place, greyed N/A, NOT clickable; Total unchanged', () => {
    const onStageClick = vi.fn();
    render(
      <WaterfallFunnel waterfall={manual} mode="MANUAL" onModeChange={() => {}} onStageClick={onStageClick} />,
    );
    const asm = screen.getByTestId('funnel-stage-approved');
    expect(asm.tagName).not.toBe('BUTTON');
    expect(asm).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByTestId('funnel-na-approved')).toHaveTextContent('N/A — manual recces skip ASM');
    fireEvent.click(asm);
    expect(onStageClick).not.toHaveBeenCalled();
    // Total outlets is the same in every mode (D2) and its drill-down carries no mode.
    expect(screen.getByTestId('funnel-count-totalSites')).toHaveTextContent('20');
    fireEvent.click(screen.getByTestId('funnel-stage-totalSites'));
    expect(onStageClick).toHaveBeenLastCalledWith('total-outlets', 'Total outlets', undefined);
    // A mode-scoped row's drill-down carries the mode.
    fireEvent.click(screen.getByTestId('funnel-stage-hoApproved'));
    expect(onStageClick).toHaveBeenLastCalledWith('ho-approved', 'HO approved', 'MANUAL');
  });

  it('N/A follows the MODE even when the count is 0 (approval waterfall returns 0, not null)', () => {
    render(<WaterfallFunnel waterfall={{ ...manual, approved: 0 }} mode="MANUAL" />);
    expect(screen.getByTestId('funnel-na-approved')).toBeInTheDocument();
  });

  it('while a new mode loads, keeps the previous numbers dimmed (rules follow dataMode)', () => {
    render(<WaterfallFunnel waterfall={all} loading mode="MANUAL" dataMode="ALL" onModeChange={() => {}} />);
    expect(screen.getByTestId('funnel-stages')).toHaveAttribute('aria-busy', 'true');
    // The ALL numbers on screen still show the ASM row (no N/A on real ALL data).
    expect(screen.getByTestId('funnel-count-approved')).toHaveTextContent('15');
    expect(screen.getByRole('radio', { name: 'Manual' })).toHaveAttribute('aria-checked', 'true');
  });

  it('rows are non-interactive while a mode change loads', () => {
    const onStageClick = vi.fn();
    render(<WaterfallFunnel waterfall={all} loading mode="APP" dataMode="ALL" onModeChange={() => {}} onStageClick={onStageClick} />);
    const row = screen.getByTestId('funnel-stage-recced');
    expect(row).toHaveAttribute('aria-disabled', 'true');
    expect(row.className).toContain('pointer-events-none');
    fireEvent.click(row);
    expect(onStageClick).not.toHaveBeenCalled();
  });

  it('keeps the toggle on an error so the user can switch away', () => {
    const onModeChange = vi.fn();
    render(<WaterfallFunnel waterfall={null} error="boom" mode="APP" onModeChange={onModeChange} />);
    expect(screen.getByText('boom')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: 'All' }));
    expect(onModeChange).toHaveBeenCalledWith('ALL');
  });
});
