// Registers every HTTP endpoint with the Azure Functions v4 runtime.
// Routes are served under /api (the SWA default). Access control happens
// inside each handler, so authLevel is "anonymous" at the Functions layer;
// Static Web Apps only forwards signed-in requests (see staticwebapp.config.json).
const { app } = require('@azure/functions');
const h = require('../lib/handlers');

const routes = [
    ['me',             ['GET'],                   'me',                                 h.me],
    ['yardData',       ['GET'],                   'yards/{yard}',                       h.getYardData],
    ['trailerAction',  ['POST'],                  'yards/{yard}/trailers/{id}/{action}', h.trailerAction],
    ['departedAction', ['POST'],                  'yards/{yard}/departed/{id}/{action}', h.departedAction],
    ['checkoutLog',    ['GET', 'DELETE'],         'yards/{yard}/checkout-log',          h.checkoutLog],
    ['importYard',     ['PUT'],                   'yards/{yard}/import',                h.importYard],
    ['display',        ['GET', 'PUT'],            'display',                            h.display],
    ['publicDisplay',  ['GET'],                   'public/display',                     h.publicDisplay],
    ['manageUsers',    ['GET', 'PUT', 'DELETE'],  'manage/users',                       h.manageUsers],
    ['activity',       ['GET'],                   'manage/activity',                    h.activity]
];

for (const [name, methods, route, handler] of routes) {
    app.http(name, { methods, route, authLevel: 'anonymous', handler });
}

module.exports = { routes };
