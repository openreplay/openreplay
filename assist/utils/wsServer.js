const _io = require("socket.io");
const {getCompressionConfig} = require("./helper");
const {logger} = require("./logger");

const MAX_PENDING_BYTES = (parseFloat(process.env.maxPendingBufferSize) || 50) * 1e6;
const MAX_PENDING_PACKETS = 10000;

let io;

const limitPendingData = function (conn) {
    let queued = 0;
    conn.on("flush", () => queued = 0);
    conn.on("packetCreate", (packet) => {
        queued += packet.data?.length || 0;
        const pending = queued + (conn.transport.socket?.bufferedAmount || 0);
        if (pending > MAX_PENDING_BYTES || conn.writeBuffer.length >= MAX_PENDING_PACKETS) {
            logger.warn(`connection ${conn.id} reads too slowly: ${conn.writeBuffer.length + 1} packets and ${pending} bytes are pending, closing it`);
            conn.close(true);
        }
    });
}

const getServer = function () {
    return io;
}

const fetchSockets = async function (roomID) {
    if (!io) {
        return [];
    }
    if (!roomID) {
        return await io.fetchSockets();
    }
    return await io.in(roomID).fetchSockets();
}

const createSocketIOServer = function (server, prefix) {
    if (io) {
        return io;
    }
    io = _io(server, {
        maxHttpBufferSize: (parseFloat(process.env.maxHttpBufferSize) || 5) * 1e6,
        cors: {
            origin: "*",
            methods: ["GET", "POST", "PUT"]
        },
        path: (prefix ? prefix : '') + '/socket',
        ...getCompressionConfig()
    });
    io.engine.on("connection", limitPendingData);
    return io;
}

module.exports = {
    createSocketIOServer,
    getServer,
    fetchSockets,
}