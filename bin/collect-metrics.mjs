#!/usr/bin/env node
// bin/collect-metrics.mjs — public metrics for the WDK, per repo and per day, merged into data/metrics.json.
//
//   node bin/collect-metrics.mjs            collect today, write data/metrics.json
//   node bin/collect-metrics.mjs --dry      print the day's snapshot instead of writing
//
// Sources: the npm registry download API and the GitHub API (GITHUB_TOKEN for the rate limit). Code
// search answered the Actions token when probed on 2026-09-18 and has refused it on every run since
// 2026-10-13, asking for a 735-second wait before the first call, so it and the census that reads its
// results (bin/lib/census.mjs) use SEARCH_TOKEN when set:
// a fine-grained token with no permissions beyond reading public repositories.
// Public figures only. Scope: the org's public repos matching audit.repoPattern in atlas.yaml, and the npm
// package each publishes (from its package.json). The page sums whatever repos the reader selects.
//
// data/metrics.json, schema 3:
//   repos:     { name: { title, module, package } }
//   daily:     { downloads | prsOpened | prsMerged | externalPrsOpened | externalPrsMerged | issuesOpened | issuesClosed:
//                { repo: { "YYYY-MM-DD": n } } }         downloads and pull requests rewritten across the window
//                                                         on every run; issues for the last 30 days, older days kept
//              issueResponse: { repo: { "YYYY-MM-DD": [hours to first response, -1 if none yet] } }
//              externalAuthorsOpened | externalAuthorsMerged: { repo: { "YYYY-MM-DD": { login: n } } }
//              partnerPulls: { repo: { "YYYY-MM-DD": n } }   downloads of third-party packages that depend on the
//                repo, by the shortest route (bin/lib/packages.mjs partnerPulls): installs of ours nobody chose directly
//   authors:   { login: GitHub's association label last seen }   external authors only
//   snapshots: { "YYYY-MM-DD": { stars, forks, openIssues, openPrs, contributors: { repo: count }, published: [repo…],
//                ci: { repo: conclusion of the last completed run on the default branch },
//                health: { repo: GitHub community-profile percentage }, community: { repo: { readme, license, contributing, codeOfConduct } },
//                audits: { repo: true when an audit folder or file sits at the repo root },
//                signer: { repo: true when the code references ISigner }   (code search; absent when the token cannot search)
//                examples: number of example folders in the examples repo, dependents: repos outside the org that depend on a WDK package,
//                WDK modules' own left out from 2026-11-10 } }
//   contributors: { repo: [sha256(login)…] }   current, kept once; hashed, see the collector
//   owners: { repo: [handle…] }        from CODEOWNERS, current, kept once
//   releases: { repo: { "YYYY-MM-DD": version } }   npm publish dates inside the retention window, rewritten each run
//   adopters:  { measured, projects, modules, building, organisations, cohorts: { "YYYY-MM": [started, building] }, packages: { name: n } }
//              the public projects behind `dependents`, teammates' own left out, WDK modules' own only counted
//              (bin/lib/census.mjs); kept from the last run when code search cannot be made
//   atlasUpdated: last commit touching atlas.yaml, from git
//   since: first day the event series cover
// Pruning keeps the file small: snapshots stay daily for 90 days then thin to one a month; daily
// series are dropped after 400 days. The page fetches this file, so it must not grow without bound.
//
// data/projects.json, schema 1: { measured, repos: [ { repo, created, pushed, stars, org, packages, module, building } ] }
//   every repository the census counted, WDK modules' own too, most stars first; the dashboard alone
//   reads it. Written only when the census ran, so the last list stays when code search cannot be made.
//
// data/third-party.json, schema 1: the packages built by others, kept apart from ours.
//   The modules on the map whose publisher is not the org, plus the org-hosted repos that
//   audit.thirdPartyRepos names as a partner's (bin/lib/packages.mjs decides), read from npm only:
//   nothing here grades somebody else's CI, audits or issues, and the GitHub
//   searches above are scoped to the org. A file of its own, so the four pages that read
//   metrics.json do not pay for series only the Dashboard's third-party section draws, and so
//   no first-party figure or key result can pick up an outside package by accident. The one
//   deliberate crossing is daily.partnerPulls in metrics.json, and it only ever subtracts.
//   packages:   { npm name: { module, title, publisher, repo, downloads: { "YYYY-MM-DD": n },
//                             since: the day npm first saw it, allTime: downloads from that day to the last reported one,
//                             releases: { "YYYY-MM-DD": version } inside the retention window,
//                             dependents: public repos outside the org whose package.json names it, its own left out (code search;
//                             kept from the last run when the search cannot be made or by an npm-only one; null when never measured),
//                             hostedByOrg: true when the org hosts and publishes it for the partner (audit.thirdPartyRepos) } }
//   unmeasured: [ { module, title, publisher, repo, hostedByOrg?, reason } ]   on the map, but no package could be read
//
// Who is a teammate: GitHub's author_association only says MEMBER when the token can see the org's
// membership. The Actions token cannot (memberships in this org are mostly private), so with it every
// teammate reads CONTRIBUTOR and lands in the external charts. The roster is the TEAM secret, one login
// per line, maintained by hand. It is a secret because those memberships are private: the list was
// public in atlas.yaml until 2026-11-10 and was taken out of the history. A local run needs no roster
// when the token belongs to a member, since the org member list then answers. Nothing about teammates
// is written to the file; a run that meets one missing from the roster says how many, never who.
//
// Stars, forks, contributors and open counts are snapshots, not history: GitHub's dated stargazer
// list is closed to us. Probed 2026-09-07 — an Actions token gets 403 "Resource not accessible by
// integration" on every repo, anonymous gets 401, and a personal token gets 404 on almost everything
// including torvalds/linux (two repos answer 200, unexplained). GraphQL reports stargazerCount but
// an empty stargazers connection. So these series can only grow forward, one point per run.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { internalDeps, currency, latestShare, publishDates, releasesSince } from "../lib/adoption.mjs";
import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join, dirname } from "node:path";
import { loadAtlas, ROOT } from "./lib/load-atlas.mjs";
import { summarise } from "./lib/summary.mjs";
import { measuredUnder, thirdPartyModules, repoParts, packageNameOf, trimDownloads, rangeChunks, partnerPulls } from "./lib/packages.mjs";
import { pullsSince } from "./lib/pulls.mjs";
import { listing, profile } from "./lib/census.mjs";
import { aggregate } from "../lib/projects.mjs";

