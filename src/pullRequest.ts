import type { ResultOf, VariablesOf } from '@graphql-typed-document-node/core';
import type { Octokit } from '@octokit/core';
import type { components } from '@octokit/openapi-types/types.js';
import type { PaginateInterface } from '@octokit/plugin-paginate-rest';
import type { Api } from '@octokit/plugin-rest-endpoint-methods';
import type { ESLint, Rule } from 'eslint';
import { endGroup, error, info, notice, startGroup } from '@actions/core';
import { graphql } from './__graphql__/gql.js';
import { formatReviewMessage } from './formatLintMessage.js';
import { getIndexedModifiedLines } from './getIndexedModifiedLines.js';

type ReviewSuggestion = {
  start_side?: 'RIGHT';
  start_line?: number;
  side: 'RIGHT';
  line: number;
  body: string;
};

type ReviewComment = ReviewSuggestion & { path: string };

const REVIEW_BODY = "ESLint doesn't pass. Please fix all ESLint issues.";

const getReviewThreadsQuery = graphql(`
  query ReviewThreads(
    $owner: String!
    $repo: String!
    $pullRequestNumber: Int!
  ) {
    repository(owner: $owner, name: $repo) {
      id
      pullRequest(number: $pullRequestNumber) {
        id
        reviewThreads(last: 100) {
          totalCount
          nodes {
            id
            isResolved
            comments(last: 100) {
              totalCount
              nodes {
                id
              }
            }
          }
        }
      }
    }
  }
`);

const resolveReviewThreadMutation = graphql(`
  mutation ResolveReviewThread($nodeId: ID!) {
    resolveReviewThread(input: { threadId: $nodeId }) {
      thread {
        id
      }
    }
  }
`);

const unresolveReviewThreadMutation = graphql(`
  mutation UnresolveReviewThread($nodeId: ID!) {
    unresolveReviewThread(input: { threadId: $nodeId }) {
      thread {
        id
      }
    }
  }
`);

type GetReviewThreadsQueryResult = ResultOf<typeof getReviewThreadsQuery>;
type PullRequestReviewThread = Exclude<
  NonNullable<
    NonNullable<
      NonNullable<
        NonNullable<GetReviewThreadsQueryResult['repository']>['pullRequest']
      >['reviewThreads']
    >['nodes']
  >[number],
  null
>;

async function getPullRequestFiles(
  octokit: Octokit & Api & { paginate: PaginateInterface },
  owner: string,
  repo: string,
  pullRequestNumber: number,
) {
  const files = await octokit.paginate(octokit.rest.pulls.listFiles, {
    owner,
    repo,
    pull_number: pullRequestNumber,
    per_page: 100,
  });
  info(`Files: (${files.length})`);
  return files;
}

async function getReviewComments(
  octokit: Octokit & Api & { paginate: PaginateInterface },
  owner: string,
  repo: string,
  pullRequestNumber: number,
) {
  const reviews = await octokit.paginate(octokit.rest.pulls.listReviews, {
    owner,
    repo,
    pull_number: pullRequestNumber,
    per_page: 100,
  });
  const reviewComments = await octokit.paginate(
    octokit.rest.pulls.listReviewComments,
    {
      owner,
      repo,
      pull_number: pullRequestNumber,
      per_page: 100,
    },
  );
  const relevantReviews = reviews.filter(
    (review) => review.user?.id === 41898282 && review.body === REVIEW_BODY,
  );
  const relevantReviewIds = relevantReviews.map((review) => review.id);
  const relevantReviewComments = reviewComments.filter(
    (reviewComment) =>
      reviewComment.user.id === 41898282 &&
      reviewComment.pull_request_review_id !== null &&
      relevantReviewIds.includes(reviewComment.pull_request_review_id),
  );
  info(`Existing review comments: (${relevantReviewComments.length})`);
  return relevantReviewComments;
}

async function getReviewThreads(
  octokit: Octokit & Api & { paginate: PaginateInterface },
  owner: string,
  repo: string,
  pullRequestNumber: number,
) {
  const commentNodeIdToReviewThreadMapping: {
    [id: string]: PullRequestReviewThread;
  } = {};
  const queryData = await octokit.graphql<
    ResultOf<typeof getReviewThreadsQuery>
  >(getReviewThreadsQuery.toString(), {
    owner,
    repo,
    pullRequestNumber,
  } satisfies VariablesOf<typeof getReviewThreadsQuery>);

  const reviewThreadTotalCount =
    queryData?.repository?.pullRequest?.reviewThreads?.totalCount;
  if (reviewThreadTotalCount !== undefined && reviewThreadTotalCount > 100) {
    error(`There are more than 100 review threads: ${reviewThreadTotalCount}`);
  }

  const reviewThreads =
    queryData?.repository?.pullRequest?.reviewThreads?.nodes;
  if (reviewThreads !== undefined && reviewThreads !== null) {
    for (const reviewThread of reviewThreads) {
      if (reviewThread === null) {
        continue;
      }
      const commentTotalCount = reviewThread?.comments?.totalCount;
      if (commentTotalCount !== undefined && commentTotalCount > 100) {
        error(
          `There are more than 100 review comments in review thread ${reviewThread?.id}: ${commentTotalCount}`,
        );
      }

      const comments = reviewThread?.comments?.nodes;
      if (comments !== undefined && comments !== null) {
        for (const comment of comments) {
          const commentId = comment?.id;
          if (commentId === undefined) {
            continue;
          }
          commentNodeIdToReviewThreadMapping[commentId] = reviewThread;
        }
      }
    }
  }
  return commentNodeIdToReviewThreadMapping;
}

