import type { SimpleGit } from 'simple-git';
import { readFileSync } from 'fs';
import { join } from 'path';
import { load } from 'js-yaml';
import { marked, type Token, type Tokens } from 'marked';
import { captureException, withScope } from '@sentry/node';
import { logger } from '../logger';

import {
  getActiveWorkspace,
  getConfigFileDir,
  getGlobalGitHubConfig,
  getChangelogConfig,
} from '../config';
import { getChangesSince, getWorkspaceChangeFilter } from './git';
import { ConfigurationError } from './errors';
import { getGitHubClient } from './githubApi';
import { getVersion } from './version';
import type { AiSummaryConfig } from '../schemas/project_config';
import {
  summarizeChangelog,
  isImportantChangelogText,
  summaryDescription,
  formatSummaryText,
  type SummaryCategory,
} from './ai-summary';
import { formatScopeTitle } from './scopeTerms';

/** Information about the current (unmerged) PR to inject into changelog */
export interface CurrentPRInfo {
  number: number;
  title: string;
  body: string;
  author: string;
  /** Whether the PR author is a bot account */
  authorIsBot?: boolean;
  labels: string[];
  /** Base branch ref (e.g., "master") for computing merge base */
  baseRef: string;
  /** Head commit SHA of the PR branch */
  headSha: string;
}

/**
 * Fetches PR details from GitHub API by PR number.
 *
 * @param prNumber The PR number to fetch
 * @returns PR info
 * @throws Error if PR cannot be fetched
 */
async function fetchPRInfo(prNumber: number): Promise<CurrentPRInfo> {
  const { repo, owner } = await getGlobalGitHubConfig();
  const github = getGitHubClient();

  const { data: pr } = await github.pulls.get({
    owner,
    repo,
    pull_number: prNumber,
  });

  const { data: labels } = await github.issues.listLabelsOnIssue({
    owner,
    repo,
    issue_number: prNumber,
  });

  return {
    number: prNumber,
    title: pr.title,
    body: pr.body ?? '',
    author: pr.user?.login ?? '',
    authorIsBot: pr.user?.type === 'Bot',
    labels: labels.map(l => l.name),
    baseRef: pr.base.ref,
    headSha: pr.head.sha,
  };
}

/**
 * Lists the files a PR changes, including the previous path of renamed files,
 * so a move between workspaces counts for both sides.
 */
async function fetchPRFiles(prNumber: number): Promise<string[]> {
  const { repo, owner } = await getGlobalGitHubConfig();
  const github = getGitHubClient();
  const perPage = 100;
  const files: string[] = [];
  for (let page = 1; ; page++) {
    const { data } = await github.pulls.listFiles({
      owner,
      repo,
      pull_number: prNumber,
      per_page: perPage,
      page,
    });
    for (const file of data) {
      files.push(file.filename);
      if (file.previous_filename) {
        files.push(file.previous_filename);
      }
    }
    if (data.length < perPage) {
      return files;
    }
  }
}

interface CommitAuthors {
  nodes: Array<{ email?: string | null; user: { login: string } | null }>;
}

/**
 * Commit emails of AI coding agents that add themselves as co-authors. Some,
 * like `noreply@anthropic.com`, resolve to a regular GitHub user (`claude`)
 * instead of a bot account, so their login alone does not identify them.
 */
const AI_AGENT_EMAILS = new Set([
  'noreply@anthropic.com',
  'claude@anthropic.com',
  'noreply@openai.com',
  'codex@openai.com',
  'cursoragent@cursor.com',
  'devin@cognition.ai',
  '175728472+copilot@users.noreply.github.com',
]);

function isAIAgentEmail(email: string | null | undefined): boolean {
  return Boolean(email && AI_AGENT_EMAILS.has(email.toLowerCase()));
}

/** PRs keyed by `P<number>` aliases, `null` for numbers that are not PRs */
interface PRCommitAuthorsResult {
  repository?: Record<
    string,
    { commits: { nodes: Array<{ commit: { authors: CommitAuthors } }> } } | null
  >;
}

/**
 * Returns the GitHub logins of commit authors that GitHub matched to a user.
 * AI agents get a `[bot]` suffix, so that they are credited as bots.
 */
function authorLogins(nodes: CommitAuthors['nodes'] = []): string[] {
  return nodes.flatMap(({ email, user }) => {
    if (!user?.login) {
      return [];
    }
    return isAIAgentEmail(email) && !/\[bot\]$/i.test(user.login)
      ? [`${user.login}[bot]`]
      : [user.login];
  });
}

/**
 * Fetches the GitHub logins of everyone who authored or co-authored a commit
 * in the given PRs. Co-authors come from `Co-authored-by` commit trailers.
 *
 * Co-authors only add credit, so PRs that fail to load are left out.
 *
 * @param prNumbers The PR numbers to fetch
 * @returns Logins per PR number in commit order, possibly with duplicates
 */
async function fetchPRCoAuthors(
  prNumbers: string[],
): Promise<Record<string, string[]>> {
  const { repo, owner } = await getGlobalGitHubConfig();
  const coAuthors: Record<string, string[]> = {};
  for (let start = 0; start < prNumbers.length; start += MAX_PRS_PER_QUERY) {
    const subset = prNumbers.slice(start, start + MAX_PRS_PER_QUERY);
    const prsQuery = subset
      // Aliases cannot start with a number, so prefix them with `P`
      .map(
        number => `P${number}: pullRequest(number: ${Number(number)}) {
            commits(first: ${MAX_PR_COMMITS}) {
              nodes {
                commit {
                  authors(first: ${MAX_COMMIT_AUTHORS}) { nodes { email user { login } } }
                }
              }
            }
          }`,
      )
      .join('\n');
    let response: PRCommitAuthorsResult | undefined;
    try {
      response = (await getGitHubClient().graphql(
        `query($owner: String!, $repo: String!) {
          repository(owner: $owner, name: $repo) {
            ${prsQuery}
          }
        }`,
        { owner, repo },
      )) as PRCommitAuthorsResult;
    } catch (error: any) {
      logger.warn(
        `Failed to fetch co-authors for PRs ${subset.map(n => `#${n}`).join(', ')}: ${error.message || error}`,
      );
      // A number that is not a PR fails the query but keeps the other PRs
      response = error.data;
    }
    for (const number of subset) {
      const pr = response?.repository?.[`P${number}`];
      if (pr) {
        coAuthors[number] = pr.commits.nodes.flatMap(node =>
          authorLogins(node.commit.authors.nodes),
        );
      }
    }
  }
  return coAuthors;
}

/**
 * Version bump types.
 */
export type BumpType = 'major' | 'minor' | 'patch';

/**
 * Version bump type priorities (lower number = higher priority).
 * Used for determining the highest bump type from commits.
 */
export const BUMP_TYPES: Map<BumpType, number> = new Map([
  ['major', 0],
  ['minor', 1],
  ['patch', 2],
]);

/**
 * Type guard to check if a string is a valid BumpType.
 */
export function isBumpType(value: string): value is BumpType {
  return BUMP_TYPES.has(value as BumpType);
}

/**
 * Path to the changelog file in the target repository
 */
export const DEFAULT_CHANGELOG_PATH = 'CHANGELOG.md';

export const DEFAULT_UNRELEASED_TITLE = 'Unreleased';
export const SKIP_CHANGELOG_MAGIC_WORD = '#skip-changelog';
const DEFAULT_CHANGESET_BODY = '- No documented changes.';
const VERSION_HEADER_LEVEL = 2;
const SUBSECTION_HEADER_LEVEL = VERSION_HEADER_LEVEL + 1;
const SCOPE_HEADER_LEVEL = SUBSECTION_HEADER_LEVEL + 1;
const MAX_COMMITS_PER_QUERY = 50;
/**
 * Time a commit lookup with more than one commit gets before it is split.
 * GitHub fails GraphQL queries after about 10s, but a hung request otherwise
 * waits for Node's 300s headers timeout.
 */
const COMMIT_QUERY_TIMEOUT_MS = 30_000;
/** Commits read from a PR to find its co-authors */
const MAX_PR_COMMITS = 100;
/** PRs per co-author query; each reads up to {@link MAX_PR_COMMITS} commits */
const MAX_PRS_PER_QUERY = 25;
/** Authors read per commit: the git author plus `Co-authored-by` trailers */
const MAX_COMMIT_AUTHORS = 10;
/** Authors shown per changelog entry before collapsing into "N others" */
const MAX_CREDITED_AUTHORS = 3;
const MAX_LEFTOVERS = 24;

// Ensure subsections are nested under version headers otherwise we won't be
// able to find them and put on GitHub releases.
if (SUBSECTION_HEADER_LEVEL <= VERSION_HEADER_LEVEL) {
  throw new Error('Subsection headers should nest under version headers!');
}

/**
 * Checks whether a commit message or PR body opts out of the changelog with
 * the {@link SKIP_CHANGELOG_MAGIC_WORD}.
 *
 * Mentions inside Markdown code are ignored, so a message that only quotes the
 * magic word (e.g. documents it as `` `#skip-changelog` ``) is not skipped.
 */
export function hasSkipChangelogMagicWord(text: string | undefined): boolean {
  if (!text?.includes(SKIP_CHANGELOG_MAGIC_WORD)) {
    return false;
  }
  // Check only tokens that hold prose or HTML (e.g. a hidden `<!-- -->`
  // comment) directly. Containers like lists and tables repeat their
  // children's source in `raw`, and code tokens are never prose.
  let found = false;
  marked.walkTokens(marked.lexer(text), token => {
    if (
      (token.type === 'text' || token.type === 'html') &&
      !('tokens' in token && token.tokens?.length) &&
      token.raw.includes(SKIP_CHANGELOG_MAGIC_WORD)
    ) {
      found = true;
    }
  });
  return found;
}

/**
 * A single changeset with name and description
 */
export interface Changeset {
  /** The name of this changeset */
  name: string;
  /** The markdown body describing the changeset */
  body: string;
  /** The 1-indexed line number where this changeset starts in the source file */
  startLine?: number;
  /** The 1-indexed line number where this changeset ends in the source file */
  endLine?: number;
}

/**
 * A changeset location with position info for slicing
 */
interface ChangesetLoc {
  /** Start index in the original markdown */
  startIndex: number;
  /** End index (start of next heading, or end of document) */
  endIndex: number;
  /** The heading title text */
  title: string;
  /** Length of the raw heading including newlines */
  headingLength: number;
  /** Whether this was a setext-style heading */
  isSetext: boolean;
}

/**
 * Returns the 1-indexed line number for a given character index in the text.
 */
function getLineNumber(text: string, charIndex: number): number {
  let count = 1;
  for (let i = 0; i < charIndex && i < text.length; i++) {
    if (text[i] === '\n') {
      count++;
    }
  }
  return count;
}