const OUT = join(ROOT, "data", "metrics.json");
const SUMMARY_OUT = join(ROOT, "data", "summary.json");
const THIRD_OUT = join(ROOT, "data", "third-party.json");
const PROJECTS_OUT = join(ROOT, "data", "projects.json");
const TOKEN = process.env.GITHUB_TOKEN || "";
const SEARCH_TOKEN = process.env.SEARCH_TOKEN || TOKEN;
const DRY = process.argv.includes("--dry");
// Refresh only what npm can answer. The GitHub half needs a token and a rate-limit budget; the
// npm half needs neither, so a figure that comes from the registry can be rechecked at any time
// without one. Everything GitHub wrote is left exactly as it was.
const NPM_ONLY = process.argv.includes("--npm-only");

const atlas = loadAtlas();
const ORG = (atlas.audit && atlas.audit.org) || "tetherto";
const REPO_PATTERN = new RegExp((atlas.audit && atlas.audit.repoPattern) || "^(wdk$|wdk-|pear-wrk-wdk$|create-wdk-module$)");
// Scope: every public repo whose name matches the pattern — WDK's public open-source footprint.
// Deliberately NOT the drift check's `audit.ignoreRepos`: that list means "not a module drawn on the
// map" (the docs site, the websites, devops), which is a different question from "not part of what we
// publish". wdk-docs is the developer documentation behind docs.wdk.tether.io and belongs in the
// numbers. Private repos never appear here: the query below asks GitHub for public ones only.
const isBot = (login) => !login || login.endsWith("[bot]");
const EXAMPLES_REPO = (atlas.audit && atlas.audit.examplesRepo) || "wdk-examples";
// Org repos measured as a partner's: repo name to builder. The exception list, kept in the atlas.
const THIRD_PARTY_REPOS = (atlas.audit && atlas.audit.thirdPartyRepos) || {};
const EXAMPLES_IGNORE = new Set((atlas.audit && atlas.audit.examplesIgnore) || ["shared"]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hashLogin = (login) => createHash("sha256").update(String(login).toLowerCase()).digest("hex");
const SNAPSHOT_DAILY_DAYS = 90;  // every snapshot for this long, then one per month
const SERIES_DAYS = 400;         // daily series kept this long (a year plus a margin)
// Fields kept on every snapshot rather than only the newest: the two the dashboard charts over
// time, the examples key result, and the dependents count, which nothing draws over time yet but
// whose history GitHub cannot give back later.
const SNAPSHOT_HISTORY = ["openIssues", "contributors", "dependents", "examples"];
// npm serves an arbitrary date range (up to 18 months per call), so downloads are fetched for the whole
// retention window every run rather than the trailing 30 days. One request per package, self-healing,
// and it backfills history the first time it runs.

const gh = async (path, attempt = 0, maxWait = 900, token = TOKEN) => {
  const res = await fetch(`https://api.github.com${path}`, {
    headers: { accept: "application/vnd.github+json", "user-agent": "wdk-atlas-metrics", ...(token ? { authorization: `Bearer ${token}` } : {}) },
  });
  if (res.status === 404) return null;
  if (res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0") {
    // The search quota is thirty calls a minute and is back within the minute; the hourly core
    // quota is not. Wait for the first, give up on the second. A local run with a personal
    // token hit the first and died four minutes in, having asked for nothing unreasonable.
    const wait = Number(res.headers.get("x-ratelimit-reset")) * 1000 - Date.now();
    if (wait > 0 && wait <= 120000 && attempt < 2) {
      console.error(`collect-metrics: GitHub quota spent on ${path.split("?")[0]}; back in ${Math.ceil(wait / 1000)}s`);
      await sleep(wait + 1000);
      return gh(path, attempt + 1, maxWait, token);
    }
    throw new Error("GitHub rate limit exhausted; set GITHUB_TOKEN");
  }
  if (res.status === 429 || res.status === 403) {
    // Secondary rate limit (code search trips it easily): GitHub says how long to wait, in a header or
    // in the message. Wait it out and retry twice. With neither, GitHub's advice is a minute, which
    // is what the issue search needed on 2026-10-05 when it died on a bare 403. A 403 that is not about
    // the rate (a permission the Actions token lacks) is not retried. A caller that can do
    // without the answer passes a shorter maxWait and gets the error instead of a long wait.
    const text = await res.text();
    const limited = res.status === 429 || /rate.limit/i.test(text);
    const wait = Number(res.headers.get("retry-after")) || Number((/try again in (\d+)/.exec(text) || [])[1]) || (limited ? 60 : 0);
    if (wait && wait <= maxWait && attempt < 2) {
      console.error(`collect-metrics: GitHub ${res.status} on ${path.split("?")[0]}; waiting ${wait}s`);
      await sleep(wait * 1000 + 1000);
      return gh(path, attempt + 1, maxWait, token);
    }
    throw new Error(`GitHub ${res.status} on ${path}: ${text.slice(0, 120)}`);
  }
  if (!res.ok) throw new Error(`GitHub ${res.status} on ${path}`);
  const text = await res.text();
  return text ? JSON.parse(text) : null;
};
// GraphQL answers forty repositories in one call where REST takes eighty. A repository GitHub will
// not show (deleted, blocked) comes back as null beside an error and is left out; only an answer
// with no data at all is a failure.
const graphql = async (query) => {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": "wdk-atlas-metrics", authorization: `Bearer ${SEARCH_TOKEN}` },
    body: JSON.stringify({ query }),
  });
  const body = await res.json().catch(() => ({}));
  if (!body.data) throw new Error(`GitHub GraphQL ${res.status}: ${body.message || body.errors?.[0]?.message || ""}`);
  return body.data;
};
const ghAll = async (path) => {
  const out = [];
  for (let page = 1; page <= 10; page += 1) {
    const body = await gh(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
    if (!body) break;
    const items = Array.isArray(body) ? body : body.items || [];
    out.push(...items);
    if (items.length < 100) break;
  }
  return out;
};
// The registry answers a burst of requests with 429 rather than with data. Collecting version
// currency doubled the number of calls, so the retry is no longer optional: without it a run
// fails on whichever package happened to be next, which looks like a missing package.
// The pause doubles from two seconds to a minute. On 2026-11-09 two runs in a row were still
// refused at the same package after the fifteen seconds this used to wait, while the same request
// made from elsewhere was answered at once: the limit is on the runner, and it takes longer to lift.
const npmJson = async (url, attempt = 0) => {
  const res = await fetch(url, { headers: { accept: "application/json" } });
  if (res.status === 404) return null;
  if ((res.status === 429 || res.status >= 500) && attempt < 6) {
    const wait = Math.min(Number(res.headers.get("retry-after")) * 1000 || 2000 * 2 ** attempt, 60000);
    console.error(`collect-metrics: npm ${res.status} on ${url.split("/").pop()}; waiting ${Math.round(wait / 1000)}s`);
    await sleep(wait);
    return npmJson(url, attempt + 1);
  }
  if (!res.ok) throw new Error(`npm ${res.status} on ${url}`);
  const text = await res.text();
  return text ? JSON.parse(text) : null;
};
// One place that writes the files, so a partial run and a full run cannot disagree about how
// they are written, and the summary is always built from the object just saved. The project list
// only when this run made one.
function writeOut(file, third, projects = null) {
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify(file) + "\n");
  writeFileSync(SUMMARY_OUT, JSON.stringify(summarise(file)) + "\n");
  writeFileSync(THIRD_OUT, JSON.stringify(third) + "\n");
  if (projects) writeFileSync(PROJECTS_OUT, JSON.stringify(projects) + "\n");
}

