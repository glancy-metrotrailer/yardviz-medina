// All API endpoints. Each one: identify the user, check role + yard, then do
// the work on the server (flow call and/or a read-modify-write of the file).
// Commit messages start with "[YardViz] <email>:" so the repo history doubles
// as the audit trail shown on the admin page.
const crypto = require('crypto');
const store = require('./store');
const users = require('./users');
const { HttpError, ok, json, handle, readJson } = require('./http');
const { YARDS, PATHS, getYard, allYardIds } = require('./yards');
const { getPrincipal, principalEmail, principalName, requireUser, decodePrincipal } = require('./auth');
const { ROLES, ROLE_LABELS, assertCan, permissionsFor } = require('./permissions');
const { callFlow, flowFailure } = require('./flows');

const AUDIT_PREFIX = '[YardViz]';

function commitMessage(user, text, yard) {
    return `${AUDIT_PREFIX} ${user.email}: ${text}${yard ? ` (${yard.id})` : ''}`;
}

function yardFromParams(req) {
    const yard = getYard(req.params.yard);
    if (!yard) throw new HttpError(404, 'Unknown yard.');
    return yard;
}

function trailerIdFromParams(req) {
    const id = String(req.params.id || '').trim();
    if (!id || id.length > 64) throw new HttpError(400, 'Missing or invalid trailer number.');
    return id;
}

function findTrailer(doc, id) {
    return doc && Array.isArray(doc.trailers) ? doc.trailers.find(t => String(t.id) === id) : null;
}

function touch(doc) {
    doc.timestamp = Date.now();
    doc.lastModified = new Date().toISOString();
}

// Read-modify-write one trailer in the yard file. apply(trailer) returns false
// when nothing needs to change.
function updateTrailer(yard, trailerId, user, label, apply) {
    return store.updateJson(yard.dataPath, (doc) => {
        if (!doc || !Array.isArray(doc.trailers) || doc.trailers.length === 0) {
            // Never write over an empty/missing file - same guard the old app had.
            throw new HttpError(409, 'Yard data is not available right now. Refresh and try again.');
        }
        const trailer = findTrailer(doc, trailerId);
        if (!trailer) throw new HttpError(404, `${trailerId} is no longer in the ${yard.name} yard data.`);
        if (apply(trailer, doc) === false) return { skip: true, result: trailer };
        touch(doc);
        return { data: doc, result: trailer };
    }, commitMessage(user, label, yard));
}

async function loadTrailer(yard, trailerId) {
    const { data } = await store.getJson(yard.dataPath);
    const trailer = findTrailer(data, trailerId);
    if (!trailer) throw new HttpError(404, `${trailerId} was not found in the ${yard.name} yard.`);
    return trailer;
}

// ---------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------

async function me(req) {
    const principal = getPrincipal(req);
    if (!principal || !principal.userId) throw new HttpError(401, 'Please sign in.', { code: 'SIGN_IN' });
    let user;
    try {
        user = await requireUser(req);
    } catch (err) {
        if (err.status === 403) {
            return ok({
                access: false,
                email: principalEmail(principal),
                name: principalName(principal),
                reason: err.message
            });
        }
        throw err;
    }
    return ok({
        access: true,
        email: user.email,
        name: user.name,
        role: user.role,
        roleLabel: ROLE_LABELS[user.role],
        yards: user.yards.map(id => ({ id, name: YARDS[id].name })),
        permissions: permissionsFor(user.role)
    });
}

// ---------------------------------------------------------------------------
// Yard data
// ---------------------------------------------------------------------------

// GET /api/yards/{yard}?since=<version>
// Returns { version, data } or { version, unchanged: true } when the caller
// already has the latest version (cheap polling).
async function getYardData(req) {
    const user = await requireUser(req);
    const yard = yardFromParams(req);
    assertCan(user, 'view', yard.id);

    const { data, sha } = await store.getJson(yard.dataPath);
    if (!data) return json(404, { error: `No data for the ${yard.name} yard yet.` });

    const since = req.query.get('since');
    if (since && since === sha) return ok({ version: sha, unchanged: true });
    return ok({ version: sha, data });
}

const TRAILER_ACTIONS = {
    checkin: 'checkin',
    uncheck: 'checkin',
    pickup: 'pickup',
    dropoff: 'dropoff',
    'remove-group': 'removeGroup'
};

