// Run with: node --test tests/
const test = require('node:test');
const assert = require('node:assert/strict');
const { createMockBackend, mockEnv, loadRoutes, matchRoute, makeRequest } = require('../tools/mock-backend');
const { seed } = require('../tools/seed-data');

mockEnv();
const store = require('../api/src/lib/store');
const users = require('../api/src/lib/users');
const routes = loadRoutes();

let mock;
test.beforeEach(() => {
    if (mock) mock.uninstall();
    mock = createMockBackend(seed());
    mock.install();
    store._resetCache();
    users.invalidate();
    mockEnv();
});
test.after(() => mock && mock.uninstall());

async function call(method, path, { as, body, provider } = {}) {
    const url = new URL(path, 'http://localhost');
    const match = matchRoute(routes, method, url.pathname);
    assert.ok(match, `no route for ${method} ${url.pathname}`);
    const req = makeRequest({ method, url: url.toString(), params: match.params, body, email: as, provider });
    const res = await match.route.handler(req, { error: () => {} });
    return { status: res.status || 200, body: res.jsonBody };
}

const MEDINA = 'data/trailers.json';
const trailer = (id, p = MEDINA) => mock.read(p).trailers.find(t => t.id === id);
const flows = (name) => mock.flowCalls.filter(c => c.name === name);

// ---------------------------------------------------------------- identity

test('signed-out requests are refused', async () => {
    const r = await call('GET', '/api/me');
    assert.equal(r.status, 401);
});

test('bootstrap admin from ADMIN_EMAILS gets every yard', async () => {
    const r = await call('GET', '/api/me', { as: 'Boss@MetroTrailer.com' });
    assert.equal(r.status, 200);
    assert.equal(r.body.role, 'admin');
    assert.deepEqual(r.body.yards.map(y => y.id), ['medina', 'seville']);
    assert.ok(r.body.permissions.includes('users'));
});

test('a company account that has not been added gets "no access", not data', async () => {
    const me = await call('GET', '/api/me', { as: 'newhire@metrotrailer.com' });
    assert.equal(me.status, 200);
    assert.equal(me.body.access, false);
    const data = await call('GET', '/api/yards/medina', { as: 'newhire@metrotrailer.com' });
    assert.equal(data.status, 403);
    assert.equal(data.body.code, 'NO_ACCESS');
});

test('accounts outside the company domain are refused', async () => {
    const r = await call('GET', '/api/yards/medina', { as: 'someone@gmail.com' });
    assert.equal(r.status, 403);
});

test('non-Microsoft identity providers are refused', async () => {
    const r = await call('GET', '/api/yards/medina', { as: 'manager@metrotrailer.com', provider: 'github' });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'WRONG_PROVIDER');
});

test('deactivated users lose access', async () => {
    const r = await call('GET', '/api/me', { as: 'gone@metrotrailer.com' });
    assert.equal(r.body.access, false);
});

test('DEFAULT_ROLE gives unlisted company users a role when turned on', async () => {
    mockEnv({ DEFAULT_ROLE: 'viewer', DEFAULT_YARDS: 'seville' });
    const r = await call('GET', '/api/me', { as: 'newhire@metrotrailer.com' });
    assert.equal(r.body.role, 'viewer');
    assert.deepEqual(r.body.yards.map(y => y.id), ['seville']);
    delete process.env.DEFAULT_ROLE;
    delete process.env.DEFAULT_YARDS;
});

// ---------------------------------------------------------------- viewing

test('viewer can read yard data and poll cheaply with ?since', async () => {
    const r = await call('GET', '/api/yards/medina', { as: 'viewer@metrotrailer.com' });
    assert.equal(r.status, 200);
    assert.equal(r.body.data.trailers.length, 6);
    const again = await call('GET', `/api/yards/medina?since=${r.body.version}`, { as: 'viewer@metrotrailer.com' });
    assert.equal(again.body.unchanged, true);
    assert.equal(again.body.data, undefined);
});

test('per-yard access: a Medina-only user cannot read Seville', async () => {
    const r = await call('GET', '/api/yards/seville', { as: 'staff@metrotrailer.com' });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'NO_YARD_ACCESS');
});

test('unknown yard and unknown action return 404', async () => {
    assert.equal((await call('GET', '/api/yards/akron', { as: 'boss@metrotrailer.com' })).status, 404);
    assert.equal((await call('POST', '/api/yards/medina/trailers/MTRZ100045/explode', { as: 'boss@metrotrailer.com', body: {} })).status, 404);
});

