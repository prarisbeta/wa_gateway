const clients = {};

module.exports = {
    clients,
    add: (key, client) => clients[key] = client,
    get: (key) => clients[key],
    remove: (key) => delete clients[key]
};