// POST /api/yards/{yard}/trailers/{id}/{action}
async function trailerAction(req) {
    const user = await requireUser(req);
    const yard = yardFromParams(req);
    const action = req.params.action;
    const permission = TRAILER_ACTIONS[action];
    if (!permission) throw new HttpError(404, 'Unknown action.');
    assertCan(user, permission, yard.id);

    const id = trailerIdFromParams(req);
    const body = await readJson(req);
    const trailer = await loadTrailer(yard, id);

    if (action === 'checkin') {
        const notes = String(body.notes || '').slice(0, 1000);
        const flow = await callFlow(yard, 'checkin', {
            assetId: id,
            notes,
            mtsn: trailer.mtsn || '',
            timeOfObservation: trailer.timeOfObservation || ''
        });
        if (!flow.ok) throw new HttpError(502, flowFailure(flow, 'Check-in'));
        await updateTrailer(yard, id, user, `check in ${id}`, t => {
            if (t.checkedIn && !t.isNew) return false;
            t.checkedIn = true;
            t.isNew = false;
        });
        // The check-in flow answers { success, message }; success:false means
        // "already in inventory", which is still a completed check-in.
        return ok({
            ok: true,
            skipped: !!flow.skipped, pending: !!flow.pending,
            success: !(flow.body && flow.body.success === false),
            message: (flow.body && flow.body.message) || null
        });
    }

    if (action === 'uncheck') {
        await updateTrailer(yard, id, user, `undo check-in ${id}`, t => {
            if (!t.checkedIn && !t.isNew) return false;
            t.checkedIn = false;
            t.isNew = false;
        });
        return ok({ ok: true });
    }

    if (action === 'pickup') {
        const flow = await callFlow(yard, 'pickup', { assetId: id });
        if (!flow.ok) throw new HttpError(502, flowFailure(flow, 'Pickup'));
        await updateTrailer(yard, id, user, `pick up ${id}`, t => {
            if (t.pickedUp) return false;
            t.pickedUp = true;
        });
        return ok({ ok: true, skipped: !!flow.skipped, pending: !!flow.pending });
    }

    if (action === 'dropoff') {
        const flow = await callFlow(yard, 'dropoff', {
            assetId: id,
            notes: '',
            mtsn: trailer.mtsn || '',
            timeOfObservation: trailer.timeOfObservation || ''
        });
        if (!flow.ok) throw new HttpError(502, flowFailure(flow, 'Drop-off'));
        await updateTrailer(yard, id, user, `drop off ${id}`, t => {
            if (!t.pickedUp) return false;
            t.pickedUp = false;
        });
        return ok({ ok: true, skipped: !!flow.skipped, pending: !!flow.pending });
    }

    // remove-group
    const group = String(body.group || trailer.skybitzGroup || '').trim();
    if (!group) throw new HttpError(400, `${id} is not in a SkyBitz group.`);
    const flow = await callFlow(yard, 'removeGroup', { assetId: id, skybitzGroup: group });
    if (!flow.ok || (flow.body && flow.body.success === false)) {
        throw new HttpError(502, flowFailure(flow, 'SkyBitz group removal'));
    }
    // Still running in SkyBitz: leave the group showing; the fetch flow
    // clears it once SkyBitz reports the trailer out of the group.
    if (!flow.skipped && !flow.pending) {
        await updateTrailer(yard, id, user, `remove ${id} from SkyBitz group ${group}`, t => {
            if (!t.skybitzGroup) return false;
            t.skybitzGroup = '';
        });
    }
    return ok({ ok: true, skipped: !!flow.skipped, pending: !!flow.pending, group });
}

// POST /api/yards/{yard}/departed/{id}/{checkout|ignore}
async function departedAction(req) {
    const user = await requireUser(req);
    const yard = yardFromParams(req);
    assertCan(user, 'departed', yard.id);
    const id = trailerIdFromParams(req);
    const action = req.params.action;
    if (action !== 'checkout' && action !== 'ignore') throw new HttpError(404, 'Unknown action.');

    const { data } = await store.getJson(yard.dataPath);
    const entry = (data && Array.isArray(data.departed) ? data.departed : []).find(d => String(d.id) === id);
    if (!entry) throw new HttpError(404, `${id} is no longer in the Picked Up list.`);

    const removeFromDeparted = (label, extra) => store.updateJson(yard.dataPath, (doc) => {
        if (!doc) throw new HttpError(409, 'Yard data is not available right now. Refresh and try again.');
        const before = Array.isArray(doc.departed) ? doc.departed : [];
        doc.departed = before.filter(d => String(d.id) !== id);
        if (extra) extra(doc);
        if (doc.departed.length === before.length && !extra) return { skip: true };
        touch(doc);
        return { data: doc };
    }, commitMessage(user, label, yard));

    if (action === 'ignore') {
        await removeFromDeparted(`ignore departed ${id}`, (doc) => {
            doc.ignored = Array.isArray(doc.ignored) ? doc.ignored : [];
            if (!doc.ignored.some(i => String(i.id) === id)) {
                doc.ignored.push({ id, ignoredAt: new Date().toISOString() });
            }
        });
        return ok({ ok: true });
    }

    const flow = await callFlow(yard, 'pickup', { assetId: id });
    if (!flow.ok) throw new HttpError(502, flowFailure(flow, 'Check out'));
    await removeFromDeparted(`check out departed ${id}`);

    // Log when the trailer actually left (last GPS fix in the yard), not now.
    const logEntry = {
        id,
        leftAt: entry.lastSeen || new Date().toISOString(),
        lastLat: entry.lastLat != null ? entry.lastLat : null,
        lastLng: entry.lastLng != null ? entry.lastLng : null,
        customerName: entry.customerName || '',
        onRent: !!entry.onRent,
        loggedAt: new Date().toISOString(),
        checkedOutBy: user.email
    };
    await store.updateJson(PATHS.checkoutLog(yard.id), (doc) => {
        const log = doc && Array.isArray(doc.log) ? doc.log : (Array.isArray(doc) ? doc : []);
        if (log.some(e => e.id === logEntry.id && e.leftAt === logEntry.leftAt)) return { skip: true };
        log.push(logEntry);
        log.sort((a, b) => new Date(b.leftAt) - new Date(a.leftAt));
        return { data: { yard: yard.id, log, lastModified: new Date().toISOString() } };
    }, commitMessage(user, `log checkout ${id}`, yard));

    return ok({ ok: true, skipped: !!flow.skipped, pending: !!flow.pending, logEntry });
}

