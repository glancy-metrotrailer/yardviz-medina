// Seed files for local testing: a small Medina yard and a Seville yard.
function hoursAgo(h) {
    return new Date(Date.now() - h * 3600 * 1000).toISOString();
}

function medina() {
    const base = { lat: 41.1486, lng: -81.8979 };
    const t = (id, i, extra) => Object.assign({
        id,
        lat: +(base.lat + (i % 5) * 0.0002).toFixed(6),
        lng: +(base.lng + Math.floor(i / 5) * 0.0003).toFixed(6),
        mtsn: `SHB${1000 + i}`,
        batteryStatus: 'OK',
        arrivedAt: hoursAgo(48 + i),
        timeOfObservation: hoursAgo(1),
        checkedIn: false,
        pickedUp: false,
        isNew: false
    }, extra || {});
    return {
        trailers: [
            t('MTRZ100045', 0, { isNew: true, onRent: true, fleetStatus: 'On_x0020_Rent', customerName: 'ABC Freight', skybitzGroup: 'MEDINA-HOLD' }),
            t('MTRZ100046', 1, { checkedIn: true, fleetStatus: 'Available' }),
            t('MTRZ100047', 2, { isNew: true, fleetStatus: 'Reserved', reservedCustomerName: 'Zippy Logistics' }),
            t('MTRZ100048', 3, { checkedIn: true, pickedUp: true, fleetStatus: 'Available' }),
            t('621301', 4, { fleetStatus: 'Out_x0020_of_x0020_Service', outOfServiceReason: 'Brakes', batteryStatus: 'LOW' }),
            t('MTRZ100050', 5, { checkedIn: true, onRent: true, fleetStatus: 'On_x0020_Rent', customerName: 'WayBack Inc' })
        ],
        departed: [
            { id: 'MTRZ200001', mtsn: 'SHB2001', lastLat: 41.1489, lastLng: -81.8975, lastSeen: hoursAgo(3), customerName: 'ABC Freight', onRent: true, missedCycles: 2 },
            { id: 'MTRZ200002', mtsn: 'SHB2002', lastLat: 41.1483, lastLng: -81.8981, lastSeen: hoursAgo(26), missedCycles: 4 }
        ],
        departing: [],
        ignored: [],
        timestamp: Date.now(),
        lastUpdateSource: 'seed'
    };
}

function users() {
    return {
        users: [
            { email: 'manager@metrotrailer.com', name: 'Morgan Manager', role: 'manager', yards: ['medina'], active: true },
            { email: 'staff@metrotrailer.com', name: 'Sam Staff', role: 'staff', yards: ['medina'], active: true },
            { email: 'viewer@metrotrailer.com', name: 'Vic Viewer', role: 'viewer', yards: ['medina', 'seville'], active: true },
            { email: 'seville@metrotrailer.com', name: 'Sev Manager', role: 'manager', yards: ['seville'], active: true },
            { email: 'gone@metrotrailer.com', name: 'Former Employee', role: 'manager', yards: ['medina'], active: false }
        ]
    };
}

function seed() {
    let seville;
    try {
        seville = require('/mnt/user-data/outputs/seville.json');
    } catch (e) {
        seville = { trailers: medina().trailers.map(t => Object.assign({}, t, { id: 'S' + t.id })), departed: [], ignored: [] };
    }
    return {
        'data/trailers.json': medina(),
        'data/seville.json': JSON.parse(JSON.stringify(seville)),
        'data/users.json': users(),
        'data/checkout-log-medina.json': {
            yard: 'medina',
            log: [
                { id: 'MTRZ100011', leftAt: hoursAgo(5), customerName: 'ABC Freight', onRent: true, loggedAt: hoursAgo(4) },
                { id: 'MTRZ100012', leftAt: hoursAgo(80), customerName: '', onRent: false, loggedAt: hoursAgo(79) }
            ]
        }
    };
}

module.exports = { seed, hoursAgo };