// ---------------------------------------------------------------- role matrix

test('viewer cannot change anything', async () => {
    const as = 'viewer@metrotrailer.com';
    for (const [m, p] of [
        ['POST', '/api/yards/medina/trailers/MTRZ100045/checkin'],
        ['POST', '/api/yards/medina/trailers/MTRZ100046/uncheck'],
        ['POST', '/api/yards/medina/trailers/MTRZ100046/pickup'],
        ['POST', '/api/yards/medina/departed/MTRZ200001/checkout'],
        ['PUT', '/api/display'],
        ['DELETE', '/api/yards/medina/checkout-log'],
        ['GET', '/api/manage/users']
    ]) {
        const r = await call(m, p, { as, body: { yard: 'medina', trailers: [] } });
        assert.equal(r.status, 403, `${m} ${p} should be 403`);
    }
    assert.equal(mock.flowCalls.length, 0);
    assert.equal(mock.commits.length, 0);
});

test('staff can check in (flow gets the right fields) but not pick up', async () => {
    const as = 'staff@metrotrailer.com';
    const r = await call('POST', '/api/yards/medina/trailers/MTRZ100045/checkin', { as, body: { notes: 'Gate 3' } });
    assert.equal(r.status, 200);
    assert.deepEqual(flows('medina-checkin')[0].body, {
        assetId: 'MTRZ100045', notes: 'Gate 3', mtsn: 'SHB1000', timeOfObservation: trailer('MTRZ100045').timeOfObservation
    });
    assert.equal(trailer('MTRZ100045').checkedIn, true);
    assert.equal(trailer('MTRZ100045').isNew, false);
    assert.match(mock.commits[0].message, /^\[YardViz\] staff@metrotrailer\.com: check in MTRZ100045 \(medina\)$/);

    const pick = await call('POST', '/api/yards/medina/trailers/MTRZ100046/pickup', { as, body: {} });
    assert.equal(pick.status, 403);
    assert.equal(flows('medina-pickup').length, 0);

    const group = await call('POST', '/api/yards/medina/trailers/MTRZ100045/remove-group', { as, body: {} });
    assert.equal(group.status, 403);
});

test('staff can undo a check-in', async () => {
    const r = await call('POST', '/api/yards/medina/trailers/MTRZ100046/uncheck', { as: 'staff@metrotrailer.com', body: {} });
    assert.equal(r.status, 200);
    assert.equal(trailer('MTRZ100046').checkedIn, false);
});

test('manager: pickup and dropoff call the flows and update the file', async () => {
    const as = 'manager@metrotrailer.com';
    let r = await call('POST', '/api/yards/medina/trailers/MTRZ100046/pickup', { as, body: {} });
    assert.equal(r.status, 200);
    assert.deepEqual(flows('medina-pickup')[0].body, { assetId: 'MTRZ100046' });
    assert.equal(trailer('MTRZ100046').pickedUp, true);

    r = await call('POST', '/api/yards/medina/trailers/MTRZ100046/dropoff', { as, body: {} });
    assert.equal(r.status, 200);
    assert.equal(flows('medina-dropoff')[0].body.assetId, 'MTRZ100046');
    assert.equal(flows('medina-dropoff')[0].body.mtsn, 'SHB1001');
    assert.equal(trailer('MTRZ100046').pickedUp, false);
});

test('manager: SkyBitz group removal sends the group and clears it', async () => {
    const r = await call('POST', '/api/yards/medina/trailers/MTRZ100045/remove-group', { as: 'manager@metrotrailer.com', body: {} });
    assert.equal(r.status, 200);
    assert.deepEqual(flows('medina-remove-group')[0].body, { assetId: 'MTRZ100045', skybitzGroup: 'MEDINA-HOLD' });
    assert.equal(trailer('MTRZ100045').skybitzGroup, '');
});

test('group removal that SkyBitz rejects is reported and nothing changes', async () => {
    mock.flowResponses['medina-remove-group'] = { status: 200, body: { success: false, message: 'error 117' } };
    const r = await call('POST', '/api/yards/medina/trailers/MTRZ100045/remove-group', { as: 'manager@metrotrailer.com', body: {} });
    assert.equal(r.status, 502);
    assert.match(r.body.error, /error 117/);
    assert.equal(trailer('MTRZ100045').skybitzGroup, 'MEDINA-HOLD');
});

