// Small HTTP helpers shared by every handler.

class HttpError extends Error {
    constructor(status, message, extra) {
        super(message);
        this.status = status;
        this.extra = extra || {};
    }
}

function json(status, body, headers) {
    return {
        status,
        jsonBody: body,
        headers: Object.assign({ 'Cache-Control': 'no-store' }, headers || {})
    };
}

function ok(body, headers) {
    return json(200, body, headers);
}

// Wrap a handler so thrown HttpErrors become JSON responses and anything
// unexpected becomes a logged 500 without leaking internals to the browser.
function handle(fn) {
    return async (req, context) => {
        try {
            return await fn(req, context);
        } catch (err) {
            if (err instanceof HttpError) {
                return json(err.status, Object.assign({ error: err.message }, err.extra));
            }
            const log = context && context.error ? context.error.bind(context) : console.error;
            log('Unhandled API error:', err && err.stack ? err.stack : err);
            return json(500, { error: 'Something went wrong on the server. Please try again.' });
        }
    };
}

async function readJson(req) {
    try {
        const body = await req.json();
        return body && typeof body === 'object' ? body : {};
    } catch (e) {
        return {};
    }
}

module.exports = { HttpError, json, ok, handle, readJson };
