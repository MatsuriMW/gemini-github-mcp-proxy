import { isRecord } from "./types";

const REPO_RE = /^[^/\s]+\/[^/\s]+$/;
const SHA_RE = /^[0-9a-f]{40}$/i;
const REVIEW_VERDICT_RE = /^Review:\s*(approved|changes-requested|needs-decision)\b/m;
const REVIEW_STAMP_RE =
  /<!--\s*gemini-app-pr-review:\s*repo=([^\s]+)\s+pr=(\d+)\s+head_sha=([0-9a-f]{40})\s*-->/i;

function addReposFromEntry(entry: unknown, out: Set<string>): void {
  if (!isRecord(entry)) return;
  if (Array.isArray(entry.pr_scopes)) {
    for (const raw of entry.pr_scopes) {
      if (typeof raw !== "string") continue;
      const cleaned = raw.trim().replace(/^repo:/i, "").trim();
      if (REPO_RE.test(cleaned)) out.add(cleaned.toLowerCase());
    }
  }
  if (Array.isArray(entry.repos)) {
    for (const raw of entry.repos) {
      if (typeof raw !== "string") continue;
      const cleaned = raw.trim();
      if (REPO_RE.test(cleaned)) out.add(cleaned.toLowerCase());
    }
  }
}

export function extractManagedReviewLoopRepos(
  rawConfig: string | undefined,
): Set<string> {
  const out = new Set<string>();
  const raw = rawConfig?.trim();
  if (!raw) return out;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return out;
  }
  if (!isRecord(parsed)) return out;

  if (isRecord(parsed.profiles)) {
    for (const profile of Object.values(parsed.profiles)) {
      addReposFromEntry(profile, out);
    }
  } else {
    addReposFromEntry(parsed, out);
  }
  return out;
}

function shouldCheckReviewWrite(
  toolName: string | undefined,
  args: Record<string, unknown>,
): boolean {
  if (toolName === "pull_request_review_write") {
    const method = String(args.method ?? "").trim().toLowerCase();
    const event = String(args.event ?? "").trim();
    return method === "submit_pending" || (method === "create" && event !== "");
  }
  if (toolName === "submit_pending_pull_request_review") {
    return true;
  }
  if (toolName === "create_pull_request_review") {
    return String(args.event ?? "").trim() !== "";
  }
  return false;
}

function parsePositiveInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) {
    return value;
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const n = Number(value.trim());
    if (Number.isInteger(n) && n > 0) return n;
  }
  return undefined;
}

export function validateManagedPrReviewWrite(
  toolName: string | undefined,
  args: Record<string, unknown>,
  rawConfig: string | undefined,
): { ok: true } | { ok: false; error: string } {
  if (!shouldCheckReviewWrite(toolName, args)) return { ok: true };

  const managedRepos = extractManagedReviewLoopRepos(rawConfig);
  if (managedRepos.size === 0) return { ok: true };

  const owner = typeof args.owner === "string" ? args.owner.trim() : "";
  const repo = typeof args.repo === "string" ? args.repo.trim() : "";
  const fullRepo = owner && repo ? `${owner}/${repo}` : "";
  if (!fullRepo || !managedRepos.has(fullRepo.toLowerCase())) {
    return { ok: true };
  }

  const body = typeof args.body === "string" ? args.body : "";
  const pullNumber = parsePositiveInt(args.pullNumber ?? args.pull_number);
  const rawCommitId =
    typeof args.commitID === "string"
      ? args.commitID
      : typeof args.commit_id === "string"
        ? args.commit_id
        : "";
  const commitId = rawCommitId.trim();

  const failures: string[] = [];
  if (!REVIEW_VERDICT_RE.test(body)) {
    failures.push(
      "Missing required verdict line matching `Review: approved | changes-requested | needs-decision`.",
    );
  }

  const stamp = REVIEW_STAMP_RE.exec(body);
  if (!stamp) {
    failures.push(
      "Missing required trailing stamp `<!-- gemini-app-pr-review: repo=<owner>/<repo> pr=<number> head_sha=<40-char-head-sha> -->`.",
    );
  } else {
    const stampRepo = stamp[1]!;
    const stampPr = Number(stamp[2]!);
    const stampSha = stamp[3]!;
    if (stampRepo.toLowerCase() !== fullRepo.toLowerCase()) {
      failures.push(
        `Stamp repo '${stampRepo}' does not match target '${fullRepo}'.`,
      );
    }
    if (pullNumber !== undefined && stampPr !== pullNumber) {
      failures.push(
        `Stamp pr '${stampPr}' does not match target '${pullNumber}'.`,
      );
    }
    if (SHA_RE.test(commitId) && stampSha.toLowerCase() !== commitId.toLowerCase()) {
      failures.push(
        `Stamp head_sha '${stampSha}' does not match commitID '${commitId}'.`,
      );
    }
  }

  if (failures.length === 0) return { ok: true };

  const expectedPr = pullNumber !== undefined ? String(pullNumber) : "<number>";
  const expectedSha = SHA_RE.test(commitId) ? commitId : "<40-char-head-sha>";
  return {
    ok: false,
    error: [
      `Blocked ${toolName} for managed review-loop repo ${fullRepo} (canonical format gate failed):`,
      ...failures.map((f) => `- ${f}`),
      "",
      "Required canonical format (fix and retry immediately):",
      "Review: approved | changes-requested | needs-decision",
      "...",
      `<!-- gemini-app-pr-review: repo=${fullRepo} pr=${expectedPr} head_sha=${expectedSha} -->`,
    ].join("\n"),
  };
}
