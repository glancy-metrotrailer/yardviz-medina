// JSON document store backed by the GitHub contents API.
//
// The browser never talks to GitHub any more: only this server holds the
// token (GITHUB_TOKEN app setting). Every write is a read-modify-write with
// the file's SHA, retried on conflict, so a write can never silently undo a
// change the fetch flow (or another user) made in the meantime.
//
// Conditional GETs (If-None-Match) are used for polling; GitHub does not count
// 304 responses against the rate limit.

const API = 'https://api.github.com';

class ConflictError extends Error {}

function settings() {
    const token = process.env.GITHUB_TOKEN;
    const owner = process.env.GITHUB_OWNER || 'glancy-metrotrailer';
    const repo = process.env.GITHUB_REPO || 'yardviz-medina';
    const branch = process.env.GITHUB_BRANCH || 'main';
    if (!token) throw new Error('GITHUB_TOKEN app setting is missing');
    return { token, owner, repo, branch };
}

function headers(extra) {
    const { token } = settings();
    return Object.assign({
        'Authorization': `Bearer ${token}`,
        'Accept': 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'yardviz-api'
    }, extra || {});
}

function contentsUrl(path) {
    const { owner, repo } = settings();
    const safePath = path.split('/').map(encodeURIComponent).join('/');
    return `${API}/repos/${owner}/${repo}/contents/${safePath}`;
}

// path -> { etag, sha, data }
const cache = new Map();

function clone(value) {
    return value == null ? value : JSON.parse(JSON.stringify(value));
}

function decode(base64) {
    return Buffer.from((base64 || '').replace(/\s/g, ''), 'base64').toString('utf8');
}

async function fetchBlob(sha) {
    const { owner, repo } = settings();
    const res = await fetch(`${API}/repos/${owner}/${repo}/git/blobs/${sha}`, { headers: headers() });
    if (!res.ok) throw new Error(`GitHub blob read failed (${res.status})`);
    const blob = await res.json();
    return decode(blob.content);
}

// Read a JSON file. Returns { data, sha } with data = null when the file does
// not exist. Pass fresh: true to skip the conditional request.
async function getJson(path, { fresh = false } = {}) {
    const { branch } = settings();
    const cached = cache.get(path);
    const extra = {};
    if (cached && cached.etag && !fresh) extra['If-None-Match'] = cached.etag;

    const res = await fetch(`${contentsUrl(path)}?ref=${encodeURIComponent(branch)}`, { headers: headers(extra) });

    if (res.status === 304 && cached) {
        return { data: clone(cached.data), sha: cached.sha };
    }
    if (res.status === 404) {
        cache.delete(path);
        return { data: null, sha: null };
    }
    if (!res.ok) {
        throw new Error(`GitHub read of ${path} failed (${res.status})`);
    }

    const file = await res.json();
    // Files over 1 MB come back without inline content; fetch the blob instead.
    const text = file.encoding === 'none' || (!file.content && file.size > 0)
        ? await fetchBlob(file.sha)
        : decode(file.content);

    let data;
    try {
        data = JSON.parse(text);
    } catch (e) {
        throw new Error(`${path} is not valid JSON`);
    }

    cache.set(path, { etag: res.headers.get('etag'), sha: file.sha, data });
    return { data: clone(data), sha: file.sha };
}

async function putJson(path, data, sha, message) {
    const { branch } = settings();
    const body = {
        message,
        content: Buffer.from(JSON.stringify(data, null, 2), 'utf8').toString('base64'),
        branch
    };
    if (sha) body.sha = sha;

    const res = await fetch(contentsUrl(path), {
        method: 'PUT',
        headers: headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(body)
    });

    if (res.status === 409 || res.status === 422) {
        // 409: SHA no longer matches. 422: SHA missing because the file was
        // created by someone else after we read it.
        throw new ConflictError(`Conflict writing ${path}`);
    }
    if (!res.ok) {
        throw new Error(`GitHub write of ${path} failed (${res.status})`);
    }

    const result = await res.json();
    const newSha = result.content && result.content.sha;
    // We don't know the new ETag; drop it so the next read fetches fresh.
    cache.set(path, { etag: null, sha: newSha, data: clone(data) });
    return newSha;
}

// Read-modify-write with retry on conflict.
// mutate(data) receives a copy of the current file (or null if missing) and
// returns { data, result } to write, or { skip: true, result } to write nothing.
async function updateJson(path, mutate, message, { retries = 4 } = {}) {
    let lastError;
    for (let attempt = 0; attempt <= retries; attempt++) {
        const current = await getJson(path, { fresh: attempt > 0 });
        const outcome = await mutate(current.data);
        if (!outcome || outcome.skip) {
            return outcome ? outcome.result : undefined;
        }
        try {
            await putJson(path, outcome.data, current.sha, message);
            return outcome.result;
        } catch (err) {
            if (!(err instanceof ConflictError)) throw err;
            lastError = err;
            // Small jittered back-off before re-reading.
            await new Promise(r => setTimeout(r, 150 + Math.random() * 350));
        }
    }
    throw lastError || new Error(`Could not update ${path}`);
}

// Recent commits that touched a file (used as the audit trail).
async function listCommits(path, perPage = 100) {
    const { owner, repo, branch } = settings();
    const url = `${API}/repos/${owner}/${repo}/commits?path=${encodeURIComponent(path)}&sha=${encodeURIComponent(branch)}&per_page=${perPage}`;
    const res = await fetch(url, { headers: headers() });
    if (!res.ok) throw new Error(`GitHub commit list failed (${res.status})`);
    const commits = await res.json();
    return commits.map(c => ({
        sha: c.sha,
        message: c.commit && c.commit.message,
        date: c.commit && c.commit.author && c.commit.author.date
    }));
}

function _resetCache() {
    cache.clear();
}

module.exports = { getJson, putJson, updateJson, listCommits, ConflictError, _resetCache };
