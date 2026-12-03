import assert from 'node:assert/strict';
import { test } from 'node:test';
import { synchronize } from './sync-projects.mjs';

const repo = (name, visibility = 'PUBLIC') => ({
  name, nameWithOwner: `example/${name}`, description: `Description for ${name}.`,
  url: `https://github.com/example/${name}`, visibility,
});
const primary = repo('project-one');
const second = repo('project-two');
const privateRepo = repo('private', 'PRIVATE');
const at = '2026-12-03T05:08:00.000Z';
const issue = (id, repository, parent, extra = {}) => ({
  ...extra, id: String(id), number: id, url: `${repository.url}/issues/${id}`,
  title: extra.title ?? `Example issue ${id}`, repository,
  parent: parent && { id: parent.id, repository: parent.repository },
});
const goal = issue(1, primary, null, { title: 'Public goal' });
const child = issue(2, primary, goal, { title: 'Public sub-issue' });
const done = issue(3, second, goal, { closedAt: '2026-11-25T16:00:00Z', stateReason: 'COMPLETED' });
const skipped = issue(4, primary, goal, { closedAt: '2026-11-23T16:00:00Z', stateReason: 'NOT_PLANNED' });
const hidden = issue(5, privateRepo, goal, { title: 'Confidential issue' });
const grandchild = issue(6, primary, child);
const item = (content, name) => ({ content, fieldValueByName: { name } });
const page = (nodes, next = null) => ({ nodes, pageInfo: { hasNextPage: Boolean(next), endCursor: next } });

function fixture({ status = 'In progress', publicBoard = true, publicAtEnd = publicBoard, previous } = {}) {
  const nodes = new Map([goal, child, done, skipped, grandchild].map(value => [value.id, value]));
  const query = async (operation, variables) => {
    if (operation.startsWith('query Board')) {
      const items = variables.cursor ? page([item(done, 'Done'), item(grandchild, 'Blocked')]) :
        page([item(child, status), item(hidden, 'Backlog'), item({}, 'Draft')], 'board-next');
      return { user: { projectV2: { public: publicBoard, items } } };
    }
    if (operation.startsWith('query Hierarchy')) {
      assert.ok(nodes.has(variables.id), 'Never traverse a private issue');
      const node = nodes.get(variables.id);
      let subIssues = page([]);
      if (node === goal) subIssues = variables.cursor ? page([done, skipped]) : page([child, hidden], 'sub-next');
      if (node === child) subIssues = page([grandchild]);
      return { node: { ...node, subIssues } };
    }
    return { user: { projectV2: { public: publicAtEnd } } };
  };
  const readme = async key => key === primary.nameWithOwner ? {
    html_url: `${primary.url}/blob/main/README.md`,
    content: Buffer.from('# Title\n\nThis paragraph is from the README.').toString('base64'),
  } : null;
  return { query, readme, previous, clock: () => new Date(at) };
}

test('walks both paginations, keeps nested and cross-repo issues, and excludes drafts and private data', async () => {
  const snapshot = await synchronize(fixture());
  const issues = new Map(snapshot.issues.map(value => [value.id, value]));
  assert.deepEqual(issues.get('1').children, ['2', '3', '4']);
  assert.deepEqual(issues.get('2').children, ['6']);
  assert.equal(issues.get('3').repo, 'example/project-two');
  assert.equal(issues.get('2').status.name, 'In progress');
  assert.equal(issues.get('6').phase, 'blocked');
  assert.equal(issues.get('4').completed, false);
  assert.equal(issues.get('4').completedAt, null);
  assert.equal(issues.size, 5);
  assert.equal(snapshot.repositories.length, 2);
  assert.equal(snapshot.repositories[0].readme.excerpt, 'This paragraph is from the README.');
  assert.equal(snapshot.syncedAt, at);
});

test('rejects a non-public board before reading repo data and rechecks after reading', async () => {
  await assert.rejects(synchronize(fixture({ publicBoard: false })), /must be public/);
  await assert.rejects(synchronize(fixture({ publicAtEnd: false })), /visibility changed/);
});

test('records an observed board completion only when a prior snapshot establishes a transition', async () => {
  const previous = await synchronize(fixture());
  const result = await synchronize(fixture({ status: 'Done', previous }));
  const findChild = snapshot => snapshot.issues.find(value => value.id === '2');
  const completed = findChild(result);
  assert.equal(completed.completed, true);
  assert.equal(completed.completedAt, null);
  assert.equal(completed.observedCompletedAt, at);
  assert.equal(findChild(await synchronize(fixture({ status: 'Done' }))).observedCompletedAt, undefined);
  assert.equal(findChild(await synchronize(fixture({ status: 'Backlog', previous: result }))).observedCompletedAt, undefined);
});