test('manager: checking out a departed trailer logs the GPS departure time, not now', async () => {
    const before = mock.read(MEDINA).departed.find(d => d.id === 'MTRZ200001');
    const r = await call('POST', '/api/yards/medina/departed/MTRZ200001/checkout', { as: 'manager@metrotrailer.com', body: {} });
    assert.equal(r.status, 200);
    assert.equal(flows('medina-pickup')[0].body.assetId, 'MTRZ200001');
    assert.equal(mock.read(MEDINA).departed.some(d => d.id === 'MTRZ200001'), false);
    const log = mock.read('data/checkout-log-medina.json').log;
    const entry = log.find(e => e.id === 'MTRZ200001');
    assert.equal(entry.leftAt, before.lastSeen);
    assert.equal(entry.checkedOutBy, 'manager@metrotrailer.com');
    assert.equal(entry.customerName, 'ABC Freight');
    assert.equal(log.length, 3);
});

test('manager: ignoring a departed trailer moves it to ignored', async () => {
    const r = await call('POST', '/api/yards/medina/departed/MTRZ200002/ignore', { as: 'manager@metrotrailer.com', body: {} });
    assert.equal(r.status, 200);
    const doc = mock.read(MEDINA);
    assert.equal(doc.departed.some(d => d.id === 'MTRZ200002'), false);
    assert.equal(doc.ignored[0].id, 'MTRZ200002');
    assert.equal(mock.flowCalls.length, 0);
});

test('a Seville manager cannot act on Medina', async () => {
    const r = await call('POST', '/api/yards/medina/trailers/MTRZ100046/pickup', { as: 'seville@metrotrailer.com', body: {} });
    assert.equal(r.status, 403);
});

test('only admins can import data or manage users', async () => {
    const body = { trailers: [{ id: 'X1', lat: 41.1, lng: -81.9 }] };
    assert.equal((await call('PUT', '/api/yards/medina/import', { as: 'manager@metrotrailer.com', body })).status, 403);
    assert.equal((await call('GET', '/api/manage/users', { as: 'manager@metrotrailer.com' })).status, 403);
    const r = await call('PUT', '/api/yards/medina/import', { as: 'boss@metrotrailer.com', body });
    assert.equal(r.status, 200);
    const doc = mock.read(MEDINA);
    assert.equal(doc.trailers.length, 1);
    assert.equal(doc.departed.length, 2, 'import keeps the departed list');
});

// ---------------------------------------------------------------- safety

test('a failed flow returns an error and leaves the file untouched', async () => {
    mock.flowResponses['medina-pickup'] = { status: 500, body: { message: 'Excel locked' } };
    const r = await call('POST', '/api/yards/medina/trailers/MTRZ100046/pickup', { as: 'manager@metrotrailer.com', body: {} });
    assert.equal(r.status, 502);
    assert.match(r.body.error, /Excel locked/);
    assert.equal(trailer('MTRZ100046').pickedUp, false);
    assert.equal(mock.commits.length, 0);
});

test('"already in inventory" from the check-in flow still completes the check-in', async () => {
    mock.flowResponses['medina-checkin'] = { status: 200, body: { success: false, message: 'Trailer already exists in inventory' } };
    const r = await call('POST', '/api/yards/medina/trailers/MTRZ100047/checkin', { as: 'staff@metrotrailer.com', body: {} });
    assert.equal(r.status, 200);
    assert.equal(r.body.success, false);
    assert.equal(r.body.message, 'Trailer already exists in inventory');
    assert.equal(trailer('MTRZ100047').checkedIn, true);
});

test('write conflicts are retried and the change still lands', async () => {
    mock.simulateConflicts(2);
    const r = await call('POST', '/api/yards/medina/trailers/MTRZ100045/checkin', { as: 'staff@metrotrailer.com', body: {} });
    assert.equal(r.status, 200);
    assert.equal(trailer('MTRZ100045').checkedIn, true);
});

