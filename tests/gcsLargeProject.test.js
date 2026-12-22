/*
NodeODM App and REST API to access ODM.
Copyright (C) 2016 NodeODM Contributors

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.
*/
"use strict";

// A project shaped like BayCities_Hayward_4299MissionBlvd: 160k orthophoto
// tiles, 3,090 photos and the usual ODM outputs. Every GCS list call must stay
// within one 1,000-object page.

const assert = require("assert");
const Module = require("module");

const PREFIX = "outputs";
const PROJECT = "Big_Project";
const BASE = `${PREFIX}/${PROJECT}/`;

function projectObjects() {
    const names = [
        "task_output.txt",
        "odm_orthophoto/odm_orthophoto.tif",
        "odm_orthophoto/odm_orthophoto_6420.tif",
        "odm_report/report.pdf",
        "odm_georeferencing/odm_georeferenced_model.laz",
        "opensfm/reconstruction.json",
        ".uploads/staging/a.jpg",
        "orthophoto_tiles/tilemapresource.xml"
    ];
    for (let i = 0; i < 3090; i++) names.push(`images/DJI_${String(i).padStart(4, "0")}.JPG`);
    for (let i = 0; i < 160000; i++) names.push(`orthophoto_tiles/${14 + (i % 8)}/${1000 + Math.floor(i / 300)}/${i}.png`);
    return names.map(n => BASE + n).sort();
}

function fakeBucket(names, calls) {
    const sorted = names.slice().sort();
    const live = new Set(sorted);
    const startAfter = token => {
        if (!token) return 0;
        let lo = 0, hi = sorted.length;
        while (lo < hi) { const mid = (lo + hi) >> 1; if (sorted[mid] <= token) lo = mid + 1; else hi = mid; }
        return lo;
    };
    const file = name => ({
        name,
        metadata: { name, size: "10" },
        delete(opts, cb) { live.delete(name); (cb || opts)(null); },
        getSignedUrl(opts, cb) { bucket.signer(name, opts, cb); },
        exists(cb) { cb(null, live.has(name)); }
    });
    const bucket = {
        signer: (name, opts, cb) => cb(new Error("signBlob denied")),
        file,
        exists(cb) { cb(null, true); },
        getFiles(q, cb) {
            assert.strictEqual(q.autoPaginate, false, "every list call pages by hand");
            assert.ok(q.maxResults <= 1000, "page size is bounded");
            const max = q.maxResults;
            const items = [], prefixes = new Set();
            let last = null, i = startAfter(q.pageToken), more = false;
            for (; i < sorted.length; i++) {
                const name = sorted[i];
                if (!live.has(name)) continue;
                if (!name.startsWith(q.prefix)) { if (name > q.prefix) break; continue; }
                if (items.length + prefixes.size >= max) { more = true; break; }
                const rest = name.slice(q.prefix.length);
                const slash = q.delimiter ? rest.indexOf(q.delimiter) : -1;
                if (slash >= 0) {
                    const p = q.prefix + rest.slice(0, slash + 1);
                    prefixes.add(p);
                    // Skip the rest of this folder, as GCS does with a delimiter.
                    while (i + 1 < sorted.length && sorted[i + 1].startsWith(p)) i++;
                    last = sorted[i];
                } else {
                    items.push(file(name));
                    last = name;
                }
            }
            calls.push({ prefix: q.prefix, delimiter: q.delimiter || null, returned: items.length + prefixes.size });
            const nextQuery = more ? Object.assign({}, q, { pageToken: last }) : null;
            cb(null, items, nextQuery, { prefixes: Array.from(prefixes) });
        }
    };
    bucket.live = live;
    return bucket;
}

function loadGcs(bucket) {
    const config = require("../config");
    config.gcsBucket = "test-bucket";
    config.gcsUploadPrefix = PREFIX;
    const gcsPath = require.resolve("../libs/GCS");
    delete require.cache[gcsPath];
    const originalLoad = Module._load;
    Module._load = function(request, parent, isMain) {
        if (request === "@google-cloud/storage") {
            return { Storage: function() { return { bucket: () => bucket }; } };
        }
        if (request === "./logger") return { info() {}, warn() {}, error() {}, debug() {} };
        return originalLoad(request, parent, isMain);
    };
    try {
        const GCS = require("../libs/GCS");
        return new Promise((resolve, reject) => GCS.initialize(err => err ? reject(err) : resolve(GCS)));
    } finally {
        Module._load = originalLoad;
    }
}

const call = (fn, ...args) => new Promise((resolve, reject) => fn(...args, (err, v) => err ? reject(err) : resolve(v)));

