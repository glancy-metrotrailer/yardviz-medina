// Local stand-ins for GitHub and the Power Automate flows, used by the tests
// and the local dev server. Patches global fetch for api.github.com and
// flows.test; every other URL goes to the real network.
const crypto = require('crypto');
const Module = require('module');
const path = require('path');

const OWNER = 'glancy-metrotrailer';
const REPO = 'yardviz-medina';

function makeSha(text) {
    return crypto.createHash('sha1').update(text + Math.random()).digest('hex');
}

function createMockBackend(seed = {}) {
    const files = new Map();   // path -> { text, sha }
    const commits = [];        // newest first: { sha, path, message, date }
    const flowCalls = [];      // { name, body }
    const flowResponses = {};  // name -> { status, body } (default 200 {})
    const flowDelays = {};     // name -> ms before the flow answers
    let failNextPut = 0;       // simulate conflicts

    for (const [p, data] of Object.entries(seed)) {
        const text = JSON.stringify(data, null, 2);
        files.set(p, { text, sha: makeSha(text) });
    }

    const realFetch = global.fetch;

    function jsonResponse(status, body, headers) {
        return new Response(body == null ? null : JSON.stringify(body), {
            status,
            headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {})
        });
    }

    async function handleGitHub(url, init) {
        const method = (init && init.method) || 'GET';
        const hdrs = new Headers((init && init.headers) || {});
        if (!/^Bearer .+/.test(hdrs.get('authorization') || '')) return jsonResponse(401, { message: 'Bad credentials' });

        const contentsPrefix = `/repos/${OWNER}/${REPO}/contents/`;
        if (url.pathname.startsWith(contentsPrefix)) {
            const filePath = decodeURIComponent(url.pathname.slice(contentsPrefix.length));
            const file = files.get(filePath);
            if (method === 'GET') {
                if (!file) return jsonResponse(404, { message: 'Not Found' });
                const etag = `"${file.sha}"`;
                if (hdrs.get('if-none-match') === etag) return new Response(null, { status: 304, headers: { ETag: etag } });
                return jsonResponse(200, {
                    path: filePath,
                    sha: file.sha,
                    size: Buffer.byteLength(file.text),
                    encoding: 'base64',
                    // GitHub wraps base64 at 60 chars; mimic that.
                    content: Buffer.from(file.text).toString('base64').replace(/(.{60})/g, '$1\n')
                }, { ETag: etag });
            }
            if (method === 'PUT') {
                const body = JSON.parse(init.body);
                if (failNextPut > 0) { failNextPut--; return jsonResponse(409, { message: 'conflict (simulated)' }); }
                if (file && body.sha !== file.sha) return jsonResponse(file && !body.sha ? 422 : 409, { message: 'sha mismatch' });
                if (!file && body.sha) return jsonResponse(409, { message: 'sha for missing file' });
                const text = Buffer.from(body.content, 'base64').toString('utf8');
                JSON.parse(text); // must be valid JSON
                const sha = makeSha(text);
                files.set(filePath, { text, sha });
                commits.unshift({ sha: makeSha('c'), path: filePath, message: body.message, date: new Date().toISOString() });
                return jsonResponse(file ? 200 : 201, { content: { sha, path: filePath } });
            }
        }

        if (url.pathname === `/repos/${OWNER}/${REPO}/commits`) {
            const p = url.searchParams.get('path');
            const per = parseInt(url.searchParams.get('per_page'), 10) || 30;
            const list = commits.filter(c => c.path === p).slice(0, per).map(c => ({
                sha: c.sha,
                commit: { message: c.message, author: { date: c.date } }
            }));
            return jsonResponse(200, list);
        }

        return jsonResponse(404, { message: 'Not Found (mock)' });
    }

    async function handleFlow(url, init) {
        const name = url.pathname.replace(/^\//, '');
        const body = init && init.body ? JSON.parse(init.body) : {};
        flowCalls.push({ name, body });
        const delay = flowDelays[name] || 0;
        if (delay) {
            // Honour the caller's abort signal like real fetch does.
            await new Promise((resolve, reject) => {
                const t = setTimeout(resolve, delay);
                const signal = init && init.signal;
                if (signal) signal.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason); }, { once: true });
            });
        }
        const r = flowResponses[name] || { status: 200, body: {} };
        return jsonResponse(r.status, r.body);
    }

    function install() {
        global.fetch = async (input, init) => {
            const url = new URL(typeof input === 'string' ? input : input.url);
            if (url.hostname === 'api.github.com') return handleGitHub(url, init);
            if (url.hostname === 'flows.test') return handleFlow(url, init);
            return realFetch(input, init);
        };
    }

    function uninstall() {
        global.fetch = realFetch;
    }

    return {
        install,
        uninstall,
        files,
        commits,
        flowCalls,
        flowResponses,
        flowDelays,
        read(p) { const f = files.get(p); return f ? JSON.parse(f.text) : null; },
        write(p, data) { const text = JSON.stringify(data, null, 2); files.set(p, { text, sha: makeSha(text) }); },
        simulateConflicts(n) { failNextPut = n; }
    };
}