// GET / DELETE /api/yards/{yard}/checkout-log
async function checkoutLog(req) {
    const user = await requireUser(req);
    const yard = yardFromParams(req);
    const path = PATHS.checkoutLog(yard.id);

    if (req.method === 'GET') {
        assertCan(user, 'view', yard.id);
        const { data } = await store.getJson(path);
        const log = data && Array.isArray(data.log) ? data.log : (Array.isArray(data) ? data : []);
        return ok({ log });
    }

    assertCan(user, 'logEdit', yard.id);
    const body = await readJson(req);
    const id = String(body.id || '');
    const leftAt = String(body.leftAt || '');
    if (!id || !leftAt) throw new HttpError(400, 'Missing log entry.');
    const removed = await store.updateJson(path, (doc) => {
        const log = doc && Array.isArray(doc.log) ? doc.log : [];
        const next = log.filter(e => !(e.id === id && e.leftAt === leftAt));
        if (next.length === log.length) return { skip: true, result: false };
        return { data: { yard: yard.id, log: next, lastModified: new Date().toISOString() }, result: true };
    }, commitMessage(user, `remove checkout log entry ${id}`, yard));
    if (!removed) throw new HttpError(404, 'That log entry was not found.');
    return ok({ ok: true });
}

// PUT /api/yards/{yard}/import  { trailers: [...] }   (admin only)
async function importYard(req) {
    const user = await requireUser(req);
    const yard = yardFromParams(req);
    assertCan(user, 'import', yard.id);
    const body = await readJson(req);
    const trailers = Array.isArray(body.trailers) ? body.trailers : [];
    if (trailers.length === 0) throw new HttpError(400, 'The import has no trailers.');
    if (trailers.length > 5000) throw new HttpError(400, 'The import has too many trailers (max 5000).');
    const bad = trailers.find(t => !t || !t.id || !Number.isFinite(Number(t.lat)) || !Number.isFinite(Number(t.lng)));
    if (bad) throw new HttpError(400, 'Every trailer needs an id, lat and lng.');

    await store.updateJson(yard.dataPath, (doc) => {
        const next = doc || {};
        next.trailers = trailers;
        next.previousTrailerIds = trailers.map(t => String(t.id));
        next.departed = Array.isArray(next.departed) ? next.departed : [];
        next.ignored = Array.isArray(next.ignored) ? next.ignored : [];
        touch(next);
        return { data: next };
    }, commitMessage(user, `import ${trailers.length} trailers`, yard));
    return ok({ ok: true, count: trailers.length });
}

// ---------------------------------------------------------------------------
// Driver display
// ---------------------------------------------------------------------------

async function readDisplay() {
    const { data } = await store.getJson(PATHS.display);
    return data || { yard: null, trailers: [], timestamp: 0 };
}

// GET / PUT /api/display
async function display(req) {
    const user = await requireUser(req);
    if (req.method === 'GET') {
        assertCan(user, 'view');
        const state = await readDisplay();
        if (state.yard && !user.yards.includes(state.yard)) {
            return ok({ yard: state.yard, trailers: [], timestamp: state.timestamp });
        }
        return ok(state);
    }

    const body = await readJson(req);
    const yard = getYard(body.yard);
    if (!yard) throw new HttpError(400, 'Unknown yard.');
    assertCan(user, 'display', yard.id);
    const trailers = (Array.isArray(body.trailers) ? body.trailers : [])
        .slice(0, 50)
        .map(t => ({ id: String(t.id || ''), lat: Number(t.lat), lng: Number(t.lng) }))
        .filter(t => t.id && Number.isFinite(t.lat) && Number.isFinite(t.lng));
    const state = { yard: yard.id, trailers, timestamp: Date.now(), sentBy: user.email };
    const label = trailers.length ? `display ${trailers.map(t => t.id).join(', ')}` : 'clear display';
    await store.updateJson(PATHS.display, () => ({ data: state }), commitMessage(user, label, yard));
    return ok(state);
}

