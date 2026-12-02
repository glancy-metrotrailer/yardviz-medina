// Identity comes from Azure Static Web Apps. After Microsoft sign-in, SWA
// injects the x-ms-client-principal header into every API request. Managed
// functions are only reachable through SWA, so the header can't be forged
// from outside.
const { HttpError } = require('./http');
const users = require('./users');

const EMAIL_CLAIMS = [
    'preferred_username',
    'email',
    'upn',
    'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress',
    'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/upn'
];
const NAME_CLAIMS = ['name', 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name'];

function decodePrincipal(header) {
    if (!header) return null;
    try {
        return JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
    } catch (e) {
        return null;
    }
}

function getPrincipal(req) {
    return decodePrincipal(req.headers.get('x-ms-client-principal'));
}

function claim(principal, types) {
    const claims = Array.isArray(principal && principal.claims) ? principal.claims : [];
    for (const type of types) {
        const c = claims.find(x => (x.typ || x.type) === type);
        const value = c && (c.val || c.value);
        if (value) return value;
    }
    return null;
}

function principalEmail(principal) {
    return users.normalizeEmail(claim(principal, EMAIL_CLAIMS) || (principal && principal.userDetails));
}

function principalName(principal) {
    return claim(principal, NAME_CLAIMS) || (principal && principal.userDetails) || '';
}

// Extra checks on top of the tenant lock in staticwebapp.config.json.
function checkIdentity(principal, email) {
    const allowOther = String(process.env.ALLOW_ANY_IDENTITY_PROVIDER || '').toLowerCase() === 'true';
    if (!allowOther && principal.identityProvider && principal.identityProvider !== 'aad') {
        throw new HttpError(403, 'Please sign in with your Metro Trailer Microsoft account.', { code: 'WRONG_PROVIDER' });
    }
    const domains = (process.env.ALLOWED_EMAIL_DOMAINS || '')
        .split(/[,;\s]+/).map(s => s.trim().toLowerCase()).filter(Boolean);
    if (domains.length && !domains.some(d => email.endsWith('@' + d))) {
        throw new HttpError(403, 'This account is not from an allowed company domain.', { code: 'WRONG_DOMAIN' });
    }
}

// Returns the signed-in user's access record, or throws 401/403.
async function requireUser(req) {
    const principal = getPrincipal(req);
    if (!principal || !principal.userId) {
        throw new HttpError(401, 'Please sign in.', { code: 'SIGN_IN' });
    }
    const email = principalEmail(principal);
    if (!email) {
        throw new HttpError(403, 'Your sign-in did not include an email address.', { code: 'NO_EMAIL' });
    }
    checkIdentity(principal, email);
    const user = await users.resolveUser(email, principalName(principal));
    if (!user) {
        throw new HttpError(403, "Your account doesn't have access to YardViz yet. Ask a YardViz admin to add you.", { code: 'NO_ACCESS', email });
    }
    return user;
}

module.exports = { decodePrincipal, getPrincipal, principalEmail, principalName, checkIdentity, requireUser };
