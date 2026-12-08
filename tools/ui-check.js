// End-to-end browser check of every role against the local server.
//   node tools/ui-check.js [screenshot-dir]
// Runs the dev server in-process so it can inspect the mock GitHub files.
process.env.PORT = process.env.PORT || '4391';
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright');
const { server, mock } = require('./dev-server');

const BASE = `http://localhost:${process.env.PORT}`;
const SHOTS = process.argv[2] || path.join(__dirname, '..', 'screenshots');
const MAPLIBRE_DIR = process.env.MAPLIBRE_DIR || '/tmp/claude-0/ml/node_modules/maplibre-gl/dist';
fs.mkdirSync(SHOTS, { recursive: true });

const results = [];
function check(label, condition, detail) {
    results.push({ label, ok: !!condition, detail });
    console.log(`${condition ? 'PASS' : 'FAIL'}  ${label}${detail !== undefined ? `  (${detail})` : ''}`);
}

const medina = () => mock.read('data/trailers.json');
const trailer = (id) => medina().trailers.find(t => t.id === id);

async function session(browser, email, opts = {}) {
    const ctx = await browser.newContext({ viewport: opts.viewport || { width: 1366, height: 860 }, deviceScaleFactor: 1 });
    // Serve MapLibre locally; map tiles are unavailable offline and that's fine.
    await ctx.route('https://unpkg.com/maplibre-gl@3.6.2/dist/**', route => {
        const file = path.join(MAPLIBRE_DIR, path.basename(new URL(route.request().url()).pathname));
        if (fs.existsSync(file)) return route.fulfill({ path: file });
        return route.abort();
    });
    await ctx.route(/api\.maptiler\.com|cdnjs\.cloudflare\.com|fonts\.(googleapis|gstatic)\.com/, route => route.abort());
    // A plain stand-in map style so the map finishes loading offline
    // (registered after the block above, so it takes precedence).
    await ctx.route(/api\.maptiler\.com\/maps\/.*style\.json/, route => route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ version: 8, sources: {}, layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#2b3a2e' } }] })
    }));
    const page = await ctx.newPage();
    page.errors = [];
    page.on('pageerror', e => page.errors.push(e.message));
    page.on('dialog', d => d.accept());
    const target = opts.to || '/';
    if (email) {
        await page.goto(`${BASE}/.auth/dev-login?as=${encodeURIComponent(email)}&to=${encodeURIComponent(target)}`);
    } else {
        await page.goto(BASE + target);
    }
    return { ctx, page };
}

async function waitForList(page) {
    await page.waitForSelector('.trailer-item', { timeout: 15000 });
}

const visibleCount = (page, sel) => page.$$eval(sel, els => els.filter(e => e.offsetParent !== null).length);