// GET /api/public/display?key=...   (for the yard TV; no sign-in needed)
async function publicDisplay(req) {
    const expected = process.env.DISPLAY_KEY || '';
    if (!expected) throw new HttpError(404, 'Display key sign-in is not enabled.');
    const given = req.query.get('key') || req.headers.get('x-display-key') || '';
    const a = Buffer.from(given);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        throw new HttpError(401, 'Display key is not valid.', { code: 'BAD_DISPLAY_KEY' });
    }
    return ok(await readDisplay());
}

// ---------------------------------------------------------------------------
// Admin: users and activity
// ---------------------------------------------------------------------------

// GET / PUT / DELETE /api/manage/users
async function manageUsers(req) {
    const user = await requireUser(req);
    assertCan(user, 'users');

    if (req.method === 'GET') {
        const list = await users.loadUsers({ fresh: true });
        return ok({
            users: list,
            bootstrapAdmins: users.bootstrapAdmins(),
            roles: ROLES.map(r => ({ id: r, label: ROLE_LABELS[r], permissions: permissionsFor(r) })),
            yards: allYardIds().map(id => ({ id, name: YARDS[id].name })),
            me: user.email
        });
    }

    if (req.method === 'PUT') {
        const body = await readJson(req);
        const saved = await users.upsertUser(body, user,
            commitMessage(user, `set ${users.normalizeEmail(body.email)} to ${body.role}${Array.isArray(body.yards) && body.role !== 'admin' ? ` [${body.yards.join(', ')}]` : ''}${body.active === false ? ' (inactive)' : ''}`));
        return ok({ ok: true, user: saved });
    }

    // DELETE ?email=
    const email = users.normalizeEmail(req.query.get('email'));
    if (!email) throw new HttpError(400, 'Missing email.');
    await users.deleteUser(email, user, commitMessage(user, `remove user ${email}`));
    return ok({ ok: true });
}

// "[YardViz] alice@x.com: check in MTRZ1 (medina)" -> parts
function parseAudit(message) {
    const firstLine = String(message || '').split('\n')[0];
    const m = firstLine.match(/^\[YardViz\] ([^:]+): (.*?)(?: \(([a-z0-9-]+)\))?$/i);
    if (!m) return null;
    return { user: m[1], action: m[2], yard: m[3] || null };
}

// GET /api/manage/activity?yard=medina&limit=200
async function activity(req) {
    const user = await requireUser(req);
    assertCan(user, 'users');
    const yardId = req.query.get('yard');
    const limit = Math.min(Math.max(parseInt(req.query.get('limit'), 10) || 200, 1), 500);

    let paths;
    if (yardId) {
        const yard = getYard(yardId);
        if (!yard) throw new HttpError(404, 'Unknown yard.');
        paths = [yard.dataPath, PATHS.checkoutLog(yard.id)];
    } else {
        paths = allYardIds().flatMap(id => [YARDS[id].dataPath, PATHS.checkoutLog(id)])
            .concat([PATHS.users, PATHS.display]);
    }

    const lists = await Promise.all(paths.map(p => store.listCommits(p, 100).catch(() => [])));
    const seen = new Set();
    const entries = [];
    for (const commit of lists.flat()) {
        if (seen.has(commit.sha)) continue;
        seen.add(commit.sha);
        const parsed = parseAudit(commit.message);
        if (!parsed) continue; // skip flow writes and manual commits
        if (yardId && parsed.yard && parsed.yard !== yardId) continue;
        entries.push(Object.assign({ date: commit.date, sha: commit.sha.slice(0, 7) }, parsed));
    }
    entries.sort((a, b) => new Date(b.date) - new Date(a.date));
    return ok({ entries: entries.slice(0, limit) });
}

module.exports = {
    me: handle(me),
    getYardData: handle(getYardData),
    trailerAction: handle(trailerAction),
    departedAction: handle(departedAction),
    checkoutLog: handle(checkoutLog),
    importYard: handle(importYard),
    display: handle(display),
    publicDisplay: handle(publicDisplay),
    manageUsers: handle(manageUsers),
    activity: handle(activity),
    _parseAudit: parseAudit,
    _decodePrincipal: decodePrincipal
};