export function getCommentFromFix(source: string, line: number, fix: Rule.Fix) {
  const textRange = source.substring(fix.range[0], fix.range[1]);
  const impactedOriginalLines = textRange.split('\n').length;
  const originalLines = source
    .split('\n')
    .slice(line - 1, line - 1 + impactedOriginalLines);
  const replacedSource =
    source.substring(0, fix.range[0]) +
    fix.text +
    source.substring(fix.range[1]);
  const impactedReplaceLines = fix.text.split('\n').length;
  const replacedLines = replacedSource
    .split('\n')
    .slice(line - 1, line - 1 + impactedReplaceLines);
  info(
    '    Fix:\n' +
      '      ' +
      `@@ -${line},${impactedOriginalLines} +${impactedReplaceLines} @@\n` +
      `${originalLines.map((line) => '      - ' + line).join('\n')}\n` +
      `${replacedLines.map((line) => '      + ' + line).join('\n')}`,
  );
  const reviewSuggestion: ReviewSuggestion = {
    start_side: impactedOriginalLines === 1 ? undefined : 'RIGHT',
    start_line: impactedOriginalLines === 1 ? undefined : line,
    side: 'RIGHT',
    line: line + impactedOriginalLines - 1,
    body: '```suggestion\n' + `${replacedLines.join('\n')}\n` + '```\n',
  };
  return reviewSuggestion;
}

export function matchReviewComments(
  reviewComments: Pick<
    components['schemas']['review-comment'],
    'path' | 'line' | 'side' | 'start_line' | 'start_side' | 'body' | 'node_id' // Only what we need
  >[],
  reviewComment: ReviewComment,
) {
  const matchedNodeIds: string[] = [];
  for (const existingReviewComment of reviewComments) {
    if (
      existingReviewComment.path === reviewComment.path &&
      existingReviewComment.line === reviewComment.line &&
      existingReviewComment.side === reviewComment.side &&
      existingReviewComment.start_line == reviewComment.start_line && // null-undefined comparison
      existingReviewComment.start_side == reviewComment.start_side && // null-undefined comparison
      existingReviewComment.body === reviewComment.body
    ) {
      matchedNodeIds.push(existingReviewComment.node_id);
    }
  }
  return matchedNodeIds;
}

