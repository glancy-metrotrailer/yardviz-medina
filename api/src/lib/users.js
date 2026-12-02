// User records live in data/users.json in the same (private) repo:
//   { "users": [ { "email", "name", "role", "yards": ["medina"], "active" } ] }
//
// ADMIN_EMAILS (app setting, comma separated) are always admins with every
// yard, even if users.json is empty. That is how the first admin gets in, and
// it means nobody can lock every admin out from inside the app.
const store = require('./store');
const { PATHS, allYardIds } = require('./yards');
const { ROLES } = require('./permissions');
const { HttpError } = require('./http');

const CACHE_MS = 30 * 1000;
let cached = null;
let cachedAt = 0;

function normalizeEmail(email) {
    return String(email || '').trim().toLowerCase();
}

function listFromEnv(name) {
    return (process.env[name] || '')
        .split(/[,;\s]+/)
        .map(s => s.trim().toLowerCase())
        .filter(Boolean);
}

function bootstrapAdmins() {
    return listFromEnv('ADMIN_EMAILS');
}

async function loadUsers({ fresh = false } = {}) {
    if (!fresh && cached && Date.now() - cachedAt < CACHE_MS) return cached;
    const { data } = await store.getJson(PATHS.users, { fresh });
    cached = data && Array.isArray(data.users) ? data.users : [];
    cachedAt = Date.now();
    return cached;
}

function invalidate() {
    cached = null;
}

function cleanYards(yards) {
    const valid = allYardIds();
    return Array.from(new Set((Array.isArray(yards) ? yards : []).filter(y => valid.includes(y))));
}

// Resolve a signed-in email to { email, name, role, yards } or null if the
// person has no access.
async function resolveUser(email, displayName) {
    const key = normalizeEmail(email);
    if (!key) return null;

    if (bootstrapAdmins().includes(key)) {
        return { email: key, name: displayName || key, role: 'admin', yards: allYardIds(), bootstrap: true };
    }

    const users = await loadUsers();
    const record = users.find(u => normalizeEmail(u.email) === key);

    if (record) {
        if (record.active === false || !ROLES.includes(record.role)) return null;
        return {
            email: key,
            name: record.name || displayName || key,
            role: record.role,
            yards: record.role === 'admin' ? allYardIds() : cleanYards(record.yards)
        };
    }

    // Optional: give everyone in the tenant a default role (off by default).
    const defaultRole = (process.env.DEFAULT_ROLE || '').trim().toLowerCase();
    if (defaultRole && ROLES.includes(defaultRole) && defaultRole !== 'admin') {
        const defaultYards = listFromEnv('DEFAULT_YARDS');
        return {
            email: key,
            name: displayName || key,
            role: defaultRole,
            yards: defaultYards.length ? cleanYards(defaultYards) : allYardIds()
        };
    }
    return null;
}

function validateRecord(input) {
    const email = normalizeEmail(input.email);
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
        throw new HttpError(400, 'Enter a valid email address.');
    }
    const role = String(input.role || '').trim().toLowerCase();
    if (!ROLES.includes(role)) {
        throw new HttpError(400, `Role must be one of: ${ROLES.join(', ')}.`);
    }
    const yards = role === 'admin' ? allYardIds() : cleanYards(input.yards);
    if (role !== 'admin' && yards.length === 0) {
        throw new HttpError(400, 'Pick at least one yard for this user.');
    }
    return {
        email,
        name: String(input.name || '').trim().slice(0, 120),
        role,
        yards,
        active: input.active !== false
    };
}

async function upsertUser(input, actor, message) {
    const record = validateRecord(input);
    if (record.email === actor.email && (record.role !== actor.role || !record.active)) {
        throw new HttpError(400, "You can't change your own role or deactivate yourself. Ask another admin.");
    }
    const result = await store.updateJson(PATHS.users, (doc) => {
        const users = doc && Array.isArray(doc.users) ? doc.users : [];
        const now = new Date().toISOString();
        const idx = users.findIndex(u => normalizeEmail(u.email) === record.email);
        const saved = Object.assign({}, idx >= 0 ? users[idx] : { createdAt: now, createdBy: actor.email }, record, {
            updatedAt: now,
            updatedBy: actor.email
        });
        if (idx >= 0) users[idx] = saved; else users.push(saved);
        users.sort((a, b) => normalizeEmail(a.email).localeCompare(normalizeEmail(b.email)));
        return { data: { users }, result: saved };
    }, message);
    invalidate();
    return result;
}

async function deleteUser(email, actor, message) {
    const key = normalizeEmail(email);
    if (key === actor.email) {
        throw new HttpError(400, "You can't remove yourself. Ask another admin.");
    }
    const removed = await store.updateJson(PATHS.users, (doc) => {
        const users = doc && Array.isArray(doc.users) ? doc.users : [];
        const next = users.filter(u => normalizeEmail(u.email) !== key);
        if (next.length === users.length) return { skip: true, result: false };
        return { data: { users: next }, result: true };
    }, message);
    invalidate();
    if (!removed) throw new HttpError(404, 'That user was not found.');
    return true;
}

module.exports = {
    normalizeEmail, bootstrapAdmins, loadUsers, resolveUser, upsertUser, deleteUser, invalidate
};
