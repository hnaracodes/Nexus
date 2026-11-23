import type { ReactNode } from 'react';
import { ChevronDown, ChevronUp, Maximize2, Minimize2, ShieldAlert } from 'lucide-react';
import { PANEL, clamp } from '../layout/dimensions.js';
import { ResizeHandle } from './ResizeHandle.js';

/** The bottom panel's tabs. `terminal` exists only in desktop-hosted rooms. */
export type PanelTab = 'output' | 'diff' | 'terminal';

const TAB_LABELS: Record<PanelTab, string> = {
  output: 'Output',
  diff: 'Diff',
  terminal: 'Terminal',
};

const DEFAULT_TABS: PanelTab[] = ['output', 'diff'];

/**
 * Region D: the VS Code bottom panel — tabbed (OUTPUT, DIFF), collapsible and
 * resizable by drag. It lives under the editor column only, never under the
 * right-hand aux bar, and it is NOT where approvals live: `⌘J` collapses it, and
 * a governance surface must never be one keystroke from hidden.
 *
 * OUTPUT is the structured tool-call log, not a terminal — CLAUDE.md §6
 * forbids a PTY as the AGENT's transport. TERMINAL (phase 19b) is the other
 * thing §6 allows: a separate stream for HUMAN shell use, in desktop-hosted
 * rooms only, that the agent never drives.
 *
 * `height`/`onHeightChange` are controlled so a resize survives whatever else
 * re-renders the shell. Collapsed, the header stays (`PANEL.collapsed`), so the
 * control to reopen it is always reachable.
 *
 * Maximized (the fullscreen terminal), the panel covers the whole window —
 * the aux bar with the approval queue included. So while maximized, anything
 * waiting for approval is shown in the panel's own header and one click away:
 * going fullscreen must never hide a decision the room is waiting on.
 */
export function Panel({
  open,
  onToggleOpen,
  height,
  onHeightChange,
  activeTab,
  onTabChange,
  tabs = DEFAULT_TABS,
  maximized = false,
  onToggleMaximize,
  approvalsWaiting = 0,
  onShowApprovals,
  children,
}: {
  open: boolean;
  onToggleOpen: () => void;
  height: number;
  onHeightChange: (next: number) => void;
  activeTab: PanelTab;
  onTabChange: (tab: PanelTab) => void;
  /** Which tabs to show, in order. Defaults to OUTPUT and DIFF. */
  tabs?: PanelTab[];
  /** Fill the whole window (e.g. a fullscreen terminal). Needs `onToggleMaximize`. */
  maximized?: boolean;
  /** Absent: no Maximize button. */
  onToggleMaximize?: () => void;
  /** Requests waiting for a decision — shown in the header while maximized. */
  approvalsWaiting?: number;
  onShowApprovals?: () => void;
  /** The active tab's content. */
  children: ReactNode;
}): JSX.Element {
  const ToggleIcon = open ? ChevronDown : ChevronUp;
  const clamped = clamp(height, PANEL.min, PANEL.max);
  const full = maximized && open;
  const showApprovals = full && approvalsWaiting > 0 && onShowApprovals !== undefined;
  const iconButton =
    'flex h-6 w-6 items-center justify-center rounded text-fg-muted hover:bg-surface-2 hover:text-fg focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent';

  return (
    <div
      className={full ? 'fixed inset-0 z-50 flex flex-col bg-bg' : 'flex shrink-0 flex-col border-t border-border bg-bg'}
      style={full ? undefined : { height: open ? clamped : PANEL.collapsed }}
    >
      {open && !full && (
        <ResizeHandle
          label="Resize panel"
          orientation="horizontal"
          value={clamped}
          min={PANEL.min}
          max={PANEL.max}
          invert
          onChange={onHeightChange}
        />
      )}
      <div className="flex h-[35px] shrink-0 items-center gap-1 px-4">
        <div role="tablist" aria-label="Panel views" className="flex h-full items-stretch gap-4">
          {tabs.map((tab) => {
            const isActive = tab === activeTab;
            return (
              <button
                key={tab}
                type="button"
                role="tab"
                aria-selected={isActive}
                onClick={() => onTabChange(tab)}
                className={`border-b px-0 text-[11px] uppercase tracking-wide focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent ${
                  isActive
                    ? 'border-b-accent text-fg'
                    : 'border-b-transparent text-fg-muted hover:text-fg'
                }`}
              >
                {TAB_LABELS[tab]}
              </button>
            );
          })}
        </div>
        <div className="ml-auto flex items-center gap-1">
          {showApprovals && (
            <button
              type="button"
              onClick={onShowApprovals}
              className="flex h-6 items-center gap-1 rounded border border-warn px-2 text-xs text-warn hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent"
            >
              <ShieldAlert size={12} aria-hidden="true" />
              {approvalsWaiting} waiting for approval
            </button>
          )}
          {onToggleMaximize !== undefined && (
            <button
              type="button"
              onClick={onToggleMaximize}
              aria-pressed={full}
              aria-label={full ? 'Restore panel size' : 'Maximize panel'}
              title={full ? 'Restore panel size' : 'Maximize panel (fill the window)'}
              className={iconButton}
            >
              {full ? <Minimize2 size={14} aria-hidden="true" /> : <Maximize2 size={14} aria-hidden="true" />}
            </button>
          )}
          {!full && (
            <button
              type="button"
              onClick={onToggleOpen}
              aria-expanded={open}
              aria-label={open ? 'Collapse panel' : 'Expand panel'}
              title={open ? 'Collapse panel (⌘J)' : 'Expand panel (⌘J)'}
              className={iconButton}
            >
              <ToggleIcon size={14} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
      {open && (
        <div role="tabpanel" aria-label={TAB_LABELS[activeTab]} className="flex min-h-0 flex-1 flex-col overflow-y-auto">
          {children}
        </div>
      )}
    </div>
  );
}
