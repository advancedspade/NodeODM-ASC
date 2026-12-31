/*
NodeODM App and REST API to access ODM.
Copyright (C) 2016 NodeODM Contributors

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program.  If not, see <http://www.gnu.org/licenses/>.
*/
"use strict";

const config = require('../config');
const async = require('async');
const os = require('os');
const assert = require('assert');
const logger = require('./logger');
const fs = require('fs');
const path = require('path');
const rmdir = require('rimraf');
const odmRunner = require('./odmRunner');
const odmInfo = require('./odmInfo');
const processRunner = require('./processRunner');
const Directories = require('./Directories');
const kill = require('tree-kill');
const S3 = require('./S3');
const GCS = require('./GCS');
const rtkRunner = require('./rtkRunner');
const request = require('request');
const utils = require('./utils');
const archiver = require('archiver');

const statusCodes = require('./statusCodes');
const { sanitizeProjectName, gcsDestPathForProject } = require('./gcsProjectName');

module.exports = class Task{
    constructor(uuid, name, options = [], webhook = null, skipPostProcessing = false, outputs = [], dateCreated = new Date().getTime(), imagesCountEstimate = -1){
        assert(uuid !== undefined, "uuid must be set");

        this.uuid = uuid;
        this.name = name !== "" ? name : "Task of " + (new Date()).toISOString();
        this.dateCreated = isNaN(parseInt(dateCreated)) ? new Date().getTime() : parseInt(dateCreated);
        this.dateStarted = 0;
        this.processingTime = -1;
        this.setStatus(statusCodes.RUNNING);
        this.options = options;
        this.gcpFiles = [];
        this.geoFiles = [];
        this.alignFiles = [];
        this.imageGroupsFiles = [];
        this.output = [];
        this.runningProcesses = [];
        this.webhook = webhook;
        this.skipPostProcessing = skipPostProcessing;
        this.outputs = utils.parseUnsafePathsList(outputs);
        this.progress = 0;
        this.imagesCountEstimate = imagesCountEstimate;
        this.reprocessProject = false;
        this.initialized = false;
        this.onInitialize = []; // Events to trigger on initialization
    }

    initialize(done, additionalSteps = []){
        async.series(additionalSteps.concat(this.setPostProcessingOptsSteps(), [
            // Read images info
            cb => {
                fs.readdir(this.getImagesFolderPath(), (err, files) => {
                    if (err) cb(err);
                    else{
                        this.images = files;
                        logger.debug(`Found ${this.images.length} images for ${this.uuid}`);
                        cb(null);
                    }
                });
            },

            // Find GCP (if any)
            cb => {
                fs.readdir(this.getGcpFolderPath(), (err, files) => {
                    if (err) cb(err);
                    else{
                        files.forEach(file => {
                            if (/^geo\.txt$/gi.test(file)){
                                this.geoFiles.push(file);
                            }else if (/^image_groups\.txt$/gi.test(file)){
                                this.imageGroupsFiles.push(file);
                            }else if (/\.txt$/gi.test(file)){
                                this.gcpFiles.push(file);
                            }else if (/^align\.(tif|laz|las)$/gi.test(file)){
                                this.alignFiles.push(file);
                            }
                            logger.debug(file);
                        });
                        logger.debug(`Found ${this.gcpFiles.length} GCP files (${this.gcpFiles.join(" ")}) for ${this.uuid}`);
                        logger.debug(`Found ${this.geoFiles.length} GEO files (${this.geoFiles.join(" ")}) for ${this.uuid}`);
                        logger.debug(`Found ${this.imageGroupsFiles.length} image groups files (${this.imageGroupsFiles.join(" ")}) for ${this.uuid}`);
                        logger.debug(`Found ${this.alignFiles.length} alignment files (${this.alignFiles.join(" ")}) for ${this.uuid}`);

                        cb(null);
                    }
                });
            }
        ]), err => {
            // Status might have changed due to user action
            // in which case we leave it unchanged
            if (this.getStatus() === statusCodes.RUNNING){
                if (err) this.setStatus(statusCodes.FAILED, { errorMessage: err.message });
                else this.setStatus(statusCodes.QUEUED);
            }
            this.initialized = true;
            this.onInitialize.forEach(evt => evt(this));
            this.onInitialize = [];
            done(err, this);
        });
    }

    setPostProcessingOptsSteps(){

        const autoSet = (opt) => {
            return cb => {
                // If we need to post process results
                // if opt is supported
                // we automatically add the opt to the task options by default
                if (this.skipPostProcessing) cb();
                else{
                    odmInfo.supportsOption(opt, (err, supported) => {
                        if (err){
                            console.warn(`Cannot check for supported option ${opt}: ${err}`);
                        }else if (supported){
                            if (!this.options.find(o => o.name === opt)){
                                this.options.push({ name: opt, value: true });
                            }
                        }
                        cb();
                    });
                }
            }
        };

        return [
            autoSet("pc-ept"),
            autoSet("cog"),
            autoSet("gltf")
        ];
    }

    static CreateFromSerialized(taskJson, done){
        const task = new Task(taskJson.uuid,
            taskJson.name,
            taskJson.options,
            taskJson.webhook,
            taskJson.skipPostProcessing,
            taskJson.outputs,
            taskJson.dateCreated);

        task.initialize((err, task) => {
            if (err) done(err);
            else{
                // Override default values with those
                // provided in the taskJson
                for (let k in taskJson){
                    task[k] = taskJson[k];
                }

                // Tasks that were running should be put back to QUEUED state
                if (task.status.code === statusCodes.RUNNING){
                    task.status.code = statusCodes.QUEUED;
                }
                done(null, task);
            }
        });
    }

    // Get path where images are stored for this task
    // (relative to nodejs process CWD)
    getImagesFolderPath(){
        return path.join(this.getProjectFolderPath(), "images");
    }

    // Get path where GCP file(s) are stored
    // (relative to nodejs process CWD)
    getGcpFolderPath(){
        return path.join(this.getProjectFolderPath(), "gcp");
    }

    // Get path of project (where all images and assets folder are contained)
    // (relative to nodejs process CWD)
    getProjectFolderPath(){
        return path.join(Directories.data, this.uuid);
    }

    getSanitizedProjectName(){
        return sanitizeProjectName(this.name, this.uuid);
    }

    getGcsDestPath(){
        return gcsDestPathForProject(this.getSanitizedProjectName(), config.gcsUploadPrefix);
    }

    /** Upload images/ (+ gcp/ when present) to the project folder in GCS when processing starts (after Start Task). */
    uploadRawInputsToGcs(cb){
        if (!GCS.enabled()) return cb(null);

        const gcsDestPath = this.getGcsDestPath();
        if (!gcsDestPath) return cb(null);

        const projectFolder = this.getProjectFolderPath();
        const paths = ['images'];

        try {
            const gcpDir = this.getGcpFolderPath();
            if (fs.existsSync(gcpDir) && fs.readdirSync(gcpDir).length > 0) {
                paths.push('gcp');
            }
        } catch (e) {
            logger.warn(`Could not inspect gcp/ for ${this.uuid}: ${e.message}`);
        }

        fs.access(this.getImagesFolderPath(), fs.constants.R_OK, err => {
            if (err) {
                logger.warn(`GCS raw input upload skipped for ${this.uuid}: images/ missing or unreadable`);
                return cb(null);
            }

            const destUri = `gs://${config.gcsBucket}/${gcsDestPath}/`;
            this.output.push(`Backing up raw inputs to ${destUri} (${paths.join(', ')})…`);
            logger.info(`GCS raw input upload for ${this.uuid} → ${destUri}`);

            GCS.uploadPaths(
                projectFolder,
                config.gcsBucket,
                gcsDestPath,
                paths,
                uploadErr => {
                    if (uploadErr) {
                        const msg = `Raw input backup to GCS failed: ${uploadErr.message}`;
                        this.output.push(msg);
                        logger.error(`${this.uuid}: ${msg}`);
                        this.gcsRawInputsUploaded = false;
                        return cb(null);
                    }
                    this.gcsRawInputsUploaded = true;
                    this.output.push(`Raw inputs backed up to ${destUri}`);
                    logger.info(`GCS raw inputs uploaded for ${this.uuid}`);
                    GCS.rememberProjectName(this.getSanitizedProjectName());
                    cb(null);
                },
                output => {
                    if (output) this.output.push(output);
                }
            );
        });
    }

    /**
     * Frees the cloud project name this task was holding, so the operator can
     * immediately start over under the same name.
     *
     * Skips a reprocess: that job was pointed at a folder someone else already
     * filled, and its images are the only copy. Best-effort and fire-and-forget
     * from cancel — a cancel must not fail or stall because the bucket was
     * unreachable.
     */
    releaseGcsProject(cb){
        if (!GCS.enabled() || !this.gcsRawInputsUploaded || this.reprocessProject) return cb(null);

        const projectName = this.getSanitizedProjectName();
        if (!projectName) return cb(null);

        GCS.deleteProject(projectName, err => {
            if (err){
                this.output.push(`Could not remove cloud project "${projectName}": ${err.message}`);
                logger.warn(`${this.uuid}: GCS project cleanup failed: ${err.message}`);
            }else{
                this.gcsRawInputsUploaded = false;
                this.output.push(`Removed cloud project "${projectName}" — the name is free to reuse.`);
            }
            cb(null);
        });
    }

    // Get the path of the archive where all assets
    // outputted by this task are stored.
    getAssetsArchivePath(filename){
        if (filename == 'all.zip'){
            // OK, do nothing
        }else{
            return false; // Invalid
        }

        return path.join(this.getProjectFolderPath(), filename);
    }

    // Deletes files and folders related to this task
    cleanup(cb){
        if (this.initialized) rmdir(this.getProjectFolderPath(), cb);
        else this.onInitialize.push(() => {
            rmdir(this.getProjectFolderPath(), cb);
        });
    }

    setStatus(code, extra){
        this.status = {
            code: code
        };
        for (let k in extra){
            this.status[k] = extra[k];
        }
    }

    updateProgress(globalProgress){
        globalProgress = Math.min(100, Math.max(0, globalProgress));

        // Progress updates are asynchronous (via UDP)
        // so things could be out of order. We ignore all progress
        // updates that are lower than what we might have previously received.
        if (globalProgress >= this.progress){
            this.progress = globalProgress;
        }
    }

    updateProcessingTime(resetTime){
        this.processingTime = (resetTime || this.dateStarted === 0) ?
                                -1		:
                                new Date().getTime() - this.dateStarted;
    }

    startTrackingProcessingTime(){
        this.updateProcessingTime();
        if (!this._updateProcessingTimeInterval){
            this._updateProcessingTimeInterval = setInterval(() => {
                this.updateProcessingTime();
            }, 1000);
        }
    }

    stopTrackingProcessingTime(resetTime){
        this.updateProcessingTime(resetTime);
        if (this._updateProcessingTimeInterval){
            clearInterval(this._updateProcessingTimeInterval);
            this._updateProcessingTimeInterval = null;
        }
    }

    getStatus(){
        return this.status.code;
    }

    isCanceled(){
        return this.status.code === statusCodes.CANCELED;
    }

    isRunning(){
        return this.status.code === statusCodes.RUNNING;
    }

    // Cancels the current task (unless it's already canceled)
    cancel(cb){
        if (this.status.code !== statusCodes.CANCELED){
            let wasRunning = this.status.code === statusCodes.RUNNING;
            this.setStatus(statusCodes.CANCELED);

            if (wasRunning){
                this.runningProcesses.forEach(proc => {
                    // TODO: this does NOT guarantee that
                    // the process will immediately terminate.
                    // For eaxmple in the case of the ODM process, the process will continue running for a while
                    // This might need to be fixed on ODM's end.

                    // During testing, proc is undefined
                    if (proc) kill(proc.pid);
                });
                this.runningProcesses = [];
            }

            this.stopTrackingProcessingTime(true);
            // Cancel must answer immediately. Bucket delete retries can take
            // many seconds; the name freeness is best-effort and logged on the
            // task output when it settles.
            this.releaseGcsProject(() => {});
            cb(null);
        }else{
            cb(new Error("Task already cancelled"));
        }
    }

    // Starts processing the task with OpenDroneMap
    // This will spawn a new process.
    start(done){
        const finished = err => {
            this.updateProgress(100);
            this.stopTrackingProcessingTime();
            done(err);
        };

        const postProcess = () => {
            const archiveSourcePath = !config.test ?
                this.getProjectFolderPath() :
                path.join("tests", "processing_results");

            // Always zip the whole project folder (every top-level entry except all.zip).
            // The API `outputs` field is not used for all.zip — it caused partial archives.
            // Paths are computed immediately before zipping (after postprocess.sh) so the
            // list matches what is on disk at archive time.
            const buildArchivePathList = () => {
                let list;
                try {
                    list = fs.readdirSync(archiveSourcePath).filter(name =>
                        name !== "all.zip" && name !== "." && name !== "..");
                } catch (e) {
                    logger.error(`Cannot read project folder for archive: ${e.message}`);
                    return [];
                }

                if (config.test && config.testSkipOrthophotos){
                    logger.info("Test mode will skip orthophoto generation");
                    [
                        "orthophoto_tiles",
                        "odm_orthophoto",
                        "odm_orthophoto/odm_orthophoto.tif",
                        "odm_orthophoto/odm_orthophoto.mbtiles"
                    ].forEach(p => {
                        const i = list.indexOf(p);
                        if (i !== -1) list.splice(i, 1);
                    });
                }

                if (config.test && config.testSkipDems){
                    logger.info("Test mode will skip DEMs generation");
                    [
                        "odm_dem",
                        "dsm_tiles",
                        "dtm_tiles",
                        "odm_dem/dsm.tif",
                        "odm_dem/dtm.tif"
                    ].forEach(p => {
                        const i = list.indexOf(p);
                        if (i !== -1) list.splice(i, 1);
                    });
                }

                try {
                    const imgDir = path.join(archiveSourcePath, "images");
                    if (fs.existsSync(imgDir)) {
                        const n = fs.readdirSync(imgDir).length;
                        logger.info(`all.zip: including images/ (${n} entries at archive time). Original uploads are normally under this folder.`);
                    } else {
                        logger.warn("all.zip: images/ is missing at archive time — ODM may have removed uploads (e.g. --optimize-disk-space) or the dataset path differs. The zip only contains what exists on disk.");
                    }
                } catch (e) {
                    logger.warn(`all.zip: could not check images/: ${e.message}`);
                }

                return list;
            };

            const createZipArchive = (outputFilename, files) => {
                return (done) => {
                    this.output.push(`Compressing ${outputFilename}\n`);

                    const zipFile = path.resolve(this.getAssetsArchivePath(outputFilename));
                    const sourcePath = archiveSourcePath;

                    const pathsToArchive = [];
                    files.forEach(f => {
                        if (fs.existsSync(path.join(sourcePath, f))){
                            pathsToArchive.push(f);
                        }
                    });

                    if (pathsToArchive.length === 0){
                        const err = new Error("No files or folders to add to archive (project folder empty or paths missing).");
                        logger.error(err.message);
                        done(err);
                        return;
                    }

                    this.output.push(`all.zip: adding to 7z (${pathsToArchive.length} path(s)): ${pathsToArchive.join(", ")}`);

                    processRunner.sevenZip({
                        destination: zipFile,
                        pathsToArchive,
                        cwd: sourcePath
                    }, (err, code, _) => {
                        if (err){
                            logger.error(`Could not archive .zip file: ${err.message}`);
                            done(err);
                        }else{
                            if (code === 0){
                                this.updateProgress(97);
                                done();
                            }else done(new Error(`Could not archive .zip file, 7z exited with code ${code}`));
                        }
                    });
                };
            };

            const createZipArchiveLegacy = (outputFilename, files) => {
                return (done) => {
                    this.output.push(`Compressing ${outputFilename}\n`);

                    if (!files || files.length === 0){
                        done(new Error("No files or folders to add to archive."));
                        return;
                    }
                    this.output.push(`all.zip: legacy archiver (${files.length} path(s)): ${files.join(", ")}`);

                    let output = fs.createWriteStream(this.getAssetsArchivePath(outputFilename));
                    let archive = archiver.create('zip', {
                            zlib: { level: 1 } // Sets the compression level (1 = best speed since most assets are already compressed)
                        });

                    archive.on('finish', () => {
                        this.updateProgress(97);
                        // TODO: is this being fired twice?
                        done();
                    });

                    archive.on('error', err => {
                        logger.error(`Could not archive .zip file: ${err.message}`);
                        done(err);
                    });

                    archive.pipe(output);
                    let globs = [];

                    const sourcePath = archiveSourcePath;

                    // Process files and directories first
                    files.forEach(file => {
                        if (file === '.'){
                            // Archive the entire project folder at zip root.
                            archive.directory(sourcePath, false);
                            return;
                        }

                        let filePath = path.join(sourcePath, file);

                        // Skip non-existing items
                        if (!fs.existsSync(filePath)) return;

                        let isGlob = /\*/.test(file),
                            isDirectory = !isGlob && fs.lstatSync(filePath).isDirectory();

                        if (isDirectory){
                            archive.directory(filePath, file);
                        }else if (isGlob){
                            globs.push(filePath);
                        }else{
                            archive.file(filePath, {name: file});
                        }
                    });

                    // Check for globs
                    if (globs.length !== 0){
                        let pending = globs.length;

                        globs.forEach(pattern => {
                            glob(pattern, (err, files) => {
                                if (err) done(err);
                                else{
                                    files.forEach(file => {
                                        if (fs.lstatSync(file).isFile()){
                                            archive.file(file, {name: path.basename(file)});
                                        }else{
                                            logger.debug(`Could not add ${file} from glob`);
                                        }
                                    });

                                    if (--pending === 0){
                                        archive.finalize();
                                    }
                                }
                            });
                        });
                    }else{
                        archive.finalize();
                    }
                };
            };

            const runPostProcessingScript = () => {
                return (done) => {
                    this.runningProcesses.push(
                        processRunner.runPostProcessingScript({
                            projectFolderPath: this.getProjectFolderPath()
                        }, (err, code, _) => {
                            if (err) done(err);
                            else{
                                if (code === 0){
                                    this.updateProgress(93);
                                    done();
                                }else done(new Error(`Postprocessing failed (${code})`));
                            }
                        }, output => {
                            this.output.push(output);
                        })
                    );
                };
            };

            const saveTaskOutput = (destination) => {
                return (done) => {
                    fs.writeFile(destination, this.output.join("\n"), err => {
                        if (err) logger.info(`Cannot write log at ${destination}, skipping...`);
                        done();
                    });
                };
            }

            let tasks = [];

            if (config.test){
                if (config.testSkipOrthophotos){
                    logger.info("Test mode will skip orthophoto generation");
                }

                if (config.testSkipDems){
                    logger.info("Test mode will skip DEMs generation");
                }

                if (config.testSeconds){
                    logger.info(`Test mode will sleep for ${config.testSeconds} seconds before finishing processing`);
                    tasks.push(done => setTimeout(done, config.testSeconds * 1000));
                }

                if (config.testFailTasks){
                    logger.info("Test mode will fail the task");
                    tasks.push(done => done(new Error("Test fail")));
                }

            }

            // postprocess.sh is still here for legacy/backward compatibility
            // purposes, but we might remove it in the future. The new logic
            // instructs the processing engine to do the necessary processing
            // of outputs without post processing steps (build EPT).
            // We're leaving it here only for Linux/docker setups, but will not
            // be triggered on Windows.
            if (os.platform() !== "win32" && !this.skipPostProcessing){
                tasks.push(runPostProcessingScript());
            }

            const runRtkAnalysis = () => {
                return (done) => {
                    if (!config.rtkAnalysis){
                        this.output.push("RTK analysis disabled by configuration.");
                        return done();
                    }
                    if (!rtkRunner.isAvailable()){
                        this.output.push("RTK analysis skipped (exiftool/python not available).");
                        return done();
                    }

                    const imagesDir = this.getImagesFolderPath();
                    const outputDir = path.join(this.getProjectFolderPath(), "rtk_analysis");

                    fs.access(imagesDir, fs.constants.R_OK, err => {
                        if (err){
                            this.output.push("RTK analysis skipped (images folder missing or unreadable).");
                            return done();
                        }

                        this.output.push("Running RTK positioning quality analysis...");
                        rtkRunner.runAnalysis(imagesDir, outputDir, (rtkErr, result) => {
                            if (rtkErr){
                                this.output.push(`RTK analysis warning: ${rtkErr.message}`);
                                return done();
                            }

                            const q = result.summary.quality || {};
                            this.output.push(
                                `RTK analysis complete: ${result.summary.fixed_pct}% RTK fixed, ` +
                                `PASS ${q.PASS || 0}, WARN ${q.WARN || 0}, FAIL ${q.FAIL || 0}. ` +
                                `Outputs in rtk_analysis/`
                            );
                            if (GCS.enabled()){
                                this.output.push("RTK reports will be included in GCS upload with task outputs.");
                            }
                            done();
                        });
                    });
                };
            };

            tasks.push(runRtkAnalysis());

            const taskOutputFile = path.join(this.getProjectFolderPath(), 'task_output.txt');
            tasks.push(saveTaskOutput(taskOutputFile));

            let pathsForSidecarUpload = null;
            // Skip when ClusterODM builds the download zip on demand from outputs/<name>/.
            if (!config.gcsSkipLocalArchive){
                tasks.push((done) => {
                    pathsForSidecarUpload = buildArchivePathList();
                    if (this.outputs.length > 0){
                        this.output.push(`all.zip: ignoring API outputs field (${this.outputs.length} path(s)); zipping full project folder.`);
                    }
                    if (pathsForSidecarUpload.length === 0){
                        done(new Error("Nothing to archive: project folder has no entries to zip."));
                        return;
                    }
                    this.output.push(`all.zip: ${pathsForSidecarUpload.length} top-level path(s): ${pathsForSidecarUpload.slice(0, 40).join(", ")}${pathsForSidecarUpload.length > 40 ? "…" : ""}`);
                    const archiveFunc = config.has7z ? createZipArchive : createZipArchiveLegacy;
                    archiveFunc("all.zip", pathsForSidecarUpload)(done);
                });

                // Upload to S3 all paths + all.zip file (if config says so)
                if (S3.enabled()){
                    tasks.push((done) => {
                        let s3Paths;
                        if (config.s3UploadEverything){
                            s3Paths = ['all.zip'].concat(pathsForSidecarUpload || []);
                        }else{
                            s3Paths = ['all.zip'];
                        }

                        S3.uploadPaths(this.getProjectFolderPath(), config.s3Bucket, this.uuid, s3Paths,
                            err => {
                                if (!err) this.output.push("Done uploading to S3!");
                                done(err);
                            }, output => this.output.push(output));
                    });
                }

                // ClusterODM post-teardown downloads look up <uuid>/all.zip.
                // Default off so legacy staging/prod/super VMs are unchanged.
                if (GCS.enabled() && config.gcsTaskArchive){
                    tasks.push((done) => {
                        this.output.push(`Uploading task archive to gs://${config.gcsBucket}/${this.uuid}/all.zip`);
                        GCS.uploadPaths(
                            this.getProjectFolderPath(),
                            config.gcsBucket,
                            this.uuid,
                            ['all.zip'],
                            err => {
                                if (!err) this.output.push("Done uploading task archive to GCS!");
                                done(err);
                            },
                            output => this.output.push(output)
                        );
                    });
                }
            } else {
                this.output.push("Skipping local all.zip archive (gcs_skip_local_archive).");
            }

            // Sanitize task name for use as folder name and title (remove special chars, replace spaces)
            const sanitizedName = this.getSanitizedProjectName();

            // Update tilemapresource.xml Title to use project name instead of default
            const tilemapPath = path.join(this.getProjectFolderPath(), 'orthophoto_tiles', 'tilemapresource.xml');
            if (fs.existsSync(tilemapPath)) {
                tasks.push((done) => {
                    try {
                        let xmlContent = fs.readFileSync(tilemapPath, 'utf8');
                        const originalTitle = xmlContent.match(/<Title>([^<]*)<\/Title>/);
                        
                        if (originalTitle) {
                            xmlContent = xmlContent.replace(
                                /<Title>[^<]*<\/Title>/,
                                `<Title>${sanitizedName}</Title>`
                            );
                            fs.writeFileSync(tilemapPath, xmlContent, 'utf8');
                            this.output.push(`Updated tilemapresource.xml Title: "${originalTitle[1]}" → "${sanitizedName}"`);
                        }
                        done();
                    } catch (err) {
                        this.output.push(`Warning: Failed to update tilemapresource.xml: ${err.message}`);
                        done(); // Don't fail task on this error
                    }
                });
            }

            // Upload to GCS (Google Cloud Storage) - specific paths only
            if (GCS.enabled()){
                const gcsUploadPaths = config.gcsUploadPaths
                    .split(',')
                    .map(p => p.trim())
                    .filter(p => p.length > 0);

                // Build destination path with optional prefix
                const gcsDestPath = this.getGcsDestPath();

                // Reprocess: drop stale outputs only after ODM succeeds, before upload,
                // so a failed reprocess leaves the previous results untouched.
                if (this.reprocessProject){
                    tasks.push((done) => {
                        const projectName = this.getSanitizedProjectName();
                        this.output.push(`Reprocess: clearing previous outputs under ${projectName} (keeping images/ and gcp/)`);
                        GCS.deleteProjectOutputsExceptInputs(projectName, (err, stats) => {
                            if (err) {
                                this.output.push(`Reprocess cleanup failed: ${err.message}`);
                                return done(err);
                            }
                            this.output.push(`Reprocess: removed ${stats && stats.deleted != null ? stats.deleted : 0} stale object(s).`);
                            done();
                        });
                    });
                }

                tasks.push((done) => {
                    this.output.push(`Starting GCS upload for paths: ${gcsUploadPaths.join(', ')}`);
                    this.output.push(`Destination: gs://${config.gcsBucket}/${gcsDestPath}/`);
                    
                    GCS.uploadPaths(
                        this.getProjectFolderPath(),
                        config.gcsBucket,
                        gcsDestPath,
                        gcsUploadPaths,
                        err => {
                            if (err) {
                                this.output.push(`GCS upload failed: ${err.message}`);
                                done(err);
                            } else {
                                this.output.push("Done uploading to GCS!");
                                
                                // Cleanup entire project folder after successful upload if configured
                                // BUT preserve all.zip so users can still download it
                                this.output.push(`Cleanup after upload setting: ${config.gcsCleanupAfterUpload}`);
                                if (config.gcsCleanupAfterUpload) {
                                    const projectFolder = this.getProjectFolderPath();
                                    const allZipPath = path.join(projectFolder, 'all.zip');
                                    
                                    // Temporarily move all.zip outside the folder before deletion
                                    const tempZipPath = path.join(path.dirname(projectFolder), `${path.basename(projectFolder)}_all.zip`);
                                    
                                    // Move all.zip to temp location if it exists
                                    if (fs.existsSync(allZipPath)) {
                                        fs.renameSync(allZipPath, tempZipPath);
                                        this.output.push(`Preserved all.zip outside project folder`);
                                    }
                                    
                                    this.output.push(`Deleting project folder: ${projectFolder}`);
                                    
                                    rmdir(projectFolder, cleanupErr => {
                                        if (cleanupErr) {
                                            this.output.push(`Warning: Cleanup failed: ${cleanupErr.message}`);
                                        } else {
                                            this.output.push(`Deleted project folder: ${projectFolder}`);
                                        }
                                        
                                        // Move all.zip back into the (now empty) project folder
                                        if (fs.existsSync(tempZipPath)) {
                                            // Recreate the project folder
                                            fs.mkdirSync(projectFolder, { recursive: true });
                                            fs.renameSync(tempZipPath, allZipPath);
                                            this.output.push(`Restored all.zip to project folder for download`);
                                        }
                                        
                                        done(); // Don't fail task on cleanup error
                                    });
                                } else {
                                    done();
                                }
                            }
                        },
                        output => this.output.push(output)
                    );
                });
            }

            async.series(tasks, (err) => {
                if (!err){
                    this.setStatus(statusCodes.COMPLETED);
                    finished();
                }else{
                    this.setStatus(statusCodes.FAILED);
                    finished(err);
                }
            });
        };

        if (this.status.code === statusCodes.QUEUED){
            const runOdm = () => {
            this.startTrackingProcessingTime();
            this.dateStarted = new Date().getTime();
            this.setStatus(statusCodes.RUNNING);

            let runnerOptions = this.options.reduce((result, opt) => {
                result[opt.name] = opt.value;
                return result;
            }, {});

            runnerOptions["project-path"] = fs.realpathSync(Directories.data);

            if (this.gcpFiles.length > 0){
                runnerOptions.gcp = fs.realpathSync(path.join(this.getGcpFolderPath(), this.gcpFiles[0]));
            }
            if (this.geoFiles.length > 0){
                runnerOptions.geo = fs.realpathSync(path.join(this.getGcpFolderPath(), this.geoFiles[0]));
            }
            if (this.alignFiles.length > 0){
                runnerOptions.align = fs.realpathSync(path.join(this.getGcpFolderPath(), this.alignFiles[0]));
            }
            if (this.imageGroupsFiles.length > 0){
                runnerOptions["split-image-groups"] = fs.realpathSync(path.join(this.getGcpFolderPath(), this.imageGroupsFiles[0]));
            }

            this.runningProcesses.push(odmRunner.run(runnerOptions, this.uuid, (err, code, signal) => {
                    if (err){
                        this.setStatus(statusCodes.FAILED, {errorMessage: `Could not start process (${err.message})`});
                        finished(err);
                    }else{
                        // Don't evaluate if we caused the process to exit via SIGINT?
                        if (this.status.code !== statusCodes.CANCELED){
                            if (code === 0){
                                postProcess();
                            }else{
                                let errorMessage = "";
                                switch(code){
                                    case 1:
                                    case 139:
                                    case 134:
                                        errorMessage = `Cannot process dataset`;
                                        break;
                                    case 137:
                                        errorMessage = `Not enough memory`;
                                        break;
                                    case 132:
                                        errorMessage = `Unsupported CPU`;
                                        break;
                                    case 3:
                                        errorMessage = `Installation issue`;
                                        break;
                                    default:
                                        errorMessage = `Processing failed (${code})`;
                                        break;
                                }
                                this.setStatus(statusCodes.FAILED, { errorMessage });
                                finished();
                            }
                        }else{
                            finished();
                        }
                    }
                }, output => {
                    // Replace console colors
                    output = output.replace(/\x1b\[[0-9;]*m/g, "");

                    // Split lines and trim
                    output.trim().split('\n').forEach(line => {
                        this.output.push(line.trim());
                    });
                })
            );
            };

            if (GCS.enabled() && !this.gcsRawInputsUploaded) {
                const attempt = this.startAttempt = {};
                this.uploadRawInputsToGcs(() => {
                    // Canceled and restarted meanwhile: the newer start owns the task.
                    if (this.startAttempt !== attempt) return;

                    // A cancel during the backup has no process to kill, so it
                    // has to be honored here. The images are only in the bucket
                    // now, which is why cancel could not release them itself.
                    if (this.isCanceled()) return this.releaseGcsProject(() => finished());

                    runOdm();
                });
            } else {
                runOdm();
            }

            return true;
        }else{
            return false;
        }
    }

    // Re-executes the task (by setting it's state back to QUEUED)
    // Only tasks that have been canceled, completed or have failed can be restarted.
    // unless they are being initialized, in which case we switch them back to running
    restart(options, cb){
        if (!this.initialized && this.status.code === statusCodes.CANCELED){
            this.setStatus(statusCodes.RUNNING);
            if (options !== undefined){
                this.options = options;
                async.series(this.setPostProcessingOptsSteps(), cb);
            }else{
                cb();
            }
        }else if ([statusCodes.CANCELED, statusCodes.FAILED, statusCodes.COMPLETED].indexOf(this.status.code) !== -1){
            this.setStatus(statusCodes.QUEUED);
            this.dateCreated = new Date().getTime();
            this.dateStarted = 0;
            this.output = [];
            this.progress = 0;
            this.stopTrackingProcessingTime(true);
            if (options !== undefined){
                this.options = options;
                async.series(this.setPostProcessingOptsSteps(), cb);
            }else{
                cb();
            }
        }else{
            cb(new Error("Task cannot be restarted"));
        }
    }

    // Returns the description of the task.
    getInfo(){
        return {
            uuid: this.uuid,
            name: this.name,
            dateCreated: this.dateCreated,
            processingTime: this.processingTime,
            status: this.status,
            options: this.options,
            imagesCount: this.images !== undefined ? this.images.length : this.imagesCountEstimate,
            progress: this.progress
        };
    }

    // Returns the output of the OpenDroneMap process
    // Optionally starting from a certain line number
    getOutput(startFromLine = 0){
        return this.output.slice(startFromLine, this.output.length);
    }

    // Reads the contents of the tasks's
    // images.json and returns its JSON representation
    readImagesDatabase(callback){
        const imagesDbPath = !config.test ?
                             path.join(this.getProjectFolderPath(), 'images.json') :
                             path.join('tests', 'processing_results', 'images.json');

        fs.readFile(imagesDbPath, 'utf8', (err, data) => {
            if (err) callback(err);
            else{
                try{
                    const json = JSON.parse(data);
                    callback(null, json);
                }catch(e){
                    callback(e);
                }
            }
        });
    }

    callWebhooks(){
        // Hooks can be passed via command line
        // or for each individual task
        const hooks = [this.webhook, config.webhook];

        this.readImagesDatabase((err, images) => {
            if (err) logger.warn(err); // Continue with callback
            if (!images) images = [];

            let json = this.getInfo();
            json.images = images;

            hooks.forEach(hook => {
                if (hook && hook.length > 3){
                    const notifyCallback = (attempt) => {
                        if (attempt > 5){
                            logger.warn(`Webhook invokation failed, will not retry: ${hook}`);
                            return;
                        }
                        request.post(hook, { json },
                            (error, response) => {
                                if (error || response.statusCode != 200){
                                    logger.warn(`Webhook invokation failed, will retry in a bit: ${hook}`);
                                    setTimeout(() => {
                                        notifyCallback(attempt + 1);
                                    }, attempt * 5000);
                                }else{
                                    logger.debug(`Webhook invoked: ${hook}`);
                                }
                        });
                    };
                    notifyCallback(0);
                }
            });
        });
    }

    // Returns the data necessary to serialize this
    // task to restore it later.
    serialize(){
        return {
            uuid: this.uuid,
            name: this.name,
            dateCreated: this.dateCreated,
            dateStarted: this.dateStarted,
            status: this.status,
            options: this.options,
            webhook: this.webhook,
            skipPostProcessing: !!this.skipPostProcessing,
            outputs: this.outputs || []
        };
    }
};
