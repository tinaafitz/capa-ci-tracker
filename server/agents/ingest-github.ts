/**
 * ingest-github -- Node.js agent
 *
 * Polls the GitHub Actions REST API for recent workflow runs in the configured
 * repositories and upserts them into the builds table with source='github'.
 * Only the workflows named in GITHUB_WORKFLOWS are ingested (default: the test
 * workflows, not CodeQL / Dependabot graph jobs).
 *
 * Env:
 *   GITHUB_REPOS      comma-separated "owner/repo" list
 *                     (default: stolostron/rosa-hcp-e2e-test)
 *   GITHUB_WORKFLOWS  comma-separated workflow display names to keep
 *                     (default: "CI/CD Pipeline,E2E Test,PR Checks")
 *   GITHUB_TOKEN      optional. Without it GitHub allows 60 requests/hour per IP,
 *                     which is enough for the default schedule but not much headroom.
 */

import { v4 as uuidv4 } from 'uuid';
import { db } from '../db/connection.js';
import { afterBuildInsert } from '../triggers.js';
import { classifyFailure } from './classify-failure.js';
import { INGEST_FLOOR_MS, INGEST_FLOOR_LABEL, isBeforeFloor } from './ingest-floor.js';

const AGENT_NAME = 'ingest-github';

export interface AgentResult {
  success: boolean;
  message: string;
  ingested?: number;
  skipped?: number;
  errors?: string[];
}

const DEFAULT_REPOS = 'stolostron/rosa-hcp-e2e-test';
const DEFAULT_WORKFLOWS = 'CI/CD Pipeline,E2E Test,PR Checks';

/** Runs fetched per repo per cycle. One page, most recent first. */
const RUNS_PER_PAGE = 100;

interface GitHubRun {
  id: number;
  name: string | null;
  display_title: string | null;
  run_number: number;
  run_attempt: number;
  event: string;
  head_branch: string | null;
  head_sha: string | null;
  status: string | null;
  conclusion: string | null;
  path: string;
  html_url: string;
  run_started_at: string;
  created_at: string;
  updated_at: string;
}

function parseList(raw: string | undefined, fallback: string): string[] {
  return (raw ?? fallback)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Map a GitHub run's (status, conclusion) onto the builds.status vocabulary. */
export function mapRunStatus(
  status: string | null,
  conclusion: string | null,
): 'pending' | 'running' | 'success' | 'failure' | 'aborted' | 'unstable' {
  if (status === 'queued' || status === 'waiting' || status === 'requested' || status === 'pending') {
    return 'pending';
  }
  if (status !== 'completed') return 'running';
  switch (conclusion) {
    case 'success':
    case 'neutral':
      return 'success';
    case 'failure':
    case 'timed_out':
    case 'startup_failure':
      return 'failure';
    case 'action_required':
      return 'unstable';
    default:
      // cancelled, skipped, stale, or missing conclusion
      return 'aborted';
  }
}

async function fetchRuns(repo: string): Promise<GitHubRun[]> {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'capa-ci-tracker',
  };
  const token = process.env.GITHUB_TOKEN;
  if (token) headers.Authorization = `Bearer ${token}`;

  const url = `https://api.github.com/repos/${repo}/actions/runs?per_page=${RUNS_PER_PAGE}`;
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
  if (!response.ok) {
    throw new Error(`GitHub API error for ${repo}: ${response.status} ${response.statusText}`);
  }
  const data = (await response.json()) as { workflow_runs?: GitHubRun[] };
  return data.workflow_runs ?? [];
}

const checkActivityStmt = db.prepare(`
  SELECT count(*) AS cnt FROM activities
  WHERE build_id = ? AND activity_type = 'build_completed'
`);

const insertActivityStmt = db.prepare(`
  INSERT INTO activities (id, activity_type, title, description, build_id, actor, metadata, created_at)
  VALUES (?, 'build_completed', ?, ?, ?, 'ingest-github', ?, ?)
`);

const getBuildIdStmt = db.prepare(`
  SELECT id FROM builds WHERE source = 'github' AND external_id = ? AND job_name = ?
`);

const upsertBuildStmt = db.prepare(`
  INSERT INTO builds (id, source, external_id, job_name, job_url, status,
    pass_count, fail_count, skip_count, total_count, duration_ms,
    started_at, finished_at, ocp_version, parameters, test_failures,
    raw_payload, failure_class, failure_reason, is_infra, prow_suites, created_at, updated_at)
  VALUES (?, 'github', ?, ?, ?, ?, ?, ?, 0, 1, ?, ?, ?, NULL, ?, '[]', ?, ?, ?, ?, NULL, ?, ?)
  ON CONFLICT (source, external_id, job_name) DO UPDATE SET
    job_url=excluded.job_url, status=excluded.status,
    pass_count=excluded.pass_count, fail_count=excluded.fail_count,
    duration_ms=excluded.duration_ms, finished_at=excluded.finished_at,
    parameters=excluded.parameters, raw_payload=excluded.raw_payload,
    failure_class=excluded.failure_class, failure_reason=excluded.failure_reason,
    is_infra=excluded.is_infra, updated_at=excluded.updated_at
`);

