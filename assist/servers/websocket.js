const express = require('express');
const {
    socketConnexionTimeout,
    authorizer
} = require('../utils/assistHelper');
const {
    onConnect
} = require('../utils/socketHandlers');
const {
    createSocketIOServer
} = require('../utils/wsServer');
const {logger} = require('../utils/logger');
const {
    socketsListByProject,
    socketsLiveByProject,
    socketsLiveBySession,
    autocomplete
} = require('../utils/httpHandlers');

const wsRouter = express.Router();
wsRouter.get(`/sockets-list/:projectKey/autocomplete`, autocomplete); // autocomplete
wsRouter.get(`/sockets-list/:projectKey/:sessionId`, socketsListByProject); // is_live
wsRouter.get(`/sockets-live/:projectKey/autocomplete`, autocomplete); // not using
wsRouter.get(`/sockets-live/:projectKey`, socketsLiveByProject);
wsRouter.post(`/sockets-live/:projectKey`, socketsLiveByProject); // assist search
wsRouter.get(`/sockets-live/:projectKey/:sessionId`, socketsLiveBySession); // session_exists, get_live_session_by_id

let io;
module.exports = {
    wsRouter,
    start: (server, prefix) => {
        io = createSocketIOServer(server, prefix);
        io.use(async (socket, next) => {
            try {
                await authorizer.check(socket, next);
            } catch (err) {
                logger.error(`authorization failed for ${socket.id}: ${err && err.stack || err}`);
                next(new Error('Authentication error'));
            }
        });
        io.on('connection', (socket) => onConnect(socket).catch(err => {
            logger.error(`connection handler failed for ${socket.id}: ${err && err.stack || err}`);
            socket.disconnect();
        }));

        console.log("WS server started");
        socketConnexionTimeout(io);
    },
    handlers: {
        socketsListByProject,
        socketsLiveByProject,
        socketsLiveBySession
    }
};
