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

const { Storage } = require('@google-cloud/storage');
const async = require('async');
const fs = require('fs');
const path = require('path');
const glob = require('glob');
const logger = require('./logger');
const config = require('../config');
const rmdir = require('rimraf');
const { sanitizeProjectName, isSafeProjectRelativePath, isDownloadableProjectRelativePath } = require('./gcsProjectName');

let storage = null;
let bucket = null;
let lastInitError = null;
let projectsListCache = { names: [], fetchedAt: 0 };
let incompleteProjectsCache = { projects: [], fetchedAt: 0 };
let signingRetryAt = 0;
const PROJECTS_LIST_CACHE_MS = 5 * 60 * 1000;

function gcsUploadPrefixPath() {
    return config.gcsUploadPrefix
        ? String(config.gcsUploadPrefix).replace(/\/$/, "") + "/"
        : "";
}

function projectFolderPrefix(name) {
    return gcsUploadPrefixPath() + String(name || "").replace(/\/+$/, "") + "/";
}

// One GCS list call returns at most this many objects. Every walk below holds
// one page at a time: a finished project can have 160k+ orthophoto tiles, and
// holding them all as storage File objects takes about 1 GB of heap.
const LIST_PAGE_SIZE = 1000;

function eachObjectPage(prefix, onPage, cb) {
    const fetch = (query) => {
        bucket.getFiles(Object.assign({
            prefix,
            autoPaginate: false,
            maxResults: LIST_PAGE_SIZE,
            fields: "items(name,size),nextPageToken"
        }, query || {}), (err, files, nextQuery) => {
            if (err) return cb(err);
            onPage(files || [], pageErr => {
                if (pageErr) return cb(pageErr);
                if (nextQuery && nextQuery.pageToken) fetch({ pageToken: nextQuery.pageToken });
                else cb();
            });
        });
    };
    fetch();
}

function projectFileEntry(base, obj) {
    const key = obj.name || "";
    if (!key.startsWith(base) || key.endsWith("/")) return null;
    const rel = key.slice(base.length);
    if (!isDownloadableProjectRelativePath(rel)) return null;
    const meta = obj.metadata || {};
    return {
        path: rel,
        name: path.basename(key),
        size: parseInt(meta.size || 0, 10) || 0,
        contentType: module.exports.contentTypeForPath(key)
    };
}

function projectBase(projectName) {
    const sanitized = sanitizeProjectName(projectName, "");
    if (!sanitized || sanitized !== String(projectName || "").trim()) return null;
    return projectFolderPrefix(sanitized);
}

// "" for the project root, otherwise a downloadable folder ending in "/".
function normalizeProjectDir(dirRel) {
    const dir = String(dirRel || "");
    if (!dir) return "";
    const trimmed = dir.replace(/\/+$/, "");
    if (!isDownloadableProjectRelativePath(trimmed)) return null;
    return trimmed + "/";
}

function prefixHasAnyObjects(relativePrefix, cb) {
    if (!bucket) {
        return cb(new Error("GCS is not initialized"));
    }
    bucket.getFiles({ prefix: relativePrefix, maxResults: 1, autoPaginate: false }, (err, files) => {
        if (err) return cb(err);
        cb(null, !!(files && files.length));
    });
}

const INPUT_IMAGE_RE = /\.(jpe?g|png|tiff?|heic|heif|webp|avif|raw|dng)$/i;
const INPUT_GCP_RE = /\.txt$/i;

function isProjectInputFile(relPath) {
    if (!isSafeProjectRelativePath(relPath)) return false;
    const base = path.basename(relPath || "");
    if (!base || base.startsWith(".")) return false;
    if (relPath.startsWith("images/")) {
        return INPUT_IMAGE_RE.test(base) || INPUT_GCP_RE.test(base);
    }
    if (relPath.startsWith("gcp/")) {
        return INPUT_GCP_RE.test(base) || /^align\.(las|laz|tif)$/i.test(base);
    }
    return false;
}