function escapeMarkdownPound(text: string): string {
  return text.replace(/#/g, '&#35;');
}

function markdownHeader(level: number, text: string): string {
  const prefix = new Array(level + 1).join('#');
  return `${prefix} ${escapeMarkdownPound(text)}`;
}

function escapeLeadingUnderscores(text: string): string {
  return text.replace(/(^| )_/, '$1\\_');
}

/**
 * Checks if a commit is a revert commit.
 * Revert commits are detected by:
 * 1. Title starting with 'Revert "' (standard GitHub format)
 * 2. Body containing 'This reverts commit <sha>' (git revert format)
 *
 * @param title The commit or PR title
 * @param body Optional commit or PR body to check
 * @returns true if this is a revert commit
 */
export function isRevertCommit(title: string, body?: string): boolean {
  // Check title for standard GitHub revert format
  if (title.startsWith('Revert "')) {
    return true;
  }
  // Check body for git revert magic string
  if (body && /This reverts commit [a-f0-9]{7,40}/i.test(body)) {
    return true;
  }
  return false;
}

/**
 * Extracts the SHA of the reverted commit from a revert commit's body.
 * Git revert commits typically include "This reverts commit <sha>." in the body.
 *
 * @param body The commit body text
 * @returns The SHA (7-40 chars) if found, or null
 */
export function extractRevertedSha(body: string): string | null {
  const match = body.match(/This reverts commit ([a-f0-9]{7,40})/i);
  return match?.[1] ?? null;
}

/**
 * Extracts the original commit title from a revert commit's title.
 * Handles the format: Revert "original title" with optional PR suffix (#123).
 *
 * @param title The revert commit title
 * @returns The original title if extractable, or null
 */
export function extractRevertedTitle(title: string): string | null {
  // Match: Revert "..." with optional PR suffix (#123)
  // The greedy .+ correctly handles nested quotes (e.g., Revert "Revert "feat"")
  // because it consumes as much as possible while the final " is anchored to the
  // end of the string (before the optional PR suffix). This means for nested
  // reverts, .+ captures everything between the first " and the last ".
  const match = title.match(/^Revert "(.+)"(?:\s*\(#\d+\))?$/);
  return match?.[1] ?? null;
}

/**
 * Extracts the scope from a conventional commit title.
 * For example: "feat(api): add endpoint" returns "api"
 * Returns normalized scope (lowercase, dashes and underscores unified) or null if no scope found.
 */
export function extractScope(title: string): string | null {
  // Match conventional commit format: type(scope): message
  // Also handles breaking change indicator: type(scope)!: message
  const match = title.match(/^\w+\(([^)]+)\)!?:/);
  if (match && match[1]) {
    // Normalize: lowercase and replace dashes/underscores with a common separator
    return match[1].toLowerCase().replace(/[-_]/g, '-');
  }
  return null;
}

/**
 * Represents a single changelog entry item, which may have nested sub-items
 */
export interface ChangelogEntryItem {
  /** The main text of the changelog entry */
  text: string;
  /** Optional nested content (e.g., sub-bullets) to be indented under this entry */
  nestedContent?: string;
}

/**
 * Extracts the "Changelog Entry" section from a PR description and parses it into structured entries.
 * This allows PR authors to override the default changelog entry (which is the PR title)
 * with custom text that's more user-facing and detailed.
 *
 * Looks for a markdown heading (either ### or ##) with the text "Changelog Entry"
 * and extracts the content until the next heading of the same or higher level.
 *
 * Parsing rules:
 * - Multiple top-level bullets (-, *, +) become separate changelog entries
 * - Plain text (no bullets) becomes a single entry
 * - Nested bullets are preserved as nested content under their parent entry
 * - GitHub alerts (`> [!NOTE]` etc.) are release notes, not entries; see
 *   {@link extractReleaseNotes}
 * - Only content within the "Changelog Entry" section is included
 * - An HTML comment after the content ends the section
 *
 * @param prBody The PR description/body text
 * @returns Array of changelog entry items, or null if no "Changelog Entry" section is found
 */
export function extractChangelogEntry(
  prBody: string | null | undefined,
): ChangelogEntryItem[] | null {
  const contentTokens = getChangelogEntryTokens(prBody);
  return contentTokens ? parseTokensToEntries(contentTokens) : null;
}

/** Matches the first line of a GitHub alert blockquote, such as `[!NOTE]` */
const GITHUB_ALERT_PATTERN =
  /^\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\n|$)/i;

/**
 * Extracts the release notes from the "Changelog Entry" section of a PR
 * description. A release note is a top-level GitHub alert blockquote, such as
 * `> [!IMPORTANT]`. It belongs to the whole release, so it is placed under the
 * version heading as-is instead of as a list item: GitHub does not render
 * alerts inside lists.
 *
 * @param prBody The PR description/body text
 * @returns The markdown of each alert in order, possibly empty
 */
export function extractReleaseNotes(
  prBody: string | null | undefined,
): string[] {
  return (getChangelogEntryTokens(prBody) ?? [])
    .filter(
      (token): token is Tokens.Blockquote =>
        token.type === 'blockquote' && GITHUB_ALERT_PATTERN.test(token.text),
    )
    .map(token => token.raw.trim());
}

/**
 * Returns the tokens of the "Changelog Entry" section of a PR description, or
 * null if there is no such section or it is empty.
 */
function getChangelogEntryTokens(
  prBody: string | null | undefined,
): Token[] | null {
  if (!prBody) {
    return null;
  }

  // Use marked's lexer to properly parse the markdown
  const tokens = marked.lexer(prBody);

  // Find the "Changelog Entry" heading (level 2 or 3, case-insensitive)
  const headingIndex = tokens.findIndex(
    (t): t is Tokens.Heading =>
      t.type === 'heading' &&
      (t.depth === 2 || t.depth === 3) &&
      t.text.toLowerCase() === 'changelog entry',
  );

  if (headingIndex === -1) {
    return null;
  }

  // Collect tokens between this heading and the next heading of same or higher
  // level. An HTML comment after the content also ends the section: it marks
  // text that tools append to a PR body, such as a bot's footer. Comments
  // before the content, such as template hints, are skipped.
  const headingDepth = (tokens[headingIndex] as Tokens.Heading).depth;
  const contentTokens: Token[] = [];

  for (let i = headingIndex + 1; i < tokens.length; i++) {
    const token = tokens[i];
    if (
      token.type === 'heading' &&
      (token as Tokens.Heading).depth <= headingDepth
    ) {
      break;
    }
    if (token.type === 'html' && token.raw.trimStart().startsWith('<!--')) {
      if (contentTokens.some(t => t.type !== 'space')) {
        break;
      }
      continue;
    }
    contentTokens.push(token);
  }

  return contentTokens.length > 0 ? contentTokens : null;
}

/**
 * Renders a fenced code block token as indented markdown lines.
 * Each line (opening fence, content lines, closing fence) is prefixed with `indent`.
 */
function renderIndentedCodeBlock(
  codeToken: Tokens.Code,
  indent = '  ',
): string[] {
  const fence = codeToken.lang ? `\`\`\`${codeToken.lang}` : '```';
  const lines = [`${indent}${fence}`];
  for (const line of codeToken.text.split('\n')) {
    lines.push(`${indent}${line}`);
  }
  lines.push(`${indent}\`\`\``);
  return lines;
}

/**
 * Recursively extracts nested content from a list item's tokens.
 */
function extractNestedContent(tokens: Token[]): string {
  const nestedLines: string[] = [];

  for (const token of tokens) {
    if (token.type === 'list') {
      const listToken = token as Tokens.List;
      for (const item of listToken.items) {
        // Get the text of this nested item
        const itemText = getListItemText(item);
        nestedLines.push(`  - ${itemText}`);

        // Recursively get any deeper nested content
        const deeperNested = extractNestedContent(item.tokens);
        if (deeperNested) {
          // Indent deeper nested content further
          const indentedDeeper = deeperNested
            .split('\n')
            .map(line => '  ' + line)
            .join('\n');
          nestedLines.push(indentedDeeper);
        }
      }
    } else if (token.type === 'code') {
      // Preserve fenced code blocks (e.g., ```go ... ```) as nested content
      nestedLines.push(...renderIndentedCodeBlock(token as Tokens.Code));
    }
  }

  return nestedLines.join('\n');
}

/**
 * Gets the text content of a list item, excluding nested lists.
 */
function getListItemText(item: Tokens.ListItem): string {
  // The item.text contains the raw text, but we want just the first line
  // (before any nested lists)
  const firstToken = item.tokens.find(
    t => t.type === 'text' || t.type === 'paragraph',
  );
  if (firstToken && 'text' in firstToken) {
    return firstToken.text.split('\n')[0].trim();
  }
  return item.text.split('\n')[0].trim();
}

/**
 * Parses content tokens into structured changelog entries.
 */
function parseTokensToEntries(tokens: Token[]): ChangelogEntryItem[] | null {
  const entries: ChangelogEntryItem[] = [];

  for (const token of tokens) {
    if (token.type === 'list') {
      // Each top-level list item becomes a changelog entry
      const listToken = token as Tokens.List;
      for (const item of listToken.items) {
        const text = getListItemText(item);
        const nestedContent = extractNestedContent(item.tokens);

        entries.push({
          text,
          ...(nestedContent ? { nestedContent } : {}),
        });
      }
    } else if (token.type === 'paragraph') {
      // Paragraph text becomes a single entry
      // Join multiple lines with spaces to avoid broken markdown
      const paragraphToken = token as Tokens.Paragraph;
      const text = paragraphToken.text
        .split('\n')
        .map(line => line.trim())
        .filter(line => line.length > 0)
        .join(' ');

      if (text) {
        entries.push({ text });
      }
    } else if (token.type === 'code') {
      // Standalone code blocks become nested content on the previous entry,
      // or a new entry if there is no previous entry.
      // Indent with 2 spaces so the block nests properly under the list item
      // in the final markdown (consistent with extractNestedContent).
      const codeBlock = renderIndentedCodeBlock(token as Tokens.Code).join(
        '\n',
      );

      if (entries.length > 0) {
        // Attach to previous entry as nested content
        const prev = entries[entries.length - 1];
        prev.nestedContent = prev.nestedContent
          ? `${prev.nestedContent}\n${codeBlock}`
          : codeBlock;
      }
      // If no previous entry exists, skip the orphaned code block — a bare
      // code block without descriptive text isn't a meaningful changelog entry.
    } else if (token.type === 'html') {
      // HTML blocks (e.g., <img> tags from GitHub image uploads) become
      // nested content on the previous entry, similar to code blocks.
      // Indent every line with 2 spaces so multi-line HTML (e.g., <details>,
      // <table>) nests properly under the list item in the final markdown.
      const htmlContent = (token as Tokens.HTML).raw.trim();
      if (htmlContent && entries.length > 0) {
        const indented = htmlContent
          .split('\n')
          .map(line => `  ${line}`)
          .join('\n');
        const prev = entries[entries.length - 1];
        prev.nestedContent = prev.nestedContent
          ? `${prev.nestedContent}\n${indented}`
          : indented;
      }
      // If no previous entry exists, skip — an orphaned HTML block
      // without descriptive text isn't a meaningful changelog entry.
    }
  }

  return entries.length > 0 ? entries : null;
}

/**
 * Returns a changeset heading without trailing parenthetical content, such as
 * a date in `1.2.3 (2024-01-01)` or a label in `Unreleased (v1)`.
 */
function getChangesetName(title: string): string {
  return title.replace(/\(.*\)$/, '').trim();
}

/**
 * Extracts a specific changeset from a markdown document using the location info.
 *
 * @param markdown The full changelog markdown
 * @param location The changeset location
 * @returns The extracted changeset
 */
function extractChangeset(markdown: string, location: ChangesetLoc): Changeset {
  const bodyStart = location.startIndex + location.headingLength;
  const body = markdown.substring(bodyStart, location.endIndex).trim();
  const name = getChangesetName(location.title);
  const startLine = getLineNumber(markdown, location.startIndex);
  // endIndex points to the start of the next heading (or end of file).
  // We want the last line of the current section's content.
  const endLine = getLineNumber(
    markdown,
    Math.max(location.startIndex, location.endIndex - 1),
  );
  return { name, body, startLine, endLine };
}

/**
 * Locates a changeset section matching the predicate using marked tokenizer.
 * Supports both ATX-style (## Header) and Setext-style (Header\n---) headings.
 *
 * @param markdown The full changelog markdown
 * @param predicate A callback that takes the found title and returns true if match
 * @returns A ChangesetLoc object or null if not found
 */
function locateChangeset(
  markdown: string,
  predicate: (match: string) => boolean,
): ChangesetLoc | null {
  const tokens = marked.lexer(markdown);

  // Track position by accumulating raw lengths
  let pos = 0;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];

    if (token.type === 'heading' && token.depth === VERSION_HEADER_LEVEL) {
      const headingToken = token as Tokens.Heading;

      if (predicate(headingToken.text)) {
        // Find the end position (start of next same-level or higher heading)
        let endIndex = markdown.length;
        let searchPos = pos + headingToken.raw.length;

        for (let j = i + 1; j < tokens.length; j++) {
          const nextToken = tokens[j];
          if (
            nextToken.type === 'heading' &&
            (nextToken as Tokens.Heading).depth <= VERSION_HEADER_LEVEL
          ) {
            endIndex = searchPos;
            break;
          }
          searchPos += nextToken.raw.length;
        }

        // Detect setext-style headings (raw contains \n followed by dashes)
        const isSetext = /\n\s*-{2,}/.test(headingToken.raw);

        return {
          startIndex: pos,
          endIndex,
          title: headingToken.text,
          headingLength: headingToken.raw.length,
          isSetext,
        };
      }
    }

    pos += token.raw.length;
  }

  return null;
}

