// Calls the Power Automate HTTP-trigger flows. The trigger URLs contain a
// signature that lets anyone run the flow, so they live only in app settings:
//   FLOW_MEDINA_CHECKIN, FLOW_MEDINA_DROPOFF, FLOW_MEDINA_PICKUP, FLOW_MEDINA_REMOVE_GROUP
//   FLOW_SEVILLE_CHECKIN, ...
const SETTING_SUFFIX = {
    checkin: 'CHECKIN',
    dropoff: 'DROPOFF',
    pickup: 'PICKUP',
    removeGroup: 'REMOVE_GROUP'
};

const TIMEOUT_MS = 90 * 1000;

function flowUrl(yard, action) {
    return process.env[`FLOW_${yard.flowPrefix}_${SETTING_SUFFIX[action]}`] || '';
}

// Returns { ok, skipped, status, body }. When the yard has no URL configured
// for this action the call is skipped (same as the old front end did).
async function callFlow(yard, action, payload) {
    const url = flowUrl(yard, action);
    if (!url) {
        return { ok: true, skipped: true, status: 0, body: {} };
    }

    let res;
    try {
        res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(TIMEOUT_MS)
        });
    } catch (err) {
        const timedOut = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
        return {
            ok: false,
            skipped: false,
            status: 0,
            body: {},
            error: timedOut ? 'The flow did not respond in time.' : 'Could not reach the flow.'
        };
    }

    const text = await res.text().catch(() => '');
    let body = {};
    if (text) {
        try { body = JSON.parse(text); } catch (e) { body = { raw: text.slice(0, 500) }; }
    }
    return { ok: res.ok || res.status === 202, skipped: false, status: res.status, body };
}

function flowFailure(result, label) {
    if (result.error) return `${label}: ${result.error} Nothing was changed.`;
    const detail = result.body && (result.body.message || result.body.error);
    return `${label} failed (status ${result.status})${detail ? `: ${detail}` : ''}. Nothing was changed.`;
}

module.exports = { callFlow, flowFailure, flowUrl };
