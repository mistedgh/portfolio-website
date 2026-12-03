import { readFile, writeFile, rename } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const issueFields = `id title number url closedAt stateReason
  repository { nameWithOwner name url description visibility }
  parent { id repository { visibility } }`;

async function request(url, token, options = {}) {
  const response = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(30_000),
    headers: { Accept: 'application/vnd.github+json', ...(token && { Authorization: `Bearer ${token}` }), ...options.headers },
  });
  if (response.status === 404 && options.allowMissing) return null;
  if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status}`);
  return response.json();
}

async function graphql(token, query, variables) {
  const result = await request('https://api.github.com/graphql', token, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query, variables }),
  });
  // Never publish a partial GraphQL response or log its contents.
  if (result.errors?.length || !result.data) throw new Error('GitHub GraphQL returned errors');
  return result.data;
}

async function* pages(getPage) {
  let cursor = null;
  do {
    const { nodes, pageInfo } = await getPage(cursor);
    yield* nodes.filter(Boolean);
    cursor = pageInfo.hasNextPage ? pageInfo.endCursor : null;
  } while (cursor);
}

export function issuePhase(status, issue) {
  const words = status?.name.trim().toLowerCase().replace(/[-_]+/g, ' ');
  if (['blocked', 'on hold', 'waiting', 'paused'].includes(words)) return 'blocked';
  if (['in progress', 'doing', 'active', 'in review', 'review', 'testing', 'in development', 'working on it'].includes(words)) return 'active';
  if (['done', 'complete', 'completed', 'shipped', 'resolved'].includes(words)) return 'done';
  if (['backlog', 'todo', 'to do', 'planned', 'ready', 'next up'].includes(words)) return 'planned';
  if (status) return 'other';
  return issue.closedAt && issue.stateReason !== 'NOT_PLANNED' && issue.stateReason !== 'DUPLICATE'
    ? 'done' : 'other';
}

function excerpt(markdown) {
  const source = markdown.replace(/^(?:\uFEFF)?---[\t ]*\r?\n[\s\S]*?\r?\n---[\t ]*\r?\n/, '')
    .replace(/<!--[\s\S]*?-->|```[\s\S]*?```|~~~[\s\S]*?~~~/g, '');
  // Quote the first short prose paragraph verbatim, skipping Markdown structures.
  return source.split(/\r?\n\s*\r?\n/).flatMap(block => {
    const lines = block.trim().split(/\r?\n/).filter(line => !/^#{1,6}\s/.test(line));
    return lines.length ? [lines.join(' ').trim()] : [];
  }).find(paragraph => paragraph.length <= 380 && /^[\p{L}\p{N}]/u.test(paragraph)
    && /\s/.test(paragraph) && !/[<>`\[\]*|]/.test(paragraph) && !/^\d+\./.test(paragraph)) ?? null;
}