/**
 * Searches for a changeset within the given markdown
 *
 * We support two formats at the moment:
 *    ## 1.2.3
 * and
 *    1.2.3
 *    -----
 *
 * @param markdown The markdown containing the changeset
 * @param tag A git tag containing a version number
 * @param [fallbackToUnreleased=false] Whether to fallback to "unreleased" when
 *        tag is not found
 * @returns The changeset if found; otherwise null
 */
export function findChangeset(
  markdown: string,
  tag: string,
  fallbackToUnreleased = false,
): Changeset | null {
  const version = getVersion(tag);
  if (version === null) {
    return null;
  }

  let changesetLoc = locateChangeset(
    markdown,
    match => getVersion(match) === version,
  );
  if (!changesetLoc && fallbackToUnreleased) {
    changesetLoc = locateChangeset(
      markdown,
      match => getChangesetName(match) === DEFAULT_UNRELEASED_TITLE,
    );
  }

  return changesetLoc ? extractChangeset(markdown, changesetLoc) : null;
}

/**
 * Removes a given changeset from the provided markdown and returns the modified markdown
 * @param markdown The markdown containing the changeset
 * @param header The header of the changeset to-be-removed
 * @returns The markdown string without the changeset with the provided header
 */
export function removeChangeset(markdown: string, header: string): string {
  const location = locateChangeset(
    markdown,
    match => match === header || getChangesetName(match) === header,
  );
  if (!location) {
    return markdown;
  }

  return (
    markdown.slice(0, location.startIndex) + markdown.slice(location.endIndex)
  );
}

/**
 * Prepends a changeset to the provided markdown text and returns the result.
 * It tries to prepend before the first ever changeset header, to keep any
 * higher-level content intact and in order. If none found, then the changeset
 * is *appended* instead.
 *
 * @param markdown The markdown that will be prepended
 * @param changeset The changeset data to prepend to
 * @returns The markdown string with the changeset prepedend before the top-most
 *          existing changeset.
 */
export function prependChangeset(
  markdown: string,
  changeset: Changeset,
): string {
  // Try to locate the top-most non-empty header, no matter what is inside
  const firstHeading = locateChangeset(markdown, Boolean);
  const body = changeset.body || DEFAULT_CHANGESET_BODY;
  let header;
  if (firstHeading?.isSetext) {
    const underline = new Array(changeset.name.length + 1).join('-');
    header = `${changeset.name}\n${underline}`;
  } else {
    header = markdownHeader(VERSION_HEADER_LEVEL, changeset.name);
  }
  const newSection = `${header}\n\n${body}\n\n`;
  const startIdx = firstHeading?.startIndex ?? markdown.length;

  return markdown.slice(0, startIdx) + newSection + markdown.slice(startIdx);
}

/** GitHub logins credited for a changelog entry */
interface Credits {
  people: string[];
  bots: string[];
}

interface PullRequest {
  credits: Credits;
  number: string;
  hash: string;
  body: string;
  title: string;
  /** Whether this entry should be highlighted in output */
  highlight?: boolean;
  /** The pattern that matched this PR (for title stripping) */
  matchedPattern?: RegExp;
  /** Critical status retained before custom entries or prefix stripping. */
  importantTitle?: string;
  /** Condensed PR description used only as AI summary context. */
  description?: string;
}

/**
 * Normalizes a GitHub login for comparison. Some GitHub APIs return bot logins
 * with a `[bot]` suffix and others without it.
 */
function authorKey(login: string): string {
  return login.toLowerCase().replace(/\[bot\]$/, '');
}

/**
 * Lists the GitHub logins to credit for a changelog entry: the author first,
 * then co-authors, without duplicates or authors in `hide_authors`. Bots are
 * listed separately so that people can be credited first.
 *
 * @param author The PR or commit author login
 * @param authorIsBot Whether the author is a bot account
 * @param coAuthors Logins of commit authors and co-authors
 * @returns People and bots to credit, possibly empty
 */
function creditAuthors(
  author: string | undefined,
  authorIsBot = false,
  coAuthors: string[] = [],
): Credits {
  const hidden =
    getNormalizedReleaseConfig()?.changelog.hideAuthors ?? new Set<string>();
  const seen = new Set<string>();
  const credits: Credits = { people: [], bots: [] };
  for (const login of [author, ...coAuthors]) {
    if (!login) {
      continue;
    }
    const key = authorKey(login);
    if (seen.has(key) || hidden.has(key)) {
      continue;
    }
    seen.add(key);
    // Co-authors identify bots and AI agents by their `[bot]` login suffix
    if ((login === author && authorIsBot) || /\[bot\]$/i.test(login)) {
      credits.bots.push(login.replace(/\[bot\]$/i, ''));
    } else {
      credits.people.push(login);
    }
  }
  return credits;
}

/**
 * Creates PullRequest entries from raw commit info, handling custom changelog entries.
 * If the PR body contains a "Changelog Entry" section, each entry becomes a separate PR entry.
 * Otherwise, a single entry is created using the PR title.
 *
 * @param raw Raw commit/PR info
 * @param defaultTitle The default title to use if no custom entries (usually PR title)
 * @returns Array of PullRequest entries
 */
function createPREntriesFromRaw(
  raw: {
    author?: string;
    authorIsBot?: boolean;
    coAuthors?: string[];
    pr?: string;
    hash: string;
    prBody?: string | null;
    highlight?: boolean;
  },
  defaultTitle: string,
  important = false,
): PullRequest[] {
  const importantTitle =
    important || isImportantChangelogText(defaultTitle)
      ? defaultTitle
      : undefined;
  const customEntries = extractChangelogEntry(raw.prBody);
  const credits = creditAuthors(raw.author, raw.authorIsBot, raw.coAuthors);

  if (customEntries) {
    return customEntries.map(entry => ({
      credits,
      number: raw.pr ?? '',
      hash: raw.hash,
      body: entry.nestedContent ?? '',
      title: entry.text,
      highlight: raw.highlight,
      importantTitle,
    }));
  }

  return [
    {
      credits,
      number: raw.pr ?? '',
      hash: raw.hash,
      body: '',
      title: defaultTitle,
      highlight: raw.highlight,
      importantTitle,
      description: summaryDescription(raw.prBody),
    },
  ];
}

interface Commit {
  author?: string;
  authorIsBot?: boolean;
  coAuthors?: string[];
  hash: string;
  title: string;
  body: string;
  hasPRinTitle: boolean;
  pr: string | null;
  prTitle?: string | null;
  prBody?: string | null;
  labels: string[];
  category: string | null;
  /** Whether this entry should be highlighted in output */
  highlight?: boolean;
}

/**
 * Raw commit/PR info before categorization.
 * This is the input to the categorization step.
 */
interface RawCommitInfo {
  hash: string;
  title: string;
  body: string;
  author?: string;
  /** Whether the author is a bot account */
  authorIsBot?: boolean;
  /** GitHub logins credited after `author`, e.g. from `Co-authored-by` trailers */
  coAuthors?: string[];
  pr?: string;
  prTitle?: string;
  prBody?: string;
  labels: string[];
  /** Whether this entry should be highlighted in output */
  highlight?: boolean;
}

