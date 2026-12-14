const express = require('express');
const handler = require('./sourcemaps-handler');
const router = express.Router();

// A sourcemap can take about 10 times its size in memory while it is parsed,
// so the number of sourcemaps handled at the same time is limited; the other requests get a 503.
const MAX_CONCURRENT = parseInt(process.env.SOURCEMAP_MAX_CONCURRENT) || 2;
let running = 0;

router.post('/', (req, res) => {
    let data = '';
    req.on('data', chunk => {
        data += chunk;
    });
    req.on('end', function () {
        try {
            data = JSON.parse(data);
        } catch (e) {
            res.statusCode = 400;
            return res.end("invalid JSON body");
        }
        if (running >= MAX_CONCURRENT) {
            console.log(`[SR] busy (${running} running), rejecting ${data.isURL ? "URL: " : "file: "}${data.key}`);
            res.statusCode = 503;
            return res.end("too many sourcemaps in progress, retry later");
        }
        console.log(`[SR] Starting parser for ${data.isURL ? "URL: " : "file: "}${data.key}`);
        // the work is dropped when the caller stops waiting for it
        const controller = new AbortController();
        res.on('close', () => {
            if (!res.writableEnded) {
                controller.abort(new Error('caller disconnected'));
            }
        });
        running++;
        // process.env = {...process.env, ...data.bucket_config};
        handler.sourcemapReader(data, controller.signal)
            .then((results) => {
                res.statusCode = 200;
                res.setHeader('Content-Type', 'application/json');
                res.end(JSON.stringify(results));
            })
            .catch((e) => {
                console.error("[SR] Something went wrong");
                console.error(e);
                res.statusCode = 500;
                res.end(e.toString());
            })
            .finally(() => {
                running--;
            });
    })

});

module.exports = router;
