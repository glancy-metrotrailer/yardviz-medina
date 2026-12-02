// Yard definitions used by the API. The front end keeps its own map settings
// (center, zoom, bounds); the server only needs to know which files belong to
// which yard and which flow app settings to use.
//
// Flow trigger URLs are read from app settings, never sent to the browser:
//   FLOW_<PREFIX>_CHECKIN, FLOW_<PREFIX>_DROPOFF, FLOW_<PREFIX>_PICKUP,
//   FLOW_<PREFIX>_REMOVE_GROUP
const YARDS = {
    medina: {
        id: 'medina',
        name: 'Medina',
        dataPath: 'data/trailers.json',
        flowPrefix: 'MEDINA'
    },
    seville: {
        id: 'seville',
        name: 'Seville',
        dataPath: 'data/seville.json',
        flowPrefix: 'SEVILLE'
    }
};

const PATHS = {
    users: process.env.USERS_PATH || 'data/users.json',
    display: 'data/display-state.json',
    checkoutLog: (yardId) => `data/checkout-log-${yardId}.json`
};

function getYard(yardId) {
    return Object.prototype.hasOwnProperty.call(YARDS, yardId) ? YARDS[yardId] : null;
}

function allYardIds() {
    return Object.keys(YARDS);
}

module.exports = { YARDS, PATHS, getYard, allYardIds };
