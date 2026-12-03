(() => {
  const tracker = document.querySelector('#work.tracker');
  const byId = id => document.getElementById(`tracker-${id}`);
  const snapshotUrl = tracker.dataset.snapshotUrl ||
    'https://raw.githubusercontent.com/mistedgh/portfolio-website/project-tracker-data/projects.json';
  const eastern = new Intl.DateTimeFormat('en-US', {
    month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit',
    timeZone: 'America/New_York', timeZoneName: 'short',
  });
  const recentDate = new Intl.DateTimeFormat('en-US', {
    month: 'short', day: 'numeric', year: 'numeric', timeZone: 'America/New_York',
  });

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function link(text, url, className) {
    const anchor = element('a', text, className);
    const target = new URL(url);
    if (target.origin !== 'https://github.com') throw new Error('Unexpected issue or repository URL');
    anchor.href = target.href;
    return anchor;
  }

  function disclosure(label, content, className) {
    const details = element('details', null, className);
    const summary = element('summary', label);
    const plus = element('span', '+');
    plus.setAttribute('aria-hidden', 'true');
    summary.append(plus);
    details.append(summary, content);
    return details;
  }

  function followups(items, target, empty, showDate) {
    const list = byId(target);
    if (!items.length) list.append(element('li', empty, 'tracker-meta'));
    for (const issue of items.slice(0, 4)) {
      const row = element('li');
      const when = showDate
        ? `${issue.completedAt ? '' : 'Seen '}${recentDate.format(new Date(completionDate(issue)))}`
        : issue.status.name;
      row.append(link(issue.title, issue.url), element('span', `${issue.repo} #${issue.number} · ${when}`, 'tracker-meta'));
      list.append(row);
    }
  }

  const completionDate = issue => issue.completedAt ?? issue.observedCompletedAt;
  const showBuildNotes = () => { tracker.querySelector('.tracker-notes').open = true; };

  function render({ syncedAt, repositories, issues }) {
    const repoFilter = byId('repo');
    const statusFilter = byId('status');
    const byIssue = new Map(issues.map(issue => [issue.id, issue]));
    const active = issues.filter(issue => issue.phase === 'active' && !issue.closed && !issue.archived);
    const recent = issues.filter(completionDate)
      .sort((first, second) => completionDate(second).localeCompare(completionDate(first)));
    followups(active, 'active', 'No issues marked in progress.', false);
    followups(recent, 'recent', 'No dated completions yet.', true);

    function annotatedIssue(issue) {
      const row = element('div', null, 'tracker-issue-row');
      const statusText = issue.status?.name ?? (issue.excluded ? 'Closed without completion' :
        issue.closed ? 'Closed on GitHub' : 'No board status');
      const status = element('span', `${statusText}${issue.archived ? ' · Archived' : ''}`, 'tracker-status');
      status.dataset.phase = issue.phase;
      row.append(link(issue.title, issue.url), status);
      return row;
    }

    function renderIssue(issue, matchesBranch, filtered, parentRepo) {
      const item = element('li', null, 'tracker-goal');
      item.append(annotatedIssue(issue));
      const reference = issue.repo === parentRepo ? `#${issue.number}` : `${issue.repo} #${issue.number}`;
      item.append(element('span', reference, 'tracker-meta'));
      const children = issue.children.map(id => byIssue.get(id));
      if (!children.length) return item;

      const complete = children.filter(child => child.completed).length;
      const progress = element('div', null, 'tracker-progress');
      const meter = element('progress');
      meter.value = complete;
      meter.max = children.length;
      meter.setAttribute('aria-label', `${issue.title} public sub-issue completion`);
      progress.append(meter, element('span', `${complete} / ${children.length} complete`, 'tracker-meta'));
      item.append(progress);

      const shown = children.filter(matchesBranch);
      if (shown.length) {
        const list = element('ul', null, 'tracker-issues');
        list.append(...shown.map(child => renderIssue(child, matchesBranch, filtered, issue.repo)));
        const label = `${shown.length} sub-issue${shown.length === 1 ? '' : 's'}`;
        const details = disclosure(label, list, 'tracker-children');
        details.open = filtered;
        item.append(details);
      }
      return item;
    }

    const activeRepos = new Set(active.map(issue => issue.repo));
    const sortedRepos = [...repositories].sort((first, second) =>
      Number(activeRepos.has(second.key)) - Number(activeRepos.has(first.key)) || first.key.localeCompare(second.key));
    for (const repo of sortedRepos) repoFilter.add(new Option(repo.key, repo.key));
    const statusNames = new Set(issues.flatMap(issue => issue.status ? [issue.status.name] : []));
    for (const status of [...statusNames].sort()) statusFilter.add(new Option(status, status));
    if (issues.some(issue => !issue.status)) statusFilter.add(new Option('No board status', '__none__'));

    function showProjects() {
      const projects = byId('projects');
      const status = statusFilter.value;
      const matched = new Map();
      function matchesBranch(issue) {
        if (!status) return true;
        if (matched.has(issue.id)) return matched.get(issue.id);
        const matches = (issue.status?.name ?? '__none__') === status ||
          issue.children.some(id => matchesBranch(byIssue.get(id)));
        matched.set(issue.id, matches);
        return matches;
      }

      const results = [];
      for (const repo of sortedRepos) {
        if (repoFilter.value && repoFilter.value !== repo.key) continue;
        const roots = issues.filter(issue => issue.repo === repo.key &&
          byIssue.get(issue.parent)?.repo !== repo.key && matchesBranch(issue));
        const rank = issue => issue.children.length ? 0 : issue.phase === 'active' || issue.phase === 'blocked' ? 1 : 2;
        roots.sort((first, second) => rank(first) - rank(second));
        if (!roots.length) continue;

        const article = element('article', null, 'tracker-repo');
        const overview = element('div');
        const repoHeading = element('h4', repo.name);
        const links = element('div', null, 'tracker-links');
        links.append(link('Source code', repo.url, 'text-link'));
        if (repo.readme) links.append(link('README', repo.readme.url, 'text-link'));
        overview.append(repoHeading);
        if (repo.description) overview.append(element('p', repo.description, 'tracker-description'));
        overview.append(links);
        if (repo.readme?.excerpt && repo.readme.excerpt !== repo.description) {
          overview.append(disclosure('From the README', element('blockquote', repo.readme.excerpt, 'tracker-quote'), 'tracker-readme'));
        }

        const issueContent = element('div');
        const list = element('ul', null, 'tracker-issues');
        const rows = roots.map(issue => renderIssue(issue, matchesBranch, Boolean(status), repo.key));
        const limit = status ? rows.length : 3;
        list.append(...rows.slice(0, limit));
        issueContent.append(list);
        if (rows.length > limit) {
          const more = element('ul', null, 'tracker-issues');
          more.append(...rows.slice(limit));
          issueContent.append(disclosure(`Show ${rows.length - limit} more`, more, 'tracker-more'));
        }
        article.append(overview, issueContent);
        results.push(article);
      }
      projects.replaceChildren(...results);
      byId('filter-message').textContent = results.length ? '' : 'No issues match these filters.';
    }

    showProjects();
    repoFilter.addEventListener('change', showProjects);
    statusFilter.addEventListener('change', showProjects);
    byId('time').dateTime = syncedAt;
    byId('time').textContent = eastern.format(new Date(syncedAt));
    byId('sync').hidden = false;
    byId('message').textContent = repositories.length ? '' : 'There are no public repository issues on the board yet.';
    byId('data').hidden = !repositories.length;
    if (!repositories.length) showBuildNotes();
  }

  async function load() {
    try {
      const response = await fetch(snapshotUrl, { signal: AbortSignal.timeout(8000) });
      if (response.status === 404) {
        byId('message').textContent = 'The project tracker is waiting for its first public sync.';
        showBuildNotes();
        return;
      }
      if (!response.ok) throw new Error('Snapshot unavailable');
      const snapshot = await response.json();
      if (snapshot.version !== 1 || !Number.isFinite(Date.parse(snapshot.syncedAt))) throw new Error('Invalid snapshot');
      render(snapshot);
    } catch {
      byId('message').textContent = 'The tracker data is currently unavailable. Build notes are available below.';
      showBuildNotes();
    }
  }

  load();
})();
