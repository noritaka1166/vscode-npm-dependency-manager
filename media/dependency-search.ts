// Shared by the dashboard script and the extension host (sidebar and CSV).
function filterDependencyEntries<T extends import('../lib/types').Dependency>(
  entries: T[],
  searchQuery: string
): T[] {
  const query = String(searchQuery || '')
    .trim()
    .toLowerCase();
  if (!query) return entries;

  const terms = query.split(/\s+/);
  const isAdvisoryId = (term: string) => /^(?:cve-\d{4}-\d{4,}|ghsa-\w{4}-\w{4}-\w{4})$/.test(term);
  const ids = terms.filter(isAdvisoryId);
  const words = terms.filter((term) => !isAdvisoryId(term));

  return entries.filter((entry) => {
    const text =
      `${entry.name} ${entry.projectLabel || ''} ${entry.description || ''}`.toLowerCase();
    if (!words.every((word) => text.includes(word))) return false;
    if (!ids.length) return true;

    const knownIds = new Set(entry.securitySignals?.cves || []);
    for (const group of [
      entry.vulnerabilities,
      entry.transitiveVulnerabilities,
      entry.osvVulnerabilities,
      entry.transitiveOsvVulnerabilities
    ]) {
      for (const advisory of group || []) {
        for (const id of [advisory.id, ...(advisory.aliases || []), ...(advisory.cves || [])]) {
          knownIds.add(String(id).toUpperCase());
        }
        // npm audit may provide only a numeric ID and a GitHub advisory URL.
        const ghsa = String(advisory.url || '').match(/\bGHSA-\w{4}-\w{4}-\w{4}\b/i);
        if (ghsa) knownIds.add(ghsa[0].toUpperCase());
      }
    }
    return ids.every((id) => knownIds.has(id.toUpperCase()));
  });
}

if (typeof module !== 'undefined') module.exports = { filterDependencyEntries };