export async function handlePullRequest(
  octokit: Octokit & Api & { paginate: PaginateInterface },
  indexedResults: {
    [file: string]: ESLint.LintResult;
  },
  ruleMetaDatas: {
    [name: string]: Rule.RuleMetaData;
  },
  owner: string,
  repo: string,
  pullRequestNumber: number,
  headSha: string,
  failCheck: boolean,
  requestChanges: boolean,
) {
  startGroup('GitHub Pull Request');
  const files = await getPullRequestFiles(
    octokit,
    owner,
    repo,
    pullRequestNumber,
  );

  const existingReviewComments = await getReviewComments(
    octokit,
    owner,
    repo,
    pullRequestNumber,
  );

  const commentNodeIdToReviewThreadMapping = await getReviewThreads(
    octokit,
    owner,
    repo,
    pullRequestNumber,
  );

  let commentsCounter = 0;
  let outOfScopeResultsCounter = 0;
  const reviewComments: ReviewComment[] = [];
  const matchedReviewCommentNodeIds: { [nodeId: string]: boolean } = {};
  for (const file of files) {
    info(`  File name: ${file.filename}`);
    info(`  File status: ${file.status}`);
    if (file.status === 'removed') {
      continue;
    }

    const indexedModifiedLines = getIndexedModifiedLines(file.patch);

    const result = indexedResults[file.filename];
    if (result) {
      for (const message of result.messages) {
        if (message.ruleId === null || result.source === undefined) {
          continue;
        }
        const rule = ruleMetaDatas[message.ruleId];
        if (indexedModifiedLines[message.line]) {
          info(`  Matched line: ${message.line}`);
          if (message.fix) {
            const reviewSuggestion = getCommentFromFix(
              result.source,
              message.line,
              message.fix,
            );
            const reviewComment = {
              ...reviewSuggestion,
              body:
                `${formatReviewMessage(message.ruleId, message.message, rule?.docs?.url)}\n\nFix available:\n\n` +
                reviewSuggestion.body,
              path: file.filename,
            };
            const matchedComments = matchReviewComments(
              existingReviewComments,
              reviewComment,
            );
            commentsCounter++;
            if (matchedComments.length === 0) {
              reviewComments.push(reviewComment);
              info(`    Comment queued`);
            } else {
              for (const nodeId of matchedComments) {
                matchedReviewCommentNodeIds[nodeId] = true;
              }
              info(`    Comment skipped`);
            }
          } else if (message.suggestions) {
            let reviewSuggestions: ReviewSuggestion | undefined = undefined;
            for (const suggestion of message.suggestions) {
              const reviewSuggestion = getCommentFromFix(
                result.source,
                message.line,
                suggestion.fix,
              );
              if (reviewSuggestions === undefined) {
                reviewSuggestions = { ...reviewSuggestion };
              } else {
                if (
                  reviewSuggestion.start_line !==
                    reviewSuggestions.start_line ||
                  reviewSuggestion.line !== reviewSuggestions.line
                ) {
                  error(
                    `    Suggestions have mismatched line(s): ${
                      reviewSuggestions.start_line === undefined
                        ? ''
                        : reviewSuggestions.start_line + ':'
                    }${reviewSuggestions.line} and ${
                      reviewSuggestion.start_line === undefined
                        ? ''
                        : reviewSuggestion.start_line + ':'
                    }${reviewSuggestion.line}`,
                  );
                }
                reviewSuggestions.body += '\n' + reviewSuggestion.body;
              }
            }
            if (reviewSuggestions !== undefined) {
              const reviewComment = {
                ...reviewSuggestions,
                body:
                  `${formatReviewMessage(message.ruleId, message.message, rule?.docs?.url)}\n\nSuggestion(s) available:\n\n` +
                  reviewSuggestions.body,
                path: file.filename,
              };
              const matchedComments = matchReviewComments(
                existingReviewComments,
                reviewComment,
              );
              commentsCounter++;
              if (matchedComments.length === 0) {
                reviewComments.push(reviewComment);
                info(`    Comment queued`);
              } else {
                for (const nodeId of matchedComments) {
                  matchedReviewCommentNodeIds[nodeId] = true;
                }
                info(`    Comment skipped`);
              }
            }
          } else {
            const reviewComment: ReviewComment = {
              body: formatReviewMessage(
                message.ruleId,
                message.message,
                rule?.docs?.url,
              ),
              path: file.filename,
              side: 'RIGHT',
              line: message.line,
            };
            const matchedComments = matchReviewComments(
              existingReviewComments,
              reviewComment,
            );
            commentsCounter++;
            if (matchedComments.length === 0) {
              reviewComments.push(reviewComment);
              info(`    Comment queued`);
            } else {
              for (const nodeId of matchedComments) {
                matchedReviewCommentNodeIds[nodeId] = true;
              }
              info(`    Comment skipped`);
            }
          }
        } else {
          info(`  Out of scope line: ${message.line}`);
          outOfScopeResultsCounter++;
        }
      }
    }
  }
  endGroup();

  startGroup('Feedback');
  for (const reviewComment of existingReviewComments) {
    const reviewThread =
      commentNodeIdToReviewThreadMapping[reviewComment.node_id];
    if (reviewThread !== undefined) {
      if (
        matchedReviewCommentNodeIds[reviewComment.node_id] &&
        reviewThread.isResolved
      ) {
        await octokit.graphql<ResultOf<typeof unresolveReviewThreadMutation>>(
          unresolveReviewThreadMutation.toString(),
          {
            nodeId: reviewThread.id,
          } satisfies VariablesOf<typeof unresolveReviewThreadMutation>,
        );
        info(`Review comment unresolved: ${reviewComment.url}`);
      } else if (
        !matchedReviewCommentNodeIds[reviewComment.node_id] &&
        !reviewThread.isResolved
      ) {
        await octokit.graphql<ResultOf<typeof resolveReviewThreadMutation>>(
          resolveReviewThreadMutation.toString(),
          {
            nodeId: reviewThread.id,
          } satisfies VariablesOf<typeof resolveReviewThreadMutation>,
        );
        info(`Review comment resolved: ${reviewComment.url}`);
      } else {
        info(
          `Review comment remains ${
            reviewThread.isResolved ? 'resolved' : 'unresolved'
          }: ${reviewComment.url}`,
        );
      }
    } else {
      error(
        `Review comment has no associated review thread: ${reviewComment.url}`,
      );
    }
  }
  if (outOfScopeResultsCounter > 0) {
    info(`Out of scope results: ${outOfScopeResultsCounter}`);
  }
  if (commentsCounter > 0) {
    try {
      await octokit.rest.pulls.createReview({
        owner,
        repo,
        body: REVIEW_BODY,
        pull_number: pullRequestNumber,
        commit_id: headSha,
        event: requestChanges ? 'REQUEST_CHANGES' : 'COMMENT',
        comments: reviewComments,
      });
    } catch {
      throw new Error(
        `Failed to create review with ${reviewComments.length} comment(s).`,
      );
    }
    if (commentsCounter - reviewComments.length > 0) {
      info(
        `Review comments existed and skipped: ${
          commentsCounter - reviewComments.length
        }`,
      );
    }
    info(`Review comments submitted: ${reviewComments.length}`);
    if (failCheck) {
      throw new Error('ESLint fails. Please review comments.');
    } else {
      error('ESLint fails');
    }
  } else {
    notice('ESLint passes');
  }
  endGroup();
}
