import MarkdownIt = require('markdown-it');
import sanitizeHtml = require('sanitize-html');

import { isCancellation } from '../network';
import { reportOptionalFailure } from './errors';

const markdown = new MarkdownIt({
  html: true,
  linkify: true,
  typographer: false
});
export function renderReadmeHtml(readme) {
  return sanitizeReadmeHtml(markdown.render(String(readme || '')));
}

export async function resolveReadmeAssetUrls(readme, readmeUrl, network) {
  const baseUrl = getReadmeBaseUrl(readmeUrl);
  if (!baseUrl) {
    return readme;
  }
  const assetUrlMap = await getReadmeAssetUrlMap(readme, readmeUrl, baseUrl, network);

  return String(readme || '')
    .replace(/(!?\[[^\]\r\n]{0,1000}]\()([^)\s]{1,2048})(\))/g, (_match, prefix, url, suffix) => {
      return `${prefix}${resolveReadmeUrl(url, baseUrl, assetUrlMap)}${suffix}`;
    })
    .replace(/^([ \t]{0,32}\[[^\]\r\n]{1,1000}]:[ \t]*)(\S{1,2048})/gm, (_match, prefix, url) => {
      return `${prefix}${resolveReadmeUrl(url, baseUrl, assetUrlMap)}`;
    })
    .replace(/\s(src|href)\s*=\s*(['"])([^'"]+)\2/gi, (_match, attr, quote, url) => {
      return ` ${attr}=${quote}${resolveReadmeUrl(url, baseUrl, assetUrlMap)}${quote}`;
    })
    .replace(/\ssrcset\s*=\s*(['"])([^'"]+)\1/gi, (_match, quote, value) => {
      const resolved = value
        .split(',')
        .map((part) => {
          const pieces = part.trim().split(/\s+/);
          if (!pieces[0]) {
            return '';
          }
          return [resolveReadmeUrl(pieces[0], baseUrl, assetUrlMap), ...pieces.slice(1)].join(' ');
        })
        .filter(Boolean)
        .join(', ');
      return ` srcset=${quote}${resolved}${quote}`;
    });
}

async function getReadmeAssetUrlMap(readme, readmeUrl, baseUrl, network) {
  const rootBaseUrl = getGitHubRawRootBaseUrl(readmeUrl);
  if (!rootBaseUrl || rootBaseUrl === baseUrl) {
    return new Map();
  }

  const urls = getReadmeRelativeAssetUrls(readme);
  const entries = await Promise.all(
    urls.map(async (url): Promise<[string, string]> => {
      const primary = resolveReadmeUrl(url, baseUrl);
      const fallback = resolveReadmeUrl(url, rootBaseUrl);
      if (primary === fallback || (await canFetchAsset(primary, network))) {
        return [url, primary];
      }
      if (await canFetchAsset(fallback, network)) {
        return [url, fallback];
      }
      return [url, primary];
    })
  );
  return new Map(entries);
}

function getReadmeRelativeAssetUrls(readme) {
  const urls = new Set<string>();
  const patterns = [
    /!\[[^\]]*]\(([^)\s]+)\)/g,
    /\s(?:src|href)\s*=\s*['"]([^'"]+)['"]/gi,
    /\ssrcset\s*=\s*['"]([^'"]+)['"]/gi
  ];

  patterns.forEach((pattern) => {
    for (const match of String(readme || '').matchAll(pattern)) {
      String(match[1] || '')
        .split(',')
        .forEach((part) => {
          const url = part.trim().split(/\s+/)[0];
          if (isRelativeAssetUrl(url)) {
            urls.add(url);
          }
        });
    }
  });
  return [...urls];
}