export async function run(): Promise<AgentResult> {
  const runId = uuidv4();
  const startTime = Date.now();
  const startedAt = new Date().toISOString();
  const repos = parseList(process.env.GITHUB_REPOS, DEFAULT_REPOS);
  const workflowNames = new Set(parseList(process.env.GITHUB_WORKFLOWS, DEFAULT_WORKFLOWS));
  let ingested = 0;
  let skipped = 0;
  let flooredCount = 0;
  let fetched = 0;
  const errors: string[] = [];

  db.prepare(`
    INSERT INTO agent_runs (id, agent_name, trigger_source, input_payload, success, created_at)
    VALUES (?, ?, 'cron', ?, 0, ?)
  `).run(runId, AGENT_NAME, JSON.stringify({ repos, workflows: [...workflowNames] }), startedAt);

  try {
    for (const repo of repos) {
      let runs: GitHubRun[];
      try {
        runs = await fetchRuns(repo);
      } catch (err) {
        errors.push((err as Error).message);
        continue;
      }
      fetched += runs.length;

      for (const ghRun of runs) {
        const workflowName = ghRun.name ?? '';
        if (!workflowNames.has(workflowName)) {
          skipped++;
          continue;
        }
        try {
          if (isBeforeFloor(ghRun.run_started_at, INGEST_FLOOR_MS)) {
            flooredCount++;
            skipped++;
            continue;
          }

          const jobName = `${repo}/${workflowName}`;
          const externalId = String(ghRun.id);
          const status = mapRunStatus(ghRun.status, ghRun.conclusion);
          const completed = ghRun.status === 'completed';
          const finishedAt = completed ? ghRun.updated_at : null;
          const durationMs = completed
            ? Math.max(0, Date.parse(ghRun.updated_at) - Date.parse(ghRun.run_started_at))
            : null;

          const classification =
            status === 'pending' || status === 'running' || status === 'success'
              ? { failure_class: null, failure_reason: null, is_infra: 0 as const }
              : classifyFailure({
                  status,
                  jobName,
                  description: ghRun.display_title ?? undefined,
                  testsPassed: null,
                  failCount: status === 'failure' ? 1 : 0,
                });

          const parameters = JSON.stringify({
            repo,
            workflow: workflowName,
            path: ghRun.path,
            event: ghRun.event,
            head_branch: ghRun.head_branch,
            head_sha: ghRun.head_sha,
            run_number: ghRun.run_number,
            run_attempt: ghRun.run_attempt,
          });

          const existing = getBuildIdStmt.get(externalId, jobName) as { id: string } | undefined;
          const isNew = !existing;
          const now = new Date().toISOString();

          upsertBuildStmt.run(
            uuidv4(),
            externalId,
            jobName,
            ghRun.html_url,
            status,
            status === 'success' ? 1 : 0,
            status === 'failure' ? 1 : 0,
            durationMs,
            ghRun.run_started_at,
            finishedAt,
            parameters,
            JSON.stringify(ghRun),
            classification.failure_class,
            classification.failure_reason,
            classification.is_infra,
            now,
            now,
          );

          const actualBuildId = (getBuildIdStmt.get(externalId, jobName) as { id: string }).id;

          if (isNew) {
            afterBuildInsert({ id: actualBuildId, source: 'github', job_name: jobName, status });
          }

          if (completed) {
            const countRow = checkActivityStmt.get(actualBuildId) as { cnt: number };
            if (countRow.cnt === 0) {
              insertActivityStmt.run(
                uuidv4(),
                `GitHub workflow ${workflowName} ${status}`,
                `${repo} workflow "${workflowName}" run #${ghRun.run_number} completed with status: ${status}.`,
                actualBuildId,
                JSON.stringify({
                  source: 'github',
                  job_name: jobName,
                  build_id: externalId,
                  conclusion: ghRun.conclusion,
                }),
                now,
              );
            }
          }

          ingested++;
        } catch (err) {
          errors.push(`Error processing GitHub run ${ghRun.id} (${repo}): ${(err as Error).message}`);
        }
      }
    }

    if (flooredCount > 0) {
      console.log(
        `[ingest-github] skipped ${flooredCount} run(s) before ingest floor ${INGEST_FLOOR_LABEL}`,
      );
    }

    const success = errors.length === 0;
    const message = `Ingested ${ingested} GitHub runs${errors.length > 0 ? `, ${errors.length} error(s)` : ''}`;

    db.prepare(`
      UPDATE agent_runs SET success = ?, output_payload = ?, duration_ms = ?,
        error_message = ? WHERE id = ?
    `).run(
      success ? 1 : 0,
      JSON.stringify({ ingested, skipped, errors, runs_fetched: fetched }),
      Date.now() - startTime,
      success ? null : `${errors.length} error(s) during ingestion`,
      runId,
    );

    return { success, message, ingested, skipped, errors };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    db.prepare(`
      UPDATE agent_runs SET success = 0, error_message = ?, duration_ms = ? WHERE id = ?
    `).run(message, Date.now() - startTime, runId);
    return { success: false, message };
  }
}