async function run() {
    const names = projectObjects();
    let failed = false;
    const test = async (name, fn) => {
        try { await fn(); console.log("ok - " + name); }
        catch (err) { failed = true; console.error("fail - " + name); console.error(err.stack || err); }
    };

    await test("overview lists the root and one level down without walking tile trees", async () => {
        const calls = [];
        const GCS = await loadGcs(fakeBucket(names, calls));
        const o = await call(GCS.listProjectOverview, PROJECT);
        const paths = o.files.map(f => f.path);
        for (const p of ["odm_orthophoto/odm_orthophoto.tif", "odm_orthophoto/odm_orthophoto_6420.tif",
            "odm_report/report.pdf", "odm_georeferencing/odm_georeferenced_model.laz",
            "orthophoto_tiles/tilemapresource.xml", "task_output.txt"]) {
            assert.ok(paths.includes(p), `overview has ${p}`);
        }
        assert.ok(!paths.some(p => p.startsWith("opensfm/") || p.startsWith(".uploads/")), "hidden folders stay hidden");
        assert.ok(!paths.some(p => /^orthophoto_tiles\/\d+\//.test(p)), "no tile is listed");
        const folder = p => o.folders.find(f => f.path === p);
        assert.deepStrictEqual([folder("images/").complete, !!folder("images/").nextPageToken], [false, true]);
        assert.strictEqual(folder("orthophoto_tiles/").complete, true);
        assert.strictEqual(folder("orthophoto_tiles/14/").complete, false);
        assert.ok(!folder("opensfm/"), "opensfm is not offered");
        assert.ok(calls.length <= 10, `${calls.length} list calls`);
        assert.ok(o.files.length <= 1100, `${o.files.length} files in the response`);
    });

    await test("a folder pages 1,000 at a time and the pages cover it exactly once", async () => {
        const GCS = await loadGcs(fakeBucket(names, []));
        const seen = [];
        let token = null, pages = 0;
        do {
            const page = await call(GCS.listProjectDir, PROJECT, "images/", token);
            seen.push(...page.files.map(f => f.path));
            token = page.nextPageToken;
            pages++;
        } while (token);
        assert.strictEqual(pages, 4);
        assert.strictEqual(new Set(seen).size, 3090);
    });

    await test("folders outside the project or hidden ones are refused", async () => {
        const GCS = await loadGcs(fakeBucket(names, []));
        for (const bad of ["../Other_Project/", "opensfm/", ".uploads/", "a//b/"]) {
            await assert.rejects(call(GCS.listProjectDir, PROJECT, bad, null), /Invalid folder/, bad);
        }
    });

    await test("walking the whole project visits every downloadable file a page at a time", async () => {
        const calls = [];
        const GCS = await loadGcs(fakeBucket(names, calls));
        let n = 0;
        await call(GCS.eachProjectFile, PROJECT, "", (f, next) => { n++; setImmediate(next); });
        assert.strictEqual(n, names.length - 2, "everything but opensfm and .uploads");
        assert.ok(calls.every(c => c.returned <= 1000));
    });

    await test("cleanup before a reprocess keeps images/ and deletes the rest, page by page", async () => {
        const bucket = fakeBucket(names, []);
        const GCS = await loadGcs(bucket);
        const r = await call(GCS.deleteProjectOutputsExceptInputs, PROJECT);
        const left = Array.from(bucket.live);
        assert.ok(left.every(n => n.startsWith(BASE + "images/")), "only images/ left");
        assert.strictEqual(left.length, 3090);
        assert.strictEqual(r.deleted, names.length - 3090);
    });

    await test("deleting a prefix removes every object across pages", async () => {
        const bucket = fakeBucket(names, []);
        const GCS = await loadGcs(bucket);
        await call(GCS.deletePrefix, BASE);
        assert.strictEqual(bucket.live.size, 0);
    });

    await test("a failed signing falls back to streaming and stops retrying for a while", async () => {
        const bucket = fakeBucket(names, []);
        let attempts = 0;
        bucket.signer = (name, opts, cb) => { attempts++; cb(new Error("signBlob denied")); };
        const GCS = await loadGcs(bucket);
        assert.strictEqual(await call(GCS.signedDownloadUrl, BASE + "odm_report/report.pdf", "report.pdf"), null);
        assert.strictEqual(await call(GCS.signedDownloadUrl, BASE + "odm_report/report.pdf", "report.pdf"), null);
        assert.strictEqual(attempts, 1);
    });

    await test("signing asks for a short-lived attachment link", async () => {
        const bucket = fakeBucket(names, []);
        let got = null;
        bucket.signer = (name, opts, cb) => { got = opts; cb(null, "https://storage.googleapis.com/signed"); };
        const GCS = await loadGcs(bucket);
        const url = await call(GCS.signedDownloadUrl, BASE + "odm_report/report.pdf", 're"port.pdf');
        assert.strictEqual(url, "https://storage.googleapis.com/signed");
        assert.strictEqual(got.version, "v4");
        assert.ok(got.expires - Date.now() <= 15 * 60 * 1000);
        assert.strictEqual(got.responseDisposition, 'attachment; filename="report.pdf"');
    });

    if (failed) process.exitCode = 1;
}

run();