// Give up on one package rather than on the run. Used for the per-version call, the only one
// made once per package on top of the rest and so the first to be rate limited.
//
// The retrying is npmJson's: seven attempts with a widening pause. This used to add three more
// rounds of those five on top, which by the time it ran meant the registry had already refused
// a package fifteen times, and the comment here claimed the three tries were the whole of it.
async function npmSoft(url) {
  try {
    return await npmJson(url);
  } catch {
    softFailures.push(url.split("/").slice(-2)[0]);
    return null;
  }
}
const softFailures = [];

const iso = (d) => d.toISOString().slice(0, 10);
const daysAgo = (n) => { const d = new Date(); d.setUTCDate(d.getUTCDate() - n); return d; };
const day = (t) => String(t || "").slice(0, 10);

try {
  const today = iso(new Date());
  const since30 = iso(daysAgo(30));
  let file = { schema: 3, org: ORG, repos: {}, daily: {}, snapshots: {} };
  if (existsSync(OUT)) { try { const f = JSON.parse(readFileSync(OUT, "utf8")); if (f.schema === 3) file = f; } catch {} }

  // ---------------------------------------------------------------- repos in scope, and the module each maps to
  const byRepoName = new Map();
  for (const m of atlas.modules || []) {
    const r = /github\.com\/([^/]+)\/([^/#?]+)/.exec(m.repo || "");
    if (r && r[1].toLowerCase() === ORG.toLowerCase()) byRepoName.set(r[2].toLowerCase(), m);
  }
  // Public repos only: the workflow token cannot see private ones, and the dashboard publishes nothing private.
  // An npm-only run asks GitHub for nothing at all and reuses the repository list already on
  // disk, so a figure that came from the registry can be rechecked without a token.
  // A repo the org hosts for a partner's module (audit.thirdPartyRepos), or a module whose
  // publisher is not the org, is measured with the third-party packages below, never here.
  const theirs = (name) => Boolean(measuredUnder(byRepoName.get(name.toLowerCase()), ORG, THIRD_PARTY_REPOS));
  const wdkRepos = NPM_ONLY ? [] : (await ghAll(`/orgs/${ORG}/repos?type=public`)).filter((r) => REPO_PATTERN.test(r.name) && !r.archived && !r.fork && !theirs(r.name));
  if (NPM_ONLY) for (const name of Object.keys(file.repos || {})) if (theirs(name)) delete file.repos[name];
  const repos = NPM_ONLY ? JSON.parse(JSON.stringify(file.repos || {})) : {};
  if (NPM_ONLY && !Object.keys(repos).length) throw new Error("npm-only needs an existing data/metrics.json to take the repository list from");
  for (const r of wdkRepos) {
    const m = byRepoName.get(r.name.toLowerCase());
    let pkg = null;
    const c = await gh(`/repos/${ORG}/${r.name}/contents/package.json`);
    if (c && c.content) { try { const p = JSON.parse(Buffer.from(c.content, "base64").toString("utf8")); if (p.name && !p.private) pkg = p.name; } catch {} }
    repos[r.name] = { title: m ? m.title || m.id : r.name, module: m ? m.id : null, section: m ? m.section : null, package: pkg };
  }

  // ---------------------------------------------------------------- npm: daily downloads per package, published versions
  const downloads = {};
  const published = [];
  const releases = {};
  const deps = {};            // repo -> the WDK packages it pins
  const currencyByRepo = {};  // repo -> share of installs on a release under 30 days old
  const latestByRepo = {};    // repo -> share of installs on the version npm serves as latest
  const ourPackages = new Set(Object.values(repos).map((r) => r.package).filter(Boolean));
  const from = new Date(Date.now() - SERIES_DAYS * 864e5).toISOString().slice(0, 10); // the retention window
  for (const [name, r] of Object.entries(repos)) {
    if (!r.package) continue;
    const range = await npmJson(`https://api.npmjs.org/downloads/range/${from}:${today}/${r.package}`);
    if (range && range.downloads) downloads[name] = trimDownloads(range);
    const meta = await npmJson(`https://registry.npmjs.org/${r.package.replace("/", "%2F")}`);
    const v = meta && meta["dist-tags"] ? meta["dist-tags"].latest : null;
    if (v && v !== "0.0.0") { published.push(name); repos[name].version = v; }
    // Which WDK packages this one pins. Exact pins are what make an induced install
    // attributable, and so what lets the download chart tell demand from plumbing.
    if (v && meta && meta.versions && meta.versions[v]) {
      const inner = internalDeps(meta.versions[v].dependencies, ourPackages);
      if (inner.length) deps[name] = inner;
    }
    // Share of this week's installs landing on a release under thirty days old. The one number
    // here that falls when people stop keeping up, rather than only when they stop arriving.
    // One extra call per package, so the registry sometimes says no: a package that cannot be
    // read is left out and reads as "not collected" on the page, never as zero, and never
    // takes the rest of the run down with it.
    const perVersion = await npmSoft(`https://api.npmjs.org/versions/${r.package.replace("/", "%2F")}/last-week`);
    await sleep(120); // the registry is a shared service and this loop asks it three questions per package
    if (perVersion && perVersion.downloads && meta && meta.time) {
      const share = currency(perVersion.downloads, publishDates(meta.time), today, 30);
      if (share !== null) currencyByRepo[name] = share;
      const onLatest = latestShare(perVersion.downloads, v);
      if (onLatest !== null) latestByRepo[name] = onLatest;
    }
    // Publish dates inside the retention window, for release markers on the charts.
    if (meta && meta.time) { const rel = releasesSince(meta.time, from); if (Object.keys(rel).length) releases[name] = rel; }
  }

  // ---------------------------------------------------------------- third-party packages: modules built by others, npm only
  // The package name comes from the repository's root package.json, or from `package:` on the
  // module when the root is a monorepo. An npm-only run keeps the names the last run found.
  let lastThird = { packages: {} };
  if (existsSync(THIRD_OUT)) { try { const f = JSON.parse(readFileSync(THIRD_OUT, "utf8")); if (f.schema === 1) lastThird = f; } catch {} }
  const known = new Map(Object.entries(lastThird.packages || {}).map(([pkg, info]) => [info.module, pkg]));
  const third = { schema: 1, org: ORG, updated: null, packages: {}, unmeasured: [] };
  const partnerPins = {}; // npm name -> the WDK packages its latest release depends on
  for (const m of thirdPartyModules(atlas.modules, ORG, THIRD_PARTY_REPOS)) {
    const about = { module: m.id, title: m.title || m.id, publisher: m.publisher, repo: m.repo || null, ...(m.hostedByOrg ? { hostedByOrg: true } : {}) };
    let pkg = m.package || null, reason = null;
    if (!pkg && NPM_ONLY) { pkg = known.get(m.id) || null; reason = "not read by an npm-only run; a full run reads the repository"; }
    if (!pkg && !NPM_ONLY) {
      const { owner, name } = repoParts(m.repo);
      const c = await gh(`/repos/${owner}/${name}/contents/package.json`);
      let manifest = null;
      if (c && c.content) { try { manifest = JSON.parse(Buffer.from(c.content, "base64").toString("utf8")); } catch {} }
      ({ name: pkg, reason } = packageNameOf(manifest));
    }
    if (!pkg) { third.unmeasured.push({ ...about, reason }); continue; }
    const meta = await npmJson(`https://registry.npmjs.org/${pkg.replace("/", "%2F")}`);
    if (!meta || !meta["dist-tags"]) { third.unmeasured.push({ ...about, reason: `${pkg} is not on npm` }); continue; }
    const latestRelease = meta.versions && meta.versions[meta["dist-tags"].latest];
    partnerPins[pkg] = internalDeps(latestRelease && latestRelease.dependencies, ourPackages);
    const range = await npmJson(`https://api.npmjs.org/downloads/range/${from}:${today}/${pkg}`);
    // All time: from the day npm first saw the package, in the pieces its range endpoint will
    // answer. One or two extra calls per package, and only here, where there are a dozen.
    const created = day(meta.time && meta.time.created);
    let allTime = null;
    if (created) {
      allTime = 0;
      for (const [a, b] of rangeChunks(created, today)) {
        const part = await npmSoft(`https://api.npmjs.org/downloads/range/${a}:${b}/${pkg}`);
        if (!part || !part.downloads) { allTime = null; break; }
        for (const d of part.downloads) allTime += d.downloads;
        await sleep(120);
      }
    }
    // Dependents come from GitHub code search further down; until then, the last run's count.
    third.packages[pkg] = { ...about, since: created || null, allTime, dependents: lastThird.packages?.[pkg]?.dependents ?? null,
      releases: releasesSince(meta.time, from), downloads: trimDownloads(range) };
    await sleep(120);
  }
  third.updated = new Date().toISOString();
  // Partner modules install the WDK packages they depend on: those downloads are pulled in, not direct.
  const pulls = partnerPulls(Object.fromEntries(Object.entries(third.packages).map(([pkg, info]) => [pkg, { pins: partnerPins[pkg], downloads: info.downloads }])),
    deps, new Map(Object.entries(repos).filter(([, r]) => r.package).map(([name, r]) => [r.package, name])));

  if (NPM_ONLY) {
    file.daily.downloads = downloads;
    file.daily.partnerPulls = pulls;
    file.releases = releases;
    file.deps = deps;
    for (const [name, r] of Object.entries(repos)) if (r.version && file.repos[name]) file.repos[name].version = r.version;
    const days = Object.keys(file.snapshots || {}).sort();
    const latest = days.length ? file.snapshots[days[days.length - 1]] : null;
    if (latest) { latest.currency = currencyByRepo; latest.onLatest = latestByRepo; if (published.length) latest.published = published; }
    file.updated = new Date().toISOString();
    writeOut(file, third);
    console.log(`npm only: ${Object.keys(downloads).length} packages, ${Object.keys(deps).length} with WDK dependencies, currency for ${Object.keys(currencyByRepo).length}, ${Object.keys(third.packages).length} third-party packages` + (softFailures.length ? `, ${softFailures.length} not collected` : ""));
    // The script runs at the top level, so there is no function to return from. Both writes
    // above are synchronous and already on disk.
    process.exit(0);
  }

  const repoSet = new Set(wdkRepos.map((r) => r.name));
  const repoSetHas = (name) => repoSet.has(name);

  // ---------------------------------------------------------------- GitHub snapshot: stars, forks, contributors, open counts
  const snap = { stars: {}, forks: {}, openIssues: {}, openPrs: {}, contributors: {}, published, ci: {}, health: {}, community: {}, audits: {} };
  const contributorsByRepo = {}; // logins, kept once (current), not per snapshot
  const ownersByRepo = {};       // CODEOWNERS handles, kept once (current)
  for (const r of wdkRepos) {
    snap.stars[r.name] = r.stargazers_count;
    snap.forks[r.name] = r.forks_count;
    // Hashed, not named. Each handle is public on its own repository, but a single file
    // listing every contributor to every repository is a ready-made roster, and that is what
    // this used to publish. The hash keeps what the dashboard needs, which is only whether two
    // repositories share a contributor so a selection can be counted without double counting.
    // It is obfuscation rather than secrecy: anyone can rebuild the list from the commits.
    contributorsByRepo[r.name] = (await ghAll(`/repos/${ORG}/${r.name}/contributors?anon=0`))
      .map((u) => u.login)
      .filter((l) => !isBot(l))
      .map(hashLogin);
    snap.contributors[r.name] = contributorsByRepo[r.name].length;
    // Key-result sources, all public: the last completed CI run on the default branch, GitHub's community
    // profile, an audit folder or file at the root, and CODEOWNERS for who owns the repo.
    const runs = await gh(`/repos/${ORG}/${r.name}/actions/runs?branch=${encodeURIComponent(r.default_branch || "main")}&status=completed&per_page=1`);
    snap.ci[r.name] = runs && runs.workflow_runs && runs.workflow_runs[0] ? runs.workflow_runs[0].conclusion : null;
    const community = await gh(`/repos/${ORG}/${r.name}/community/profile`);
    if (community) {
      snap.health[r.name] = community.health_percentage;
      const f = community.files || {};
      snap.community[r.name] = { readme: Boolean(f.readme), license: Boolean(f.license), contributing: Boolean(f.contributing), codeOfConduct: Boolean(f.code_of_conduct) };
    }
    const root = await gh(`/repos/${ORG}/${r.name}/contents`);
    snap.audits[r.name] = Array.isArray(root) && root.some((e) => /audit/i.test(e.name));
    for (const path of [".github/CODEOWNERS", "CODEOWNERS"]) {
      const c = await gh(`/repos/${ORG}/${r.name}/contents/${path}`);
      if (!c || !c.content) continue;
      const text = Buffer.from(c.content, "base64").toString("utf8");
      const handles = [...new Set(text.split("\n").filter((l) => l.trim() && !l.trim().startsWith("#")).flatMap((l) => l.split(/\s+/).slice(1)).filter((h) => h.startsWith("@")))];
      if (handles.length) ownersByRepo[r.name] = handles;
      break;
    }
  }
  // Examples: top-level folders of the examples repo, dot-folders and shared code excluded.
  if (repoSetHas(EXAMPLES_REPO)) {
    const root = await gh(`/repos/${ORG}/${EXAMPLES_REPO}/contents`);
    if (Array.isArray(root)) snap.examples = root.filter((e) => e.type === "dir" && !e.name.startsWith(".") && !EXAMPLES_IGNORE.has(e.name)).length;
  }
  // Code search allows ten calls a minute; skipped, not guessed, when unavailable. It answers with a
  // map of repository to the paths matched.
  // Once GitHub throttles it for longer than two minutes it stays off for the run: from 2026-09-27 every
  // run spent its thirty minutes waiting out 735-second throttles, one per third-party package, and
  // timed out before writing anything. Nothing it measures is a key result.
  let codeSearchOff = false;
  const codeSearch = async (q, pages = 10) => {
    if (codeSearchOff) return null;
    const seen = new Map();
    for (let pageNo = 1; pageNo <= pages; pageNo += 1) {
      let body;
      try { body = await gh(`/search/code?q=${encodeURIComponent(q)}&per_page=100&page=${pageNo}`, 0, 120, SEARCH_TOKEN); } catch (e) { console.error(`collect-metrics: code search failed: ${e.message}`); codeSearchOff = true; return null; }
      if (!body || !Array.isArray(body.items)) return pageNo === 1 ? null : seen;
      for (const item of body.items) seen.set(item.repository.full_name, [...(seen.get(item.repository.full_name) || []), item.path]);
      if (body.items.length < 100 || seen.size >= body.total_count) break;
      await sleep(6500);
    }
    return seen;
  };
  const signerRepos = await codeSearch(`ISigner org:${ORG}`);
  if (signerRepos) { snap.signer = {}; for (const r of wdkRepos) snap.signer[r.name] = signerRepos.has(`${ORG}/${r.name}`); }
  else console.error("collect-metrics: code search unavailable with this token; signer coverage not measured");
  await sleep(6500);
  const dependents = await codeSearch(`"@${ORG}/wdk" filename:package.json -org:${ORG}`);
  // The same question per third-party package, with the same answer shape as the first-party
  // one: public repos outside the org whose manifest names it, the package's own repo left out
  // too. One search per package at ten a minute, so this is the slow part of the run.
  for (const [pkg, info] of Object.entries(third.packages)) {
    await sleep(6500);
    const found = await codeSearch(`"${pkg}" filename:package.json -org:${ORG}`, 3);
    if (!found) { console.error(`collect-metrics: code search unavailable; dependents of ${pkg} kept from the last run`); continue; }
    const own = repoParts(info.repo);
    if (own) found.delete(`${own.owner}/${own.name}`);
    info.dependents = found.size;
  }
  const repoOf = (item) => (item.repository_url || "").split("/").pop();
  const inScope = (item) => repoSet.has(repoOf(item));
  // Teammates (see the header). The member list counts only when the token holder is an org member:
  // for anyone else GitHub quietly answers with the public members, which would look complete and is not.
  const INTERNAL = new Set(["MEMBER", "OWNER", "COLLABORATOR"]);
  const team = new Set((process.env.TEAM || "").split(/[\s,]+/).filter(Boolean));
  let members = null;
  try {
    const viewer = await gh(`/user/memberships/orgs/${ORG}`);
    if (viewer && viewer.state === "active") members = new Set((await ghAll(`/orgs/${ORG}/members`)).map((u) => u.login));
  } catch { members = null; }
  // Older files carried teammates' labels among the authors; drop those.
  for (const [login, label] of Object.entries(file.authors || {})) if (INTERNAL.has(label)) delete file.authors[login];
  if (members) console.error(`collect-metrics: ${members.size} org members visible`);
  else console.error(`collect-metrics: the token cannot list org members; ${team.size} teammates from TEAM`);
  const isInternal = (login, association) => team.has(login) || INTERNAL.has(association) || Boolean(members && members.has(login));
  // The census reads the repositories the search found. Its count replaces the search's, which also
  // took in manifests that mention a package without depending on it (10 of 232 on 2026-11-09).
  let projects = null;
  if (dependents) {
    try {
      // A WDK package is one of the org's whose name fits the repo pattern, published here or not.
      const isWdk = (name) => name.startsWith(`@${ORG}/`) && REPO_PATTERN.test(name.slice(ORG.length + 2));
      // A module the map shows is one whatever its package is called.
      const catalogued = new Set((atlas.modules || []).map((m) => repoParts(m.repo)).filter(Boolean).map((r) => `${r.owner}/${r.name}`.toLowerCase()));
      // A teammate's own repository is the team's work, not somebody else's adoption.
      const outside = (await profile(graphql, dependents, isWdk, catalogued)).filter((r) => !isInternal(r.repo.split("/")[0]));
      projects = listing(outside, today);
      file.adopters = { measured: today, ...aggregate(projects.repos) };
      snap.dependents = file.adopters.projects;
    } catch (e) { console.error(`collect-metrics: census failed, last one kept: ${e.message}`); }
  }
  const external = (item) => Boolean(item.user && item.user.login) && !isBot(item.user.login) && !isInternal(item.user.login, item.author_association);
  const search = async (q) => (await ghAll(`/search/issues?q=${encodeURIComponent(`org:${ORG} ${q}`)}`)).filter(inScope);
  for (const i of await search("is:issue is:open")) snap.openIssues[repoOf(i)] = (snap.openIssues[repoOf(i)] || 0) + 1;

  for (const i of await search("is:pr is:open")) snap.openPrs[repoOf(i)] = (snap.openPrs[repoOf(i)] || 0) + 1;

  // ---------------------------------------------------------------- GitHub daily series: PRs over the whole window, issues over 30 days, per repo
  // Pull requests come from each repo's own list (bin/lib/pulls.mjs), read back to the first day
  // the series cover, so every run rewrites their whole history. Issues are few enough for search.
  const prFrom = [file.since || since30, new Date(Date.now() - SERIES_DAYS * 864e5).toISOString().slice(0, 10)].sort().pop();
  const prs = await pullsSince(gh, ORG, wdkRepos.map((r) => r.name), prFrom);
  const prsOpened = prs.filter((p) => day(p.created_at) >= prFrom);
  const prsMerged = prs.filter((p) => day(p.pull_request.merged_at) >= prFrom);
  const issuesOpened30 = await search(`is:issue created:>=${since30}`);
  const issuesClosed30 = await search(`is:issue closed:>=${since30}`);
  // External authors per repo per day: { repo: { day: { login: count } } }, for opened and for merged.
  const byAuthor = (items, key) => {
    const out = {};
    for (const i of items) {
      if (!external(i)) continue;
      const d = day(key(i)); if (d < prFrom) continue;
      const r = repoOf(i), l = i.user.login;
      out[r] = out[r] || {}; out[r][d] = out[r][d] || {}; out[r][d][l] = (out[r][d][l] || 0) + 1;
    }
    return out;
  };
  // External authors keep GitHub's label for the dashboard hint. Teammates are written nowhere: a
  // teammate the roster misses is only counted, so the log can say the roster needs a name.
  const authorLabel = {};
  const offRoster = new Set();
  for (const i of [...prsOpened, ...prsMerged]) {
    const login = i.user && i.user.login;
    if (!login || isBot(login)) continue;
    if (!isInternal(login, i.author_association)) authorLabel[login] = i.author_association;
    else if (!team.has(login)) offRoster.add(login);
  }
  if (offRoster.size) console.error(`collect-metrics: ${offRoster.size} teammate(s) with pull requests are not in TEAM; add them to the secret so a run that cannot see membership still counts them as the team`);
  const bucket = (items, key, filter = () => true, from = since30) => {
    const out = {};
    for (const i of items) {
      if (!filter(i)) continue;
      const d = day(key(i)); if (d < from) continue;
      const r = repoOf(i);
      out[r] = out[r] || {}; out[r][d] = (out[r][d] || 0) + 1;
    }
    return out;
  };
  // Time to first response, in hours, for every issue opened in the window: the first comment by someone
  // other than the author (bots excluded), or the close if it was closed without a comment; -1 = none yet.
  const issueResponse = {};
  for (const i of issuesOpened30) {
    const r = repoOf(i), d = day(i.created_at);
    const author = i.user && i.user.login;
    const comments = i.comments > 0 ? await ghAll(`/repos/${ORG}/${r}/issues/${i.number}/comments`) : [];
    const first = comments.find((c) => c.user && c.user.login !== author && !c.user.login.endsWith("[bot]"));
    const at = first ? first.created_at : i.closed_at;
    const hours = at ? Math.round((new Date(at) - new Date(i.created_at)) / 36e5) : -1;
    issueResponse[r] = issueResponse[r] || {}; issueResponse[r][d] = issueResponse[r][d] || []; issueResponse[r][d].push(hours);
  }
  const daily = {
    downloads,
    issueResponse,
    externalAuthorsOpened: byAuthor(prsOpened, (i) => i.created_at),
    externalAuthorsMerged: byAuthor(prsMerged, (i) => i.pull_request.merged_at),
    prsOpened: bucket(prsOpened, (i) => i.created_at, undefined, prFrom),
    prsMerged: bucket(prsMerged, (i) => i.pull_request.merged_at, undefined, prFrom),
    externalPrsOpened: bucket(prsOpened, (i) => i.created_at, external, prFrom),
    externalPrsMerged: bucket(prsMerged, (i) => i.pull_request.merged_at, external, prFrom),
    issuesOpened: bucket(issuesOpened30, (i) => i.created_at),
    issuesClosed: bucket(issuesClosed30, (i) => i.closed_at),
  };

  // ---------------------------------------------------------------- merge into the file
  file.repos = repos;
  for (const [name, perRepo] of Object.entries(daily)) {
    // Downloads and pull requests come back for the whole window, so the fetch is authoritative and replaces.
    if (name === "downloads" || /^(prs|externalPrs|externalAuthors)/.test(name)) { file.daily[name] = perRepo; continue; }
    file.daily[name] = file.daily[name] || {};
    const allRepos = new Set([...Object.keys(file.daily[name]), ...Object.keys(perRepo)]);
    for (const repo of allRepos) {
      const merged = { ...(file.daily[name][repo] || {}) };
      for (const d of Object.keys(merged)) if (d >= since30) delete merged[d];        // the window is rewritten
      Object.assign(merged, perRepo[repo] || {});
      if (Object.keys(merged).length) file.daily[name][repo] = Object.fromEntries(Object.entries(merged).sort());
      else delete file.daily[name][repo]; // a window with nothing left must not keep last run's entries
    }
  }
  snap.currency = currencyByRepo;
  snap.onLatest = latestByRepo;
  file.deps = deps;
  file.daily.partnerPulls = pulls;
  file.snapshots[today] = snap;
  file.contributors = contributorsByRepo;
  file.owners = ownersByRepo;
  file.releases = releases;
  try { file.atlasUpdated = execSync("git log -1 --format=%cI -- atlas.yaml", { cwd: ROOT, stdio: ["ignore", "pipe", "ignore"] }).toString().trim() || file.atlasUpdated || null; } catch {}
  file.since = file.since || since30; // first day the event series cover

  // Keep the file small enough to fetch on every page view: daily snapshots for SNAPSHOT_DAILY_DAYS,
  // then the first snapshot of each month; daily series for SERIES_DAYS, enough for a year-on-year read.
  const cutoff = (n) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);
  const snapCut = cutoff(SNAPSHOT_DAILY_DAYS), seenMonth = new Set();
  for (const d of Object.keys(file.snapshots).sort()) {
    if (d >= snapCut) continue;
    const month = d.slice(0, 7);
    if (seenMonth.has(month)) delete file.snapshots[d];
    else seenMonth.add(month);
  }

  // Only the newest snapshot keeps everything. The older ones keep the four fields anything
  // reads across time; the rest are per-repo maps the site only ever asks the newest for, and
  // writing them again every day was 90% of a snapshot for nothing. Measured before the change:
  // 20.9 KB a day, 1.84 MB at the ninety-day cap. After: 2.1 KB a day, under 0.2 MB.
  //
  // This discards the history we hold for those maps. Nothing reads it and no page can draw it,
  // and every one of them is a current-state fact that GitHub and npm will answer for again on
  // the next run. A trend for version currency, if it is ever wanted, is far cheaper as one
  // number per day than as a map of thirty-eight.
  const snapDaysNow = Object.keys(file.snapshots).sort();
  for (const d of snapDaysNow.slice(0, -1)) {
    const old = file.snapshots[d];
    file.snapshots[d] = Object.fromEntries(SNAPSHOT_HISTORY.filter((k) => old[k] !== undefined).map((k) => [k, old[k]]));
  }
  const seriesCut = cutoff(SERIES_DAYS);
  for (const perRepo of Object.values(file.daily)) {
    for (const [repo, days] of Object.entries(perRepo)) {
      for (const d of Object.keys(days)) if (d < seriesCut) delete days[d];
      if (!Object.keys(days).length) delete perRepo[repo];
    }
  }
  // External authors: login -> GitHub's label, last seen. Teammates: nothing, not even a hash.
  file.authors = { ...(file.authors || {}), ...authorLabel };
  for (const login of Object.keys(file.authors)) if (team.has(login) || offRoster.has(login)) delete file.authors[login];
  file.updated = new Date().toISOString();
  if (DRY) console.log(JSON.stringify({ repos: Object.keys(repos).length, snapshot: snap, thirdParty: { packages: Object.keys(third.packages), unmeasured: third.unmeasured } }, null, 2));
  else {
    // The summary holds the few values every page needs, kept apart so a page that needs
    // nothing else fetches nothing else. Both files come from the same object.
    writeOut(file, third, projects);
    const stars = Object.values(snap.stars).reduce((a, b) => a + b, 0);
    const people = new Set(Object.values(contributorsByRepo).flat()).size;
    console.log(`wrote data/metrics.json, data/summary.json, data/third-party.json${projects ? " and data/projects.json" : ""}: ${today}, ${Object.keys(repos).length} repos, ${published.length} published packages, ${Object.keys(third.packages).length} third-party packages (${third.unmeasured.length} not measured), ${stars} stars, ${people} contributors, ${Object.keys(file.snapshots).length} snapshot(s)`);
  }
} catch (error) {
  console.error(`collect-metrics: ${error && error.message ? error.message : error}`);
  process.exit(1);
}
