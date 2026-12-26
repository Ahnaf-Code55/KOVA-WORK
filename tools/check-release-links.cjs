#!/usr/bin/env node
'use strict';

/**
 * Release gate for KOVA AGENT (Tauri v2) release links and advertised versions.
 *
 * Two modes:
 *   (default) offline — checks RELEASE.md names the package.json version,
 *             points at OQVIAN-GROUP/KOVA-WORK, carries no legacy
 *             Munder-Difflin artifacts/URLs, and any KOVA.AGENT / KOVA.WORK installer names
 *             carry the current version. Also checks docs/llms.txt. Run BEFORE
 *             tagging, when the release assets do not exist yet.
 *   --live    also fetches the GitHub release for v<version>, requires the
 *             Linux (.AppImage/.deb/.rpm) and Windows (.exe/.msi)
 *             installers to be present, and HEADs every asset URL. Run AFTER
 *             the Release Installers workflow publishes the tag.
 */

const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
const releaseMd = fs.readFileSync(path.join(root, 'RELEASE.md'), 'utf8');

const repo = 'OQVIAN-GROUP/KOVA-WORK';
const repoUrl = `https://github.com/${repo}`;
const releaseUrl = `${repoUrl}/releases/tag/v${version}`;
const problems = [];

if (!/^\d+\.\d+\.\d+$/.test(version)) {
  problems.push(`package.json version must be a plain x.y.z release version, got ${version}`);
}

// — 1. RELEASE.md must describe the current KOVA AGENT release —
if (!releaseMd.includes(`# KOVA AGENT v${version}`)) {
  problems.push(`RELEASE.md heading must name v${version}`);
}
if (!releaseMd.includes(`Current release: **\`v${version}\`**`)) {
  problems.push(`RELEASE.md "Current release" line must name v${version}`);
}
if (!releaseMd.includes(repoUrl)) {
  problems.push(`RELEASE.md must link ${repoUrl}`);
}
if (/Munder-Difflin|HarnessMD\/munder-difflin/i.test(releaseMd)) {
  problems.push('RELEASE.md still references legacy Munder-Difflin artifacts/URLs');
}

// — 2. every KOVA.AGENT / KOVA.WORK installer name in RELEASE.md must carry the current version —
const assetPrefixRe = /^KOVA\.(?:AGENT|WORK)/;
const assetRe = /(KOVA\.(?:AGENT|WORK))[-_](\d+\.\d+\.\d+)[-_]([^\s`)\]"']+)/g;
const assets = new Set();
for (const m of releaseMd.matchAll(assetRe)) {
  if (m[2] !== version) {
    problems.push(`RELEASE.md advertises ${m[1]} ${m[2]} installer (${m[0]}) but package.json says ${version}`);
  }
  assets.add(`${m[1]}-${m[2]}-${m[3]}`);
}

// — 3. any GitHub release URLs in RELEASE.md must use the KOVA repo and current tag —
const releaseUrlRe = /https:\/\/github\.com\/([^/\s`)]+)\/([^/\s`)]+)\/releases(?:\/([^\s`)]*))?/g;
for (const m of releaseMd.matchAll(releaseUrlRe)) {
  const target = `${m[1]}/${m[2]}`;
  if (target !== repo) {
    problems.push(`RELEASE.md links releases for ${target}, expected ${repo}`);
    continue;
  }
  const tag = /^tag\/v(\d+\.\d+\.\d+)$/.exec(m[3] || '');
  if (tag && tag[1] !== version) {
    problems.push(`RELEASE.md links release tag v${tag[1]} but package.json says ${version}`);
  }
}

// — 4. llms.txt, which advertises the current version to crawlers and LLMs —
const llms = path.join(root, 'docs/llms.txt');
if (fs.existsSync(llms)) {
  const m = /Current version:\s*(\d+\.\d+\.\d+)/.exec(fs.readFileSync(llms, 'utf8'));
  if (!m) problems.push('docs/llms.txt no longer states "Current version: x.y.z" — did the line move?');
  else if (m[1] !== version) {
    problems.push(`docs/llms.txt says current version ${m[1]}, package.json says ${version}`);
  }
}

async function head(url, label) {
  let status = 0;
  try {
    // GitHub 302s asset downloads to a CDN, so follow it; HEAD is enough.
    status = (await fetch(url, {
      method: 'HEAD',
      redirect: 'follow',
      headers: { 'User-Agent': 'kova-release-links' },
    })).status;
  } catch (e) {
    problems.push(`${label} — request failed: ${e.message}`);
    return;
  }
  if (status !== 200) problems.push(`${label} — HTTP ${status} (advertised but not downloadable)`);
  else console.log(`  ok  ${label}`);
}

async function fetchRelease() {
  const api = `https://api.github.com/repos/${repo}/releases/tags/v${version}`;
  let res;
  try {
    res = await fetch(api, {
      headers: {
        'Accept': 'application/vnd.github+json',
        'User-Agent': 'kova-release-links',
      },
    });
  } catch (e) {
    problems.push(`GitHub release v${version} — request failed: ${e.message}`);
    return null;
  }
  if (!res.ok) {
    problems.push(`GitHub release v${version} not found at ${releaseUrl} (API HTTP ${res.status})`);
    return null;
  }
  return res.json();
}

async function checkLive() {
  console.log(`Checking KOVA AGENT release v${version} at ${releaseUrl}…`);
  const release = await fetchRelease();
  if (!release) return;
  if (release.html_url !== releaseUrl) {
    problems.push(`release page is ${release.html_url}, expected ${releaseUrl}`);
  }

  const names = (release.assets || []).map((asset) => asset.name);
  const required = [
    ['Linux AppImage', /\.AppImage$/],
    ['Linux .deb', /\.deb$/],
    ['Linux .rpm', /\.rpm$/],
    ['Windows setup .exe', /setup\.exe$/],
    ['Windows .msi', /\.msi$/],
  ];
  for (const [label, re] of required) {
    const match = names.find((name) => re.test(name));
    if (!match) problems.push(`release v${version} is missing a ${label} installer`);
    else if (!assetPrefixRe.test(match) || !match.includes(version)) {
      problems.push(`release asset ${match} does not match KOVA.AGENT/KOVA.WORK naming for v${version}`);
    }
  }
  for (const name of names) {
    if (/^linuxdeploy/i.test(name)) {
      problems.push(`release v${version} contains stray helper asset ${name}`);
    }
  }

  for (const asset of release.assets || []) {
    await head(asset.browser_download_url, asset.name);
  }
}

(async () => {
  if (process.argv.includes('--live')) await checkLive();
  if (problems.length) {
    console.error(`\n✗ release checks failed (${problems.length}):`);
    for (const p of problems) console.error(`  - ${p}`);
    console.error('\nFix RELEASE.md / docs/llms.txt / the GitHub release before publishing.');
    process.exit(1);
  }
  console.log(`✓ release links consistent at v${version}`);
})();