function isRelativeAssetUrl(url) {
  return (
    Boolean(url) &&
    !url.startsWith('#') &&
    !/^(https?:|mailto:|data:)/i.test(url) &&
    /\.(svg|png|jpe?g|gif|webp|avif)(?:[?#].*)?$/i.test(url)
  );
}

function getGitHubRawRootBaseUrl(readmeUrl) {
  const rawRootPattern = /^(https:\/\/raw\.githubusercontent\.com\/[^/]+\/[^/]+\/[^/]+\/)/i;
  const match = rawRootPattern.exec(String(readmeUrl || ''));
  return match ? match[1] : '';
}

async function canFetchAsset(url, network) {
  try {
    if (await network.request(url, { method: 'HEAD' }, (response) => response.ok)) {
      return true;
    }
  } catch (error) {
    if (isCancellation(error)) throw error;
    reportOptionalFailure(`Asset HEAD request failed for ${url}; retrying with GET`, error);
  }

  try {
    return await network.request(url, {}, async (response) => {
      await response.body?.cancel();
      return response.ok;
    });
  } catch (error) {
    if (isCancellation(error)) throw error;
    reportOptionalFailure(`Asset GET request failed for ${url}`, error);
    return false;
  }
}

function getReadmeBaseUrl(readmeUrl) {
  try {
    return new URL('.', readmeUrl).href;
  } catch (error) {
    reportOptionalFailure(`Invalid README base URL: ${readmeUrl}`, error);
    return '';
  }
}

function resolveReadmeUrl(value, baseUrl, assetUrlMap = new Map()) {
  const url = String(value || '').trim();
  if (assetUrlMap.has(url)) {
    return assetUrlMap.get(url);
  }
  if (!url || url.startsWith('#') || /^(https?:|mailto:|data:)/i.test(url)) {
    return value;
  }
  try {
    return new URL(url, baseUrl).href;
  } catch (error) {
    reportOptionalFailure(`Invalid relative README URL: ${url}`, error);
    return value;
  }
}

export function isUsefulReadme(readme) {
  const text = String(readme || '').trim();
  if (text.length < 80) {
    return false;
  }
  if (isReadmePath(text)) {
    return false;
  }
  return !/does not publish readme content|no readme/i.test(text);
}

function isReadmePath(value) {
  const text = String(value || '').trim();
  return /^[./\w@-][\w@./-]*readme\.(md|markdown|mdx|txt)$/i.test(text);
}

// Parse untrusted README markup before sending it to the webview. Keep the
// browser-side DOMPurify pass as an independent boundary.
function sanitizeReadmeHtml(html) {
  return sanitizeHtml(html, {
    allowedTags: [
      ...sanitizeHtml.defaults.allowedTags,
      'img',
      'picture',
      'source',
      'details',
      'summary',
      'del'
    ],
    allowedAttributes: {
      a: ['href', 'title'],
      img: ['src', 'srcset', 'alt', 'title', 'width', 'height'],
      source: ['srcset', 'media', 'type'],
      ol: ['start'],
      td: ['align', 'colspan', 'rowspan'],
      th: ['align', 'colspan', 'rowspan']
    },
    allowedSchemes: ['https'],
    allowedSchemesByTag: { a: ['http', 'https', 'mailto'] },
    allowProtocolRelative: false,
    nonTextTags: [
      'script',
      'style',
      'textarea',
      'option',
      'iframe',
      'object',
      'form',
      'button',
      'select'
    ]
  });
}
export function getGitHubReadmeCandidates(packageName, registry) {
  const github = getGitHubRepoInfo(registry.homepage) || getGitHubRepoInfo(registry.repository);
  if (!github) {
    return [];
  }

  const unscopedName = packageName.split('/').at(-1);
  const packagePath = packageName.replace(/^@/, '');
  const explicitReadmePath = getExplicitReadmePath(registry);
  const paths = [
    explicitReadmePath ? explicitReadmePath.replace(/\/?readme\.(md|markdown|mdx|txt)$/i, '') : '',
    github.path,
    '',
    `packages/${unscopedName}`,
    `packages/${packagePath}`,
    unscopedName,
    packagePath
  ].filter((value, index, list) => value !== undefined && list.indexOf(value) === index);

  const refs = [github.ref, 'canary', 'main', 'master'].filter(
    (value, index, list) => value && list.indexOf(value) === index
  );
  return refs
    .flatMap((ref) =>
      paths.flatMap((readmePath) => {
        const prefix = readmePath ? `${readmePath.replace(/\/$/, '')}/` : '';
        const candidates = [
          `https://raw.githubusercontent.com/${github.owner}/${github.repo}/${ref}/${prefix}README.md`,
          `https://raw.githubusercontent.com/${github.owner}/${github.repo}/${ref}/${prefix}readme.md`
        ];
        if (explicitReadmePath) {
          candidates.unshift(
            `https://raw.githubusercontent.com/${github.owner}/${github.repo}/${ref}/${explicitReadmePath.replace(/^\//, '')}`
          );
        }
        return candidates;
      })
    )
    .filter((url, index, list) => list.indexOf(url) === index);
}

function getExplicitReadmePath(registry) {
  const candidates = [registry.readmeFilename, registry.readme];
  return candidates.find(isReadmePath) || '';
}

function getGitHubRepoInfo(value) {
  if (!value) {
    return null;
  }

  const normalized = String(value)
    .replace(/^git\+/, '')
    .replace(/^git:\/\//, 'https://')
    .replace(/\.git(#.*)?$/, '$1');

  const repositoryPattern =
    /^https:\/\/github\.com\/([^/]+)\/([^/#]+)(?:\/(?:tree|blob)\/([^/#]+)(?:\/([^#]+))?)?(?:#.*)?$/i;
  const match = repositoryPattern.exec(normalized);
  if (!match) {
    return null;
  }

  return {
    owner: match[1],
    repo: match[2].replace(/\.git$/, ''),
    ref: match[3] || 'main',
    path: match[4] || ''
  };
}
