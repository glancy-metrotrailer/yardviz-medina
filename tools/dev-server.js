// Local stand-in for Azure Static Web Apps, for trying YardViz without Azure.
//   node tools/dev-server.js            -> http://localhost:4280
// Sign in by picking a test user; data lives in memory (mock GitHub + flows).
// Set REAL_GITHUB=1 with GITHUB_TOKEN etc. to use the real repo instead.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { createMockBackend, mockEnv, loadRoutes, matchRoute, principalHeader } = require('./mock-backend');
const { seed } = require('./seed-data');

const PORT = parseInt(process.env.PORT, 10) || 4280;
const PUBLIC = path.join(__dirname, '..', 'public');
const config = JSON.parse(fs.readFileSync(path.join(PUBLIC, 'staticwebapp.config.json'), 'utf8'));

let mock = null;
if (!process.env.REAL_GITHUB) {
    mockEnv();
    mock = createMockBackend(seed());
    mock.install();
}
const routes = loadRoutes();

const TEST_USERS = [
    ['boss@metrotrailer.com', 'Admin (ADMIN_EMAILS)'],
    ['manager@metrotrailer.com', 'Yard manager - Medina'],
    ['seville@metrotrailer.com', 'Yard manager - Seville'],
    ['staff@metrotrailer.com', 'Yard staff - Medina'],
    ['viewer@metrotrailer.com', 'View-only - both yards'],
    ['newhire@metrotrailer.com', 'Company account, not added yet']
];

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };

function cookies(req) {
    return Object.fromEntries((req.headers.cookie || '').split(';').map(c => c.trim().split('=')).filter(p => p[0]).map(([k, v]) => [k, decodeURIComponent(v || '')]));
}

function send(res, status, body, headers) {
    res.writeHead(status, Object.assign({ 'Cache-Control': 'no-store' }, headers || {}));
    res.end(body);
}

function routeRule(pathname) {
    for (const r of config.routes) {
        const pattern = '^' + r.route.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$';
        if (new RegExp(pattern).test(pathname)) return r;
    }
    return null;
}

function loginPage(redirect) {
    const items = TEST_USERS.map(([email, label]) =>
        `<li><a href="/.auth/dev-login?as=${encodeURIComponent(email)}&to=${encodeURIComponent(redirect)}"><b>${label}</b><br><small>${email}</small></a></li>`).join('');
    return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign in (local)</title>
<style>body{font-family:system-ui;background:#f3f5f8;margin:0;padding:24px 16px}main{max-width:420px;margin:auto;background:#fff;border-radius:12px;padding:20px 22px;box-shadow:0 4px 14px rgba(0,0,0,.08)}
h1{font-size:1.1rem}p{color:#5b6475;font-size:.9rem}ul{list-style:none;padding:0}li a{display:block;padding:10px 12px;border:1px solid #e2e6ec;border-radius:8px;margin-bottom:8px;color:#0c2340;text-decoration:none}li a:hover{background:#f1f4f8}</style>
<main><h1>Local sign-in</h1><p>Stands in for the Microsoft sign-in page. Pick a test account.</p><ul>${items}</ul></main>`;
}

async function handleApi(req, res, url, user) {
    const match = matchRoute(routes, req.method, url.pathname);
    if (!match) return send(res, 404, JSON.stringify({ error: 'Not found' }), { 'Content-Type': 'application/json' });
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
    headers.delete('x-ms-client-principal'); // never trust a client-supplied principal
    if (user) headers.set('x-ms-client-principal', principalHeader(user));
    const fnReq = {
        method: req.method,
        url: url.toString(),
        params: match.params,
        query: url.searchParams,
        headers,
        json: async () => JSON.parse(raw)
    };
    const out = await match.route.handler(fnReq, { error: console.error });
    const status = out.status || 200;
    const body = out.jsonBody !== undefined ? JSON.stringify(out.jsonBody) : (out.body || '');
    send(res, status, body, Object.assign({ 'Content-Type': 'application/json' }, out.headers || {}));
}

const server = http.createServer(async (req, res) => {
    try {
        const url = new URL(req.url, `http://localhost:${PORT}`);
        const user = cookies(req).yv_user || null;
        let pathname = url.pathname;

        // Built-in auth endpoints
        if (pathname === '/.auth/login/aad' || pathname === '/login') {
            const to = url.searchParams.get('post_login_redirect_uri') || '/';
            return send(res, 200, loginPage(to === '.referrer' ? (req.headers.referer || '/') : to), { 'Content-Type': MIME['.html'] });
        }
        if (pathname === '/.auth/dev-login') {
            const to = url.searchParams.get('to') || '/';
            return send(res, 302, '', { 'Set-Cookie': `yv_user=${encodeURIComponent(url.searchParams.get('as'))}; Path=/; HttpOnly; SameSite=Lax`, Location: to });
        }
        if (pathname === '/.auth/logout' || pathname === '/logout') {
            const to = url.searchParams.get('post_logout_redirect_uri') || '/signed-out.html';
            return send(res, 302, '', { 'Set-Cookie': 'yv_user=; Path=/; Max-Age=0', Location: pathname === '/logout' ? '/signed-out.html' : to });
        }

        // Route rules from staticwebapp.config.json
        const rule = routeRule(pathname);
        if (rule && rule.statusCode) return send(res, rule.statusCode, '');
        if (rule && rule.allowedRoles && !rule.allowedRoles.includes('anonymous') && !user) {
            const back = encodeURIComponent(pathname + url.search);
            return send(res, 302, '', { Location: `/.auth/login/aad?post_login_redirect_uri=${back}` });
        }

        if (pathname.startsWith('/api/')) return handleApi(req, res, url, user);

        if (pathname === '/') pathname = '/index.html';
        const file = path.join(PUBLIC, path.normalize(pathname).replace(/^(\.\.[/\\])+/, ''));
        if (!file.startsWith(PUBLIC) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return send(res, 404, 'Not found');
        const headers = Object.assign({ 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' }, config.globalHeaders || {});
        return send(res, 200, fs.readFileSync(file), headers);
    } catch (err) {
        console.error(err);
        send(res, 500, 'Server error');
    }
});

server.listen(PORT, () => {
    console.log(`YardViz local server: http://localhost:${PORT}  (${mock ? 'mock GitHub + flows' : 'REAL GitHub'})`);
});

module.exports = { server, mock };