/**
 * Processes revert commits by canceling out revert/reverted pairs.
 *
 * When a revert commit and its target are both in the list, both are removed
 * (they cancel each other out). Commits are expected in newest-first order
 * (as returned by git log), and we process in that order to handle nested
 * reverts correctly:
 * - A: original commit (oldest)
 * - B: Revert A
 * - C: Revert B (Revert Revert A, newest)
 *
 * Processing newest first: C cancels B, leaving A in the changelog.
 *
 * Matching strategy:
 * 1. Primary: Match by SHA from "This reverts commit <sha>" in body
 * 2. Fallback: Match by title extracted from 'Revert "original title"'
 *
 * @param rawCommits Array of commits in newest-first order (git log order)
 * @returns Filtered array with canceled revert pairs removed
 */
export function processReverts(rawCommits: RawCommitInfo[]): RawCommitInfo[] {
  if (rawCommits.length === 0) {
    return [];
  }

  // Create a working set of commits (we'll remove canceled pairs)
  const remaining = new Set(rawCommits);

  // Build lookup maps for efficient matching
  // SHA map: hash -> commit (for SHA-based matching)
  const byHash = new Map<string, RawCommitInfo>();
  // Title map: effective title -> commit (for title-based fallback)
  // Use PR title if available, otherwise commit title
  const byTitle = new Map<string, RawCommitInfo>();

  for (const commit of rawCommits) {
    if (commit.hash) {
      byHash.set(commit.hash, commit);
    }
    const effectiveTitle = (commit.prTitle ?? commit.title).trim();
    // Only set if not already present (first commit with this title wins)
    if (!byTitle.has(effectiveTitle)) {
      byTitle.set(effectiveTitle, commit);
    }
  }

  // Process in original order (newest first).
  // This ensures the most recent revert is processed first, correctly handling
  // chains like: A -> Revert A -> Revert Revert A
  for (const commit of rawCommits) {
    // Skip if already removed
    if (!remaining.has(commit)) {
      continue;
    }

    const effectiveTitle = (commit.prTitle ?? commit.title).trim();
    const effectiveBody = commit.prBody ?? commit.body;

    if (!isRevertCommit(effectiveTitle, effectiveBody)) {
      continue;
    }

    // Try to find the reverted commit
    let revertedCommit: RawCommitInfo | undefined;

    // Strategy 1: Match by SHA from commit body
    const revertedSha = extractRevertedSha(effectiveBody);
    if (revertedSha) {
      // Try exact match first
      revertedCommit = byHash.get(revertedSha);
      if (!revertedCommit || !remaining.has(revertedCommit)) {
        // Try prefix match for abbreviated SHAs
        revertedCommit = undefined;
        for (const [hash, c] of byHash) {
          if (
            remaining.has(c) &&
            (hash.startsWith(revertedSha) || revertedSha.startsWith(hash))
          ) {
            revertedCommit = c;
            break;
          }
        }
      }
    }

    // Strategy 2: Fallback to title matching
    if (!revertedCommit || !remaining.has(revertedCommit)) {
      const revertedTitle = extractRevertedTitle(effectiveTitle);
      if (revertedTitle) {
        const candidate = byTitle.get(revertedTitle);
        if (candidate && remaining.has(candidate)) {
          revertedCommit = candidate;
        }
      }
    }

    // If we found the reverted commit and it's still in the remaining set,
    // remove both (they cancel each other out)
    if (revertedCommit && remaining.has(revertedCommit)) {
      remaining.delete(commit);
      remaining.delete(revertedCommit);
      logger.debug(
        `Revert cancellation: "${effectiveTitle}" cancels "${(revertedCommit.prTitle ?? revertedCommit.title).trim()}"`,
      );
    }
  }

  // Return commits in original order, filtered to only remaining ones
  return rawCommits.filter(commit => remaining.has(commit));
}

/**
 * Valid semver bump types for auto-versioning
 */
export type SemverBumpType = 'major' | 'minor' | 'patch';

/**
 * Release configuration structure matching GitHub's release.yml format
 */
export interface ReleaseConfigCategory {
  title: string;
  labels?: string[];
  commit_patterns?: string[];
  /** Semver bump type when commits match this category (for auto-versioning) */
  semver?: SemverBumpType;
  exclude?: {
    labels?: string[];
    authors?: string[];
  };
}

export interface ReleaseConfig {
  changelog?: {
    exclude?: {
      labels?: string[];
      authors?: string[];
    };
    /** Authors never credited in entries. Their PRs are still included. */
    hide_authors?: string[];
    categories?: ReleaseConfigCategory[];
  };
}

/**
 * Default release configuration based on conventional commits
 * Used when .github/release.yml doesn't exist
 *
 * Patterns use named capture groups for title stripping:
 * - (?<type>...) - The prefix to strip from changelog entries
 * - (?<scope>...) - The scope to preserve when not under a scope header
 */
export const DEFAULT_RELEASE_CONFIG: ReleaseConfig = {
  changelog: {
    exclude: {
      labels: ['skip-changelog'],
    },
    categories: [
      {
        title: 'Breaking Changes 🛠',
        commit_patterns: ['^(?<type>\\w+(?:\\((?<scope>[^)]+)\\))?!:\\s*)'],
        semver: 'major',
      },
      {
        title: 'Security 🔒',
        commit_patterns: [
          '^(?<type>security(?:\\((?<scope>[^)]+)\\))?!?:\\s*)',
        ],
        semver: 'patch',
      },
      {
        title: 'New Features ✨',
        commit_patterns: ['^(?<type>feat(?:\\((?<scope>[^)]+)\\))?!?:\\s*)'],
        semver: 'minor',
      },
      {
        title: 'Bug Fixes 🐛',
        commit_patterns: [
          '^(?<type>fix(?:\\((?<scope>[^)]+)\\))?!?:\\s*)',
          // Standalone reverts (where original isn't in changelog) are treated as bug fixes
          // No <type> capture group - we want to keep the full "Revert ..." title
          '^Revert "',
        ],
        semver: 'patch',
      },
      {
        title: 'Documentation 📚',
        commit_patterns: ['^(?<type>docs?(?:\\((?<scope>[^)]+)\\))?!?:\\s*)'],
        semver: 'patch',
      },
      {
        title: 'Internal Changes 🔧',
        commit_patterns: [
          '^(?<type>(?:build|refactor|meta|chore|ci|ref|perf|tests?|style)(?:\\((?<scope>[^)]+)\\))?!?:\\s*)',
        ],
        semver: 'patch',
      },
    ],
  },
};

/**
 * Normalized release config with Sets for efficient lookups
 * All fields are non-optional - use empty sets/arrays when not present
 */
export interface NormalizedReleaseConfig {
  changelog: {
    exclude: {
      labels: Set<string>;
      authors: Set<string>;
    };
    /** Normalized logins (see `authorKey`) never credited in entries */
    hideAuthors: Set<string>;
    categories: NormalizedCategory[];
  };
}

export interface NormalizedCategory {
  title: string;
  labels: string[];
  commitLogPatterns: RegExp[];
  /** Semver bump type when commits match this category (for auto-versioning) */
  semver?: SemverBumpType;
  exclude: {
    labels: Set<string>;
    authors: Set<string>;
  };
}

type CategoryWithPRs = {
  title: string;
  scopeGroups: Map<string | null, PullRequest[]>;
};

/** Result of reading release config, including whether it's a custom config */
export interface ReleaseConfigResult {
  config: ReleaseConfig;
  /** True if a custom .github/release.yml was loaded (not using defaults) */
  isCustomConfig: boolean;
}

/**
 * Reads and parses .github/release.yml from the repository root
 * @returns Parsed release configuration with metadata about source
 */
export function readReleaseConfig(): ReleaseConfigResult {
  const configFileDir = getConfigFileDir();
  if (!configFileDir) {
    return { config: DEFAULT_RELEASE_CONFIG, isCustomConfig: false };
  }

  const releaseConfigPath = join(configFileDir, '.github', 'release.yml');
  try {
    const fileContents = readFileSync(releaseConfigPath, 'utf8');
    const config = load(fileContents) as ReleaseConfig;
    return { config, isCustomConfig: true };
  } catch (error: any) {
    if (error.code === 'ENOENT') {
      // File doesn't exist, return default config
      return { config: DEFAULT_RELEASE_CONFIG, isCustomConfig: false };
    }
    logger.warn(
      `Failed to read release config from ${releaseConfigPath}:`,
      error,
    );
    return { config: DEFAULT_RELEASE_CONFIG, isCustomConfig: false };
  }
}

/**
 * Normalizes the release config by converting arrays to Sets and compiling regex patterns.
 *
 * @param config The raw release configuration
 */
export function normalizeReleaseConfig(
  config: ReleaseConfig,
): NormalizedReleaseConfig | null {
  if (!config?.changelog) {
    return null;
  }

  const normalized: NormalizedReleaseConfig = {
    changelog: {
      exclude: {
        labels: new Set<string>(),
        authors: new Set<string>(),
      },
      hideAuthors: new Set(
        (config.changelog.hide_authors ?? []).map(authorKey),
      ),
      categories: [],
    },
  };

  if (config.changelog.exclude) {
    if (
      config.changelog.exclude.labels &&
      config.changelog.exclude.labels.length > 0
    ) {
      normalized.changelog.exclude.labels = new Set(
        config.changelog.exclude.labels,
      );
    }
    if (
      config.changelog.exclude.authors &&
      config.changelog.exclude.authors.length > 0
    ) {
      normalized.changelog.exclude.authors = new Set(
        config.changelog.exclude.authors,
      );
    }
  }

  if (Array.isArray(config.changelog.categories)) {
    normalized.changelog.categories = config.changelog.categories.map(
      category => {
        const normalizedCategory: NormalizedCategory = {
          title: category.title,
          labels:
            category.labels && category.labels.length > 0
              ? category.labels
              : [],
          commitLogPatterns: (category.commit_patterns || [])
            .map(pattern => {
              try {
                return new RegExp(pattern, 'i');
              } catch {
                logger.warn(
                  `Invalid regex pattern in release config: ${pattern}`,
                );
                return null;
              }
            })
            .filter((r): r is RegExp => r !== null),
          semver: category.semver,
          exclude: {
            labels: new Set<string>(),
            authors: new Set<string>(),
          },
        };

        if (category.exclude) {
          if (category.exclude.labels && category.exclude.labels.length > 0) {
            normalizedCategory.exclude.labels = new Set(
              category.exclude.labels,
            );
          }
          if (category.exclude.authors && category.exclude.authors.length > 0) {
            normalizedCategory.exclude.authors = new Set(
              category.exclude.authors,
            );
          }
        }

        return normalizedCategory;
      },
    );
  }

  return normalized;
}

// Memoization cache for getNormalizedReleaseConfig
let releaseConfigCache: NormalizedReleaseConfig | null | undefined;

/**
 * Clears the release config cache. Primarily used for testing.
 */
export function clearReleaseConfigCache(): void {
  releaseConfigCache = undefined;
}

