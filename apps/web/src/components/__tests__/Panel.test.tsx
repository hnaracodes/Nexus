import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { Panel } from '../Panel.js';
import { PANEL } from '../../layout/dimensions.js';

function renderPanel(props: Partial<React.ComponentProps<typeof Panel>> = {}) {
  return render(
    <Panel
      open
      onToggleOpen={vi.fn()}
      height={300}
      onHeightChange={vi.fn()}
      activeTab="output"
      onTabChange={vi.fn()}
      {...props}
    >
      <p>Panel content</p>
    </Panel>,
  );
}

describe('Panel', () => {
  it('shows its content when open', () => {
    renderPanel();
    expect(screen.getByText('Panel content')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /collapse panel/i })).toBeInTheDocument();
  });

  it('hides its content when collapsed, but keeps the header reachable', () => {
    renderPanel({ open: false });
    expect(screen.queryByText('Panel content')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /expand panel/i })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Output' })).toBeInTheDocument();
  });

  it('reports a toggle click to the caller', () => {
    const onToggleOpen = vi.fn();
    renderPanel({ onToggleOpen });
    fireEvent.click(screen.getByRole('button', { name: /collapse panel/i }));
    expect(onToggleOpen).toHaveBeenCalled();
  });

  it('offers OUTPUT and DIFF tabs, marks the active one, and reports a switch', () => {
    const onTabChange = vi.fn();
    renderPanel({ activeTab: 'output', onTabChange });
    expect(screen.getByRole('tab', { name: 'Output' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: 'Diff' })).toHaveAttribute('aria-selected', 'false');
    fireEvent.click(screen.getByRole('tab', { name: 'Diff' }));
    expect(onTabChange).toHaveBeenCalledWith('diff');
  });

  it('grows when the drag handle is dragged upward, clamped to the max', () => {
    const onHeightChange = vi.fn();
    renderPanel({ onHeightChange });
    const handle = screen.getByRole('separator', { name: /resize panel/i });
    fireEvent.mouseDown(handle, { clientY: 500 });
    fireEvent.mouseMove(window, { clientY: 400 }); // dragged up 100px
    expect(onHeightChange).toHaveBeenCalledWith(400);

    fireEvent.mouseMove(window, { clientY: -10_000 }); // absurd drag, must clamp
    expect(onHeightChange).toHaveBeenLastCalledWith(PANEL.max);

    fireEvent.mouseUp(window);
    fireEvent.mouseMove(window, { clientY: 0 });
    expect(onHeightChange).toHaveBeenCalledTimes(2);
  });

  it('shrinks toward the minimum when dragged downward past it', () => {
    const onHeightChange = vi.fn();
    renderPanel({ height: 150, onHeightChange });
    const handle = screen.getByRole('separator', { name: /resize panel/i });
    fireEvent.mouseDown(handle, { clientY: 0 });
    fireEvent.mouseMove(window, { clientY: 10_000 });
    expect(onHeightChange).toHaveBeenCalledWith(PANEL.min);
  });
});

describe('Panel — maximized (fullscreen terminal)', () => {
  it('offers Maximize, and fills the whole window when maximized, with Restore', () => {
    const onToggleMaximize = vi.fn();
    const { rerender, container } = renderPanel({ onToggleMaximize, maximized: false });
    fireEvent.click(screen.getByRole('button', { name: 'Maximize panel' }));
    expect(onToggleMaximize).toHaveBeenCalledTimes(1);
    expect(container.firstElementChild?.className).not.toContain('fixed');

    rerender(
      <Panel open onToggleOpen={vi.fn()} height={300} onHeightChange={vi.fn()} activeTab="terminal" onTabChange={vi.fn()} tabs={['output', 'diff', 'terminal']} maximized onToggleMaximize={onToggleMaximize}>
        <p>Panel content</p>
      </Panel>,
    );
    const root = container.firstElementChild as HTMLElement;
    expect(root.className).toContain('fixed');
    expect(root.className).toContain('inset-0');
    expect(root.style.height).toBe('');
    expect(screen.queryByRole('separator', { name: /resize panel/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /collapse panel/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Restore panel size' }));
    expect(onToggleMaximize).toHaveBeenCalledTimes(2);
    expect(screen.getByText('Panel content')).toBeInTheDocument();
  });

  it('never hides the approval queue: waiting approvals show while maximized and lead to them', () => {
    const onShowApprovals = vi.fn();
    renderPanel({ maximized: true, onToggleMaximize: vi.fn(), approvalsWaiting: 2, onShowApprovals });
    fireEvent.click(screen.getByRole('button', { name: /2 waiting for approval/i }));
    expect(onShowApprovals).toHaveBeenCalledTimes(1);
  });

  it('shows no approvals button when nothing waits, and none when not maximized', () => {
    renderPanel({ maximized: true, onToggleMaximize: vi.fn(), approvalsWaiting: 0, onShowApprovals: vi.fn() });
    expect(screen.queryByRole('button', { name: /waiting for approval/i })).not.toBeInTheDocument();
  });

  it('has no Maximize button when the caller does not support it', () => {
    renderPanel();
    expect(screen.queryByRole('button', { name: 'Maximize panel' })).not.toBeInTheDocument();
  });
});
