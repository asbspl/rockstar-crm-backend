
const multer = require("multer");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const uploadDir = path.join(__dirname, "../../uploads/tasks");

// Create folder automatically if it does not exist
if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
}

const storage = multer.diskStorage({
    destination: (_req, _file, cb) => {
        cb(null, uploadDir);
    },

    filename: (_req, file, cb) => {
        const extension = path.extname(file.originalname)
            .replace(/[^a-zA-Z0-9.]/g, "");

        const filename = `${crypto.randomUUID()}${extension}`;

        cb(null, filename);
    }
});

const taskUpload = multer({
    storage
    // No file type restriction
    // No file size restriction
});

module.exports = taskUpload;
