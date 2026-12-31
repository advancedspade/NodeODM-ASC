/*
NodeODM App and REST API to access ODM.
Copyright (C) 2016 NodeODM Contributors

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.
*/
"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

// Loaded first: the default config file is found from the repository root.
require("../config").parallelQueueProcessing = 1;

// data/ and tmp/ are relative to the working directory.
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "nodeodm-tasks-"));
process.chdir(workDir);
fs.mkdirSync("data");
fs.mkdirSync("tmp");

const GCS = require("../libs/GCS");
const odmRunner = require("../libs/odmRunner");
const statusCodes = require("../libs/statusCodes");
const Task = require("../libs/Task");
const TaskManager = require("../libs/TaskManager");

const started = [];
const deleted = [];
let backups = [];
odmRunner.run = (options, uuid) => { started.push(uuid); };
require("../libs/odmInfo").supportsOption = (opt, cb) => cb(null, false);
GCS.enabled = () => true;
GCS.rememberProjectName = () => {};
GCS.uploadPaths = (folder, bucket, dest, paths, cb) => backups.push(cb);
GCS.deleteProject = (name, cb) => { deleted.push(name); cb(); };

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const folder = uuid => path.join("data", uuid);
const settle = () => new Promise(resolve => setTimeout(resolve, 50));
const boot = async () => {
    await new Promise(resolve => TaskManager.initialize(resolve));
    return TaskManager.singleton();
};
const submit = async (manager, uuid) => {
    ["images", "gcp"].forEach(dir => fs.mkdirSync(path.join(folder(uuid), dir), { recursive: true }));
    const task = new Task(uuid, `job ${uuid[0]}`);
    await new Promise(resolve => task.initialize(resolve));
    manager.addNew(task);
    await settle();
    return task;
};
const call = (manager, method, ...args) => new Promise((resolve, reject) =>
    manager[method](...args, err => err ? reject(err) : resolve()));

(async () => {
    let manager = await boot();
    const a = await submit(manager, A);
    const b = await submit(manager, B);
    assert.strictEqual(backups.length, 1, "only one task may start");

    // Cancel while the raw images are still being backed up.
    await call(manager, "cancel", A);
    backups.shift()();
    await settle();
    assert.strictEqual(a.getStatus(), statusCodes.CANCELED, "a canceled task must stay canceled");
    assert.deepStrictEqual(started, [], "a canceled task must not start ODM");
    assert.deepStrictEqual(deleted, ["job_a"], "the canceled backup must be released");

    backups.shift()();
    await settle();
    assert.deepStrictEqual(started, [B], "the next task must still run");
    assert.strictEqual(b.getStatus(), statusCodes.RUNNING);

    // Cancel and restart during one backup must not start ODM twice.
    await call(manager, "cancel", B);
    const c = await submit(manager, C);
    await call(manager, "cancel", C);
    await call(manager, "restart", C, undefined);
    await settle();
    assert.strictEqual(backups.length, 2);
    backups.splice(0).forEach(cb => cb());
    await settle();
    assert.deepStrictEqual(started, [B, C], "only the newest start may run ODM");
    assert.strictEqual(c.getStatus(), statusCodes.RUNNING);

    // A crash saves nothing on the way out: boot again from what is on disk.
    // A's folder is gone, which must not cost the other tasks theirs.
    fs.rmSync(folder(A), { recursive: true });
    manager = await boot();
    assert.deepStrictEqual(Object.keys(manager.tasks).sort(), [B, C]);
    assert.strictEqual(manager.tasks[B].getStatus(), statusCodes.CANCELED, "cancel must survive a crash");
    assert.ok(fs.existsSync(folder(C)), "images of a running task must survive a crash");

    await call(manager, "remove", B);
    manager = await boot();
    assert.deepStrictEqual(Object.keys(manager.tasks), [C], "a removed task must stay removed");

    process.chdir(os.tmpdir());
    fs.rmSync(workDir, { recursive: true });
    console.log("ok - task manager");
    process.exit(0);
})().catch(err => {
    console.error(err);
    process.exit(1);
});
