/**
 * Pure commit-decision logic for a comment cell (A-1) — pulled out of the
 * CommentCell component in ProgramReviewDashboard.jsx so it's testable
 * without rendering React, same reasoning src/format.js and the scheduling
 * engine's pure modules already follow.
 *
 * A comment commits on blur/Ctrl+Enter, never per keystroke, and only when
 * the trimmed draft actually differs from what's already committed — an
 * unchanged save would otherwise still insert a pointless new history row
 * (action_comments is append-only), and an empty/whitespace-only body would
 * be rejected by the DB's own check constraint anyway.
 */
export function resolveCommentCommit(draft, committed) {
  const trimmedDraft = (draft ?? "").trim();
  const trimmedCommitted = (committed ?? "").trim();
  if (!trimmedDraft) return { shouldCommit: false, trimmed: trimmedDraft };
  if (trimmedDraft === trimmedCommitted) return { shouldCommit: false, trimmed: trimmedDraft };
  return { shouldCommit: true, trimmed: trimmedDraft };
}