test('changes the fetch flow made in between are never overwritten', async () => {
    const as = 'manager@metrotrailer.com';
    await call('GET', '/api/yards/medina', { as }); // warm the cache
    // The fetch flow rewrites the file: moves a trailer and adds a new one.
    const doc = mock.read(MEDINA);
    doc.trailers[0].lat = 41.1111;
    doc.trailers.push({ id: 'MTRZ999999', lat: 41.149, lng: -81.898, checkedIn: false, isNew: true });
    mock.write(MEDINA, doc);

    const r = await call('POST', '/api/yards/medina/trailers/MTRZ100046/pickup', { as, body: {} });
    assert.equal(r.status, 200);
    const after = mock.read(MEDINA);
    assert.equal(after.trailers[0].lat, 41.1111);
    assert.ok(after.trailers.find(t => t.id === 'MTRZ999999'));
    assert.equal(after.trailers.find(t => t.id === 'MTRZ100046').pickedUp, true);
});

test('an empty yard file is never written over', async () => {
    mock.write(MEDINA, { trailers: [], departed: [] });
    const r = await call('POST', '/api/yards/medina/trailers/MTRZ100045/uncheck', { as: 'staff@metrotrailer.com', body: {} });
    assert.ok(r.status === 404 || r.status === 409);
    assert.equal(mock.commits.length, 0);
});

test('a yard with no flow configured still saves (same as the old app)', async () => {
    delete process.env.FLOW_MEDINA_PICKUP;
    const r = await call('POST', '/api/yards/medina/trailers/MTRZ100046/pickup', { as: 'manager@metrotrailer.com', body: {} });
    assert.equal(r.status, 200);
    assert.equal(r.body.skipped, true);
    assert.equal(trailer('MTRZ100046').pickedUp, true);
});

// ---------------------------------------------------------------- log, display

test('checkout log: everyone with the yard can read, only managers can remove', async () => {
    const r = await call('GET', '/api/yards/medina/checkout-log', { as: 'viewer@metrotrailer.com' });
    assert.equal(r.status, 200);
    assert.equal(r.body.log.length, 2);
    const entry = r.body.log[0];
    const del = { id: entry.id, leftAt: entry.leftAt };
    assert.equal((await call('DELETE', '/api/yards/medina/checkout-log', { as: 'staff@metrotrailer.com', body: del })).status, 403);
    assert.equal((await call('DELETE', '/api/yards/medina/checkout-log', { as: 'manager@metrotrailer.com', body: del })).status, 200);
    assert.equal(mock.read('data/checkout-log-medina.json').log.length, 1);
});

test('driver display: managers send, yard users read, TV key works, bad key fails', async () => {
    const put = await call('PUT', '/api/display', {
        as: 'manager@metrotrailer.com',
        body: { yard: 'medina', trailers: [{ id: 'MTRZ100045', lat: 41.1486, lng: -81.8979 }] }
    });
    assert.equal(put.status, 200);
    assert.equal((await call('GET', '/api/display', { as: 'viewer@metrotrailer.com' })).body.trailers.length, 1);
    // A Seville-only user doesn't see Medina trailers.
    assert.equal((await call('GET', '/api/display', { as: 'seville@metrotrailer.com' })).body.trailers.length, 0);
    assert.equal((await call('GET', '/api/public/display?key=tv-key-123')).body.trailers[0].id, 'MTRZ100045');
    assert.equal((await call('GET', '/api/public/display?key=wrong')).status, 401);
    assert.equal((await call('PUT', '/api/display', { as: 'seville@metrotrailer.com', body: { yard: 'medina', trailers: [] } })).status, 403);
});

// ---------------------------------------------------------------- admin

test('admin can add, change and remove users; changes apply immediately', async () => {
    const admin = 'boss@metrotrailer.com';
    let r = await call('PUT', '/api/manage/users', {
        as: admin, body: { email: 'NewHire@metrotrailer.com', name: 'New Hire', role: 'staff', yards: ['seville'] }
    });
    assert.equal(r.status, 200);
    let me = await call('GET', '/api/me', { as: 'newhire@metrotrailer.com' });
    assert.equal(me.body.role, 'staff');
    assert.deepEqual(me.body.yards.map(y => y.id), ['seville']);

    r = await call('PUT', '/api/manage/users', { as: admin, body: { email: 'newhire@metrotrailer.com', role: 'manager', yards: ['medina', 'seville'] } });
    assert.equal(r.status, 200);
    me = await call('GET', '/api/me', { as: 'newhire@metrotrailer.com' });
    assert.equal(me.body.role, 'manager');

    r = await call('DELETE', '/api/manage/users?email=newhire@metrotrailer.com', { as: admin });
    assert.equal(r.status, 200);
    me = await call('GET', '/api/me', { as: 'newhire@metrotrailer.com' });
    assert.equal(me.body.access, false);
});

