// Roles and what each one is allowed to do. Every API endpoint checks one of
// these permissions plus the user's yard list before doing anything.
const { HttpError } = require('./http');
const { getYard } = require('./yards');

const ROLES = ['viewer', 'staff', 'manager', 'admin'];

const ROLE_LABELS = {
    viewer: 'View-only',
    staff: 'Yard staff',
    manager: 'Yard manager',
    admin: 'Admin'
};

const MANAGER = ['view', 'checkin', 'pickup', 'dropoff', 'removeGroup', 'departed', 'display', 'logEdit'];

const ROLE_PERMISSIONS = {
    viewer: ['view'],
    staff: ['view', 'checkin'],
    manager: MANAGER,
    admin: MANAGER.concat(['import', 'users'])
};

const PERMISSION_LABELS = {
    view: 'view yard data',
    checkin: 'check trailers in',
    pickup: 'mark trailers picked up',
    dropoff: 'mark trailers dropped off',
    removeGroup: 'remove trailers from SkyBitz groups',
    departed: 'check out or ignore departed trailers',
    display: 'send trailers to the driver display',
    logEdit: 'edit the checkout log',
    import: 'import trailer data',
    users: 'manage users'
};

function permissionsFor(role) {
    return ROLE_PERMISSIONS[role] ? ROLE_PERMISSIONS[role].slice() : [];
}

function can(user, permission, yardId) {
    if (!user || !permissionsFor(user.role).includes(permission)) return false;
    if (yardId && !(user.yards || []).includes(yardId)) return false;
    return true;
}

function assertCan(user, permission, yardId) {
    if (yardId && !getYard(yardId)) {
        throw new HttpError(404, 'Unknown yard.');
    }
    if (!permissionsFor(user.role).includes(permission)) {
        throw new HttpError(403, `Your role (${ROLE_LABELS[user.role] || user.role}) can't ${PERMISSION_LABELS[permission] || permission}.`, { code: 'FORBIDDEN' });
    }
    if (yardId && !(user.yards || []).includes(yardId)) {
        const yard = getYard(yardId);
        throw new HttpError(403, `You don't have access to the ${yard ? yard.name : yardId} yard.`, { code: 'NO_YARD_ACCESS' });
    }
}

module.exports = { ROLES, ROLE_LABELS, ROLE_PERMISSIONS, permissionsFor, can, assertCan };