/**
 * Reads, normalizes, and caches the release configuration.
 * Warns once if a custom config has categories without semver fields.
 *
 * @returns Normalized release configuration, or null if invalid
 */
export function getNormalizedReleaseConfig(): NormalizedReleaseConfig | null {
  if (releaseConfigCache !== undefined) {
    return releaseConfigCache;
  }

  const { config, isCustomConfig } = readReleaseConfig();
  const normalized = normalizeReleaseConfig(config);

  // Warn about missing semver fields in custom configs
  if (isCustomConfig && normalized) {
    const categoriesWithoutSemver = normalized.changelog.categories
      .filter(cat => !cat.semver)
      .map(cat => cat.title);

    if (categoriesWithoutSemver.length > 0) {
      logger.warn(
        `The following changelog categories have no 'semver' field and won't contribute to ` +
          `version bump detection: ${categoriesWithoutSemver.map(t => `"${t}"`).join(', ')}. ` +
          `See: https://craft.sentry.dev/changelogs/#categories`,
      );
    }
  }

  releaseConfigCache = normalized;
  return normalized;
}

/**
 * Checks if a PR should be excluded globally based on:
 * 1. The #skip-changelog magic word in the body (commit body or PR body)
 * 2. Excluded labels from release config
 * 3. Excluded authors from release config
 *
 * @param labels Set of labels on the PR
 * @param author Author of the PR
 * @param config Normalized release config
 * @param body Optional body text to check for magic word
 * @returns true if the PR should be excluded
 */
export function shouldExcludePR(
  labels: Set<string>,
  author: string | undefined,
  config: NormalizedReleaseConfig | null,
  body?: string,
): boolean {
  // Check for magic word in body
  if (hasSkipChangelogMagicWord(body)) {
    return true;
  }

  if (!config?.changelog) {
    return false;
  }

  const { exclude } = config.changelog;

  for (const excludeLabel of exclude.labels) {
    if (labels.has(excludeLabel)) {
      return true;
    }
  }

  if (author && exclude.authors.has(author)) {
    return true;
  }

  return false;
}

/**
 * Checks if the current PR should be skipped from the changelog entirely.
 * Convenience wrapper around shouldExcludePR that loads config automatically.
 *
 * @param prInfo The current PR info
 * @returns true if the PR should be skipped
 */
export function shouldSkipCurrentPR(prInfo: CurrentPRInfo): boolean {
  const releaseConfig = getNormalizedReleaseConfig();
  const labels = new Set(prInfo.labels);

  return shouldExcludePR(labels, prInfo.author, releaseConfig, prInfo.body);
}

/**
 * Determines the version bump type for a PR based on its labels and title.
 * This is used to determine the release version even for PRs that are
 * excluded from the changelog (e.g., via #skip-changelog).
 *
 * @param prInfo The current PR info
 * @returns The bump type (major, minor, patch) or null if no match
 */
export function getBumpTypeForPR(prInfo: CurrentPRInfo): BumpType | null {
  const releaseConfig = getNormalizedReleaseConfig();
  const labels = new Set(prInfo.labels);

  const match = matchCommitToCategory(
    labels,
    prInfo.author,
    prInfo.title.trim(),
    releaseConfig,
  );

  return match?.category.semver ?? null;
}

/**
 * Checks if a category excludes the given PR based on labels and author
 */
export function isCategoryExcluded(
  category: NormalizedCategory,
  labels: Set<string>,
  author: string | undefined,
): boolean {
  if (labels.size > 0) {
    for (const excludeLabel of category.exclude.labels) {
      if (labels.has(excludeLabel)) {
        return true;
      }
    }
  }

  if (author && category.exclude.authors.has(author)) {
    return true;
  }

  return false;
}

/**
 * Result of matching a commit to a category.
 */
export interface CategoryMatchResult {
  category: NormalizedCategory;
  /** The pattern that matched (only set when matched via commit_patterns) */
  matchedPattern?: RegExp;
}

/**
 * Matches a PR's labels or commit title to a category from release config.
 * Labels take precedence over commit log pattern matching.
 * Category-level exclusions are checked here - they exclude the PR from matching this specific category,
 * allowing it to potentially match other categories or fall through to "Other"
 * @returns The matched category and pattern, or null if no match or excluded from all categories
 */
export function matchCommitToCategory(
  labels: Set<string>,
  author: string | undefined,
  title: string,
  config: NormalizedReleaseConfig | null,
): CategoryMatchResult | null {
  if (!config?.changelog || config.changelog.categories.length === 0) {
    return null;
  }

  const regularCategories: NormalizedCategory[] = [];
  let wildcardCategory: NormalizedCategory | null = null;

  for (const category of config.changelog.categories) {
    // A category is valid if it has labels OR commit_patterns
    if (
      category.labels.length === 0 &&
      category.commitLogPatterns.length === 0
    ) {
      continue;
    }

    if (category.labels.includes('*')) {
      wildcardCategory = category;
      continue;
    }

    regularCategories.push(category);
  }

  // First pass: try label matching (skip if no labels)
  // Label matches don't return a pattern (no stripping for label-based categorization)
  if (labels.size > 0) {
    for (const category of regularCategories) {
      const matchesCategory = category.labels.some(label => labels.has(label));
      if (matchesCategory && !isCategoryExcluded(category, labels, author)) {
        return { category };
      }
    }
  }

  // Second pass: try commit_patterns matching
  // Return the matched pattern for title stripping
  for (const category of regularCategories) {
    for (const pattern of category.commitLogPatterns) {
      if (pattern.test(title)) {
        if (!isCategoryExcluded(category, labels, author)) {
          return { category, matchedPattern: pattern };
        }
        break; // This category is excluded, try next category
      }
    }
  }

  if (wildcardCategory) {
    if (isCategoryExcluded(wildcardCategory, labels, author)) {
      return null;
    }
    return { category: wildcardCategory };
  }

  return null;
}

// This is set to 8 since GitHub and GitLab prefer that over the default 7 to
// avoid collisions.
const SHORT_SHA_LENGTH = 8;

interface ChangelogEntry {
  title: string;
  credits: Credits;
  prNumber?: string;
  hash: string;
  body?: string;
  /** Base URL for the repository, e.g. https://github.com/owner/repo */
  repoUrl: string;
  /** Whether this entry should be highlighted (rendered as blockquote) */
  highlight?: boolean;
}

/**
 * Strips the conventional commit type prefix from a title using named capture groups.
 *
 * Named groups in the pattern control stripping behavior:
 * - `(?<type>...)` - The type prefix to strip (e.g., `feat(scope):`)
 * - `(?<scope>...)` - Scope to preserve when not under a scope header
 *
 * @param title The original PR/commit title
 * @param pattern The matched pattern (may contain named groups)
 * @param preserveScope Whether to preserve the scope in the output
 * @returns The stripped title, or the original if no stripping applies
 */
export function stripTitle(
  title: string,
  pattern: RegExp | undefined,
  preserveScope: boolean,
): string {
  if (!pattern) return title;

  const match = pattern.exec(title);
  if (!match?.groups?.type) return title;

  const remainder = title.slice(match.groups.type.length);
  if (!remainder) return title; // Don't strip if nothing remains

  const capitalized = remainder.charAt(0).toUpperCase() + remainder.slice(1);

  if (preserveScope && match.groups.scope) {
    return `(${match.groups.scope}) ${capitalized}`;
  }

  return capitalized;
}

/**
 * Formats a single changelog entry with consistent full markdown link format.
 * Format: `- Title by @author in [#123](pr-url)` or `- Title in [abcdef12](commit-url)`
 * Several authors render as `@a and @b`, `@a, @b and @c`, or `@a, @b and 2 others`.
 * Bots follow people, as in `@a with @some-bot`. A bot that is the only
 * credited author renders on its own, as in `by @dependabot`.
 * When highlight is true, the entry is prefixed with `> ` (blockquote).
 * When disableMentions is true, uses `**author**` instead of `@author` to avoid pinging.
 * When disablePRLinks is true, uses plain `#123` instead of markdown links to avoid cross-references.
 */
function formatChangelogEntry(
  entry: ChangelogEntry,
  disableMentions = false,
  disablePRLinks = false,
): string {
  let title = entry.title;

  // Strip PR number suffix like "(#123)" since we add the link separately
  if (entry.prNumber) {
    const prSuffix = `(#${entry.prNumber})`;
    if (title.endsWith(prSuffix)) {
      title = title.slice(0, -prSuffix.length).trimEnd();
    }
  }
  title = escapeLeadingUnderscores(title);

  let text = `- ${title}`;

  // Format author reference: use bold instead of @ mention when disableMentions is true
  const formatAuthors = (authors: string[]): string | undefined => {
    const refs = authors.map(author =>
      disableMentions ? `**${author}**` : `@${author}`,
    );
    const shown =
      refs.length > MAX_CREDITED_AUTHORS
        ? [
            ...refs.slice(0, MAX_CREDITED_AUTHORS - 1),
            `${refs.length - MAX_CREDITED_AUTHORS + 1} others`,
          ]
        : refs;
    return shown.length > 1
      ? `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}`
      : shown[0];
  };
  const peopleRef = formatAuthors(entry.credits.people);
  const botsRef = formatAuthors(entry.credits.bots);
  const authorRef =
    peopleRef && botsRef
      ? `${peopleRef} with ${botsRef}`
      : peopleRef || botsRef;

  if (entry.prNumber) {
    // Format PR reference: use backticks to prevent GitHub auto-linking when disablePRLinks is true
    const prRef = disablePRLinks
      ? `\`#${entry.prNumber}\``
      : `[#${entry.prNumber}](${entry.repoUrl}/pull/${entry.prNumber})`;
    if (authorRef) {
      text += ` by ${authorRef} in ${prRef}`;
    } else {
      text += ` in ${prRef}`;
    }
  } else {
    // Commits without PRs: link to commit
    const shortHash = entry.hash.slice(0, SHORT_SHA_LENGTH);
    const commitLink = `${entry.repoUrl}/commit/${entry.hash}`;
    if (authorRef) {
      text += ` by ${authorRef} in [${shortHash}](${commitLink})`;
    } else {
      text += ` in [${shortHash}](${commitLink})`;
    }
  }

  // Only curated changelog entries carry nested body content.
  if (entry.body?.trim()) {
    // Preserve indentation from the structured entry parser.
    for (const line of entry.body.split('\n')) text += `\n${line}`;
  }

  // Apply blockquote highlighting if requested
  if (entry.highlight) {
    text = text
      .split('\n')
      .map(line => `> ${line}`)
      .join('\n');
  }

  return text;
}

/**
 * Result of changelog generation, includes both the formatted changelog
 * and the determined version bump type based on commit categories.
 */
