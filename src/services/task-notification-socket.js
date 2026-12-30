
const { Server } = require("socket.io");
const jwt = require("jsonwebtoken");
const userModel = require("../models/user.model");

let ioInstance = null;

function initializeTaskNotificationSocket(server, config) {
    if (ioInstance) {
        return ioInstance;
    }

    ioInstance = new Server(server, {
        cors: {
            origin: (origin, callback) => {
                if (
                    !origin ||
                    config.corsOrigins.includes(origin.replace(/\/+$/, ""))
                ) {
                    return callback(null, true);
                }

                return callback(new Error("Origin not allowed by CORS policy"));
            },
            credentials: true,
        },
        transports: ["websocket", "polling"],
    });

    // Authenticate every socket connection using the same JWT
    // configuration used by the existing API authentication middleware.
    ioInstance.use(async (socket, next) => {
        try {
            const token = socket.handshake.auth?.token;

            if (!token || typeof token !== "string") {
                return next(new Error("Authentication required"));
            }

            let payload;

            try {
                payload = jwt.verify(token, config.jwtSecret, {
                    issuer: config.jwtIssuer,
                    audience: config.jwtAudience,
                });
            } catch (_error) {
                return next(new Error("Invalid or expired authentication token"));
            }

            if (
                !payload ||
                typeof payload === "string" ||
                !payload.sub
            ) {
                return next(new Error("Invalid authentication token"));
            }

            const user = await userModel.findById(payload.sub);

            if (!user || user.status !== "active") {
                return next(new Error("Account is disabled or inactive"));
            }

            // Never accept a user ID supplied by the frontend.
            // Always derive the room from the authenticated database user.
            socket.data.userId = String(user.id);

            return next();
        } catch (error) {
            console.error(
                "Task notification socket authentication failed:",
                error.message
            );

            return next(new Error("Socket authentication failed"));
        }
    });

    ioInstance.on("connection", (socket) => {
        const userId = socket.data.userId;

        if (!userId) {
            socket.disconnect(true);
            return;
        }

        const room = `user:${userId}`;

        socket.join(room);

        if (config.nodeEnv !== "production") {
            console.log(
                `Task notification socket connected: user ${userId}`
            );
        }

        socket.on("disconnect", (reason) => {
            if (config.nodeEnv !== "production") {
                console.log(
                    `Task notification socket disconnected: user ${userId}, reason: ${reason}`
                );
            }
        });
    });

    console.log("Task notification Socket.IO initialized");

    return ioInstance;
}

// Send notification only to its intended login user.
function emitTaskNotification(notification) {
    if (!ioInstance) {
        console.warn(
            "Task notification socket is not initialized. Notification was not emitted."
        );
        return false;
    }

    if (!notification || !notification.user_id) {
        console.warn(
            "Task notification socket emit skipped: missing user_id."
        );
        return false;
    }

    const room = `user:${String(notification.user_id)}`;

    ioInstance.to(room).emit("task:notification", notification);

    return true;
}

module.exports = {
    initializeTaskNotificationSocket,
    emitTaskNotification,
};