test('admin input is validated and admins cannot lock themselves out', async () => {
    mock.write('data/users.json', { users: [{ email: 'admin2@metrotrailer.com', role: 'admin', yards: [] }] });
    users.invalidate();
    const admin = 'admin2@metrotrailer.com';
    assert.equal((await call('PUT', '/api/manage/users', { as: admin, body: { email: 'bad', role: 'staff', yards: ['medina'] } })).status, 400);
    assert.equal((await call('PUT', '/api/manage/users', { as: admin, body: { email: 'a@metrotrailer.com', role: 'owner', yards: ['medina'] } })).status, 400);
    assert.equal((await call('PUT', '/api/manage/users', { as: admin, body: { email: 'a@metrotrailer.com', role: 'staff', yards: [] } })).status, 400);
    assert.equal((await call('PUT', '/api/manage/users', { as: admin, body: { email: admin, role: 'viewer', yards: ['medina'] } })).status, 400);
    assert.equal((await call('DELETE', `/api/manage/users?email=${admin}`, { as: admin })).status, 400);
});

test('activity shows who did what, newest first, and skips flow commits', async () => {
    await call('POST', '/api/yards/medina/trailers/MTRZ100045/checkin', { as: 'staff@metrotrailer.com', body: {} });
    await call('POST', '/api/yards/medina/trailers/MTRZ100046/pickup', { as: 'manager@metrotrailer.com', body: {} });
    mock.commits.unshift({ sha: 'abc1234def', path: MEDINA, message: 'Update trailer data from SkyBitz', date: new Date().toISOString() });
    const r = await call('GET', '/api/manage/activity?yard=medina', { as: 'boss@metrotrailer.com' });
    assert.equal(r.status, 200);
    assert.equal(r.body.entries.length, 2);
    assert.equal(r.body.entries[0].user, 'manager@metrotrailer.com');
    assert.equal(r.body.entries[0].action, 'pick up MTRZ100046');
    assert.equal(r.body.entries[1].user, 'staff@metrotrailer.com');
});

// ---------------------------------------------------------------- slow flows

test('a flow slower than the wait still saves the check-in and reports it as pending', async () => {
    mockEnv({ FLOW_WAIT_MS: '100' });
    mock.flowDelays['medina-checkin'] = 400;
    const started = Date.now();
    const r = await call('POST', '/api/yards/medina/trailers/MTRZ100045/checkin', { as: 'staff@metrotrailer.com', body: {} });
    assert.equal(r.status, 200);
    assert.equal(r.body.pending, true);
    assert.ok(Date.now() - started < 380, 'did not wait for the slow flow');
    assert.equal(trailer('MTRZ100045').checkedIn, true);
    assert.equal(flows('medina-checkin').length, 1, 'the flow was still started once');
    delete process.env.FLOW_WAIT_MS;
});

test('a slow pickup still saves; a slow group removal leaves the group showing', async () => {
    mockEnv({ FLOW_WAIT_MS: '100' });
    mock.flowDelays['medina-pickup'] = 400;
    mock.flowDelays['medina-remove-group'] = 400;
    const as = 'manager@metrotrailer.com';
    const p = await call('POST', '/api/yards/medina/trailers/MTRZ100046/pickup', { as, body: {} });
    assert.equal(p.body.pending, true);
    assert.equal(trailer('MTRZ100046').pickedUp, true);
    const g = await call('POST', '/api/yards/medina/trailers/MTRZ100045/remove-group', { as, body: {} });
    assert.equal(g.status, 200);
    assert.equal(g.body.pending, true);
    assert.equal(trailer('MTRZ100045').skybitzGroup, 'MEDINA-HOLD');
    delete process.env.FLOW_WAIT_MS;
});

test('a slow departed check-out still logs the departure', async () => {
    mockEnv({ FLOW_WAIT_MS: '100' });
    mock.flowDelays['medina-pickup'] = 400;
    const r = await call('POST', '/api/yards/medina/departed/MTRZ200001/checkout', { as: 'manager@metrotrailer.com', body: {} });
    assert.equal(r.status, 200);
    assert.equal(r.body.pending, true);
    assert.ok(mock.read('data/checkout-log-medina.json').log.some(e => e.id === 'MTRZ200001'));
    delete process.env.FLOW_WAIT_MS;
});
