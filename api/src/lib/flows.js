// Calls the Power Automate HTTP-trigger flows. The trigger URLs contain a
// signature that lets anyone run the flow, so they live only in app settings:
//   FLOW_MEDINA_CHECKIN, FLOW_MEDINA_DROPOFF, FLOW_MEDINA_PICKUP, FLOW_MEDINA_REMOVE_GROUP
//   FLOW_SEVILLE_CHECKIN, ...
//
// Azure Static Web Apps ends any API request after 45 seconds, but the Excel
// flows can take longer than that to answer. So we wait at most FLOW_WAIT_MS
// (30 s by default, leaving time to save the change). If the flow hasn't
// answered by then it is still running in Power Automate - stopping our wait
// doesn't cancel the run - and the call comes back as { ok: true, pending: true }.
const SETTING_SUFFIX = {
    checkin: 'CHECKIN',
    dropoff: 'DROPOFF',
    pickup: 'PICKUP',
    removeGroup: 'REMOVE_GROUP'
};

function waitMs() {
    const v = parseInt(process.env.FLOW_WAIT_MS, 10);
    return Number.isFinite(v) && v > 0 ? v : 30 * 1000;
}

function flowUrl(yard, action) {
    return process.env[`FLOW_${yard.flowPrefix}_${SETTING_SUFFIX[action]}`] || '';
}

// Returns { ok, skipped, pending, status, body }.
//   skipped: the yard has no URL for this action (same as the old front end)
//   pending: the flow was started but hadn't answered within the wait
async function callFlow(yard, action, payload) {
    const url = flowUrl(yard, action);
    if (!url) {
        return { ok: true, skipped: true, pending: false, status: 0, body: {} };
    }

    let res;
    try {
        res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(waitMs())
        });
    } catch (err) {
        const timedOut = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
        if (timedOut) {
            return { ok: true, skipped: false, pending: true, status: 0, body: {} };
        }
        return {
            ok: false,
            skipped: false,
            pending: false,
            status: 0,
            body: {},
            error: 'Could not reach the flow.'
        };
    }

    const text = await res.text().catch(() => '');
    let body = {};
    if (text) {
        try { body = JSON.parse(text); } catch (e) { body = { raw: text.slice(0, 500) }; }
    }
    return { ok: res.ok || res.status === 202, skipped: false, pending: false, status: res.status, body };
}

function flowFailure(result, label) {
    if (result.error) return `${label}: ${result.error} Nothing was changed.`;
    const detail = result.body && (result.body.message || result.body.error);
    return `${label} failed (status ${result.status})${detail ? `: ${detail}` : ''}. Nothing was changed.`;
}

module.exports = { callFlow, flowFailure, flowUrl };