export async function synchronize({ query, readme, previous, clock = () => new Date() }) {
  const board = async cursor => {
    const data = await query(`query Board($cursor: String) {
      user(login: "mistedgh") { projectV2(number: 1) { public
        items(first: 50, after: $cursor) { pageInfo { hasNextPage endCursor }
          nodes { isArchived fieldValueByName(name: "Status") {
            ... on ProjectV2ItemFieldSingleSelectValue { name color }
          } content { ... on Issue { ${issueFields} } } }
        }
      } }
    }`, { cursor });
    if (data.user?.projectV2?.public !== true) throw new Error('Project 1 must be public to publish tracker data');
    return data.user.projectV2.items;
  };

  const issues = new Map();
  const statuses = new Map();
  const pending = new Set();
  const examined = new Set();
  const add = issue => {
    if (issue?.repository?.visibility !== 'PUBLIC') return;
    issues.set(issue.id, issue);
    pending.add(issue.id);
    if (issue.parent?.repository.visibility === 'PUBLIC') pending.add(issue.parent.id);
  };

  for await (const item of pages(board)) {
    if (item.content?.repository?.visibility !== 'PUBLIC') continue;
    add(item.content);
    const value = item.fieldValueByName;
    statuses.set(item.content.id, {
      status: value?.name ? { name: value.name, color: value.color } : null,
      archived: item.isArchived,
    });
  }

  const relationships = new Map();
  for (const id of pending) {
    if (examined.has(id)) continue;
    examined.add(id);
    const children = async cursor => {
      const { node } = await query(`query Hierarchy($id: ID!, $cursor: String) {
        node(id: $id) { ... on Issue {
          ${issueFields}
          subIssues(first: 50, after: $cursor) { pageInfo { hasNextPage endCursor } nodes { ${issueFields} } }
        } }
      }`, { id, cursor });
      if (!node) throw new Error('An issue changed visibility or became unavailable during sync');
      if (node.repository.visibility !== 'PUBLIC') throw new Error('An issue changed visibility during sync');
      add(node);
      return node.subIssues;
    };
    const childIds = [];
    for await (const child of pages(children)) {
      if (child.repository.visibility !== 'PUBLIC') continue;
      add(child);
      childIds.push(child.id);
    }
    relationships.set(id, childIds);
  }

  const repositories = new Map();
  const records = [...issues.values()].map(issue => {
    const { nameWithOwner, name, url, description } = issue.repository;
    if (!repositories.has(nameWithOwner)) repositories.set(nameWithOwner, { key: nameWithOwner, name, url, description });
    const boardItem = statuses.get(issue.id);
    const status = boardItem?.status ?? null;
    const excluded = ['NOT_PLANNED', 'DUPLICATE'].includes(issue.stateReason);
    const phase = issuePhase(status, issue);
    return {
      id: issue.id, title: issue.title, number: issue.number, url: issue.url, repo: nameWithOwner,
      parent: issues.has(issue.parent?.id) ? issue.parent.id : null,
      children: relationships.get(issue.id) ?? [], status, phase,
      archived: boardItem?.archived ?? false,
      closed: Boolean(issue.closedAt), excluded,
      completed: !excluded && (Boolean(issue.closedAt) || phase === 'done'),
      completedAt: excluded ? null : issue.closedAt ?? null,
    };
  });

  for (const repo of repositories.values()) {
    const result = await readme(repo.key);
    repo.readme = result ? { url: result.html_url, excerpt: excerpt(Buffer.from(result.content, 'base64').toString('utf8')) } : null;
  }

  const result = await query('{ user(login: "mistedgh") { projectV2(number: 1) { public } } }');
  if (result.user?.projectV2?.public !== true) throw new Error('Project visibility changed during sync');
  const syncedAt = clock().toISOString();
  const prior = new Map((previous?.issues ?? []).map(issue => [issue.id, issue]));
  for (const issue of records) {
    const before = prior.get(issue.id);
    if (!issue.completedAt && issue.completed && before) {
      if (!before.completed) issue.observedCompletedAt = syncedAt;
      else if (before.observedCompletedAt) issue.observedCompletedAt = before.observedCompletedAt;
    }
  }
  return { version: 1, syncedAt, repositories: [...repositories.values()], issues: records };
}

async function main() {
  const token = process.env.PROJECTS_READ_TOKEN;
  const output = process.argv[2];
  if (!token || !output) throw new Error('Set PROJECTS_READ_TOKEN and pass the output JSON path');
  const previousPath = process.argv[3];
  const snapshot = await synchronize({
    query: (query, vars) => graphql(token, query, vars),
    readme: repo => request(`https://api.github.com/repos/${repo}/readme`, null, { allowMissing: true }),
    previous: previousPath ? JSON.parse(await readFile(previousPath, 'utf8')) : null,
  });
  const temporary = `${output}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(snapshot, null, 2)}\n`, { flag: 'wx' });
  await rename(temporary, output);
  console.log(`Synced ${snapshot.issues.length} public issues across ${snapshot.repositories.length} repositories.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