// Environment the API expects, pointing flows at the mock host.
function mockEnv(extra) {
    Object.assign(process.env, {
        GITHUB_TOKEN: 'test-token',
        GITHUB_OWNER: OWNER,
        GITHUB_REPO: REPO,
        GITHUB_BRANCH: 'main',
        ADMIN_EMAILS: 'boss@metrotrailer.com',
        ALLOWED_EMAIL_DOMAINS: 'metrotrailer.com',
        DISPLAY_KEY: 'tv-key-123',
        FLOW_MEDINA_CHECKIN: 'https://flows.test/medina-checkin',
        FLOW_MEDINA_DROPOFF: 'https://flows.test/medina-dropoff',
        FLOW_MEDINA_PICKUP: 'https://flows.test/medina-pickup',
        FLOW_MEDINA_REMOVE_GROUP: 'https://flows.test/medina-remove-group',
        FLOW_SEVILLE_CHECKIN: 'https://flows.test/seville-checkin',
        FLOW_SEVILLE_DROPOFF: 'https://flows.test/seville-dropoff',
        FLOW_SEVILLE_PICKUP: 'https://flows.test/seville-pickup',
        FLOW_SEVILLE_REMOVE_GROUP: 'https://flows.test/seville-remove-group'
    }, extra || {});
}

// Load the Functions registration file with a stand-in for @azure/functions,
// returning the route table it registered.
function loadRoutes() {
    const registered = [];
    const fake = { app: { http: (name, opts) => registered.push(Object.assign({ name }, opts)) } };
    const originalLoad = Module._load;
    Module._load = function (request, parent, isMain) {
        if (request === '@azure/functions') return fake;
        return originalLoad.apply(this, arguments);
    };
    try {
        const file = path.join(__dirname, '..', 'api', 'src', 'functions', 'index.js');
        delete require.cache[require.resolve(file)];
        require(file);
    } finally {
        Module._load = originalLoad;
    }
    return registered;
}

// Match "/api/yards/medina/trailers/X/checkin" against registered routes.
function matchRoute(routes, method, pathname) {
    const parts = pathname.replace(/^\/api\//, '').split('/').filter(Boolean).map(decodeURIComponent);
    let best = null;
    for (const r of routes) {
        if (!r.methods.includes(method)) continue;
        const tparts = r.route.split('/');
        if (tparts.length !== parts.length) continue;
        const params = {};
        let literals = 0;
        let okMatch = true;
        for (let i = 0; i < tparts.length; i++) {
            const m = tparts[i].match(/^\{(\w+)\}$/);
            if (m) params[m[1]] = parts[i];
            else if (tparts[i] === parts[i]) literals++;
            else { okMatch = false; break; }
        }
        if (okMatch && (!best || literals > best.literals)) best = { route: r, params, literals };
    }
    return best;
}

function principalHeader(email, name, provider) {
    if (!email) return null;
    const principal = {
        identityProvider: provider || 'aad',
        userId: crypto.createHash('md5').update(email).digest('hex'),
        userDetails: email,
        userRoles: ['anonymous', 'authenticated'],
        claims: [{ typ: 'name', val: name || email.split('@')[0] }]
    };
    return Buffer.from(JSON.stringify(principal)).toString('base64');
}

// Build a request object shaped like the Functions v4 HttpRequest.
function makeRequest({ method = 'GET', url, params = {}, body, email, name, provider, headers = {} }) {
    const u = new URL(url, 'http://localhost');
    const h = new Headers(headers);
    const principal = principalHeader(email, name, provider);
    if (principal) h.set('x-ms-client-principal', principal);
    return {
        method,
        url: u.toString(),
        params,
        query: u.searchParams,
        headers: h,
        json: async () => (body === undefined ? (() => { throw new Error('no body'); })() : body)
    };
}

module.exports = { createMockBackend, mockEnv, loadRoutes, matchRoute, makeRequest, principalHeader, OWNER, REPO };
