(() => {
  const vscode = acquireVsCodeApi();
  function requiredElement(id: string) {
    const element = document.getElementById(id);
    if (!element) throw new Error(`Missing dashboard element: ${id}`);
    return element;
  }
  const app = requiredElement('app');
  const messages = app.dataset?.l10n ? JSON.parse(decodeURIComponent(app.dataset.l10n)) : {};
  function t(message, ...args) {
    if (!Object.hasOwn(messages, message) && !args.length) return message;
    return (Object.hasOwn(messages, message) ? messages[message] : message).replace(
      /\{(\d+)\}/g,
      (_, index) => args[index]
    );
  }
  const persistedState = vscode.getState() || {};
  const packageColumn = {
    key: 'package',
    label: t('Package'),
    minWidth: 116,
    defaultWidth: 180,
    maxWidth: 520
  };
  const tableColumns = [
    { key: 'type', label: t('Type'), minWidth: 42, defaultWidth: 52, maxWidth: 180 },
    { key: 'license', label: t('License'), minWidth: 86, defaultWidth: 110, maxWidth: 360 },
    { key: 'current', label: t('Declared'), minWidth: 68, defaultWidth: 92, maxWidth: 260 },
    { key: 'lock', label: t('Lock'), minWidth: 70, defaultWidth: 86, maxWidth: 240 },
    {
      key: 'currentPublished',
      label: t('Current published'),
      minWidth: 104,
      defaultWidth: 128,
      maxWidth: 300
    },
    { key: 'latest', label: t('Latest'), minWidth: 68, defaultWidth: 96, maxWidth: 260 },
    {
      key: 'latestPublished',
      label: t('Latest published'),
      minWidth: 104,
      defaultWidth: 128,
      maxWidth: 300
    },
    { key: 'update', label: t('Update'), minWidth: 68, defaultWidth: 76, maxWidth: 220 },
    { key: 'risk', label: t('Risk'), minWidth: 86, defaultWidth: 120, maxWidth: 420 },
    { key: 'action', label: t('Action'), minWidth: 68, defaultWidth: 72, maxWidth: 96 }
  ];
  const allTableColumns = [packageColumn, ...tableColumns];
  const defaultVisibleColumns = ['current', 'latest', 'update', 'risk', 'action'];
  const compactView = window.matchMedia?.('(max-width: 820px)');
  const renderedRows = new Map();
  const selectedPackages = new Set<number>();
  const batchIndices = new Map();
  let searchTimer: ReturnType<typeof setTimeout>;
  let loadTimer: ReturnType<typeof setTimeout>;
  let responseTimer: ReturnType<typeof setTimeout>;
  let listScrollTop = 0;
  let listScrollLeft = 0;
  let returnPackage: string | undefined;

  function packageKey(button: HTMLButtonElement) {
    const { package: name, projectPath, dependencyType } = button.dataset;
    return JSON.stringify([name, projectPath, dependencyType]);
  }
  let showingDetail = false;
  const filterDefaults = {
    filter: 'all',
    riskFilter: 'all',
    updateFilter: 'all',
    licenseFilter: 'all',
    searchQuery: ''
  };
  const filterChoices = {
    filter: [
      ['all', t('All types')],
      ['dependencies', t('Production')],
      ['devDependencies', t('Development')]
    ],
    riskFilter: [
      ['all', t('Any risk')],
      ['vulnerable', t('Vulnerable')],
      ['deprecated', t('Deprecated')],
      ['notChecked', t('Not checked')],
      ['ok', t('No known issues')]
    ],
    updateFilter: [
      ['all', t('Any update')],
      ['update', t('Updates available')],
      ['major', t('Major')],
      ['minor', t('Minor')],
      ['patch', t('Patch')],
      ['current', t('Up to date')]
    ]
  };
  let state: import('../lib/types').DashboardState = {
    packageFiles: [],
    selectedPackageJson: '',
    filter: persistedState.filter || 'all',
    riskFilter: persistedState.riskFilter || 'all',
    updateFilter: persistedState.updateFilter || 'all',
    licenseFilter: persistedState.licenseFilter || 'all',
    licenseOptions: [],
    searchQuery: persistedState.searchQuery || '',
    dependencyCounts: {
      dependencies: 0,
      devDependencies: 0
    },
    lockInfo: {
      exists: false,
      label: '',
      lockfileVersion: '',
      packageCount: 0,
      error: ''
    },
    cacheStats: {
      registry: 0,
      dependencies: 0,
      audit: 0,
      readme: 0,
      downloads: 0
    },
    dependencies: [],
    sortBy: persistedState.sortBy || 'name',
    filtersOpen: Boolean(persistedState.filtersOpen),
    visibleColumns: normalizeVisibleColumns(persistedState.visibleColumns),
    columnWidths: normalizeColumnWidths(persistedState.columnWidths)
  };

  const trustedMessageOrigin = window.location.origin;

  window.addEventListener('message', (event) => {
    if (event.origin !== trustedMessageOrigin || !event.data || typeof event.data !== 'object') {
      return;
    }

    const message = event.data;

    if (['state', 'loading', 'detail', 'error'].includes(message.type)) {
      clearTimeout(loadTimer);
      clearTimeout(responseTimer);
      if (message.type !== 'state') state.isLoading = false;
    }
    if (
      message.type === 'loadProgress' &&
      state.isLoading &&
      message.revision === state.viewRevision
    ) {
      clearTimeout(responseTimer);
      const label = document.querySelector('.inlineLoading p');
      if (label && Number.isInteger(message.completed)) {
        label.textContent = t(
          'Loading registry data… {0} of {1} complete',
          message.completed,
          state.dependencies.length
        );
      }
      monitorLoad();
    }
    if (message.type === 'loading') {
      renderLoading(message.message);
    }

    if (message.type === 'error') {
      renderError(message.message);
    }

    if (message.type === 'state') {
      applyDashboardState(message);
    }

    if (message.type === 'detail') {
      renderDetail(message.detail);
    }

    if (message.type === 'updateState') {
      applyUpdateState(message);
    }
  });

  function applyDashboardState(message) {
    selectedPackages.clear();
    batchIndices.clear();
    message.dependencies?.forEach((entry, index) => {
      batchIndices.set(entry, index);
    });
    state = {
      ...state,
      hostUnavailable: false,
      ...message,
      visibleColumns: normalizeVisibleColumns(message.visibleColumns || state.visibleColumns),
      columnWidths: normalizeColumnWidths(message.columnWidths || state.columnWidths)
    };
    try {
      renderList();
      if (state.isLoading) monitorLoad();
    } catch (error) {
      reportWebviewFallback('Dashboard rendering failed', error);
      renderError(
        t(
          'Could not display dependencies: {0}',
          error instanceof Error ? error.message : String(error)
        )
      );
    }
  }

  function applyUpdateState(message) {
    state.updateBusy = message.updateBusy;
    const toggle = document.getElementById('offlineButton') as HTMLButtonElement;
    if (toggle) toggle.disabled = Boolean(state.updateBusy);
    syncBatch();
    state.updateResult = message.updateResult;
    const status = document.getElementById('updateStatus');
    if (status) status.innerHTML = DOMPurify.sanitize(renderUpdateStatus());
    document.querySelectorAll<HTMLButtonElement>('[data-update-package]').forEach((button) => {
      button.disabled = Boolean(state.updateBusy);
    });
  }

  bindExternalLinks();
  compactView?.addEventListener('change', () => updateDependencyTable());

  // A webview may miss a state message while starting up or being restored.
  // Ask for the current revision without starting another network request.
  function monitorLoad() {
    clearTimeout(loadTimer);
    loadTimer = setTimeout(() => {
      vscode.postMessage({ type: 'checkLoad', revision: state.viewRevision });
      responseTimer = setTimeout(() => {
        state.isLoading = false;
        state.loadingStopped = true;
        state.message = '';
        state.hostUnavailable = true;
        renderList();
      }, 8000);
    }, 4000);
  }

  function renderFilterFields() {
    const labels = {
      filter: t('Dependency type'),
      riskFilter: t('Risk'),
      updateFilter: t('Update')
    };
    return Object.entries(filterChoices)
      .map(([key, choices]) => {
        const options = choices
          .map(([value, label]) => {
            const selected = state[key] === value ? 'selected' : '';
            return `<option value="${value}" ${selected}>${label}</option>`;
          })
          .join('');
        return `<label class="field"><span>${labels[key]}</span><select data-view-filter="${key}">${options}</select></label>`;
      })
      .join('');
  }

  function renderDashboardHeader() {
    return `      <section class="dashboardHeader">
        <div class="headerTitle">
          <h1>npm Packages</h1>
          <p>${t('Review dependencies. Choose what to update.')}</p>
        </div>
        <div class="headerActions">
          <button class="secondaryButton" id="offlineButton" aria-pressed="${Boolean(state.offline)}" ${state.updateBusy ? 'disabled' : ''}>${state.offline ? t('Go online') : t('Work offline')}</button>
          <details class="exportPicker">
            <summary>${t('Export')}</summary>
            <div class="exportMenu">
              <button id="exportCsvButton" class="secondaryButton">${t('Dependency report (CSV)')}</button>
              <button id="exportSbomButton" class="secondaryButton">${state.allProjects ? t('SBOM per project (ZIP)') : t('Software bill of materials (SBOM)')}</button>
            </div>
          </details>
          <button id="refreshAllButton" class="secondaryButton" title="${state.isLoading ? t('Stop loading and keep available data') : t('Reload dependency and security information')}">${state.isLoading ? t('Stop loading') : t('Refresh')}</button>
        </div>
      </section>
      <div class="projectBar">
        <label class="field packageField"><span>${t('Project')}</span>
          <select id="packageSelect" ${!state.packageFiles.length ? 'disabled' : ''}>
            ${state.packageFiles.length ? state.packageFiles.map((file) => `<option value="${escapeAttr(file.path)}" ${file.path === state.selectedPackageJson ? 'selected' : ''}>${escapeHtml(file.label)}</option>`).join('') : `<option>${t('No package.json found')}</option>`}
          </select>
        </label>
        <span class="projectMeta">${state.allProjects ? t('Select a package to open its project.') : renderCompactStatus(state.packageManager, state.lockInfo)}</span>
      </div>
`;
  }

  function renderList() {
    const focusedId = document.activeElement?.id;
    const visibleDependencies = getVisibleDependencies();
    app.innerHTML = DOMPurify.sanitize(`
      <button id="skipToDependencies" class="skipLink">${t('Skip to dependencies')}</button>
      ${renderDashboardHeader()}
      <div id="updateStatus">${renderUpdateStatus()}</div>
      <nav class="overview" aria-label="${t('Quick views')}">${renderOverview()}</nav>
      <section class="controlPanel" aria-label="${t('Search and filters')}">
        <div class="searchToolbar">
          <label class="field searchField"><span class="srOnly">${t('Search by package name, description, CVE or GHSA. All terms must match.')}</span>
            <input id="searchInput" type="search" value="${escapeAttr(state.searchQuery)}" placeholder="${state.allProjects ? t('Project, name, description, CVE or GHSA…') : t('Name, description, CVE or GHSA…')}" aria-keyshortcuts="/">
          </label>
          <label class="field sortField"><span class="srOnly">${t('Sort packages')}</span>
            <select id="sortSelect" aria-label="${t('Sort packages')}">
              ${[
                ['name', t('Name A–Z')],
                ['updates', t('Major updates first')],
                ['risk', t('Risk first')]
              ]
                .map(
                  ([value, label]) =>
                    `<option value="${value}" ${state.sortBy === value ? 'selected' : ''}>${label}</option>`
                )
                .join('')}
            </select>
          </label>
        </div>
        <details id="filtersPanel" class="filtersPanel" ${state.filtersOpen ? 'open' : ''}>
          <summary>${t('Filters')} <span id="filterCount">${getActiveFilters().length || ''}</span></summary>
          <div class="filterGrid">
            ${renderFilterFields()}
            <label class="field"><span>${t('License')}</span><select id="licenseSelect" data-view-filter="licenseFilter">${renderLicenseOptions()}</select></label>
          </div>
        </details>
        <div id="activeFilters" class="activeFilters" aria-label="${t('Active filters')}">${renderActiveFilters()}</div>
      </section>
      <section class="dependencySection">
        <div class="sectionHeader">
          <div><h2 id="dependenciesTitle" tabindex="-1">${t('Dependencies')}</h2><p id="resultCount" role="status" aria-live="polite">${t('{0} of {1} packages', formatNumber(visibleDependencies.length), formatNumber(state.dependencies.length))}</p></div>
          <div class="tableTools">
            <div id="scrollTools" hidden>
              <button type="button" aria-controls="dependencyTable" aria-label="${t('Scroll left')}">←</button>
              <span>${t('Scroll horizontally')}</span>
              <button type="button" aria-controls="dependencyTable" aria-label="${t('Scroll right')}">→</button>
            </div>
            ${renderColumnPicker()}
          </div>
        </div>
        ${
          !state.isLoading && batchIndices.size
            ? `<div class="batchBar">
          <label><input type="checkbox" id="batchAll"> ${t('Select visible updates')}</label>
          <button class="secondaryButton compactButton" id="batchRun" disabled>${t('Update ({0})', 0)}</button>
          <button class="secondaryButton compactButton" id="batchRemove" disabled>${t('Uninstall ({0})', 0)}</button>
          <span class="batchScan"><button class="secondaryButton compactButton" id="findUnused">${t('Find unused packages')}</button></span>
        </div>`
            : ''
        }
        ${state.offline ? `<p role="status">${t('Offline. Showing local data and previous results. Security checks are paused.')}</p>` : ''}
        ${state.differenceCount ? `<p class="versionWarning" role="status">${t('Packages with different versions or ranges across projects: {0}', state.differenceCount)}</p>` : ''}
        <div id="dependencyTable">${renderDependencyContent(visibleDependencies)}</div>
      </section>
    `);
    requiredElement('skipToDependencies').addEventListener('click', () => {
      requiredElement('dependenciesTitle').focus();
    });
    requiredElement('packageSelect').addEventListener('change', (event) => {
      clearTimeout(searchTimer);
      sendFilters();
      vscode.postMessage({
        type: 'selectPackageJson',
        path: (event.target as HTMLInputElement | HTMLSelectElement).value
      });
    });
    requiredElement('offlineButton').addEventListener('click', () => {
      vscode.postMessage({ type: 'setOffline', enabled: !state.offline });
    });
    requiredElement('refreshAllButton').addEventListener('click', () => {
      clearTimeout(searchTimer);
      sendFilters();
      vscode.postMessage({ type: state.isLoading ? 'stopLoading' : 'refreshAll' });
    });
    for (const [id, type] of [
      ['exportCsvButton', 'exportCsv'],
      ['exportSbomButton', 'exportSbom']
    ] as const) {
      requiredElement(id).addEventListener('click', () => {
        clearTimeout(searchTimer);
        sendFilters();
        const menu = document.querySelector<HTMLDetailsElement>('.exportPicker');
        if (menu) menu.open = false;
        vscode.postMessage({ type });
      });
    }
    document.querySelectorAll<HTMLButtonElement>('[data-quick-view]').forEach((button) => {
      button.addEventListener('click', () => {
        const view = button.dataset.quickView;
        setViewFilters({
          ...filterDefaults,
          updateFilter: view === 'updates' ? 'update' : 'all',
          riskFilter: view === 'risk' ? 'vulnerable' : 'all'
        });
      });
    });
    document.querySelectorAll<HTMLSelectElement>('[data-view-filter]').forEach((select) => {
      select.addEventListener('change', () =>
        setViewFilters({ [select.dataset.viewFilter as keyof typeof filterChoices]: select.value })
      );
    });
    requiredElement('filtersPanel').addEventListener('toggle', (event) => {
      state.filtersOpen = (event.currentTarget as HTMLDetailsElement).open;
      persistViewState();
    });
    requiredElement('activeFilters').addEventListener('click', handleFilterClear);
    requiredElement('dependencyTable').addEventListener('click', handleFilterClear);
    requiredElement('sortSelect').addEventListener('change', (event) => {
      state.sortBy = (event.target as HTMLInputElement | HTMLSelectElement).value;
      persistViewState();
      updateDependencyTable();
    });
    requiredElement('searchInput').addEventListener('input', (event) =>
      setViewFilters(
        { searchQuery: (event.target as HTMLInputElement | HTMLSelectElement).value },
        true
      )
    );
    requiredElement('searchInput').addEventListener('keydown', (event) => {
      if (event.key === 'Escape') setViewFilters({ searchQuery: '' });
    });
    document
      .getElementById('findUnused')
      ?.addEventListener('click', () => vscode.postMessage({ type: 'findUnused' }));
    document.getElementById('batchAll')?.addEventListener('change', (event) => {
      selectedPackages.clear();
      if ((event.target as HTMLInputElement).checked)
        for (const entry of getVisibleDependencies())
          if (entry.batchEligible) selectedPackages.add(batchIndices.get(entry));
      syncBatch();
    });
    for (const [id, type] of [
      ['batchRun', 'runBatch'],
      ['batchRemove', 'uninstall']
    ] as const)
      document.getElementById(id)?.addEventListener('click', () => {
        if (!selectedPackages.size || state.updateBusy || state.isLoading) return;
        vscode.postMessage({
          type,
          indices: [...selectedPackages],
          viewRevision: state.viewRevision,
          packageJsonPath: state.selectedPackageJson
        });
      });
    requiredElement('dependencyTable').addEventListener('change', (event) => {
      const value = (event.target as HTMLElement).dataset.batchIndex;
      if (value === undefined) return;
      if ((event.target as HTMLInputElement).checked) selectedPackages.add(Number(value));
      else selectedPackages.delete(Number(value));
      syncBatch();
    });
    indexRenderedRows(visibleDependencies);
    syncBatch(visibleDependencies);
    bindPackageButtons();
    bindColumnPicker();
    bindColumnResizers();
    updateFilterControls();
    if (focusedId) document.getElementById(focusedId)?.focus();
    if (showingDetail || returnPackage) {
      const scroller = document.querySelector('.tableScroller');
      if (scroller) scroller.scrollLeft = listScrollLeft;
      window.scrollTo(0, listScrollTop);
      const origin = Array.from(
        document.querySelectorAll<HTMLButtonElement>('.name[data-package]')
      ).find((button) => packageKey(button) === returnPackage);
      const target = origin ?? requiredElement('dependenciesTitle');
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      returnPackage = undefined;
    }
    showingDetail = false;
  }

  function overviewCount(unchecked, count) {
    if (state.isLoading) return '—';
    return unchecked && !count ? t('Unknown') : formatNumber(count);
  }

  function renderOverview() {
    const unknown = {
      all: 0,
      updates: state.dependencies.filter(
        (d) => d.registryError || !d.latestVersion || d.updateType === 'unknown'
      ).length,
      risk: state.dependencies.filter(
        (d) =>
          d.auditStatus === 'unknown' ||
          d.osvStatus === 'error' ||
          d.transitiveOsvStatus === 'error'
      ).length
    };
    const cards = [
      ['all', t('All packages'), state.dependencies.length, t('Browse this project')],
      [
        'updates',
        t('Updates available'),
        filterByUpdate(state.dependencies, 'update').length,
        t('Choose a target version')
      ],
      [
        'risk',
        t('Vulnerable'),
        filterByRisk(state.dependencies, 'vulnerable').length,
        t('Review security findings')
      ]
    ];
    return cards
      .map(
        ([key, label, count, hint]) =>
          `<button class="overviewCard ${key}" data-quick-view="${key}" aria-pressed="false" ${state.isLoading ? 'disabled' : ''}><span>${label}</span><strong>${overviewCount(unknown[key], count)}</strong><small>${!state.isLoading && unknown[key] ? t('{0} unchecked', unknown[key]) : hint}</small></button>`
      )
      .join('');
  }

  function getActiveFilters() {
    return Object.keys(filterDefaults).filter(
      (key) => state[key] !== filterDefaults[key] && state[key]
    );
  }

  function renderActiveFilters() {
    const keys = getActiveFilters();
    if (!keys.length) return '';
    const chips = keys.map((key) => {
      let label: string;
      if (key === 'searchQuery') {
        label = t('Search: {0}', state[key]);
      } else if (key === 'licenseFilter') {
        const licenseLabel =
          state[key] === '__unknown__' ? t('Unknown') : getLicenseDisplayValue(state[key]);
        label = t('License: {0}', licenseLabel);
      } else {
        label = filterChoices[key].find(([value]) => value === state[key])?.[1] || state[key];
      }
      return `<button class="filterChip" data-clear-filter="${key}" title="${escapeAttr(t('Remove {0}', label))}" aria-label="${escapeAttr(t('Remove {0}', label))}">${escapeHtml(label)} <span aria-hidden="true">×</span></button>`;
    });
    return `${chips.join('')}<button class="textButton" data-clear-all>${t('Clear all')}</button>`;
  }

  function handleFilterClear(event) {
    const button = (event.target as Element).closest('button');
    if (button?.hasAttribute('data-clear-all')) {
      setViewFilters({ ...filterDefaults });
      document.getElementById('searchInput')?.focus();
    } else if (button?.dataset.clearFilter) {
      setViewFilters({ [button.dataset.clearFilter]: filterDefaults[button.dataset.clearFilter] });
      document.getElementById('searchInput')?.focus();
    }
  }

  function setViewFilters(patch, debounce = false) {
    clearTimeout(searchTimer);
    Object.assign(state, patch);
    persistViewState();
    updateFilterControls();
    updateDependencyTable(true);
    if (debounce) searchTimer = setTimeout(sendFilters, 200);
    else sendFilters();
  }

  function sendFilters() {
    vscode.postMessage({
      type: 'setFilters',
      filters: {
        filter: state.filter,
        riskFilter: state.riskFilter,
        updateFilter: state.updateFilter,
        licenseFilter: state.licenseFilter,
        searchQuery: state.searchQuery
      }
    });
  }

  function updateFilterControls() {
    const search = document.getElementById('searchInput') as HTMLInputElement;
    if (search && search.value !== state.searchQuery) search.value = state.searchQuery;
    document.querySelectorAll<HTMLSelectElement>('[data-view-filter]').forEach((select) => {
      select.value = state[select.dataset.viewFilter as keyof typeof filterChoices];
    });
    const chips = document.getElementById('activeFilters');
    if (chips) chips.innerHTML = DOMPurify.sanitize(renderActiveFilters());
    const count = document.getElementById('filterCount');
    if (count) count.textContent = String(getActiveFilters().length || '');
    document.querySelectorAll<HTMLButtonElement>('[data-quick-view]').forEach((button) => {
      const expected = {
        ...filterDefaults,
        updateFilter: button.dataset.quickView === 'updates' ? 'update' : 'all',
        riskFilter: button.dataset.quickView === 'risk' ? 'vulnerable' : 'all'
      };
      button.setAttribute(
        'aria-pressed',
        String(Object.keys(expected).every((key) => state[key] === expected[key]))
      );
    });
  }

  document.addEventListener('click', (event) => {
    for (const selector of ['.exportPicker', '.columnPicker']) {
      if (!(event.target as Element).closest(selector)) {
        const menu = document.querySelector<HTMLDetailsElement>(selector);
        if (menu) menu.open = false;
      }
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      const menu = (event.target as Element).closest<HTMLDetailsElement>(
        '.exportPicker, .columnPicker'
      );
      if (menu) {
        menu.open = false;
        menu.querySelector('summary')?.focus();
      }
    }
    if (
      event.key === '/' &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !(event.target as Element).closest('input, select, textarea, [contenteditable]')
    ) {
      const search = document.getElementById('searchInput') as HTMLInputElement;
      if (search) {
        event.preventDefault();
        search.focus();
      }
    }
  });

  function renderDependencyContent(visibleDependencies) {
    if (state.isLoading) {
      return (
        renderInlineLoading(state.message) +
        (state.dependencies.length ? renderDependencyTable(visibleDependencies) : '')
      );
    }
    if (state.message) {
      return `<p class="empty">${escapeHtml(state.message)}</p>`;
    }
    const notices: string[] = [];
    if (state.hostUnavailable)
      notices.push(
        t('The VS Code extension host did not respond. Select Refresh or reload the window.')
      );
    else if (state.loadingStopped) notices.push(state.stopReason || '');
    if (state.dependencies.some((entry) => entry.cachedAt)) {
      notices.push(
        t('Previous results are cached. Check the version timestamp before relying on them.')
      );
    }
    const failed = state.dependencies.filter((entry) => entry.registryError);
    if (
      failed.length ||
      state.dependencies.some((d) => d.osvStatus === 'error' || d.transitiveOsvStatus === 'error')
    )
      notices.push(t('See Output → npm Packages for network diagnostics.'));
    if (failed.length)
      notices.push(
        t(
          'Registry lookup failed for {0} of {1}. {2}: {3}. Select Refresh to retry.',
          failed.length,
          state.dependencies.length,
          failed[0].name,
          failed[0].registryError
        )
      );
    const noticeMarkup = notices.map((notice) => `<p>${escapeHtml(notice)}</p>`).join('');
    return (
      (notices.length ? `<div class="listNotice" role="status">${noticeMarkup}</div>` : '') +
      renderDependencyTable(visibleDependencies)
    );
  }

  function syncBatch(visible?: import('../lib/types').Dependency[]) {
    const all = document.getElementById('batchAll') as HTMLInputElement;
    const run = document.getElementById('batchRun') as HTMLButtonElement;
    if (!all || !run) return;
    const remove = document.getElementById('batchRemove') as HTMLButtonElement;
    const rows = visible || getVisibleDependencies();
    const indices = new Set(rows.map((entry) => batchIndices.get(entry)));
    for (const index of selectedPackages) if (!indices.has(index)) selectedPackages.delete(index);
    const count = selectedPackages.size;
    const updates = rows.filter((entry) => entry.batchEligible);
    const checked = updates.filter((entry) => selectedPackages.has(batchIndices.get(entry))).length;
    all.checked = checked > 0 && checked === updates.length;
    all.indeterminate = checked > 0 && checked < updates.length;
    all.disabled = Boolean(state.updateBusy) || !updates.length;
    (requiredElement('findUnused') as HTMLButtonElement).disabled = Boolean(state.updateBusy);
    remove.disabled = Boolean(state.updateBusy) || !count;
    remove.textContent = t('Uninstall ({0})', count);
    run.disabled = Boolean(state.updateBusy) || !count || checked !== count;
    run.textContent = state.updateBusy ? t('Working…') : t('Update ({0})', checked);
    document.querySelectorAll<HTMLInputElement>('[data-batch-index]').forEach((input) => {
      input.checked = selectedPackages.has(Number(input.dataset.batchIndex));
      input.disabled = Boolean(state.updateBusy);
    });
  }

  function batchCheckbox(entry) {
    if (!batchIndices.has(entry) || state.isLoading) return '';
    const label = t(
      'Select {0}',
      entry.projectLabel ? `${entry.name} · ${entry.projectLabel}` : entry.name
    );
    return `<input type="checkbox" data-batch-index="${batchIndices.get(entry)}" aria-label="${escapeAttr(label)}">`;
  }

  function indexRenderedRows(dependencies) {
    renderedRows.clear();
    const rows = document.querySelectorAll(
      '#dependencyTable .row:not(.head), #dependencyTable .packageCard'
    );
    if (rows.length === dependencies.length) {
      rows.forEach((row, index) => {
        renderedRows.set(dependencies[index], row);
      });
    }
  }

  function updateDependencyTable(filtersOnly = false) {
    const dependencyTable = document.getElementById('dependencyTable');
    if (!dependencyTable) {
      return;
    }

    const visible = getVisibleDependencies();
    const count = document.getElementById('resultCount');
    if (count)
      count.textContent = t(
        '{0} of {1} packages',
        formatNumber(visible.length),
        formatNumber(state.dependencies.length)
      );
    // Filters preserve sort order. Keep the sanitized rows and their event handlers
    // unless the new result needs a row we have not rendered yet.
    if (filtersOnly && visible.length && visible.every((entry) => renderedRows.has(entry))) {
      const matches = new Set(visible);
      for (const [entry, row] of renderedRows) {
        const hide = !matches.has(entry);
        if (row.hidden !== hide) row.hidden = hide;
      }
      syncBatch(visible);
      return;
    }
    dependencyTable.innerHTML = DOMPurify.sanitize(renderDependencyContent(visible));
    indexRenderedRows(visible);
    syncBatch(visible);
    bindPackageButtons(dependencyTable);
    bindColumnResizers();
  }

  function bindColumnPicker() {
    document.querySelectorAll<HTMLInputElement>('[data-column-toggle]').forEach(bindColumnToggle);
    document.querySelectorAll<HTMLButtonElement>('[data-column-preset]').forEach((button) => {
      button.addEventListener('click', () => {
        state.visibleColumns =
          button.dataset.columnPreset === 'all'
            ? tableColumns.map((column) => column.key)
            : [...defaultVisibleColumns];
        document.querySelectorAll<HTMLInputElement>('[data-column-toggle]').forEach((checkbox) => {
          checkbox.checked = state.visibleColumns.includes(checkbox.dataset.columnToggle || '');
        });
        handleColumnToggleChange();
      });
    });
  }

  function bindColumnToggle(checkbox) {
    checkbox.addEventListener('change', handleColumnToggleChange);
  }

  function handleColumnToggleChange() {
    const selected = [
      ...document.querySelectorAll<HTMLInputElement>('[data-column-toggle]:checked')
    ].map(getColumnToggleKey);
    state.visibleColumns = normalizeVisibleColumns(selected);
    persistViewState();
    vscode.postMessage({ type: 'setVisibleColumns', columns: state.visibleColumns });
    updateDependencyTable();
    updateColumnSummary();
  }

  function getColumnToggleKey(input) {
    return input.dataset.columnToggle;
  }

  function bindPackageButtons(root: ParentNode = document) {
    root.querySelectorAll<HTMLButtonElement>('.name[data-package]').forEach((button) => {
      button.addEventListener('click', () => {
        if (document.getElementById('dependencyTable')) {
          returnPackage = packageKey(button);
          listScrollTop = window.scrollY;
          listScrollLeft = document.querySelector('.tableScroller')?.scrollLeft ?? 0;
        }
        if (button.dataset.projectPath) {
          vscode.postMessage({
            type: 'openPackage',
            name: button.dataset.package ?? '',
            projectPath: button.dataset.projectPath,
            dependencyType: button.dataset.dependencyType
          });
          return;
        }
        vscode.postMessage({ type: 'openPackage', name: button.dataset.package ?? '' });
      });
    });

    root.querySelectorAll<HTMLButtonElement>('[data-update-package]').forEach((button) => {
      button.addEventListener('click', (event) => {
        event.stopPropagation();
        vscode.postMessage({
          type: 'runUpdate',
          name: button.dataset.updatePackage ?? '',
          packageJsonPath: state.selectedPackageJson
        });
      });
    });
  }

  function getVisibleDependencies() {
    const typed = state.dependencies.filter(
      (dependency) => state.filter === 'all' || dependency.type === state.filter
    );
    const filtered = filterByLicense(
      filterByUpdate(filterByRisk(typed, state.riskFilter), state.updateFilter),
      state.licenseFilter
    );
    const matching = filterDependencyEntries(filtered, state.searchQuery);
    const priority = (dependency) => {
      if (state.sortBy === 'updates') {
        return { major: 3, minor: 2, patch: 1 }[dependency.updateType] || 0;
      }
      if (state.sortBy === 'risk') {
        return riskPriority(dependency);
      }
      return 0;
    };
    return matching.sort((a, b) => priority(b) - priority(a) || a.name.localeCompare(b.name));
  }

  function riskPriority(dependency) {
    if (hasKev(dependency)) return 7;
    if (filterByRisk([dependency], 'vulnerable').length) return 6;
    if (dependency.deprecated) return 2;
    if (dependency.auditStatus === 'unknown') return 1;
    return 0;
  }

  function filterByRisk(dependencies, riskFilter) {
    if (!riskFilter || riskFilter === 'all') {
      return dependencies;
    }

    return dependencies.filter((dependency) => {
      if (riskFilter === 'vulnerable') {
        return (
          dependency.auditStatus === 'vulnerable' ||
          dependency.transitiveVulnerabilityCount > 0 ||
          hasOsv(dependency) ||
          hasKev(dependency)
        );
      }
      if (riskFilter === 'deprecated') {
        return dependency.deprecated;
      }
      if (riskFilter === 'notChecked') {
        return dependency.auditStatus === 'unknown';
      }
      if (riskFilter === 'ok') {
        return (
          !dependency.deprecated &&
          dependency.auditStatus !== 'vulnerable' &&
          dependency.auditStatus !== 'unknown' &&
          !dependency.transitiveVulnerabilityCount &&
          !hasOsv(dependency) &&
          !hasKev(dependency)
        );
      }
      return true;
    });
  }

  function filterByUpdate(dependencies, updateFilter) {
    if (!updateFilter || updateFilter === 'all') {
      return dependencies;
    }

    return dependencies.filter((dependency) => {
      if (updateFilter === 'update') {
        return ['major', 'minor', 'patch'].includes(dependency.updateType);
      }
      return dependency.updateType === updateFilter;
    });
  }

  function filterByLicense(dependencies, licenseFilter) {
    if (!licenseFilter || licenseFilter === 'all') {
      return dependencies;
    }

    return dependencies.filter(
      (dependency) => getLicenseFilterValue(dependency.license) === licenseFilter
    );
  }

  function renderDependencyTable(dependencies) {
    if (!dependencies.length) {
      const clearButton = getActiveFilters().length
        ? `<button class="secondaryButton" data-clear-all>${t('Clear search and filters')}</button>`
        : '';
      return `<div class="emptyState"><strong>${state.dependencies.length ? t('No matching packages') : t('No dependencies yet')}</strong><p>${state.dependencies.length ? t('Try another search or remove a filter.') : t('Select a project with dependencies in package.json.')}</p>${clearButton}</div>`;
    }

    if (compactView?.matches) {
      return `<div class="packageCards">${dependencies.map(renderPackageCard).join('')}</div>`;
    }
    const visibleColumns = normalizeVisibleColumns(state.visibleColumns);
    const visibleColumnDefs = tableColumns.filter((column) => visibleColumns.includes(column.key));

    return `
      <div class="tableScroller" tabindex="0" role="region" aria-labelledby="dependenciesTitle" aria-describedby="resultCount">
        <div class="list" role="table" aria-labelledby="dependenciesTitle">
        <div class="row head" role="row">
          ${renderHeaderCell(packageColumn)}
          ${visibleColumnDefs.map(renderHeaderCell).join('')}
        </div>
        ${dependencies
          .map(
            (dependency) => `
          <div class="row ${getUpdateRowClass(dependency)}" role="row">
            <div class="batchPackage" role="rowheader">${batchCheckbox(dependency)}<button class="name ${dependency.status}" data-package="${escapeAttr(dependency.name)}" ${dependency.projectPath ? `data-project-path="${escapeAttr(dependency.projectPath)}" data-dependency-type="${escapeAttr(dependency.type)}"` : ''} title="${escapeAttr(dependency.description || dependency.name)}">
              ${escapeHtml(dependency.name)}${projectOrigin(dependency)}
            </button></div>
            ${visibleColumnDefs.map((column) => renderDependencyCell(column.key, dependency)).join('')}
          </div>
        `
          )
          .join('')}
        </div>
      </div>
    `;
  }

  function projectOrigin(dependency) {
    if (!dependency.projectLabel) return '';
    const label = `<small class="projectOrigin">${escapeHtml(dependency.projectLabel)}</small>`;
    if (!dependency.versionDifference) return label;
    const warning = dependency.differentDeclarations
      ? t('Different ranges: {0}', dependency.versionDifference)
      : t('Different versions: {0}', dependency.versionDifference);
    return `${label}<small class="versionWarning">⚠ ${escapeHtml(warning)}</small>`;
  }

  function renderPackageCard(dependency) {
    return `<article class="packageCard ${getUpdateRowClass(dependency)}">
      <div class="cardTitle">${batchCheckbox(dependency)}<button class="name" data-package="${escapeAttr(dependency.name)}" ${dependency.projectPath ? `data-project-path="${escapeAttr(dependency.projectPath)}" data-dependency-type="${escapeAttr(dependency.type)}"` : ''}>${escapeHtml(dependency.name)}${projectOrigin(dependency)}</button><span class="pill">${dependency.type === 'dependencies' ? t('Production') : t('Development')}</span></div>
      <p class="cardDescription">${escapeHtml(dependency.description || t('No description available.'))}</p>
      <div class="cardVersions"><span><small>${t('Declared')}</small>${escapeHtml(dependency.currentVersion)}</span><span aria-hidden="true">→</span><span><small>${t('Latest')}</small>${renderLatest(dependency, t('Unknown'))}</span></div>
      <div class="cardFooter"><div class="cardBadges">${renderUpdate(dependency)} ${renderRisk(dependency)}</div>${renderUpdateAction(dependency)}</div>
    </article>`;
  }

  function renderHeaderCell(column) {
    return `
      <span role="columnheader" aria-label="${escapeAttr(column.label)}" class="columnHeader" data-column-header="${escapeAttr(column.key)}">
        <span>${escapeHtml(column.label)}</span>
        <span class="columnResizeHandle" data-column-resize="${escapeAttr(column.key)}" title="${escapeAttr(t('Resize {0} (arrow keys)', column.label))}" tabindex="0" role="separator" aria-label="${escapeAttr(t('Resize {0}', column.label))}" aria-orientation="vertical" aria-valuemin="${column.minWidth}" aria-valuemax="${column.maxWidth}" aria-valuenow="${getColumnWidth(column.key)}"></span>
      </span>
    `;
  }

  function renderDependencyCell(columnKey, dependency) {
    switch (columnKey) {
      case 'type':
        return `<span role="cell" class="pill">${dependency.type === 'dependencies' ? t('dep') : t('dev')}</span>`;
      case 'license':
        return `<span role="cell" class="licenseCell">${renderLicense(dependency.license)}</span>`;
      case 'current':
        return `<span role="cell" class="version">${escapeHtml(dependency.currentVersion)}</span>`;
      case 'lock':
        return `<span role="cell" class="lockCell">${renderLockBadge(dependency)}</span>`;
      case 'currentPublished':
        return `<span role="cell" class="version">${renderDate(dependency.resolvedPublishedAt)}</span>`;
      case 'latest':
        return `<span role="cell" class="version">${renderLatest(dependency, '-')}</span>`;
      case 'latestPublished':
        return `<span role="cell" class="version">${renderDate(dependency.latestPublishedAt)}</span>`;
      case 'update':
        return `<span role="cell" class="update">${renderUpdate(dependency)}</span>`;
      case 'risk':
        return `<span role="cell" class="risk">${renderRisk(dependency)}</span>`;
      case 'action':
        return `<span role="cell" class="actionCell">${renderUpdateAction(dependency)}</span>`;
      default:
        return '';
    }
  }

  function renderColumnPicker() {
    const visibleColumns = normalizeVisibleColumns(state.visibleColumns);
    return `
      <details class="columnPicker">
        <summary>
          ${t('Columns')}
          <span id="columnSummary">${formatNumber(visibleColumns.length + 1)}</span>
        </summary>
        <div class="columnMenu">
          <div class="columnPresets"><button class="textButton" data-column-preset="essential">${t('Essential')}</button><button class="textButton" data-column-preset="all">${t('All columns')}</button></div>
          <label class="columnOption disabled">
            <input type="checkbox" checked disabled>
            <span>${t('Package')}</span>
          </label>
          ${tableColumns
            .map(
              (column) => `
            <label class="columnOption">
              <input type="checkbox" data-column-toggle="${escapeAttr(column.key)}" ${visibleColumns.includes(column.key) ? 'checked' : ''}>
              <span>${escapeHtml(column.label)}</span>
            </label>
          `
            )
            .join('')}
        </div>
      </details>
    `;
  }

  function updateColumnSummary() {
    const summary = document.getElementById('columnSummary');
    if (summary) {
      summary.textContent = String(normalizeVisibleColumns(state.visibleColumns).length + 1);
    }
  }

  function normalizeVisibleColumns(columns) {
    const allowed = new Set(tableColumns.map((column) => column.key));
    return Array.isArray(columns)
      ? columns.filter((column) => allowed.has(column))
      : defaultVisibleColumns;
  }

  function normalizeColumnWidths(widths) {
    const normalized = {};
    const source = widths && typeof widths === 'object' && !Array.isArray(widths) ? widths : {};
    allTableColumns.forEach((column) => {
      normalized[column.key] = clampColumnWidth(column.key, source[column.key]);
    });
    return normalized;
  }

  function getColumnDefinition(columnKey) {
    return allTableColumns.find((column) => column.key === columnKey);
  }

  function getColumnWidth(columnKey) {
    return clampColumnWidth(columnKey, state.columnWidths?.[columnKey]);
  }

  function clampColumnWidth(columnKey, value) {
    const column = getColumnDefinition(columnKey);
    if (!column) {
      return Number(value) || 0;
    }
    const width = Number(value);
    const effectiveWidth = Number.isFinite(width) ? width : column.defaultWidth;
    return Math.min(Math.max(Math.round(effectiveWidth), column.minWidth), column.maxWidth);
  }

  function getDependencyGridTemplate(
    visibleColumnDefs = tableColumns.filter((column) =>
      normalizeVisibleColumns(state.visibleColumns).includes(column.key)
    )
  ) {
    return [
      `minmax(${getColumnWidth('package')}px, 1fr)`,
      ...visibleColumnDefs.map((column) => `${getColumnWidth(column.key)}px`)
    ].join(' ');
  }

  function getDependencyMinWidth(visibleColumnDefs) {
    return [packageColumn, ...visibleColumnDefs].reduce(
      (total, column) => total + getColumnWidth(column.key) + 6,
      16
    );
  }

  function applyColumnWidths() {
    const list = document.querySelector<HTMLElement>('.list');
    if (!list) {
      return;
    }
    const visibleColumnDefs = tableColumns.filter((column) =>
      normalizeVisibleColumns(state.visibleColumns).includes(column.key)
    );
    list.style.setProperty(
      '--action-width',
      visibleColumnDefs.some((column) => column.key === 'action')
        ? `${getColumnWidth('action') + 12}px`
        : '0px'
    );
    list.style.setProperty('--dependency-columns', getDependencyGridTemplate(visibleColumnDefs));
    list.style.setProperty(
      '--dependency-min-width',
      `${getDependencyMinWidth(visibleColumnDefs)}px`
    );
  }

  let tableObserver: ResizeObserver | undefined;

  function bindTableScroll() {
    tableObserver?.disconnect();
    const tools = document.getElementById('scrollTools');
    if (!tools) return;
    tools.hidden = true;
    const scroller = document.querySelector<HTMLElement>('.tableScroller');
    const list = scroller?.querySelector('.list');
    if (!scroller || !list) return;
    const [left, right] = tools.querySelectorAll('button');
    const sync = () => {
      const limit = scroller.scrollWidth - scroller.clientWidth;
      tools.hidden = limit <= 1;
      left.setAttribute('aria-disabled', String(scroller.scrollLeft <= 1));
      right.setAttribute('aria-disabled', String(scroller.scrollLeft >= limit - 1));
      scroller.classList.toggle('moreRight', scroller.scrollLeft < limit - 1);
    };
    for (const button of [left, right]) {
      button.onclick = () => {
        if (button.getAttribute('aria-disabled') === 'true') return;
        scroller.scrollBy({ left: (button === left ? -1 : 1) * scroller.clientWidth * 0.7 });
      };
    }
    scroller.addEventListener('scroll', sync);
    tableObserver = new ResizeObserver(sync);
    tableObserver.observe(scroller);
    tableObserver.observe(list);
  }

  function bindColumnResizers() {
    bindTableScroll();
    applyColumnWidths();
    document.querySelectorAll('[data-column-resize]').forEach(bindColumnResizer);
  }

  function bindColumnResizer(handle) {
    handle.addEventListener('pointerdown', startColumnResize);
    handle.addEventListener('keydown', (event) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const key = handle.dataset.columnResize;
      const column = getColumnDefinition(key);
      if (!column) return;
      let width: number;
      if (event.key === 'Home') {
        width = column.minWidth;
      } else if (event.key === 'End') {
        width = column.maxWidth;
      } else {
        width = getColumnWidth(key) + (event.key === 'ArrowRight' ? 10 : -10);
      }
      state.columnWidths[key] = clampColumnWidth(key, width);
      handle.setAttribute('aria-valuenow', state.columnWidths[key]);
      applyColumnWidths();
      persistViewState();
      vscode.postMessage({ type: 'setColumnWidths', widths: state.columnWidths });
    });
  }

  function startColumnResize(event) {
    event.preventDefault();
    const handle = event.currentTarget;
    const columnKey = handle.dataset.columnResize;
    const startX = event.clientX;
    const startWidth = getColumnWidth(columnKey);
    handle.setPointerCapture(event.pointerId);
    document.body.classList.add('resizingColumns');

    const onPointerMove = (moveEvent) => {
      state.columnWidths = normalizeColumnWidths({
        ...state.columnWidths,
        [columnKey]: startWidth + moveEvent.clientX - startX
      });
      applyColumnWidths();
      handle.setAttribute('aria-valuenow', getColumnWidth(columnKey));
    };

    const onPointerUp = () => {
      handle.removeEventListener('pointermove', onPointerMove);
      handle.removeEventListener('pointerup', onPointerUp);
      handle.removeEventListener('pointercancel', onPointerUp);
      document.body.classList.remove('resizingColumns');
      persistViewState();
      vscode.postMessage({ type: 'setColumnWidths', widths: state.columnWidths });
    };

    handle.addEventListener('pointermove', onPointerMove);
    handle.addEventListener('pointerup', onPointerUp);
    handle.addEventListener('pointercancel', onPointerUp);
  }

  function persistViewState() {
    const previous = vscode.getState() || {};
    vscode.setState({
      ...previous,
      visibleColumns: state.visibleColumns,
      columnWidths: state.columnWidths,
      filter: state.filter,
      riskFilter: state.riskFilter,
      updateFilter: state.updateFilter,
      licenseFilter: state.licenseFilter,
      searchQuery: state.searchQuery,
      sortBy: state.sortBy,
      filtersOpen: state.filtersOpen
    });
  }

  function renderDetailUpdateButton(detail) {
    let updateButtonMarkup = '';
    if (canUpdateDependency(detail)) {
      const disabledAttribute = state.updateBusy ? 'disabled' : '';
      updateButtonMarkup = `<button class="primaryUpdate updateButton" data-update-package="${escapeAttr(detail.name)}" ${disabledAttribute}>${t('Choose version…')}</button>`;
    }
    return updateButtonMarkup;
  }

  function renderDetail(detail) {
    tableObserver?.disconnect();
    renderedRows.clear();
    showingDetail = true;
    const updateButtonMarkup = renderDetailUpdateButton(detail);
    app.innerHTML = DOMPurify.sanitize(`
      <div class="detailPage">
        <header class="packageHeader">
          <button id="backButton" class="backButton" title="${t('Back to dependencies')}" aria-label="${t('Back to dependencies')}">‹</button>
          <div class="packageIdentity">
            <div class="packageTitleLine">
              <h1 id="packageTitle" tabindex="-1">${escapeHtml(detail.name)}</h1>
              <span class="risk packageRisk">${renderRisk(detail)}</span>
              ${updateButtonMarkup}
              <button id="copyPackageButton" class="secondaryButton compactButton">${t('Copy Package Info…')}</button>
              <button id="refreshPackageButton" ${state.offline ? 'disabled' : ''} class="secondaryButton compactButton" data-package="${escapeAttr(detail.name)}" title="${t('Clear cache and reload this package')}">${t('Refresh')}</button>
            </div>
            <p>${escapeHtml(detail.description || t('No description provided.'))}</p>
          </div>
        </header>

        <div id="updateStatus">${renderUpdateStatus()}</div>
        <div class="packageLayout">
          <article class="readmePanel">
            <div class="sectionTitle">README</div>
            <div class="readme">${detail.localOnly ? t('Local data only. Registry details are unavailable.') : detail.readmeHtml || ''}</div>
          </article>

          <aside class="packageSidebar">
            <section class="sideSection">
              <h2>${t('Install')}</h2>
              <code class="installCommand">${escapeHtml(detail.installCommand || `npm install ${detail.name}`)}</code>
            </section>

            <section class="sideSection">
              <h2>${t('Versions')}</h2>
              <dl class="facts">
                <div><dt>${t('Resolved')}</dt><dd>${escapeHtml(detail.resolvedVersion || t('Unavailable'))}</dd></div>
                ${detail.referenceVersion && detail.referenceVersion !== detail.resolvedVersion ? `<div><dt>${t('Metadata reference version')}</dt><dd>${escapeHtml(detail.referenceVersion)}</dd></div>` : ''}
                <div><dt>${t('Resolved published')}</dt><dd>${renderDate(detail.resolvedPublishedAt)}</dd></div>
                <div><dt>${t('Latest')}</dt><dd>${renderLatest(detail, '-')}</dd></div>
                <div><dt>${t('Latest published')}</dt><dd>${renderDate(detail.latestPublishedAt)}</dd></div>
                <div><dt>${t('Update')}</dt><dd>${renderUpdate(detail)}</dd></div>
                ${detail.license ? `<div><dt>${t('License')}</dt><dd>${escapeHtml(detail.license)}</dd></div>` : ''}
              </dl>
            </section>

            ${renderDependencyTreeContext(detail)}

            <section class="sideSection">
              <h2>${t('Lockfile')}</h2>
              <dl class="facts">
                <div><dt>${t('Manager')}</dt><dd>${renderPackageManager(detail.packageManager)}</dd></div>
                <div><dt>${t('Status')}</dt><dd>${renderLockBadge(detail)}</dd></div>
                ${detail?.lockInfo.label ? `<div><dt>${t('File')}</dt><dd>${escapeHtml(detail.lockInfo.label)}</dd></div>` : ''}
                ${detail?.lockInfo.lockfileVersion ? `<div><dt>lockfileVersion</dt><dd>${escapeHtml(detail.lockInfo.lockfileVersion)}</dd></div>` : ''}
                ${detail.lockPath ? `<div><dt>${t('Package path')}</dt><dd>${escapeHtml(detail.lockPath)}</dd></div>` : ''}
                ${detail.lockResolved ? `<div><dt>${t('Tarball')}</dt><dd><a href="${escapeAttr(detail.lockResolved)}">${escapeHtml(shortenUrl(detail.lockResolved))}</a></dd></div>` : ''}
                ${detail.lockIntegrity ? `<div><dt>${t('Integrity')}</dt><dd><code class="integrity">${escapeHtml(detail.lockIntegrity)}</code></dd></div>` : ''}
                ${renderLockFlags(detail)}
              </dl>
            </section>

            <section class="sideSection">
              <h2>${t('Downloads')}</h2>
              <dl class="facts">
                <div><dt>${t('Weekly downloads')}</dt><dd>${detail.localOnly ? '-' : formatNumber(detail.weeklyDownloads)}</dd></div>
              </dl>
            </section>

            ${renderNpmMetadata(detail)}

            ${renderSecurity(detail)}

            <section class="sideSection">
              <h2>${t('Links')}</h2>
              <nav class="packageLinks">
                <a href="${escapeAttr(detail.npmUrl)}">npm</a>
                ${detail.homepage ? `<a href="${escapeAttr(detail.homepage)}">${t('Homepage')}</a>` : ''}
                ${detail.repository ? `<a href="${escapeAttr(detail.repository)}">${t('Repository')}</a>` : ''}
              </nav>
            </section>
          </aside>
        </div>
      </div>
    `);

    requiredElement('packageTitle').focus();
    requiredElement('backButton').addEventListener('click', () => {
      vscode.postMessage({ type: 'backToList' });
    });
    requiredElement('copyPackageButton').addEventListener('click', () => {
      vscode.postMessage({ type: 'copyPackageInfo', name: detail.name });
    });
    requiredElement('refreshPackageButton').addEventListener('click', (event) => {
      vscode.postMessage({
        type: 'refreshPackage',
        name: (event.currentTarget as HTMLElement).dataset.package ?? ''
      });
    });
    bindPackageButtons();
  }

  function bindExternalLinks() {
    app.addEventListener(
      'click',
      (event) => {
        const link = (event.target as Element).closest<HTMLAnchorElement>('a[href]');
        if (!link || !app.contains(link)) {
          return;
        }

        const href = link.getAttribute('href') || '';
        if (href.startsWith('#')) {
          return;
        }

        event.preventDefault();
        event.stopImmediatePropagation();

        const url = toExternalUrl(href);
        if (url) {
          vscode.postMessage({ type: 'openExternal', url });
        }
      },
      true
    );
  }

  function toExternalUrl(href) {
    if (href.startsWith('//')) {
      return `https:${href}`;
    }

    try {
      const url = new URL(href, window.location.href);
      if (url.protocol === 'http:' || url.protocol === 'https:' || url.protocol === 'mailto:') {
        return url.href;
      }
    } catch (error) {
      reportWebviewFallback('Ignored an invalid external URL', error);
      return '';
    }
    return '';
  }

  function renderLoading(message) {
    tableObserver?.disconnect();
    renderedRows.clear();
    const container = document.createElement('div');
    container.className = 'center';
    const spinner = document.createElement('div');
    spinner.className = 'spinner';
    const text = document.createElement('p');
    text.setAttribute('role', 'status');
    text.textContent = String(message || t('Loading...'));
    const back = document.createElement('button');
    back.textContent = t('Back to dependencies');
    back.addEventListener('click', () => vscode.postMessage({ type: 'backToList' }));
    container.append(spinner, text, back);
    app.replaceChildren(container);
    back.focus();
  }

  function renderInlineLoading(message) {
    return `
      <div class="inlineLoading" role="status" aria-live="polite">
        <div class="spinner"></div>
        <p>${escapeHtml(message || t('Loading...'))}</p>
      </div>
    `;
  }

  function renderError(message) {
    tableObserver?.disconnect();
    const container = document.createElement('div');
    container.className = 'center error';
    const text = document.createElement('p');
    text.setAttribute('role', 'alert');
    text.textContent = String(message || '');
    const retryButton = document.createElement('button');
    retryButton.id = 'retryButton';
    retryButton.textContent = t('Back to dependencies');
    retryButton.addEventListener('click', () => vscode.postMessage({ type: 'backToList' }));
    container.append(text, retryButton);
    app.replaceChildren(container);
    retryButton.focus();
  }

  function renderLicenseOptions() {
    const options = Array.isArray(state.licenseOptions) ? state.licenseOptions : [];
    const selected = state.licenseFilter || 'all';
    return [
      `<option value="all" ${selected === 'all' ? 'selected' : ''}>${t('All licenses')}</option>`,
      ...options.map(
        (option) =>
          `<option value="${escapeAttr(option.value)}" ${selected === option.value ? 'selected' : ''}>${escapeHtml(option.label)}</option>`
      )
    ].join('');
  }

  function renderCompactStatus(packageManager, lockInfo) {
    const managerLabel = formatPackageManager(packageManager);
    const lockLabel = lockInfo?.exists
      ? lockInfo.label || packageManager?.lockfile || 'lockfile'
      : t('no lock');
    return `${escapeHtml(managerLabel)} / ${escapeHtml(lockLabel)}`;
  }

  function formatPackageManager(packageManager) {
    if (!packageManager) {
      return 'npm';
    }
    const name = packageManager.label || packageManager.id || 'npm';
    const version = packageManager.version ? ` ${packageManager.version}` : '';
    return `${name}${version}`;
  }

  function renderPackageManager(packageManager) {
    const sourceLabels = {
      packageManager: 'package.json',
      lockfile: 'lockfile',
      default: 'default'
    };
    const source = packageManager?.source
      ? ` (${sourceLabels[packageManager.source] || packageManager.source})`
      : '';
    return `${escapeHtml(formatPackageManager(packageManager))}${escapeHtml(source)}`;
  }

  function renderDate(value) {
    if (!value) {
      return '-';
    }
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      return '-';
    }
    return `<time datetime="${escapeAttr(value)}">${date.toLocaleDateString()}</time>`;
  }

  function renderRisk(dependency) {
    if (dependency.previousRisk && dependency.auditStatus === 'unknown')
      return `<span class="versionWarning">${t('Previously vulnerable • unchecked')}</span>`;
    const badges: string[] = [];
    if (dependency.deprecated) {
      badges.push(`<span class="badge deprecated">${t('deprecated')}</span>`);
    }
    if (dependency.auditStatus === 'vulnerable') {
      badges.push(
        `<span class="badge vulnerable">${escapeHtml(t(dependency.maxSeverity || 'vuln'))}</span>`
      );
    }
    if (hasOsv(dependency)) {
      badges.push(
        `<span class="badge osv">OSV ${formatNumber((dependency.osvVulnerabilities || []).length + (dependency.transitiveOsvVulnerabilities || []).length)}</span>`
      );
    }
    if (hasKev(dependency)) {
      badges.push(`<span class="badge kev">KEV</span>`);
    }
    if (hasSsvc(dependency)) {
      badges.push(`<span class="badge ssvc">SSVC</span>`);
    }
    if (Number.isFinite(dependency.securitySignals?.maxEpss?.epss)) {
      badges.push(
        `<span class="badge epss">EPSS ${formatPercent(dependency.securitySignals.maxEpss.epss)}</span>`
      );
    }
    if (dependency.transitiveVulnerabilityCount) {
      badges.push(
        `<span class="badge transitive">${escapeHtml(t(dependency.transitiveMaxSeverity || 'transitive'))} ${formatNumber(dependency.transitiveVulnerabilityCount)}</span>`
      );
    }
    if (dependency.auditStatus === 'unknown') {
      badges.push(`<span class="badge unknown">${t('not checked')}</span>`);
    }
    if (dependency.osvStatus === 'error' || dependency.transitiveOsvStatus === 'error') {
      badges.push(`<span class="badge unknown">${t('OSV unavailable')}</span>`);
    }
    return badges.length ? badges.join('') : `<span class="badge ok">${t('ok')}</span>`;
  }

  function hasOsv(dependency) {
    return Boolean(
      (dependency.osvVulnerabilities || []).length ||
        (dependency.transitiveOsvVulnerabilities || []).length
    );
  }

  function hasKev(dependency) {
    return Boolean(dependency.securitySignals?.kev?.length);
  }

  function hasSsvc(dependency) {
    return Boolean(dependency.securitySignals?.ssvc?.length);
  }

  function renderLockBadge(dependency) {
    if (dependency.lockStatus === 'locked') {
      return `<span class="lockBadge locked" title="${escapeAttr(dependency.lockPath || t('Locked'))}">${escapeHtml(dependency.resolvedVersion || t('locked'))}</span>`;
    }
    if (dependency.lockStatus === 'notParsed') {
      return `<span class="lockBadge unlocked" title="${t('No matching version found in this lockfile.')}">${t('detected')}</span>`;
    }
    return `<span class="lockBadge unlocked" title="${t('Not found in lockfile')}">${t('unlocked')}</span>`;
  }

  function renderLockFlags(detail) {
    const flags: string[] = [];
    if (detail.lockDev) {
      flags.push('dev');
    }
    if (detail.lockOptional) {
      flags.push('optional');
    }
    if (detail.lockPeer) {
      flags.push('peer');
    }
    if (!flags.length) {
      return '';
    }
    const flagBadges = flags.map(renderLockFlag).join('');
    return `<div><dt>${t('Flags')}</dt><dd>${flagBadges}</dd></div>`;
  }

  function renderLockFlag(flag) {
    return `<span class="lockFlag">${escapeHtml(flag)}</span>`;
  }

  function renderDependencyTreeContext(detail) {
    if (!detail.parentName && !detail.dependencyPath) {
      return '';
    }

    const facts: string[] = [];
    if (detail.dependencyPath) {
      facts.push(renderFact(t('Path'), escapeHtml(detail.dependencyPath)));
    }
    if (detail.parentName) {
      facts.push(
        renderFact(
          t('Required by'),
          escapeHtml(`${detail.parentName}@${detail.parentVersion || '-'}`)
        )
      );
    }
    if (detail.currentVersion) {
      facts.push(renderFact(t('Requested range'), escapeHtml(detail.currentVersion)));
    }
    if (detail.resolvedFromVersion) {
      facts.push(renderFact(t('Parent manifest'), escapeHtml(detail.resolvedFromVersion)));
    }
    if (Number.isFinite(detail.dependencyDepth)) {
      facts.push(renderFact(t('Depth'), formatNumber(detail.dependencyDepth)));
    }

    return `
      <section class="sideSection">
        <h2>${t('Dependency Tree')}</h2>
        <dl class="facts">
          ${facts.join('')}
        </dl>
      </section>
    `;
  }

  function renderFact(label, value) {
    return `<div><dt>${escapeHtml(label)}</dt><dd>${value}</dd></div>`;
  }

  function renderNpmMetadata(detail) {
    const distTags = Object.entries(detail.distTags || {});
    const maintainers = detail.maintainers || [];
    const keywords = detail.keywords || [];
    const facts: string[] = [];

    addTextFact(facts, t('Publisher'), detail.publisher);
    addTextFact(facts, t('Author'), detail.author);
    if (maintainers.length) {
      facts.push(renderFact(t('Maintainers'), renderLimitedChips(maintainers, 6)));
    }
    if (detail.createdAt) {
      facts.push(renderFact(t('Created'), renderDate(detail.createdAt)));
    }
    if (detail.modifiedAt) {
      facts.push(renderFact(t('Modified'), renderDate(detail.modifiedAt)));
    }
    if (Number.isFinite(detail.versionCount)) {
      facts.push(renderFact(t('Versions'), formatNumber(detail.versionCount)));
    }
    if (distTags.length) {
      facts.push(renderFact(t('Dist tags'), distTags.map(renderDistTag).join('')));
    }
    if (keywords.length) {
      facts.push(renderFact(t('Keywords'), renderLimitedChips(keywords, 12)));
    }

    return `
      <section class="sideSection npmMetadata">
        <h2>${t('npm Metadata')}</h2>
        <dl class="facts">
          ${facts.join('')}
        </dl>
      </section>
    `;
  }

  function addTextFact(facts, label, value) {
    if (value) {
      facts.push(renderFact(label, escapeHtml(value)));
    }
  }

  function renderLimitedChips(values, limit) {
    const chips = values.slice(0, limit).map(renderMetadataChip).join('');
    const remainder = values.length - limit;
    return remainder > 0 ? `${chips}<small>${t('+{0} more', remainder)}</small>` : chips;
  }

  function renderMetadataChip(value) {
    return `<span class="metadataChip">${escapeHtml(value)}</span>`;
  }

  function renderDistTag([tag, version]) {
    return `<span class="metadataChip tag"><strong>${escapeHtml(tag)}</strong> ${escapeHtml(version)}</span>`;
  }

  function renderUpdate(dependency) {
    let type = dependency.updateType;
    if (!type) {
      type = dependency.status === 'update' ? 'unknown' : 'current';
    }
    const label = t(dependency.updateLabel || type);
    return `<span class="updateBadge ${escapeAttr(type)}">${escapeHtml(label)}</span>`;
  }

  function renderLicense(license) {
    const value = getLicenseDisplayValue(license);
    const className = value === t('Unknown') ? 'unknown' : 'known';
    return `<span class="licenseBadge ${className}" title="${escapeAttr(value)}">${escapeHtml(value)}</span>`;
  }

  function getLicenseFilterValue(license) {
    const value = getLicenseDisplayValue(license);
    return value === t('Unknown') ? '__unknown__' : value;
  }

  function getLicenseDisplayValue(license) {
    const value = String(license || '').trim();
    return value || t('Unknown');
  }

  function renderLatest(dependency, fallback) {
    if (dependency.cachedAt && dependency.previousVersion) {
      const previous = t('{0} (previous)', dependency.previousVersion);
      return `<span title="${escapeAttr(new Date(dependency.cachedAt).toLocaleString())}">${escapeHtml(previous)}</span>`;
    }
    return escapeHtml(
      dependency.latestVersion ||
        (dependency.previousVersion ? t('{0} (previous)', dependency.previousVersion) : fallback)
    );
  }

  function renderUpdateAction(dependency) {
    if (!canUpdateDependency(dependency)) {
      return `<span class="mutedDash">-</span>`;
    }

    return `<button class="secondaryButton compactButton updateButton" data-update-package="${escapeAttr(dependency.name)}" ${state.updateBusy ? 'disabled' : ''} aria-label="${escapeAttr(t('Update {0}', dependency.name))}" title="${escapeAttr(t('Choose a version of {0}', dependency.name))}">${t('Update…')}</button>`;
  }

  function canUpdateDependency(dependency) {
    return Boolean(
      !state.offline &&
        dependency?.name &&
        !dependency.projectPath &&
        dependency.latestVersion &&
        !dependency.parentName &&
        !dependency.dependencyDepth
    );
  }

  function renderUpdateStatus() {
    const result = state.updateResult;
    if (!result) return '';
    const labels = {
      running: t('Updating'),
      succeeded: t('Command succeeded'),
      failed: t('Update failed'),
      unknown: t('Result unconfirmed')
    };
    const status = Object.hasOwn(labels, result.status) ? result.status : 'unknown';
    const versionText = (value) => {
      if (!value) {
        return t('Unavailable');
      }
      if (value.resolvedVersion) {
        return `${value.resolvedVersion} (package.json: ${value.range})`;
      }
      return `package.json: ${value.range} · ${t('Resolved version unavailable')}`;
    };
    return `<section class="updateResult ${status}" role="status" aria-live="polite">
      <strong>${labels[status]}: ${escapeHtml(result.name)}</strong>
      <p class="resultVersion">${escapeHtml(versionText(result.before))}${status !== 'running' ? ` → ${escapeHtml(versionText(result.after))}` : ` → ${t('Target')} ${escapeHtml(result.targetVersion)}`}</p>
      <details ${status === 'failed' || status === 'unknown' || result.readError || result.refreshError ? 'open' : ''}><summary>${t('Update details')}</summary>
      <p>${escapeHtml(result.message)}</p><dl>
        <div><dt>${t('Target')}</dt><dd>${escapeHtml(result.targetVersion)}</dd></div>
        <div><dt>${t('Before')}</dt><dd>${escapeHtml(versionText(result.before))}</dd></div>
        ${status !== 'running' ? `<div><dt>${t('After')}</dt><dd>${escapeHtml(versionText(result.after))}</dd></div>` : ''}
      </dl></details>
      ${result.refreshing ? `<p>${t('Refreshing dependency and security information…')}</p>` : ''}
      ${result.readError ? `<p>${escapeHtml(result.readError)}</p>` : ''}
      ${result.refreshError ? `<p>${escapeHtml(result.refreshError)}</p>` : ''}
    </section>`;
  }

  function getUpdateRowClass(dependency) {
    const type = dependency.updateType;
    return type && type !== 'current' && type !== 'unknown'
      ? `updateRow ${escapeAttr(type)}Update`
      : '';
  }

  function formatNumber(value) {
    if (!Number.isFinite(value)) {
      return '-';
    }
    return value.toLocaleString();
  }

  function formatPercent(value) {
    if (!Number.isFinite(value)) {
      return '-';
    }
    return `${Math.round(value * 100)}%`;
  }

  function shortenUrl(value) {
    try {
      const url = new URL(value);
      return `${url.host}${url.pathname}`;
    } catch (error) {
      reportWebviewFallback('Displayed an invalid metadata URL as-is', error);
      return value;
    }
  }

  function renderSecurity(detail) {
    const vulnerabilities = detail.vulnerabilities || [];
    const osvVulnerabilities = detail.osvVulnerabilities || [];
    const transitiveVulnerabilities = detail.transitiveVulnerabilities || [];
    const transitiveOsvVulnerabilities = detail.transitiveOsvVulnerabilities || [];
    const securitySignals = detail.securitySignals || {};
    if (
      !detail.deprecated &&
      !vulnerabilities.length &&
      !osvVulnerabilities.length &&
      !transitiveVulnerabilities.length &&
      !transitiveOsvVulnerabilities.length &&
      detail.auditStatus !== 'unknown' &&
      detail.osvStatus !== 'error' &&
      detail.transitiveOsvStatus !== 'error'
    ) {
      return `<section class="sideSection security okPanel"><h2>${t('Security')}</h2><p>${t('No deprecation or known vulnerability signals found for the resolved version.')}</p></section>`;
    }

    const content = [
      renderSecuritySignals(securitySignals),
      renderDeprecatedNotice(detail),
      renderUnknownAuditNotice(detail),
      renderOsvErrorNotice(detail),
      renderAdvisoryGroup(t('npm audit advisories'), vulnerabilities, 'npm'),
      renderAdvisoryGroup(t('OSV vulnerabilities'), osvVulnerabilities, 'osv'),
      renderAdvisoryGroup(
        t('Transitive vulnerabilities'),
        transitiveVulnerabilities,
        'transitiveNpm'
      ),
      renderAdvisoryGroup(
        t('Transitive OSV vulnerabilities'),
        transitiveOsvVulnerabilities,
        'osv',
        true
      )
    ].join('');

    return `
      <section class="sideSection security">
        <h2>${t('Security')}</h2>
        ${content}
      </section>
    `;
  }

  function renderDeprecatedNotice(detail) {
    if (!detail.deprecated) {
      return '';
    }
    const message = detail.deprecatedMessage || t('This package version is deprecated.');
    return `<div class="notice deprecatedNotice"><strong>${t('Deprecated')}</strong><p>${escapeHtml(message)}</p></div>`;
  }

  function renderUnknownAuditNotice(detail) {
    if (detail.auditStatus !== 'unknown') {
      return '';
    }
    const message =
      detail.auditError ||
      detail.osvError ||
      detail.transitiveOsvError ||
      t(
        'A resolved version was not available. Add or update package-lock.json for more accurate audit results.'
      );
    return `<div class="notice unknownNotice"><strong>${t('Vulnerabilities not checked')}</strong><p>${escapeHtml(message)}</p></div>`;
  }

  function renderOsvErrorNotice(detail) {
    if (detail.osvStatus !== 'error' && detail.transitiveOsvStatus !== 'error') return '';
    const message = [detail.osvError, detail.transitiveOsvError].filter(Boolean).join('; ');
    return `<div class="notice unknownNotice"><strong>${t('OSV lookup incomplete')}</strong><p>${escapeHtml(message)}</p><p>${t('Reopen package details or refresh to retry.')}</p></div>`;
  }

  function renderSecuritySignals(signals) {
    const cves = signals.cves || [];
    const kev = signals.kev || [];
    const epss = signals.epss || [];
    const ssvc = signals.ssvc || [];
    if (!cves.length && !kev.length && !epss.length && !ssvc.length) {
      return '';
    }

    const content = [
      renderCveSignals(cves),
      renderKevSummary(kev),
      renderEpssSummary(epss),
      renderSsvcSummary(ssvc),
      kev.slice(0, 3).map(renderKevDetail).join(''),
      ssvc.slice(0, 3).map(renderSsvcDetail).join('')
    ].join('');

    return `
      <div class="signalPanel">
        <strong>${t('Risk intelligence')}</strong>
        ${content}
      </div>
    `;
  }

  function renderCveSignals(cves) {
    if (!cves.length) {
      return '';
    }
    return `<p>CVEs: ${renderLimitedChips(cves, 6)}</p>`;
  }

  function renderKevSummary(kev) {
    if (!kev.length) {
      return '';
    }
    return `<p><span class="badge kev">KEV</span> ${t(kev.length === 1 ? '{0} CVE listed in CISA Known Exploited Vulnerabilities.' : '{0} CVEs listed in CISA Known Exploited Vulnerabilities.', formatNumber(kev.length))}</p>`;
  }

  function renderEpssSummary(epss) {
    if (!epss.length) {
      return '';
    }
    const percentile = Number.isFinite(epss[0].percentile)
      ? ` (${t('{0}th percentile', Math.round(epss[0].percentile * 100))})`
      : '';
    return `<p>${t('Highest EPSS')}: <strong>${formatPercent(epss[0].epss)}</strong>${percentile}</p>`;
  }

  function renderSsvcSummary(ssvc) {
    if (!ssvc.length) {
      return '';
    }
    return `<p><span class="badge ssvc">SSVC</span> ${t(ssvc.length === 1 ? 'CISA decision points available for {0} CVE.' : 'CISA decision points available for {0} CVEs.', formatNumber(ssvc.length))}</p>`;
  }

  function renderKevDetail(entry) {
    const name = entry.vulnerabilityName || `${entry.vendorProject} ${entry.product}`;
    const date = entry.dateAdded ? ` · ${t('added {0}', escapeHtml(entry.dateAdded))}` : '';
    return `<p class="signalDetail">${escapeHtml(entry.cve)}: ${escapeHtml(name)}${date}</p>`;
  }

  function renderSsvcDetail(entry) {
    const details = [
      entry.exploitation && `${t('exploitation')}: ${entry.exploitation}`,
      entry.automatable && `${t('automatable')}: ${entry.automatable}`,
      entry.technicalImpact && `${t('technical impact')}: ${entry.technicalImpact}`
    ]
      .filter(Boolean)
      .join(' · ');
    const version = entry.version ? ` · SSVC ${entry.version}` : '';
    return `<p class="signalDetail">${escapeHtml(entry.cve)}: ${escapeHtml(details || t('decision points available'))}${escapeHtml(version)}</p>`;
  }

  function renderAdvisoryGroup(title, advisories, kind, transitive = false) {
    if (!advisories.length) {
      return '';
    }
    const articles = advisories
      .map((advisory) => renderAdvisory(advisory, kind, transitive))
      .join('');
    return `
      <div class="advisories">
        <h3>${escapeHtml(title)}</h3>
        ${articles}
      </div>
    `;
  }

  function renderAdvisory(advisory, kind, transitive) {
    const className = transitive || kind === 'transitiveNpm' ? 'transitiveAdvisory' : '';
    const heading = getAdvisoryHeading(advisory, kind);
    const details = renderAdvisoryDetails(advisory, kind);
    return `
      <article class="advisory ${className} ${escapeAttr(advisory.severity || 'unknown')}">
        <div>
          <strong>${escapeHtml(heading)}</strong>
          <span>${escapeHtml(t(advisory.severity || 'unknown'))}</span>
        </div>
        ${details}
      </article>
    `;
  }

  function getAdvisoryHeading(advisory, kind) {
    if (kind === 'transitiveNpm' || advisory.packageName) {
      return `${advisory.packageName || 'dependency'}@${advisory.packageVersion || '-'}`;
    }
    return advisory.title;
  }

  function renderAdvisoryDetails(advisory, kind) {
    const details: string[] = [];
    if (kind === 'transitiveNpm' || (kind === 'osv' && advisory.packageName)) {
      details.push(`<p>${escapeHtml(advisory.title)}</p>`);
    }
    if (kind === 'osv' && advisory.id) {
      details.push(`<p>ID: ${escapeHtml(advisory.id)}</p>`);
    }
    if (kind === 'osv' && advisory.cves?.length) {
      details.push(`<p>CVEs: ${advisory.cves.map(renderMetadataChip).join('')}</p>`);
    }
    addAdvisoryDetail(details, t('Vulnerable'), advisory.vulnerableVersions);
    addAdvisoryDetail(details, t('Patched'), advisory.patchedVersions);
    if (kind !== 'npm') {
      addAdvisoryDetail(details, t('Path'), advisory.packagePath);
    }
    if (advisory.url) {
      details.push(`<a href="${escapeAttr(advisory.url)}">${t('Advisory')}</a>`);
    }
    return details.join('');
  }

  function addAdvisoryDetail(details, label, value) {
    if (value) {
      details.push(`<p>${escapeHtml(label)}: ${escapeHtml(value)}</p>`);
    }
  }

  function escapeHtml(value) {
    return String(value || '')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#039;');
  }

  function escapeAttr(value) {
    return escapeHtml(value);
  }

  function reportWebviewFallback(context, error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[npm-dependency-manager] ${context}: ${message}`);
  }

  vscode.postMessage({ type: 'ready' });
})();