export interface ChangelogResult {
  /** The formatted changelog string */
  changelog: string;
  /** The highest version bump type found, or null if no commits matched categories with semver */
  bumpType: BumpType | null;
  /** Number of commits analyzed */
  totalCommits: number;
  /** Number of commits that matched a category with a semver field */
  matchedCommitsWithSemver: number;
  /** Whether the current PR was skipped (only set when using --pr flag) */
  prSkipped?: boolean;
  /**
   * Whether the current PR changes no files in the active workspace, so it
   * won't be listed in that workspace's changelog (only set when using --pr
   * flag with a workspace selected)
   */
  prOutsideWorkspace?: boolean;
  /**
   * The current PR's own entry, rendered without the rest of the changelog
   * (only set when using --pr flag)
   */
  prEntry?: string;
}

/**
 * Raw changelog data before serialization to markdown.
 * This intermediate representation allows manipulation of entries
 * before final formatting.
 */
export interface RawChangelogData {
  /** Categories with their PR entries, keyed by category title */
  categories: Map<string, CategoryWithPRs>;
  /** Commits that didn't match any category */
  leftovers: Commit[];
  /** GitHub alerts from PR descriptions, placed above every category */
  releaseNotes: string[];
  /** Release config for serialization */
  releaseConfig: NormalizedReleaseConfig | null;
}

/**
 * Statistics from changelog generation, used for auto-versioning.
 */
interface ChangelogStats {
  /** The highest version bump type found */
  bumpType: BumpType | null;
  /** Number of commits analyzed */
  totalCommits: number;
  /** Number of commits that matched a category with a semver field */
  matchedCommitsWithSemver: number;
}

/**
 * Result from raw changelog generation, includes both data and stats.
 */
interface RawChangelogResult {
  data: RawChangelogData;
  stats: ChangelogStats;
}

// Memoization cache for generateChangesetFromGit
// Caches promises to coalesce concurrent calls with the same arguments
let changesetCache = new WeakMap<
  SimpleGit,
  Map<string, Promise<ChangelogResult>>
>();
let rawChangesetCache = new WeakMap<
  SimpleGit,
  Map<string, Promise<RawChangelogResult>>
>();

function getChangesetCacheKey(
  rev: string,
  maxLeftovers: number,
  summarize: boolean,
  until: string | undefined,
): string {
  return JSON.stringify([
    getActiveWorkspace(),
    rev,
    maxLeftovers,
    summarize,
    until,
  ]);
}

/**
 * Clears the memoization cache for generateChangesetFromGit.
 * Primarily used for testing.
 */
export function clearChangesetCache(): void {
  changesetCache = new WeakMap();
  rawChangesetCache = new WeakMap();
}

export async function generateChangesetFromGit(
  git: SimpleGit,
  rev: string,
  maxLeftovers: number = MAX_LEFTOVERS,
  summarize = true,
  until?: string,
): Promise<ChangelogResult> {
  const cacheKey = getChangesetCacheKey(rev, maxLeftovers, summarize, until);
  let cache = changesetCache.get(git);
  if (!cache) {
    cache = new Map();
    changesetCache.set(git, cache);
  }

  // Return cached promise if available (coalesces concurrent calls)
  const cached = cache.get(cacheKey);
  if (cached) {
    return cached;
  }

  // Create and cache the promise
  const promise = generateChangesetFromGitImpl(
    git,
    rev,
    maxLeftovers,
    summarize,
    until,
  );
  cache.set(cacheKey, promise);

  return promise;
}

/**
 * Generates a changelog preview for a PR, showing how it will appear in the changelog.
 * This function:
 * 1. Fetches PR info from GitHub API (including base branch)
 * 2. Fetches all commit/PR info up to base branch
 * 3. Adds the current PR to the list with highlight flag
 * 4. Runs categorization on the combined list
 * 5. Serializes to markdown
 *
 * @param git Local git client
 * @param rev Base revision (tag or SHA) to generate changelog from
 * @param currentPRNumber PR number to fetch from GitHub and include (highlighted)
 * @returns The changelog result with formatted markdown
 */
export async function generateChangelogWithHighlight(
  git: SimpleGit,
  rev: string,
  currentPRNumber: number,
): Promise<ChangelogResult> {
  // Step 1: Fetch PR info from GitHub
  const prInfo = await fetchPRInfo(currentPRNumber);

  // Step 2: Calculate bump type for this specific PR (used for both skipped and non-skipped PRs)
  const prBumpType = getBumpTypeForPR(prInfo);

  // Step 3: With a workspace selected, apply the same path rules as the
  // workspace's release changelog. A PR outside the workspace neither appears
  // in its changelog nor bumps its version.
  const belongsToWorkspace = await getWorkspaceChangeFilter();
  if (
    belongsToWorkspace &&
    !belongsToWorkspace(await fetchPRFiles(currentPRNumber)) &&
    !hasIncludedLabel(prInfo.labels, getChangelogConfig().includeLabels)
  ) {
    return {
      changelog: '',
      bumpType: null,
      totalCommits: 0,
      matchedCommitsWithSemver: 0,
      prSkipped: false,
      prOutsideWorkspace: true,
    };
  }

  // Step 3b: Check if PR should be skipped - bypass changelog generation but still return bump type
  if (shouldSkipCurrentPR(prInfo)) {
    return {
      changelog: '',
      bumpType: prBumpType,
      totalCommits: 1,
      matchedCommitsWithSemver: prBumpType ? 1 : 0,
      prSkipped: true,
    };
  }

  // Step 4: Fetch the base branch to get current state. A checkout without
  // credentials, as with `persist-credentials: false` on a private repo, cannot
  // fetch, but a full checkout already has the base branch.
  const baseRef = `origin/${prInfo.baseRef}`;
  try {
    await git.fetch('origin', prInfo.baseRef);
  } catch (error) {
    const localBase = await git
      .revparse(['--verify', '--quiet', `refs/remotes/${baseRef}`])
      .catch(() => '');
    if (!localBase) {
      throw error;
    }
    logger.warn(
      `Cannot fetch "${prInfo.baseRef}" from origin, using the local "${baseRef}": ${error}`,
    );
  }
  logger.debug(`Using PR base branch "${prInfo.baseRef}" for changelog`);

  // Step 5: Fetch raw commit info up to base branch
  const rawCommits = await fetchRawCommitInfo(git, rev, baseRef);

  // Step 6: Build combined commit list with current PR highlighted at the beginning.
  // Filter out the current PR from git history if already merged - this ensures we use
  // the freshly-fetched PR data (with highlight) instead of potentially stale data
  // from git history (e.g., if PR title was edited after merge).
  const currentPRStr = String(currentPRNumber);
  const allCommits: RawCommitInfo[] = [
    {
      hash: prInfo.headSha,
      title: prInfo.title.trim(),
      body: prInfo.body,
      author: prInfo.author,
      authorIsBot: prInfo.authorIsBot,
      coAuthors: (await fetchPRCoAuthors([currentPRStr]))[currentPRStr],
      pr: currentPRStr,
      prTitle: prInfo.title,
      prBody: prInfo.body,
      labels: prInfo.labels,
      highlight: true,
    },
  ];
  for (const commit of rawCommits) {
    if (commit.pr !== currentPRStr) {
      allCommits.push(commit);
    }
  }

  // Step 7: Process reverts - cancel out revert/reverted pairs
  const filteredCommits = processReverts(allCommits);

  // Step 8: Check if current PR was cancelled by revert processing
  const currentPRSurvived = filteredCommits.some(c => c.highlight);

  // Step 9: Run categorization on filtered list
  const { data: rawData, stats } = categorizeCommits(filteredCommits);

  // Step 10: Serialize to markdown (disable mentions and PR links to avoid pinging/cross-referencing in PR preview comments)
  const changelog = await serializeChangelog(
    rawData,
    MAX_LEFTOVERS,
    true,
    true,
  );

  // The PR's entry on its own, for previews that span several changelogs
  const prEntry = currentPRSurvived
    ? await serializeChangelog(
        categorizeCommits(filteredCommits.filter(c => c.highlight)).data,
        MAX_LEFTOVERS,
        true,
        true,
        false,
      )
    : '';

  // Determine bump type:
  // - If current PR survived revert processing, use its specific bump type (PR 676 fix)
  //   This shows "what is this PR's contribution to the version bump"
  // - If current PR was cancelled (it's a revert that cancelled another commit),
  //   show the remaining commits' aggregated bump type (the net effect on the release)
  const bumpType = currentPRSurvived ? prBumpType : stats.bumpType;

  return {
    changelog,
    prSkipped: false,
    prEntry,
    bumpType,
    totalCommits: stats.totalCommits,
    matchedCommitsWithSemver: stats.matchedCommitsWithSemver,
  };
}

/** Whether a PR has one of the workspace's `changelog.includeLabels` */
function hasIncludedLabel(labels: string[], includeLabels: string[]): boolean {
  return labels.some(label => includeLabels.includes(label));
}

/**
 * Fetches raw commit/PR info from git history and GitHub.
 * This is the first step - just gathering data, no categorization.
 *
 * @param git Local git client
 * @param rev Base revision (tag or SHA) to start from
 * @param until Optional end revision (defaults to HEAD)
 * @returns Array of raw commit info
 */
