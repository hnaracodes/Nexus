import { GitBranch, GitPullRequest } from 'lucide-react';
import type { SynCodeEvent } from '@syncode/protocol/events';
import { DETECTED_REPO_TITLE, deriveDetectedRepo, deriveGithubBinding } from '../githubBinding.js';

/**
 * Shows which repository and branch the room's agent would publish to.
 * Pure derivation off the log (I3): `deriveGithubBinding` reads the first
 * `room_created` event, and the branch name is computed the same way
 * `publish.ts:32,278` computes it server-side — `nexus/<roomId>` — so this
 * bar can never show a branch the publish tool would not actually write to.
 * No fetch, no local state.
 */
export function RepoBranchBar({
  events,
  roomId,
  branch: liveBranch = null,
}: {
  events: SynCodeEvent[];
  roomId: string;
  /** Live branch of a local folder's checkout (git status); only used for a detected repo. */
  branch?: string | null;
}): JSX.Element {
  const github = deriveGithubBinding(events);
  const detected = github === null ? deriveDetectedRepo(events) : null;

  if (detected !== null) {
    return (
      <div
        className="flex h-6 min-w-0 shrink-0 items-center gap-1 rounded px-1.5 text-xs text-fg-muted"
        title={liveBranch === null ? DETECTED_REPO_TITLE : `${detected.owner}/${detected.repo} · ${liveBranch}\n${DETECTED_REPO_TITLE}`}
      >
        <span className="flex min-w-0 items-center gap-1">
          <GitPullRequest size={12} aria-hidden="true" className="shrink-0" />
          <span className="hidden truncate whitespace-nowrap text-fg [@container(min-width:26rem)]:inline">{`${detected.owner}/${detected.repo}`}</span>
        </span>
        {liveBranch !== null && (
          <span className="hidden min-w-0 items-center gap-1 font-mono [@container(min-width:36rem)]:flex">
            <GitBranch size={12} aria-hidden="true" className="shrink-0" />
            <span className="truncate whitespace-nowrap">{liveBranch}</span>
          </span>
        )}
      </div>
    );
  }

  if (github === null) {
    return (
      <div
        className="flex h-6 min-w-0 shrink-0 items-center gap-1 rounded px-1.5 text-xs text-fg-muted"
        title="This room was not connected to a GitHub repository"
      >
        <GitPullRequest size={12} aria-hidden="true" className="shrink-0" />
        <span className="hidden truncate [@container(min-width:26rem)]:inline">No repository</span>
      </div>
    );
  }

  const branch = `nexus/${roomId}`;

  return (
    <div
      className="flex h-6 min-w-0 shrink-0 items-center gap-1 rounded px-1.5 text-xs text-fg-muted"
      title={`Publishing opens a pull request on ${github.owner}/${github.repo} from ${branch}`}
    >
      <span className="flex min-w-0 items-center gap-1">
        <GitPullRequest size={12} aria-hidden="true" className="shrink-0" />
        <span className="hidden truncate text-fg [@container(min-width:26rem)]:inline">{`${github.owner}/${github.repo}`}</span>
      </span>
      <span className="hidden min-w-0 items-center gap-1 font-mono [@container(min-width:36rem)]:flex">
        <GitBranch size={12} aria-hidden="true" className="shrink-0" />
        <span className="truncate">{branch}</span>
      </span>
    </div>
  );
}
