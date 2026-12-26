const test = require('node:test');
const assert = require('node:assert/strict');
const { createDependencyReportCsv } = require('../out/lib/dependency-report');

test('依存関係レポートを UTF-8 BOM 付き CSV に変換する', () => {
  const csv = createDependencyReportCsv([
    {
      name: 'example-package',
      type: 'dependencies',
      currentVersion: '^1.0.0',
      resolvedVersion: '1.2.3',
      latestVersion: '2.0.0',
      license: 'MIT',
      lockStatus: 'locked',
      updateType: 'major',
      auditStatus: 'vulnerable',
      vulnerabilities: [{}, {}],
      osvVulnerabilities: [{}],
      transitiveVulnerabilityCount: 4,
      maxSeverity: 'high',
      securitySignals: {
        kev: [
          {
            cve: 'CVE-2026-12345',
            dateAdded: '2026-01-02',
            dueDate: '2026-01-16',
            knownRansomwareCampaignUse: 'Known'
          }
        ],
        ssvc: [
          {
            cve: 'CVE-2026-12345',
            exploitation: 'poc',
            automatable: 'yes',
            technicalImpact: 'total',
            version: '2.0.3'
          }
        ]
      },
      deprecated: true,
      lockPath: 'node_modules/example-package',
      lockResolved: 'https://registry.npmjs.org/example-package/-/example-package-1.2.3.tgz',
      description: 'Contains "quoted" text'
    }
  ]);

  assert.ok(csv.startsWith('\uFEFF"Package","Dependency type"'));
  assert.ok(
    csv.includes(
      '"3","4","high","Yes","CVE-2026-12345","2026-01-02","2026-01-16","Known","Yes","CVE-2026-12345","poc","yes","total","2.0.3","Yes"'
    )
  );
  assert.ok(csv.includes('"Contains ""quoted"" text"'));
  assert.ok(csv.endsWith('\r\n'));
});

test('KEV がない依存関係は KEV 列を空欄で出力する', () => {
  const csv = createDependencyReportCsv([{ name: 'safe-package' }]);

  assert.ok(
    csv.includes(
      '"CISA KEV","KEV CVEs","KEV added dates","KEV due dates","KEV ransomware use","CISA SSVC available","SSVC CVEs","SSVC exploitation","SSVC automatable","SSVC technical impact","SSVC version"'
    )
  );
  assert.ok(
    csv.includes(
      '"safe-package","","","","","","","","","0","0","","No","","","","","No","","","","","","No"'
    )
  );
});

test('任意の外部テキストだけをCSV数式として解釈されない文字列に変換する', () => {
  const csv = createDependencyReportCsv([
    {
      name: '@biomejs/biome',
      description: '=HYPERLINK("https://example.com")',
      securitySignals: {
        kev: [
          {
            cve: 'CVE-2026-12345',
            knownRansomwareCampaignUse: '=HYPERLINK("https://example.com")'
          }
        ],
        ssvc: [
          {
            cve: 'CVE-2026-12345',
            exploitation: '=HYPERLINK("https://example.com")'
          }
        ]
      }
    }
  ]);

  assert.ok(csv.includes('"@biomejs/biome"'));
  assert.ok(!csv.includes('"\u200B@biomejs/biome"'));
  assert.ok(csv.includes('"\u200B=HYPERLINK(""https://example.com"")"'));
});