async function fetchRawCommitInfo(
  git: SimpleGit,
  rev: string,
  until?: string,
): Promise<RawCommitInfo[]> {
  // Early filter: skip commits with magic word in commit body (optimization to avoid GitHub API calls)
  const gitCommits = (await getChangesSince(git, rev, until)).filter(
    ({ body }) => !hasSkipChangelogMagicWord(body),
  );

  const githubCommits = await getPRAndLabelsFromCommit(
    gitCommits.map(({ hash }) => hash),
  );

  // Build commit list with deduplication by PR number in a single pass.
  // Keep first occurrence (newest commit since git log is newest-first).
  // This handles:
  // 1. Rebase-merge workflows where multiple commits share the same PR number
  // 2. Already-merged PRs that appear in git history when generating previews
  // Note: PR body magic word check is handled by shouldExcludePR in categorizeCommits
  const seenPRs = new Map<string, RawCommitInfo>();
  const result: RawCommitInfo[] = [];

  for (const gitCommit of gitCommits) {
    const githubCommit = githubCommits[gitCommit.hash];
    if (
      gitCommit.outsideWorkspace &&
      !hasIncludedLabel(
        githubCommit?.labels ?? [],
        getChangelogConfig().includeLabels,
      )
    ) {
      continue;
    }
    const pr = githubCommit?.pr ?? gitCommit.pr ?? undefined;

    // Deduplicate by PR number, but keep all commits without PR association.
    // Co-authors of every commit in the PR are credited on the kept entry.
    const seen = pr ? seenPRs.get(pr) : undefined;
    if (seen) {
      seen.coAuthors = [
        ...(seen.coAuthors ?? []),
        ...(githubCommit?.coAuthors ?? []),
      ];
      continue;
    }

    const commit: RawCommitInfo = {
      hash: gitCommit.hash,
      title: gitCommit.title,
      body: gitCommit.body,
      author: githubCommit?.author,
      authorIsBot: githubCommit?.authorIsBot,
      coAuthors: githubCommit?.coAuthors,
      pr,
      prTitle: githubCommit?.prTitle ?? undefined,
      prBody: githubCommit?.prBody ?? undefined,
      labels: githubCommit?.labels ?? [],
    };
    if (pr) {
      seenPRs.set(pr, commit);
    }
    result.push(commit);
  }

  // A squash merge can drop the `Co-authored-by` trailers of the PR commits,
  // for example when the merge message is cleared. Read them from the PR.
  // GraphQL returns PR numbers as numbers despite the `string` type, so
  // compare them as strings.
  const withoutCoAuthors = [...seenPRs.values()].filter(
    commit => !commit.coAuthors?.length,
  );
  const prCoAuthors = await fetchPRCoAuthors(
    withoutCoAuthors.map(commit => String(commit.pr)),
  );
  for (const commit of withoutCoAuthors) {
    commit.coAuthors = prCoAuthors[String(commit.pr)] ?? commit.coAuthors;
  }

  return result;
}

/**
 * Categorizes raw commits into changelog structure.
 * This is the second step - grouping by category and scope.
 *
 * @param rawCommits Array of raw commit info to categorize
 * @returns Categorized changelog data and stats
 */
function categorizeCommits(rawCommits: RawCommitInfo[]): RawChangelogResult {
  const releaseConfig = getNormalizedReleaseConfig();

  const categories = new Map<string, CategoryWithPRs>();
  const leftovers: Commit[] = [];
  const releaseNotes: string[] = [];
  const missing: RawCommitInfo[] = [];

  // Track bump type for auto-versioning (lower priority value = higher bump)
  let bumpPriority: number | null = null;
  let matchedCommitsWithSemver = 0;

  for (const raw of rawCommits) {
    const labels = new Set(raw.labels);
    // Use PR body if available, otherwise use commit body for skip-changelog check
    const bodyToCheck = raw.prBody ?? raw.body;

    if (shouldExcludePR(labels, raw.author, releaseConfig, bodyToCheck)) {
      continue;
    }
    releaseNotes.push(...extractReleaseNotes(raw.prBody));

    // Use PR title if available, otherwise use commit title for pattern matching
    const titleForMatching = (raw.prTitle ?? raw.title).trim();
    const match = matchCommitToCategory(
      labels,
      raw.author,
      titleForMatching,
      releaseConfig,
    );
    const matchedCategory = match?.category ?? null;
    const matchedPattern = match?.matchedPattern;
    const categoryTitle = matchedCategory?.title ?? null;

    // Track bump type if category has semver field
    if (matchedCategory?.semver) {
      const priority = BUMP_TYPES.get(matchedCategory.semver);
      if (priority !== undefined) {
        matchedCommitsWithSemver++;
        bumpPriority = Math.min(bumpPriority ?? priority, priority);
      }
    }

    // Track commits not found on GitHub (for warning)
    if (!raw.pr && raw.hash) {
      missing.push(raw);
    }

    if (!categoryTitle) {
      // No category match - goes to leftovers
      leftovers.push({
        author: raw.author,
        authorIsBot: raw.authorIsBot,
        coAuthors: raw.coAuthors,
        hash: raw.hash,
        title: raw.title,
        body: raw.body,
        hasPRinTitle: Boolean(raw.pr),
        pr: raw.pr ?? null,
        prTitle: raw.prTitle ?? null,
        prBody: raw.prBody ?? null,
        labels: raw.labels,
        category: categoryTitle,
        highlight: raw.highlight,
      });
    } else {
      // Has category and PR - add to category
      let category = categories.get(categoryTitle);
      if (!category) {
        category = {
          title: categoryTitle,
          scopeGroups: new Map<string | null, PullRequest[]>(),
        };
        categories.set(categoryTitle, category);
      }

      const prTitle = (raw.prTitle ?? raw.title).trim();
      const scope = extractScope(prTitle);

      let scopeGroup = category.scopeGroups.get(scope);
      if (!scopeGroup) {
        scopeGroup = [];
        category.scopeGroups.set(scope, scopeGroup);
      }

      // Create PR entries (handles custom changelog entries if present)
      const prEntries = createPREntriesFromRaw(
        raw,
        prTitle,
        matchedCategory?.semver === 'major' ||
          /\bsecurity\b/i.test(categoryTitle),
      );
      // Add matched pattern to each entry for title stripping
      for (const entry of prEntries) {
        entry.matchedPattern = matchedPattern;
      }
      scopeGroup.push(...prEntries);
    }
  }

  // Convert priority back to bump type
  let bumpType: BumpType | null = null;
  if (bumpPriority !== null) {
    for (const [type, priority] of BUMP_TYPES) {
      if (priority === bumpPriority) {
        bumpType = type;
        break;
      }
    }
  }

  if (missing.length > 0) {
    logger.warn(
      'The following commits were not found on GitHub:',
      missing.map(c => `${c.hash.slice(0, 8)} ${c.title}`),
    );
  }

  return {
    data: {
      categories,
      leftovers,
      releaseNotes,
      releaseConfig,
    },
    stats: {
      bumpType,
      totalCommits: rawCommits.length,
      matchedCommitsWithSemver,
    },
  };
}

/**
 * Generates raw changelog data from git history.
 * Convenience function that fetches commits and categorizes them.
 *
 * @param git Local git client
 * @param rev Base revision (tag or SHA) to generate changelog from
 * @param until Optional end revision (defaults to HEAD)
 * @returns Raw changelog data structure
 */
async function generateRawChangelog(
  git: SimpleGit,
  rev: string,
  until?: string,
): Promise<RawChangelogResult> {
  const rawCommits = await fetchRawCommitInfo(git, rev, until);
  // Process reverts: cancel out revert/reverted pairs
  const filteredCommits = processReverts(rawCommits);
  return categorizeCommits(filteredCommits);
}

/**
 * Serializes raw changelog data to markdown format.
 * Entries with `highlight: true` are rendered as blockquotes.
 *
 * @param rawData The raw changelog data to serialize
 * @param maxLeftovers Maximum number of leftover entries to include
 * @param disableMentions When true, uses bold formatting instead of @ mentions for authors
 * @param disablePRLinks When true, uses plain text PR references to avoid GitHub cross-references
 * @returns Formatted markdown changelog string
 */