module.exports = {
    enabled: function() {
        return storage !== null && bucket !== null;
    },

    lastInitError: function() {
        return lastInitError;
    },

    initialize: function(cb) {
        lastInitError = null;
        if (config.gcsBucket) {
            const storageConfig = {};

            // If a key file is provided, use it; otherwise rely on default credentials
            // (e.g., VM service account, workload identity, GOOGLE_APPLICATION_CREDENTIALS env var)
            if (config.gcsKeyPath) {
                storageConfig.keyFilename = config.gcsKeyPath;
            }

            // Optional: specify project ID explicitly
            if (config.gcsProjectId) {
                storageConfig.projectId = config.gcsProjectId;
            }

            try {
                storage = new Storage(storageConfig);
                bucket = storage.bucket(config.gcsBucket);

                // Test connection by checking if bucket exists
                bucket.exists((err, exists) => {
                    if (err) {
                        storage = null;
                        bucket = null;
                        lastInitError = `Cannot connect to GCS: ${err.message}`;
                        cb(new Error(lastInitError));
                    } else if (!exists) {
                        storage = null;
                        bucket = null;
                        lastInitError = `GCS bucket '${config.gcsBucket}' does not exist or is not accessible`;
                        cb(new Error(lastInitError));
                    } else {
                        logger.info(`Connected to GCS bucket: ${config.gcsBucket}`);
                        cb();
                    }
                });
            } catch (err) {
                storage = null;
                bucket = null;
                lastInitError = `Failed to initialize GCS: ${err.message}`;
                cb(new Error(lastInitError));
            }
        } else {
            cb();
        }
    },

    /**
     * Upload paths to GCS bucket
     * @param {String} srcFolder - Local folder where files are located
     * @param {String} bucketName - GCS bucket name (unused, uses config)
     * @param {String} dstFolder - Destination prefix/folder in GCS
     * @param {String[]} paths - List of paths relative to srcFolder to upload
     * @param {Function} cb - Callback function
     * @param {Function} onOutput - Optional callback for progress output
     * @param {Function} onFileDone - Optional callback(completed, total, filename) after each file
     */
    uploadPaths: function(srcFolder, bucketName, dstFolder, paths, cb, onOutput, onFileDone) {
        if (!storage || !bucket) {
            return cb(new Error("GCS is not initialized"));
        }

        const PARALLEL_UPLOADS = config.gcsParallelUploads || 32;
        const MAX_RETRIES = 5;

        let uploadList = [];
        let completedUploads = 0;
        let totalFiles = 0;

        // Build upload list from paths
        paths.forEach(p => {
            const normalized = (p === '*' ? '.' : p);
            const fullPath = path.join(srcFolder, normalized);

            // Skip non-existing items
            if (!fs.existsSync(fullPath)) {
                logger.debug(`Skipping non-existent path: ${fullPath}`);
                return;
            }

            if (fs.lstatSync(fullPath).isDirectory()) {
                // Glob all files in directory.
                // Special-case '.' to mean "everything under srcFolder" without leading './' in keys.
                const globPattern = normalized === '.' ? `**/*` : `${normalized}/**/*`;
                const globPaths = glob.sync(globPattern, { cwd: srcFolder, nodir: true, nosort: true });
                globPaths.forEach(gp => {
                    uploadList.push({
                        src: path.join(srcFolder, gp),
                        dest: path.join(dstFolder, gp),
                        relativePath: gp,
                        retries: 0
                    });
                });
            } else {
                uploadList.push({
                    src: fullPath,
                    dest: path.join(dstFolder, normalized),
                    relativePath: normalized,
                    retries: 0
                });
            }
        });

        totalFiles = uploadList.length;

        if (totalFiles === 0) {
            if (onOutput) onOutput("No files to upload to GCS");
            return cb();
        }

        if (onOutput) onOutput(`Uploading ${totalFiles} files to GCS bucket '${config.gcsBucket}'...`);

        let cbCalled = false;

        const q = async.queue((file, done) => {
            const filename = path.basename(file.dest);
            const fileSize = fs.statSync(file.src).size;
            const fileSizeMB = (fileSize / (1024 * 1024)).toFixed(2);

            logger.debug(`Uploading ${file.src} --> gs://${config.gcsBucket}/${file.dest} (${fileSizeMB} MB)`);

            const gcsFile = bucket.file(file.dest);

            // Configure upload options
            const uploadOptions = {
                resumable: fileSize > 5 * 1024 * 1024, // Use resumable for files > 5MB
                validation: 'crc32c',
                metadata: {
                    contentType: getContentType(file.src)
                }
            };

            // For large files, set chunk size
            if (fileSize > 10 * 1024 * 1024) {
                uploadOptions.chunkSize = 10 * 1024 * 1024; // 10MB chunks
            }

            const startTime = Date.now();

            fs.createReadStream(file.src)
                .pipe(gcsFile.createWriteStream(uploadOptions))
                .on('error', err => {
                    logger.debug(`Upload error for ${filename}: ${err.message}`);

                    if (file.retries < MAX_RETRIES) {
                        file.retries++;
                        const delay = Math.pow(2, file.retries) * 1000;
                        if (onOutput) onOutput(`Retrying ${filename} (attempt ${file.retries}/${MAX_RETRIES}) in ${delay/1000}s...`);

                        setTimeout(() => {
                            q.push(file, errHandler);
                            done();
                        }, delay);
                    } else {
                        done(new Error(`Failed to upload ${filename} after ${MAX_RETRIES} retries: ${err.message}`));
                    }
                })
                .on('finish', () => {
                    completedUploads++;
                    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
                    const progress = Math.round((completedUploads / totalFiles) * 100);

                    if (onOutput) {
                        onOutput(`[${progress}%] Uploaded ${filename} (${fileSizeMB} MB in ${elapsed}s)`);
                    }
                    if (onFileDone) {
                        onFileDone(completedUploads, totalFiles, file.relativePath || filename);
                    }

                    done();
                });
        }, PARALLEL_UPLOADS);

        const errHandler = err => {
            if (err) {
                q.kill();
                if (!cbCalled) {
                    cbCalled = true;
                    cb(err);
                }
            }
        };

        q.drain = () => {
            if (!cbCalled) {
                cbCalled = true;
                if (onOutput) onOutput(`Successfully uploaded ${totalFiles} files to GCS!`);
                cb();
            }
        };

        q.push(uploadList, errHandler);
    },

    /**
     * Delete local files/folders after successful upload
     * @param {String} srcFolder - Base folder
     * @param {String[]} paths - Paths to delete (relative to srcFolder)
     * @param {Function} cb - Callback
     * @param {Function} onOutput - Optional output callback
     */
    /**
     * List project folder names under gcsUploadPrefix (top-level "directories" in the bucket).
     */
    listProjects: function(cb) {
        if (!bucket) {
            return cb(new Error("GCS is not initialized"));
        }

        const prefix = config.gcsUploadPrefix
            ? String(config.gcsUploadPrefix).replace(/\/$/, "") + "/"
            : "";

        const names = new Set();

        // autoPaginate can't be used here: the storage client only aggregates
        // `files` across pages, not `apiResponse.prefixes`, so folder names
        // from earlier pages would be silently dropped. Page through
        // nextQuery manually and merge prefixes from every page ourselves.
        const fetchPage = (query) => {
            bucket.getFiles(Object.assign({ prefix, delimiter: "/", autoPaginate: false }, query || {}), (err, files, nextQuery, apiResponse) => {
                if (err) return cb(err);

                (apiResponse && apiResponse.prefixes || []).forEach(p => {
                    let name = p.slice(prefix.length).replace(/\/$/, "");
                    if (name && !name.includes("/") && !name.startsWith(".")) names.add(name);
                });

                // Fallback: infer folder names from object keys when delimiter prefixes are empty.
                (files || []).forEach(file => {
                    const key = file.name || "";
                    if (!key.startsWith(prefix)) return;
                    const rest = key.slice(prefix.length);
                    const seg = rest.split("/")[0];
                    if (seg && !seg.startsWith(".")) names.add(seg);
                });

                if (nextQuery) {
                    fetchPage(nextQuery);
                } else {
                    cb(null, Array.from(names).sort((a, b) => a.localeCompare(b)));
                }
            });
        };

        fetchPage();
    },

    /** Cached list of project folder names (same TTL as UI session cache). */
    listProjectsCached: function(cb) {
        if (!bucket) {
            return cb(new Error("GCS is not initialized"));
        }
        if (Date.now() - projectsListCache.fetchedAt < PROJECTS_LIST_CACHE_MS) {
            return cb(null, projectsListCache.names.slice());
        }
        module.exports.listProjects((err, names) => {
            if (!err) {
                projectsListCache = {
                    names: names || [],
                    fetchedAt: Date.now()
                };
            }
            cb(err, names);
        });
    },

    invalidateProjectsListCache: function() {
        projectsListCache = { names: [], fetchedAt: 0 };
        incompleteProjectsCache = { projects: [], fetchedAt: 0 };
    },

    rememberProjectName: function(name) {
        const n = String(name || "").trim();
        if (!n) return;
        if (projectsListCache.names.indexOf(n) === -1) {
            projectsListCache.names.push(n);
            projectsListCache.names.sort((a, b) => a.localeCompare(b));
        }
        if (!projectsListCache.fetchedAt) {
            projectsListCache.fetchedAt = Date.now();
        }
        incompleteProjectsCache = { projects: [], fetchedAt: 0 };
    },

    /**
     * Projects in cloud storage that do not have odm_orthophoto output yet.
     */
    listIncompleteProjects: function(cb) {
        if (!bucket) {
            return cb(new Error("GCS is not initialized"));
        }

        module.exports.listProjectsCached((err, names) => {
            if (err) return cb(err);

            const incomplete = [];
            async.eachLimit(names || [], 8, (name, done) => {
                const base = projectFolderPrefix(name);
                prefixHasAnyObjects(base + "odm_orthophoto/", (orthoErr, hasOrthophoto) => {
                    if (orthoErr) return done(orthoErr);
                    if (hasOrthophoto) return done();

                    prefixHasAnyObjects(base + "images/", (imagesErr, hasRawImages) => {
                        if (imagesErr) return done(imagesErr);
                        incomplete.push({
                            name,
                            hasRawImages: !!hasRawImages,
                            gcsPath: base.replace(/\/$/, "")
                        });
                        done();
                    });
                });
            }, listErr => {
                if (listErr) return cb(listErr);
                incomplete.sort((a, b) => a.name.localeCompare(b.name));
                cb(null, incomplete);
            });
        });
    },

    listIncompleteProjectsCached: function(cb) {
        if (!bucket) {
            return cb(new Error("GCS is not initialized"));
        }
        if (Date.now() - incompleteProjectsCache.fetchedAt < PROJECTS_LIST_CACHE_MS) {
            return cb(null, incompleteProjectsCache.projects.slice());
        }
        module.exports.listIncompleteProjects((err, projects) => {
            if (!err) {
                incompleteProjectsCache = {
                    projects: projects || [],
                    fetchedAt: Date.now()
                };
            }
            cb(err, projects);
        });
    },

    projectHasOrthophoto: function(projectName, cb) {
        const sanitized = sanitizeProjectName(projectName, "");
        if (!sanitized) return cb(null, false);
        prefixHasAnyObjects(projectFolderPrefix(sanitized) + "odm_orthophoto/", cb);
    },

    /**
     * Whether a project folder exists, read straight from the bucket.
     *
     * Deliberately skips projectsListCache. A name is taken the moment a worker
     * uploads its images and freed the moment a cancel deletes them, and both
     * happen in a different process from the one answering name checks — so a
     * cached list can be minutes behind the truth in either direction. Getting
     * this wrong is expensive: the collision then surfaces only after the whole
     * upload has been dispatched to a booted worker.
     */
    projectExists: function(projectName, cb) {
        const sanitized = sanitizeProjectName(projectName, "");
        if (!sanitized) return cb(new Error("Invalid project name"));
        prefixHasAnyObjects(projectFolderPrefix(sanitized), (err, exists) => {
            if (err) return cb(err);
            cb(null, !!exists, sanitized);
        });
    },

    /**
     * Deletes a whole project folder, freeing the name for reuse.
     *
     * Refuses a project that has an orthophoto: the only callers are cancel
     * paths, and a finished project reaching one means the uuid was matched to
     * the wrong folder. Losing delivered results that way is unrecoverable.
     */
    deleteProject: function(projectName, cb) {
        if (!bucket) {
            return cb(new Error("GCS is not initialized"));
        }
        const sanitized = sanitizeProjectName(projectName, "");
        if (!sanitized) return cb(new Error("Invalid project name"));

        module.exports.projectHasOrthophoto(sanitized, (orthoErr, hasOrthophoto) => {
            if (orthoErr) return cb(orthoErr);
            if (hasOrthophoto){
                const protectedErr = new Error(
                    `Project "${sanitized}" has finished results and will not be deleted.`
                );
                // Callers map this to HTTP 409; everything else from delete is 5xx.
                protectedErr.code = "PROJECT_PROTECTED";
                return cb(protectedErr);
            }
            module.exports.deletePrefixWithRetry(projectFolderPrefix(sanitized), delErr => {
                if (delErr) return cb(delErr);
                module.exports.invalidateProjectsListCache();
                logger.info(`GCS project deleted: ${sanitized}`);
                cb(null, { project: sanitized });
            });
        });
    },

    /**
     * List re-processable input files (images/ and gcp/) for a cloud project folder.
     */
    listProjectInputFiles: function(projectName, cb) {
        if (!bucket) {
            return cb(new Error("GCS is not initialized"));
        }
        const sanitized = sanitizeProjectName(projectName, "");
        if (!sanitized || sanitized !== String(projectName || "").trim()) {
            return cb(new Error("Invalid project name"));
        }

        const base = projectFolderPrefix(sanitized);
        const subdirs = ["images/", "gcp/"];
        const all = [];

        async.eachSeries(subdirs, (sub, next) => {
            module.exports.listFilesUnderPrefix(base + sub, (err, objects) => {
                if (err) return next(err);
                (objects || []).forEach(obj => {
                    const key = obj.name || "";
                    if (!key.startsWith(base)) return;
                    const rel = key.slice(base.length);
                    if (!isProjectInputFile(rel)) return;
                    const meta = obj.metadata || {};
                    all.push({
                        path: rel,
                        name: path.basename(key),
                        size: parseInt(meta.size || 0, 10) || 0,
                        contentType: module.exports.contentTypeForPath(key)
                    });
                });
                next();
            });
        }, err => {
            if (err) return cb(err);
            all.sort((a, b) => a.path.localeCompare(b.path));
            cb(null, all);
        });
    },

    /**
     * One page of one project folder: the files directly in it and its
     * subfolders, never their contents. dirRel is "" or "images/".
     */
    listProjectDir: function(projectName, dirRel, pageToken, cb) {
        if (!bucket) return cb(new Error("GCS is not initialized"));
        const base = projectBase(projectName);
        if (!base) return cb(new Error("Invalid project name"));
        const dir = normalizeProjectDir(dirRel);
        if (dir === null) return cb(new Error("Invalid folder"));

        const query = {
            prefix: base + dir,
            delimiter: "/",
            autoPaginate: false,
            maxResults: LIST_PAGE_SIZE,
            fields: "items(name,size),prefixes,nextPageToken"
        };
        if (pageToken) query.pageToken = String(pageToken);
        bucket.getFiles(query, (err, objects, nextQuery, apiResponse) => {
            if (err) return cb(err);
            const files = (objects || []).map(obj => projectFileEntry(base, obj)).filter(Boolean);
            const folders = ((apiResponse && apiResponse.prefixes) || [])
                .map(p => p.slice(base.length))
                .filter(rel => isDownloadableProjectRelativePath(rel.replace(/\/+$/, "")));
            cb(null, {
                files,
                folders,
                nextPageToken: (nextQuery && nextQuery.pageToken) || null
            });
        });
    },

    /**
     * The project root plus the first page of each top-level folder, so the
     * outputs the UI looks for (odm_orthophoto/*.tif, odm_report/report.pdf,
     * orthophoto_tiles/tilemapresource.xml) are present without walking tile
     * trees. Folders not fully listed come back with complete: false.
     */
    listProjectOverview: function(projectName, cb) {
        const files = [];
        const rootFolders = [];
        const readRoot = (pageToken) => {
            module.exports.listProjectDir(projectName, "", pageToken, (err, page) => {
                if (err) return cb(err);
                files.push(...page.files);
                rootFolders.push(...page.folders);
                if (page.nextPageToken) return readRoot(page.nextPageToken);
                async.mapLimit(rootFolders, 8, (folder, done) => {
                    module.exports.listProjectDir(projectName, folder, null, done);
                }, (dirErr, pages) => {
                    if (dirErr) return cb(dirErr);
                    const folders = [];
                    rootFolders.forEach((folder, i) => {
                        const page = pages[i];
                        files.push(...page.files);
                        folders.push({ path: folder, complete: !page.nextPageToken, nextPageToken: page.nextPageToken });
                        page.folders.forEach(sub => folders.push({ path: sub, complete: false, nextPageToken: null }));
                    });
                    files.sort((x, y) => x.path.localeCompare(y.path));
                    cb(null, { files, folders });
                });
            });
        };
        readRoot(null);
    },

    /**
     * Calls onFile(entry, next) for every downloadable file under dirRel ("" for
     * the whole project), one GCS page in memory at a time.
     */
    eachProjectFile: function(projectName, dirRel, onFile, cb) {
        if (!bucket) return cb(new Error("GCS is not initialized"));
        const base = projectBase(projectName);
        if (!base) return cb(new Error("Invalid project name"));
        const dir = normalizeProjectDir(dirRel);
        if (dir === null) return cb(new Error("Invalid folder"));
        eachObjectPage(base + dir, (objects, nextPage) => {
            const entries = objects.map(obj => projectFileEntry(base, obj)).filter(Boolean);
            async.eachSeries(entries, onFile, nextPage);
        }, cb);
    },

    /**
     * Delete everything under a project folder except images/ and gcp/.
     * Used before a successful reprocess uploads fresh outputs.
     */
    deleteProjectOutputsExceptInputs: function(projectName, cb) {
        if (!bucket) {
            return cb(new Error("GCS is not initialized"));
        }
        const sanitized = sanitizeProjectName(projectName, "");
        if (!sanitized) return cb(new Error("Invalid project name"));

        const base = projectFolderPrefix(sanitized);
        let deleted = 0;
        eachObjectPage(base, (objects, nextPage) => {
            const toDelete = objects
                .map(obj => obj.name || "")
                .filter(key => {
                    if (!key || !key.startsWith(base)) return false;
                    const rel = key.slice(base.length);
                    return !(rel.startsWith("images/") || rel.startsWith("gcp/"));
                });
            deleted += toDelete.length;
            module.exports.deleteObjects(toDelete, nextPage);
        }, err => {
            if (err) return cb(err);
            if (deleted) module.exports.invalidateProjectsListCache();
            cb(null, { deleted });
        });
    },

    /**
     * A 15-minute signed link so the browser downloads straight from GCS
     * instead of through NodeODM and the gateway. Signing with the VM's
     * metadata credentials calls IAM signBlob, which needs the service account
     * to hold roles/iam.serviceAccountTokenCreator on itself. Without it this
     * returns null and callers stream as before; after a failure it waits 10
     * minutes before trying again so every download doesn't pay a failed call.
     */
    signedDownloadUrl: function(objectPath, filename, cb) {
        if (!bucket || Date.now() < signingRetryAt) return cb(null, null);
        bucket.file(objectPath).getSignedUrl({
            version: "v4",
            action: "read",
            expires: Date.now() + 15 * 60 * 1000,
            responseDisposition: `attachment; filename="${String(filename || "").replace(/"/g, "")}"`
        }, (err, url) => {
            if (err) {
                signingRetryAt = Date.now() + 10 * 60 * 1000;
                logger.warn(`Signed download URLs unavailable, streaming instead: ${err.message}`);
                return cb(null, null);
            }
            cb(null, url);
        });
    },

    createReadStream: function(objectPath) {
        if (!bucket) return null;
        return bucket.file(objectPath).createReadStream();
    },

    getObjectMetadata: function(objectPath, cb) {
        if (!bucket) {
            return cb(new Error("GCS is not initialized"));
        }
        bucket.file(objectPath).getMetadata(cb);
    },

    /**
     * Resumable upload session URL (uses VM/service-account OAuth — no signBlob IAM needed).
     * Browser PUTs the file body to the returned URL.
     */
    getResumableUploadUrl: function(objectPath, contentType, origin, cb) {
        if (!bucket) {
            return cb(new Error("GCS is not initialized"));
        }
        const file = bucket.file(objectPath);
        const opts = {
            metadata: {
                contentType: contentType || "application/octet-stream"
            }
        };
        if (origin) opts.origin = origin;

        file.createResumableUpload(opts, (err, uri) => {
            if (err) return cb(err);
            cb(null, uri);
        });
    },

    listFilesUnderPrefix: function(prefix, cb) {
        if (!bucket) {
            return cb(new Error("GCS is not initialized"));
        }
        const normalized = String(prefix || "").replace(/\/+$/, "") + "/";
        bucket.getFiles({ prefix: normalized, autoPaginate: true }, (err, files) => {
            if (err) return cb(err);
            const objects = (files || []).filter(f => {
                const name = f.name || "";
                return name.length > normalized.length && !name.endsWith("/");
            });
            cb(null, objects);
        });
    },

    objectExists: function(objectPath, cb) {
        if (!bucket) {
            return cb(new Error("GCS is not initialized"));
        }
        bucket.file(objectPath).exists((err, exists) => cb(err, !!exists));
    },

    objectMetadata: function(objectPath, cb) {
        if (!bucket) {
            return cb(new Error("GCS is not initialized"));
        }
        bucket.file(objectPath).getMetadata((err, metadata) => {
            if (err) return cb(err);
            cb(null, metadata);
        });
    },

    readObjectText: function(objectPath, cb) {
        if (!bucket) {
            return cb(new Error("GCS is not initialized"));
        }
        const file = bucket.file(objectPath);
        file.getMetadata((err, metadata) => {
            if (err) return cb(err);
            file.download((dlErr, contents) => {
                if (dlErr) return cb(dlErr);
                cb(null, {
                    text: contents.toString("utf8"),
                    generation: Number(metadata.generation) || 0
                });
            });
        });
    },

    /**
     * @param {number} options.ifGenerationMatch 0 creates the object only when it is absent.
     */
    saveObjectText: function(objectPath, text, options, cb) {
        if (!bucket) {
            return cb(new Error("GCS is not initialized"));
        }
        const opts = {
            resumable: false,
            contentType: (options && options.contentType) || "application/json"
        };
        if (options && options.ifGenerationMatch !== undefined && options.ifGenerationMatch !== null) {
            opts.preconditionOpts = { ifGenerationMatch: Number(options.ifGenerationMatch) };
        }
        bucket.file(objectPath).save(Buffer.from(String(text)), opts, cb);
    },

    deleteObjects: function(objectPaths, cb) {
        if (!bucket) {
            return cb(new Error("GCS is not initialized"));
        }
        const paths = (objectPaths || []).filter(Boolean);
        if (!paths.length) return cb();
        async.eachLimit(paths, 16, (p, done) => {
            bucket.file(p).delete({ ignoreNotFound: true }, done);
        }, cb);
    },

    copyObject: function(srcPath, destPath, cb) {
        if (!bucket) {
            return cb(new Error("GCS is not initialized"));
        }
        bucket.file(srcPath).copy(bucket.file(destPath), err => cb(err));
    },

    copyPrefix: function(srcPrefix, destPrefix, cb, onFileDone) {
        if (!bucket) {
            return cb(new Error("GCS is not initialized"));
        }
        const srcBase = String(srcPrefix || "").replace(/\/+$/, "") + "/";
        const destBase = String(destPrefix || "").replace(/\/+$/, "") + "/";
        const PARALLEL = config.gcsParallelUploads || 32;

        module.exports.listFilesUnderPrefix(srcBase, (err, files) => {
            if (err) return cb(err);
            if (!files.length) {
                return cb(new Error("No staged objects found in GCS."));
            }

            let completed = 0;
            const total = files.length;
            if (onFileDone) onFileDone(0, total, "starting…");

            const q = async.queue((file, done) => {
                const rel = file.name.slice(srcBase.length);
                const dest = destBase + rel;
                module.exports.copyObject(file.name, dest, copyErr => {
                    if (copyErr) return done(copyErr);
                    completed++;
                    if (onFileDone) onFileDone(completed, total, rel);
                    done();
                });
            }, PARALLEL);

            q.error = err => cb(err);
            q.drain = () => {
                if (onFileDone) onFileDone(total, total, "");
                cb(null, { fileCount: total });
            };
            q.push(files);
        });
    },

    deletePrefix: function(prefix, cb) {
        if (!bucket) {
            return cb(new Error("GCS is not initialized"));
        }
        const normalized = String(prefix || "").replace(/\/+$/, "") + "/";
        eachObjectPage(normalized, (files, nextPage) => {
            async.eachLimit(files, 16, (file, done) => file.delete({ ignoreNotFound: true }, done), nextPage);
        }, cb);
    },

    deletePrefixWithRetry: function(prefix, cb, maxAttempts) {
        const limit = maxAttempts || 5;
        const attempt = (n) => {
            module.exports.deletePrefix(prefix, err => {
                if (!err) return cb();
                if (n < limit - 1) {
                    logger.warn(`GCS prefix delete retry (${n + 1}/${limit}) for ${prefix}: ${err.message}`);
                    return setTimeout(() => attempt(n + 1), 2000 * (n + 1));
                }
                cb(err);
            });
        };
        attempt(0);
    },

    downloadFile: function(objectPath, destPath, cb, onProgress) {
        if (!bucket) {
            return cb(new Error("GCS is not initialized"));
        }
        fs.mkdir(path.dirname(destPath), { recursive: true }, mkdirErr => {
            if (mkdirErr) return cb(mkdirErr);
            const file = bucket.file(objectPath);
            file.getMetadata((metaErr, metadata) => {
                if (metaErr) return cb(metaErr);
                const total = metadata && metadata.size ? parseInt(metadata.size, 10) : 0;
                let received = 0;
                let finished = false;

                const finish = (err) => {
                    if (finished) return;
                    finished = true;
                    cb(err);
                };

                if (onProgress) onProgress(0, total);

                const writeStream = fs.createWriteStream(destPath);
                const readStream = file.createReadStream();

                readStream.on("data", chunk => {
                    received += chunk.length;
                    if (onProgress) onProgress(received, total || received);
                });

                readStream.on("error", err => {
                    writeStream.destroy();
                    finish(err);
                });

                writeStream.on("error", err => finish(err));
                writeStream.on("finish", () => {
                    if (onProgress) onProgress(total || received, total || received);
                    logger.info(`GCS download complete: ${objectPath} (${received} bytes)`);
                    finish();
                });

                readStream.pipe(writeStream);
                logger.info(`GCS download started: ${objectPath} (${total} bytes)`);
            });
        });
    },

    contentTypeForPath: function(filePath) {
        return getContentType(filePath);
    },

    cleanupLocalPaths: function(srcFolder, paths, cb, onOutput) {
        if (onOutput) onOutput("Cleaning up local files after GCS upload...");
        logger.info(`Starting cleanup of ${paths.length} paths in ${srcFolder}`);

        async.eachSeries(paths, (p, done) => {
            const fullPath = path.join(srcFolder, p);

            if (!fs.existsSync(fullPath)) {
                if (onOutput) onOutput(`Skipping non-existent: ${p}`);
                return done();
            }

            if (fs.lstatSync(fullPath).isDirectory()) {
                if (onOutput) onOutput(`Deleting directory: ${p}`);
                rmdir(fullPath, err => {
                    if (err) {
                        logger.warn(`Failed to delete directory ${fullPath}: ${err.message}`);
                        if (onOutput) onOutput(`Warning: Failed to delete ${p}: ${err.message}`);
                    } else {
                        logger.info(`Deleted directory: ${fullPath}`);
                        if (onOutput) onOutput(`Deleted directory: ${p}`);
                    }
                    done(); // Continue even on error
                });
            } else {
                if (onOutput) onOutput(`Deleting file: ${p}`);
                fs.unlink(fullPath, err => {
                    if (err) {
                        logger.warn(`Failed to delete file ${fullPath}: ${err.message}`);
                        if (onOutput) onOutput(`Warning: Failed to delete ${p}: ${err.message}`);
                    } else {
                        logger.info(`Deleted file: ${fullPath}`);
                        if (onOutput) onOutput(`Deleted file: ${p}`);
                    }
                    done(); // Continue even on error
                });
            }
        }, err => {
            if (onOutput) onOutput("Local cleanup completed");
            logger.info("Local cleanup completed");
            cb(err);
        });
    }
};

/**
 * Get content type for a file based on extension
 */
function getContentType(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    const contentTypes = {
        '.tif': 'image/tiff',
        '.tiff': 'image/tiff',
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.json': 'application/json',
        '.xml': 'application/xml',
        '.zip': 'application/zip',
        '.las': 'application/octet-stream',
        '.laz': 'application/octet-stream',
        '.ply': 'application/octet-stream',
        '.obj': 'model/obj',
        '.mtl': 'model/mtl',
        '.glb': 'model/gltf-binary',
        '.pdf': 'application/pdf',
        '.txt': 'text/plain',
        '.csv': 'text/csv',
        '.geojson': 'application/geo+json',
        '.gpkg': 'application/geopackage+sqlite3',
        '.mbtiles': 'application/x-sqlite3',
        '.kmz': 'application/vnd.google-earth.kmz'
    };

    return contentTypes[ext] || 'application/octet-stream';
}