(async () => {
    const browser = await chromium.launch();
    try {
        // ---------------------------------------------------- signed out
        {
            const { ctx, page } = await session(browser, null);
            check('signed-out visitor is sent to sign-in', page.url().includes('/.auth/login/aad'), page.url());
            const api = await page.request.get(`${BASE}/api/yards/medina`, { maxRedirects: 0 });
            check('signed-out API call is refused', api.status() === 302, api.status());
            await ctx.close();
        }

        // ---------------------------------------------------- not added yet
        {
            const { ctx, page } = await session(browser, 'newhire@metrotrailer.com');
            await page.waitForSelector('#noAccess', { state: 'visible', timeout: 10000 });
            check('unlisted company account sees "no access" screen', true);
            check('no trailer data shown to unlisted account', (await page.$$('.trailer-item')).length === 0);
            await page.screenshot({ path: path.join(SHOTS, '01-no-access.png') });
            await ctx.close();
        }

        // ---------------------------------------------------- viewer
        {
            const { ctx, page } = await session(browser, 'viewer@metrotrailer.com');
            await waitForList(page);
            check('viewer: user chip shows role', (await page.textContent('#userRole')) === 'View-only');
            const tabs = await page.$$eval('#yardTabs .yard-tab', els => els.map(e => e.textContent.trim()));
            check('viewer: sees both assigned yards', tabs.join(',') === 'Medina,Seville', tabs.join(','));
            check('viewer: no Check Out / Drop Off buttons', (await visibleCount(page, '.btn-pickup, .btn-dropoff')) === 0);
            check('viewer: no Admin link', (await visibleCount(page, 'a[href="/admin.html"]')) === 0);
            const pe = await page.$eval('.trailer-item .checkin-toggle', el => getComputedStyle(el).pointerEvents);
            check('viewer: check-in toggles are locked', pe === 'none', pe);
            await page.click('#tabDeparted');
            await page.waitForSelector('.departed-item, .departed-row, [class*="departed"]');
            check('viewer: Picked Up list has no Check Out / Ignore buttons', (await visibleCount(page, '.departed-btn-checkout, .departed-btn-ignore')) === 0);
            check('viewer: can still locate departed trailers', (await visibleCount(page, '.departed-btn-loc')) > 0);
            await page.screenshot({ path: path.join(SHOTS, '02-viewer.png') });
            check('viewer: no page errors', page.errors.length === 0, page.errors.join(' | '));
            await ctx.close();
        }

        // ---------------------------------------------------- staff
        {
            const { ctx, page } = await session(browser, 'staff@metrotrailer.com');
            await waitForList(page);
            const tabs = await page.$$eval('#yardTabs .yard-tab', els => els.map(e => e.textContent.trim()));
            check('staff: only the Medina yard tab', tabs.join(',') === 'Medina', tabs.join(','));
            check('staff: no Check Out / Drop Off buttons', (await visibleCount(page, '.btn-pickup, .btn-dropoff')) === 0);

            // Check in MTRZ100045 (it is in a SkyBitz group: staff must not get the removal question)
            await page.click('.trailer-item[data-trailer-id="MTRZ100045"] .checkin-slider');
            await page.waitForSelector('#checkInModal.visible');
            const groupShown = await page.$eval('#checkInGroupChoice', el => el.style.display !== 'none').catch(() => false);
            check('staff: SkyBitz group question is hidden', !groupShown);
            await page.fill('#checkInNotes', 'Row 4');
            await page.click('#checkInModal .modal-btn-confirm');
            await page.waitForFunction(() => document.body.innerText.includes('checked in'), null, { timeout: 8000 }).catch(() => {});
            await page.waitForTimeout(400);
            check('staff: check-in saved on the server', trailer('MTRZ100045').checkedIn === true && trailer('MTRZ100045').isNew === false);
            const flow = mock.flowCalls.find(c => c.name === 'medina-checkin' && c.body.assetId === 'MTRZ100045');
            check('staff: check-in flow got the notes', flow && flow.body.notes === 'Row 4');
            check('staff: commit is attributed to staff', mock.commits[0] && /staff@metrotrailer\.com: check in MTRZ100045/.test(mock.commits[0].message), mock.commits[0] && mock.commits[0].message);

            // Seville is refused by the server even if called directly
            const r = await page.evaluate(() => fetch('/api/yards/seville').then(r => r.status));
            check('staff: direct Seville API call is refused', r === 403, r);
            const p = await page.evaluate(() => fetch('/api/yards/medina/trailers/MTRZ100046/pickup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).then(r => r.status));
            check('staff: direct pickup API call is refused', p === 403, p);
            await page.screenshot({ path: path.join(SHOTS, '03-staff.png') });
            check('staff: no page errors', page.errors.length === 0, page.errors.join(' | '));
            await ctx.close();
        }

        // ---------------------------------------------------- manager
        {
            const { ctx, page } = await session(browser, 'manager@metrotrailer.com');
            await waitForList(page);
            check('manager: sees Check Out buttons', (await visibleCount(page, '.btn-pickup')) > 0);
            check('manager: no Admin link', (await visibleCount(page, 'a[href="/admin.html"]')) === 0);

            await page.click('.trailer-item[data-trailer-id="MTRZ100046"] .btn-pickup');
            await page.waitForSelector('#confirmModal.visible');
            await page.click('#modalConfirmBtn');
            await page.waitForTimeout(800);
            check('manager: pickup saved on the server', trailer('MTRZ100046').pickedUp === true);

            const leftAt = medina().departed.find(d => d.id === 'MTRZ200001').lastSeen;
            await page.click('#tabDeparted');
            await page.waitForSelector('.departed-btn-checkout');
            await page.click('.departed-btn-checkout >> nth=0');
            await page.waitForSelector('#confirmModal.visible').catch(() => {});
            if (await page.$('#confirmModal.visible')) await page.click('#modalConfirmBtn');
            await page.waitForTimeout(900);
            const log = mock.read('data/checkout-log-medina.json').log;
            const entry = log.find(e => e.id === 'MTRZ200001');
            check('manager: departed check-out logged with GPS departure time', entry && entry.leftAt === leftAt, entry && entry.leftAt);
            check('manager: departed trailer removed on the server', !medina().departed.some(d => d.id === 'MTRZ200001'));

            await page.click('#tabLog');
            await page.waitForSelector('#checkoutLogOverlay.visible');
            await page.waitForTimeout(400);
            const logText = await page.textContent('#logList');
            check('manager: checkout log shows the new entry', logText.includes('MTRZ200001'));
            await page.screenshot({ path: path.join(SHOTS, '04-manager-log.png') });
            await page.click('.log-close-btn');

            const s = await page.evaluate(() => fetch('/api/yards/seville').then(r => r.status));
            check('manager (Medina): Seville refused', s === 403, s);
            check('manager: no page errors', page.errors.length === 0, page.errors.join(' | '));
            await ctx.close();
        }

        // ---------------------------------------------------- another user's change shows up
        {
            const { ctx, page } = await session(browser, 'viewer@metrotrailer.com');
            await waitForList(page);
            const doc = medina();
            doc.trailers.find(t => t.id === '621301').checkedIn = true; // someone else checks it in
            mock.write('data/trailers.json', doc);
            await page.evaluate(() => app.loadFromGitHub(true));
            await page.waitForTimeout(300);
            const on = await page.$eval('.trailer-item[data-trailer-id="621301"] .checkin-toggle input', el => el.checked);
            check("other users' changes appear on refresh", on === true);
            await ctx.close();
        }

        // ---------------------------------------------------- admin
        {
            const { ctx, page } = await session(browser, 'boss@metrotrailer.com');
            await waitForList(page);
            const tabs = await page.$$eval('#yardTabs .yard-tab', els => els.map(e => e.textContent.trim()));
            check('admin: both yards', tabs.join(',') === 'Medina,Seville', tabs.join(','));
            check('admin: Admin link visible', (await visibleCount(page, 'a[href="/admin.html"]')) === 1);
            await page.screenshot({ path: path.join(SHOTS, '05-admin-map.png') });

            await page.goto(`${BASE}/admin.html`);
            await page.waitForSelector('#userRows tr');
            const rows = await page.$$eval('#userRows tr', els => els.length);
            check('admin page: lists users (5 + bootstrap admin)', rows === 6, rows);

            await page.click('text=Add user');
            await page.fill('#fEmail', 'newhire@metrotrailer.com');
            await page.fill('#fName', 'New Hire');
            await page.selectOption('#fRole', 'staff');
            await page.uncheck('#fYards input[value="medina"]');
            await page.click('#saveBtn');
            await page.waitForFunction(() => !document.getElementById('editor').classList.contains('open'));
            const saved = mock.read('data/users.json').users.find(u => u.email === 'newhire@metrotrailer.com');
            check('admin page: new user saved with role and yard', saved && saved.role === 'staff' && saved.yards.join() === 'seville', JSON.stringify(saved && { role: saved.role, yards: saved.yards }));
            await page.screenshot({ path: path.join(SHOTS, '06-admin-users.png'), fullPage: true });

            await page.click('.tab[data-tab="activity"]');
            await page.waitForSelector('.activity-item');
            const acts = await page.$$eval('.activity-item', els => els.map(e => e.innerText.replace(/\s+/g, ' ')));
            check('admin page: activity lists user actions', acts.some(a => /manager@metrotrailer\.com/.test(a)) && acts.some(a => /staff@metrotrailer\.com/.test(a)), acts.length);
            await page.screenshot({ path: path.join(SHOTS, '07-admin-activity.png'), fullPage: true });
            check('admin: no page errors', page.errors.length === 0, page.errors.join(' | '));
            await ctx.close();
        }

        // ---------------------------------------------------- new user can now sign in
        {
            const { ctx, page } = await session(browser, 'newhire@metrotrailer.com');
            await waitForList(page);
            const tabs = await page.$$eval('#yardTabs .yard-tab', els => els.map(e => e.textContent.trim()));
            check('added user gets in right away, Seville only', tabs.join(',') === 'Seville', tabs.join(','));
            await ctx.close();
        }

        // ---------------------------------------------------- non-admin on admin page
        {
            const { ctx, page } = await session(browser, 'manager@metrotrailer.com', { to: '/admin.html' });
            await page.waitForSelector('#denied', { state: 'visible' });
            check('non-admin sees "Admins only" on the admin page', true);
            await ctx.close();
        }

        // ---------------------------------------------------- phone width
        {
            const { ctx, page } = await session(browser, 'manager@metrotrailer.com', { viewport: { width: 390, height: 844 } });
            await page.waitForSelector('.trailer-item', { state: 'attached' });
            await page.screenshot({ path: path.join(SHOTS, '08-phone.png') });
            const { ctx: c2, page: p2 } = await session(browser, 'boss@metrotrailer.com', { viewport: { width: 390, height: 844 }, to: '/admin.html' });
            await p2.waitForSelector('#userRows tr');
            const overflow = await p2.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
            check('admin page: no sideways scroll on a phone', !overflow);
            await p2.screenshot({ path: path.join(SHOTS, '09-admin-phone.png'), fullPage: true });
            await ctx.close();
            await c2.close();
        }

        // ---------------------------------------------------- driver display
        {
            await (await session(browser, 'manager@metrotrailer.com')).page.evaluate(() =>
                fetch('/api/display', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ yard: 'medina', trailers: [{ id: 'MTRZ100045', lat: 41.1486, lng: -81.8979 }] }) }).then(r => r.status));
            const { ctx, page } = await session(browser, null, { to: '/display.html?key=tv-key-123' });
            await page.waitForFunction(() => !document.getElementById('waiting') || getComputedStyle(document.getElementById('waiting')).display === 'none' || document.getElementById('countPill').textContent, null, { timeout: 12000 }).catch(() => {});
            await page.waitForTimeout(1500);
            const pill = await page.textContent('#countPill').catch(() => '');
            check('TV display with key shows the pushed trailer', /1/.test(pill || '') || (await page.$$('.maplibregl-marker')).length > 0, pill);
            check('display key is removed from the address bar', !page.url().includes('key='), page.url());
            await ctx.close();

            const { ctx: c3, page: p3 } = await session(browser, null, { to: '/display.html?reset' });
            await p3.waitForSelector('#displaySetup', { timeout: 8000 }).catch(() => {});
            check('display without key or sign-in asks to set up', !!(await p3.$('#displaySetup')));
            await p3.screenshot({ path: path.join(SHOTS, '10-display-setup.png') });
            await c3.close();
        }
    } catch (e) {
        console.error(e);
        check('test run completed without crashing', false, e.message);
    } finally {
        await browser.close();
        server.close();
        mock.uninstall();
        const failed = results.filter(r => !r.ok);
        console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
        process.exit(failed.length ? 1 : 0);
    }
})();