async function serializeChangelog(
  rawData: RawChangelogData,
  maxLeftovers: number,
  disableMentions = false,
  disablePRLinks = false,
  summarize = true,
): Promise<string> {
  const { categories, leftovers, releaseNotes, releaseConfig } = rawData;

  const changelogSections: string[] = [];
  const summaryCategories: SummaryCategory[] = [];
  const summaryPositions = new Map<string, number>();
  const categoryPositions = new Map<string, number>();
  let currentCategory: SummaryCategory;
  let groupIndex = 0;
  const beginCategory = (title: string, heading: boolean) => {
    currentCategory = {
      id: `category:${summaryCategories.length}`,
      title,
      groups: [],
    };
    summaryCategories.push(currentCategory);
    if (heading)
      changelogSections.push(markdownHeader(SUBSECTION_HEADER_LEVEL, title));
    categoryPositions.set(currentCategory.id, changelogSections.length);
  };
  /** `prs[i]` is the source of rendered `items[i]`. */
  const addEntries = (
    title: string,
    items: string[],
    prs: PullRequest[],
    scope?: string,
  ) => {
    const id = `group:${groupIndex++}`;
    const byIndex = (value: (pr: PullRequest) => string | undefined) =>
      Object.fromEntries(
        prs.flatMap((pr, index) => {
          const text = value(pr);
          return text ? [[index, text]] : [];
        }),
      );
    summaryPositions.set(id, changelogSections.length);
    currentCategory.groups.push({
      id,
      title,
      items,
      scope,
      importantEntries: byIndex(pr => pr.importantTitle),
      descriptions: byIndex(pr => pr.description),
    });
    changelogSections.push(items.join('\n'));
  };
  const { repo, owner } = await getGlobalGitHubConfig();
  const repoUrl = `https://github.com/${owner}/${repo}`;

  // Get changelog config for scope grouping setting
  let scopeGroupingEnabled = true;
  let aiSummary: AiSummaryConfig | false | undefined;
  try {
    const changelogConfig = getChangelogConfig();
    scopeGroupingEnabled = changelogConfig.scopeGrouping;
    aiSummary = changelogConfig.aiSummary;
  } catch {
    // If config can't be read (e.g., no .craft.yml), use default
  }

  // Sort categories by the order defined in release config
  const categoryOrder =
    releaseConfig?.changelog?.categories?.map(c => c.title) ?? [];
  const sortedCategories = [...categories.entries()].sort((a, b) => {
    const aIndex = categoryOrder.indexOf(a[1].title);
    const bIndex = categoryOrder.indexOf(b[1].title);
    // Categories in config come first, sorted by config order
    // Categories not in config go to the end (maintain insertion order)
    const aOrder = aIndex === -1 ? Infinity : aIndex;
    const bOrder = bIndex === -1 ? Infinity : bIndex;
    return aOrder - bOrder;
  });

  for (const [, category] of sortedCategories) {
    if (category.scopeGroups.size === 0) {
      continue;
    }

    beginCategory(category.title, true);

    // Sort scope groups: scoped entries first (alphabetically), scopeless (null) last
    const sortedScopes = [...category.scopeGroups.entries()].sort((a, b) => {
      const [scopeA] = a;
      const [scopeB] = b;
      // null (no scope) goes last
      if (scopeA === null && scopeB === null) return 0;
      if (scopeA === null) return 1;
      if (scopeB === null) return -1;
      // Sort alphabetically
      return scopeA.localeCompare(scopeB);
    });

    // Check if any scope has multiple entries (would get its own header)
    const hasScopeHeaders =
      scopeGroupingEnabled &&
      [...category.scopeGroups.entries()].some(
        ([s, entries]) => s !== null && entries.length > 1,
      );

    // Collect entries without headers to combine them into a single section
    const entriesWithoutHeaders: string[] = [];
    const prsWithoutHeaders: PullRequest[] = [];

    for (const [scope, prs] of sortedScopes) {
      // Determine scope header:
      // - Scoped entries with multiple PRs get formatted scope title
      // - All other entries (single scoped or scopeless) go to entriesWithoutHeaders
      //   and get an "Other" header if there are scope headers shown
      let scopeHeader: string | null = null;
      if (scopeGroupingEnabled) {
        if (scope !== null && prs.length > 1) {
          scopeHeader = formatScopeTitle(scope);
        }
      }

      // When a scope header is shown, we can strip the scope from titles
      // When no scope header, preserve the scope for context
      const showsScopeHeader = scopeHeader !== null && scope !== null;

      const prEntries = prs.map(pr =>
        formatChangelogEntry(
          {
            title: stripTitle(pr.title, pr.matchedPattern, !showsScopeHeader),
            credits: pr.credits,
            prNumber: pr.number,
            hash: pr.hash,
            body: pr.body,
            repoUrl,
            highlight: pr.highlight,
          },
          disableMentions,
          disablePRLinks,
        ),
      );
      if (scopeHeader) {
        changelogSections.push(markdownHeader(SCOPE_HEADER_LEVEL, scopeHeader));
        addEntries(scopeHeader, prEntries, prs, scopeHeader);
      } else {
        // No header for this scope group - collect entries to combine later
        entriesWithoutHeaders.push(...prEntries);
        prsWithoutHeaders.push(...prs);
      }
    }

    // Push all entries without headers as a single section
    // Add "Other" header if there are scope headers to separate them
    if (entriesWithoutHeaders.length > 0) {
      if (hasScopeHeaders) {
        changelogSections.push(markdownHeader(SCOPE_HEADER_LEVEL, 'Other'));
      }
      addEntries(category.title, entriesWithoutHeaders, prsWithoutHeaders);
    }
  }

  const nLeftovers = leftovers.length;
  if (nLeftovers > 0) {
    // Only add "Other" section header if there are other category sections
    beginCategory('Other', changelogSections.length > 0);
    const leftoverEntries: string[] = [];
    const leftoverPrs: PullRequest[] = [];
    for (const commit of leftovers.slice(0, maxLeftovers)) {
      // Create PR entries (handles custom changelog entries if present)
      const prEntries = createPREntriesFromRaw(
        {
          author: commit.author,
          authorIsBot: commit.authorIsBot,
          coAuthors: commit.coAuthors,
          pr: commit.pr ?? undefined,
          hash: commit.hash,
          prBody: commit.prBody,
          highlight: commit.highlight,
        },
        (commit.prTitle ?? commit.title).trim(),
      );

      for (const pr of prEntries) {
        leftoverPrs.push(pr);
        leftoverEntries.push(
          formatChangelogEntry(
            {
              title: pr.title,
              credits: pr.credits,
              prNumber: pr.number || undefined,
              hash: pr.hash,
              repoUrl,
              body: pr.body || undefined,
              highlight: pr.highlight,
            },
            disableMentions,
            disablePRLinks,
          ),
        );
      }
    }
    addEntries('Other', leftoverEntries, leftoverPrs);
    if (nLeftovers > maxLeftovers) {
      changelogSections.push(`_Plus ${nLeftovers - maxLeftovers} more_`);
    }
  }

  // Highlighted PR previews keep their original emphasis and never call a model.
  const hasHighlights =
    [...categories.values()].some(category =>
      [...category.scopeGroups.values()].some(prs =>
        prs.some(pr => pr.highlight),
      ),
    ) || leftovers.some(commit => commit.highlight);
  const summary =
    !summarize || disablePRLinks || hasHighlights
      ? null
      : await summarizeChangelog(summaryCategories, aiSummary);
  if (summary) {
    for (const category of [...summaryCategories].reverse()) {
      const categorySummary = summary.categories[category.id];
      for (const group of category.groups) {
        const scopeSummary = summary.scopes[group.id];
        if (scopeSummary)
          changelogSections[summaryPositions.get(group.id)!] =
            `${formatSummaryText(scopeSummary)}\n\n${group.items.join('\n')}`;
      }
      // Summaries supplement the original entries without hiding their content.
      if (categorySummary)
        changelogSections.splice(
          categoryPositions.get(category.id)!,
          0,
          formatSummaryText(categorySummary),
        );
    }
    if (summary.release)
      changelogSections.unshift(formatSummaryText(summary.release));
  }
  // Release notes go right under the version heading, as GitHub alerts only
  // render outside lists.
  changelogSections.unshift(...releaseNotes);
  return changelogSections.join('\n\n');
}

/**
 * Implementation of changelog generation that uses the new architecture.
 * Generates raw data, then serializes to markdown.
 */
async function generateChangesetFromGitImpl(
  git: SimpleGit,
  rev: string,
  maxLeftovers: number,
  summarize: boolean,
  until: string | undefined,
): Promise<ChangelogResult> {
  let cache = rawChangesetCache.get(git);
  if (!cache) {
    cache = new Map();
    rawChangesetCache.set(git, cache);
  }
  const key = JSON.stringify([getActiveWorkspace(), rev, until]);
  let promise = cache.get(key);
  if (!promise) {
    promise = generateRawChangelog(git, rev, until);
    cache.set(key, promise);
  }
  const { data: rawData, stats } = await promise;
  const changelog = await serializeChangelog(
    rawData,
    maxLeftovers,
    false,
    false,
    summarize,
  );

  return {
    changelog,
    ...stats,
  };
}

interface CommitInfo {
  author: {
    email?: string | null;
    user?: { login: string };
  };
  authors?: CommitAuthors;
  associatedPullRequests: {
    nodes: Array<{
      number: string;
      title: string;
      body: string;
      author?: {
        /** GraphQL type of the author; `Bot` for GitHub App accounts */
        __typename?: string;
        login: string;
      };
      labels: {
        nodes: Array<{
          name: string;
        }>;
      };
    }>;
  };
}

interface CommitInfoMap {
  [hash: string]: CommitInfo | null;
}

interface CommitInfoResult {
  repository: CommitInfoMap;
}

export async function getPRAndLabelsFromCommit(hashes: string[]): Promise<
  Record<
    /* hash */ string,
    {
      author?: string;
      authorIsBot?: boolean;
      coAuthors: string[];
      pr: string | null;
      prTitle: string | null;
      prBody: string | null;
      labels: string[];
    }
  >
> {
  if (hashes.length === 0) {
    return {};
  }

  // Make query in chunks where each chunk has 50 commit hashes
  // Otherwise GitHub keeps timing out
  const commitInfo: CommitInfoMap = {};
  const { repo, owner } = await getGlobalGitHubConfig();
  const chunks: string[][] = [];
  for (let start = 0; start < hashes.length; start += MAX_COMMITS_PER_QUERY) {
    chunks.push(hashes.slice(start, start + MAX_COMMITS_PER_QUERY));
  }
  // A chunk that fails, such as when GitHub times out on PRs with long bodies,
  // is retried as two halves. Only a single commit that still fails is skipped.
  while (chunks.length > 0) {
    const subset = chunks.shift()!;
    const commitsQuery = subset
      // We need to prefix the hash value (with `C` here) when using it as an
      // alias as aliases cannot start with a number but hashes can.
      .map(hash => `C${hash}: object(oid: "${hash}") {...PRFragment}`)
      .join('\n');

    const graphqlQuery = `{
      repository(name: "${repo}", owner: "${owner}") {
        ${commitsQuery}
      }
    }

    fragment PRFragment on Commit {
      author {
        email
        user { login }
      }
      authors(first: ${MAX_COMMIT_AUTHORS}) {
        nodes { email user { login } }
      }
      associatedPullRequests(first: 1) {
        nodes {
          author {
            # Identifies bots, whose PR author login lacks the [bot] suffix
            __typename
            login
          }
          number
          title
          body
          labels(first: 50) {
            nodes {
              name
            }
          }
        }
      }
    }`;
    logger.trace('Running graphql query:', graphqlQuery);

    try {
      // Splitting a failed chunk is its retry, so only a single commit gets
      // the client's own retries and its default timeout.
      const response = await getGitHubClient().graphql(
        graphqlQuery,
        subset.length > 1
          ? {
              request: {
                retries: 0,
                signal: AbortSignal.timeout(COMMIT_QUERY_TIMEOUT_MS),
              },
            }
          : {},
      );
      const typedResponse = response as CommitInfoResult;

      if (!typedResponse?.repository) {
        throw new Error('GraphQL response missing "repository" property');
      }

      Object.assign(commitInfo, typedResponse.repository);
      logger.trace('Query result:', commitInfo);
    } catch (error: any) {
      // A missing token fails every lookup the same way, so skip them all.
      if (error instanceof ConfigurationError) {
        logger.warn(
          `Cannot fetch PR info from GitHub: ${error.message} ` +
            'Continuing without PR info.',
        );
        for (const hash of [subset, ...chunks].flat()) {
          commitInfo[`C${hash}`] = null;
        }
        break;
      }

      if (subset.length > 1) {
        const half = Math.ceil(subset.length / 2);
        logger.debug(
          `Failed to fetch PR info for ${subset.length} commits: ` +
            `${error.message || error}. Retrying in chunks of ${half}.`,
        );
        chunks.unshift(subset.slice(0, half), subset.slice(half));
        continue;
      }

      // Capture to Sentry with context for tracking GraphQL failures
      withScope(scope => {
        scope.setTag('error_type', 'graphql_changelog_failure');
        scope.setContext('graphql_chunk', {
          totalHashes: hashes.length,
          httpStatus: error.status || error.response?.status,
          errorName: error.name,
          query: graphqlQuery,
        });
        captureException(error);
      });

      logger.warn(
        `Failed to fetch PR info for commit ${subset[0]}: ` +
          `${error.message || error}. ` +
          `Skipping this commit and continuing with remaining commits.`,
      );

      commitInfo[`C${subset[0]}`] = null;
    }
  }

  return Object.fromEntries(
    Object.entries(commitInfo).map(([hash, commit]) => {
      const pr = commit?.associatedPullRequests.nodes[0];
      // The git author always comes first, followed by `Co-authored-by` trailers
      const coAuthors = authorLogins(commit?.authors?.nodes.slice(1));
      return [
        // Strip the prefix on the hash we used to workaround in GraphQL
        hash.slice(1),
        pr
          ? {
              author: pr.author?.login,
              authorIsBot: pr.author?.__typename === 'Bot',
              coAuthors,
              pr: pr.number,
              prTitle: pr.title,
              prBody: pr.body,
              labels: pr.labels?.nodes?.map(label => label.name) ?? [],
            }
          : {
              author: commit?.author.user?.login,
              authorIsBot: isAIAgentEmail(commit?.author.email),
              coAuthors,
              pr: null,
              prTitle: null,
              prBody: null,
              labels: [],
            },
      ];
    }),
  );
}
