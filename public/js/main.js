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
$(function() {
    if ( window.location !== window.parent.location ) {
        // The page is in an iframe, broadcast height
        setInterval(function() {
            window.parent.postMessage(document.body.scrollHeight, "*");
        }, 200); 
    }

    function query(key) {
        key = key.replace(/[*+?^$.\[\]{}()|\\\/]/g, "\\$&");
        var match = location.search.match(new RegExp("[?&]"+key+"=([^&]+)(&|$)"));
        return match && decodeURIComponent(match[1].replace(/\+/g, " "));
    }

    var token = query("token") || "";

    /**
     * API origin for /task/*, /options, etc.
     * Override: window.NDM_API_BASE, <meta name="ndm-api-base" content="...">,
     * URL ?ndm_api=http://127.0.0.1:3000 or ?ndm_port=3000 (uses current hostname).
     * If the page is file:// or a common static-dev port, defaults to http://127.0.0.1:3000 (NodeODM’s usual port).
     */
    function ndmApiRoot() {
        if (typeof window !== "undefined" && window.NDM_API_BASE) {
            return String(window.NDM_API_BASE).replace(/\/$/, "");
        }
        var meta = typeof document !== "undefined" && document.querySelector && document.querySelector("meta[name=\"ndm-api-base\"]");
        if (meta) {
            var c = (meta.getAttribute("content") || "").trim();
            if (c) return c.replace(/\/$/, "");
        }
        var apiFromQs = query("ndm_api");
        if (apiFromQs) return String(apiFromQs).replace(/\/$/, "");
        var portQs = query("ndm_port");
        if (portQs && /^\d+$/.test(portQs) && typeof location !== "undefined" && location.hostname) {
            var pproto = location.protocol === "https:" ? "https:" : "http:";
            return pproto + "//" + location.hostname + ":" + portQs;
        }
        if (typeof location !== "undefined") {
            if (location.protocol === "file:") {
                return "http://127.0.0.1:3000";
            }
            var p = String(location.port || "");
            if (p === "80" || p === "443") p = "";
            var staticDevPorts = { "5500": 1, "8080": 1, "5173": 1, "4173": 1, "1234": 1, "3001": 1, "5501": 1 };
            if (p && staticDevPorts[p]) {
                return "http://127.0.0.1:3000";
            }
        }
        return "";
    }

    function ndmApi(path) {
        var root = ndmApiRoot();
        var prefix = "";
        if (typeof window !== "undefined" && window.NDM_API_PATH_PREFIX) {
            prefix = String(window.NDM_API_PATH_PREFIX).replace(/\/$/, "");
        } else {
            var metaP = typeof document !== "undefined" && document.querySelector && document.querySelector("meta[name=\"ndm-api-path-prefix\"]");
            if (metaP) {
                var mp = (metaP.getAttribute("content") || "").trim().replace(/\/$/, "");
                if (mp) prefix = mp;
            }
        }
        if (!path || path.charAt(0) !== "/") path = "/" + (path || "");
        return root + prefix + path;
    }

    function ndmTokenQs() {
        return token ? "?token=" + encodeURIComponent(token) : "";
    }

    function ndmAjaxFailMessage(xhr, textStatus, attemptedUrl) {
        if (xhr && xhr.responseJSON && xhr.responseJSON.error) return xhr.responseJSON.error;
        if (textStatus === "parsererror") {
            return "The server did not return JSON. Open this UI from your NodeODM URL, or set window.NDM_API_BASE to the API root.";
        }
        if (xhr && xhr.status === 0) {
            var displayUrl = attemptedUrl;
            if (displayUrl && displayUrl.indexOf("http") !== 0 && typeof location !== "undefined") {
                displayUrl = location.origin + displayUrl;
            }
            // A configured cross-origin API root is the only case where
            // NDM_API_BASE is plausibly at fault. Same-origin means the request
            // died in transit, and telling people to reconfigure the API root
            // sends them looking in entirely the wrong place.
            if (ndmApiRoot()) {
                return "Cannot reach the API at " + (displayUrl || "this URL") + ". Use the same host/port as NodeODM, or set window.NDM_API_BASE (e.g. http://127.0.0.1:3000).";
            }
            return "The connection to the server was interrupted before it answered (" +
                   (displayUrl || "this request") + "). Your uploaded files are preserved on the server.";
        }
        if (xhr && xhr.status === 404) {
            var url404 = attemptedUrl;
            if (url404 && url404.indexOf("http") !== 0 && typeof location !== "undefined") {
                url404 = location.origin + url404;
            }
            return "404 for " + (url404 || "this URL") + " — wrong API host/path. Try: open this page from NodeODM (same port), add ?ndm_port=PORT (NodeODM’s port) to the URL, set window.NDM_API_BASE, or NDM_API_PATH_PREFIX if the API is under a subpath.";
        }
        if (xhr && xhr.status >= 400) {
            return "Request failed (" + xhr.status + "): " + (attemptedUrl || "");
        }
        return (attemptedUrl || "Request") + " is unreachable.";
    }

    var NDM_COMMIT_BACKOFF_MS = [2000, 5000, 15000, 30000];
    var NDM_UPLOAD_SEND_STALL_MS = 20000;
    var NDM_UPLOAD_REPLY_MS = 45000;
    var NDM_UPLOAD_MAX_ATTEMPTS = 6;
    var NDM_UPLOAD_BACKOFF_MS = [2000, 4000, 8000, 16000, 30000];
    var ndmCommitAllowPartial = false;
    var ndmResumeUploadUuid = null;
    var ndmVerifyPasses = 0;
    // Commit itself is a small POST that the gateway answers before autoscaling.
    // Without a timeout a hung XHR never fires .fail(), so probe/retry never run
    // and ndmCommitInFlight stays true forever.
    var NDM_COMMIT_TIMEOUT_MS = 120000;
    var NDM_MAX_CLIENT_REPORTS = 12;
    var ndmCommitInFlight = false;
    var ndmCommittedForUuid = null;
    var ndmUploadSessionStartedAt = 0;
    var ndmClientReportsSent = 0;

    /**
     * Fire-and-forget diagnostics. The browser never exposes the underlying
     * net::ERR_* string to JavaScript, so this cannot name the transport fault,
     * but it does record whether the server answered, how long it took, and
     * whether a retry recovered — which is what was missing during the incident.
     */
    function ndmReportClientError(payload) {
        if (ndmClientReportsSent >= NDM_MAX_CLIENT_REPORTS) return;
        ndmClientReportsSent++;

        try {
            var body = JSON.stringify($.extend({
                userAgent: navigator.userAgent,
                connection: (navigator.connection && navigator.connection.effectiveType) || null,
                sessionMs: ndmUploadSessionStartedAt ? (Date.now() - ndmUploadSessionStartedAt) : null
            }, payload || {}));
            var url = ndmApi("/diag/client") + ndmTokenQs();

            // The failures worth reporting often happen as the page goes away,
            // so prefer the transport that outlives it.
            if (navigator.sendBeacon) {
                if (navigator.sendBeacon(url, new Blob([body], {type: "application/json"}))) return;
            }
            $.ajax(url, {type: "POST", contentType: "application/json", data: body, timeout: 10000});
        } catch (e) { /* diagnostics must never break the page */ }
    }

    function ndmDiscardUpload(uuid) {
        if (!uuid) return;
        $.post(ndmApi("/task/remove") + ndmTokenQs(), {uuid: uuid});
    }

    function ndmAgeLabel(ms) {
        var mins = Math.round((ms || 0) / 60000);
        if (mins < 1) return "just now";
        if (mins < 60) return mins + " min ago";
        var hours = Math.round(mins / 60);
        if (hours < 48) return hours + "h ago";
        return Math.round(hours / 24) + "d ago";
    }

    function ndmFetchPendingUploads() {
        return $.ajax(ndmApi("/task/pending") + ndmTokenQs(), {
            type: "GET",
            dataType: "json",
            timeout: 20000
        });
    }

    // Stranded uploads outlive the tab they were started in, so this runs on load
    // as well as after a commit settles.
    function ndmRefreshPendingUploads() {
        ndmFetchPendingUploads().done(function(res) {
            if (!res || !Array.isArray(res.pending)) {
                app.pendingUploads([]);
                return;
            }
            app.pendingUploads(res.pending
                .filter(function(p) { return p.uuid !== app.uuid() && p.uuid !== ndmCommittedForUuid; })
                .map(function(p) {
                    var name = p.name || p.uuid;
                    var count = p.imagesCount || 0;
                    var expected = Number(p.expectedImages) || 0;
                    var partial = expected > 0 && count < expected;
                    var detail = partial
                        ? name + " — " + count + " of " + expected + " files reached the server, " + ndmAgeLabel(p.ageMs)
                        : name + " — " + count + " file(s) on the server, processing never started, " + ndmAgeLabel(p.ageMs);
                    return {
                        uuid: p.uuid,
                        name: name,
                        imagesCount: count,
                        partial: partial,
                        detail: detail,
                        resumeLabel: partial ? ("Process " + count + " files") : "Resume"
                    };
                }));
        }).fail(function() {
            // Plain NodeODM has no /task/pending; the banner simply stays hidden.
            app.pendingUploads([]);
        });
    }

    /**
     * Did the commit take effect despite the failed request? `/task/pending` is
     * the authoritative answer on a gateway: an upload still listed there was
     * never handed to a worker. `/task/<uuid>/info` cannot answer this on its own,
     * because the gateway also serves a queued ledger row for a task that was
     * only initialized.
     */
    function ndmProbeCommitLanded(uuid) {
        var def = $.Deferred();

        ndmFetchPendingUploads().done(function(res) {
            if (res && Array.isArray(res.pending)) {
                def.resolve(!res.pending.some(function(p) { return p.uuid === uuid; }));
                return;
            }
            ndmProbeTaskExists(uuid).always(def.resolve);
        }).fail(function() {
            ndmProbeTaskExists(uuid).always(def.resolve);
        });

        return def.promise();
    }

    function ndmProbeTaskExists(uuid) {
        var def = $.Deferred();
        $.ajax(ndmApi("/task/" + uuid + "/info") + ndmTokenQs(), {
            type: "GET",
            dataType: "json",
            timeout: 20000
        }).done(function(info) {
            def.resolve(!!(info && !info.error && info.status));
        }).fail(function() {
            def.resolve(false);
        });
        return def.promise();
    }

    function ndmCommitSucceeded(uuid) {
        ndmCommittedForUuid = uuid;
        ndmCommitInFlight = false;

        taskList.add(new Task(uuid));
        ndmReprocessSanitizedName = null;
        app.resetUpload();
        ndmRefreshPendingUploads();
    }

    // The server answered with an error, so the upload is intact and the user can
    // decide whether to try again.
    function ndmCommitRejected(uuid, message) {
        ndmCommitInFlight = false;
        app.committing(false);
        app.uploading(false);
        app.error(message);
        app.strandedUuid(uuid);
        app.commitStatus(message + " Your uploaded files are still on the server.");
    }

    function ndmCommitStranded(uuid, xhr, status) {
        ndmCommitInFlight = false;
        app.committing(false);
        app.uploading(false);
        app.strandedUuid(uuid);
        app.commitStatus("The connection to the server was interrupted while starting the task, " +
            "and " + (NDM_COMMIT_BACKOFF_MS.length + 1) + " attempts did not get through. " +
            "Your uploaded files are safe on the server — press Resume to try again.");

        ndmReportClientError({
            phase: "commit-stranded",
            taskId: uuid,
            endpoint: "/task/new/commit",
            message: ndmAjaxFailMessage(xhr, status, ndmApi("/task/new/commit/" + uuid)),
            status: (xhr && xhr.status) || 0,
            attempt: NDM_COMMIT_BACKOFF_MS.length + 1,
            imagesCount: app.filesCount()
        });
    }

    function ndmScheduleCommitRetry(uuid, attempt, xhr, status) {
        if (attempt >= NDM_COMMIT_BACKOFF_MS.length) {
            ndmCommitStranded(uuid, xhr, status);
            return;
        }

        var delay = NDM_COMMIT_BACKOFF_MS[attempt];
        app.commitStatus("The connection dropped while starting the task. Retrying in " +
                         Math.round(delay / 1000) + "s… your uploaded files are safe.");
        setTimeout(function() { ndmCommitTask(uuid, attempt + 1); }, delay);
    }

    // 4xx means the server (or auth edge) answered — retrying will not help and
    // the "connection interrupted" stranded copy would be wrong. Only transport
    // failures and 5xx are ambiguous enough to probe/retry.
    function ndmCommitIsTransientFail(xhr, textStatus) {
        if (textStatus === "timeout") return true;
        var code = (xhr && xhr.status) || 0;
        return code === 0 || code >= 500;
    }

    /**
     * Commits an upload, surviving a dropped connection.
     *
     * xhr.status === 0 says nothing about whether the server acted, so a blind
     * retry could start a second run and giving up loses the whole upload. Ask
     * first, retry only when the commit provably did not land, and keep the upload
     * state intact so the user can resume if every attempt fails.
     */
    function ndmCommitTask(uuid, attempt) {
        attempt = attempt || 0;
        if (!uuid) return;
        if (ndmCommittedForUuid === uuid) return;

        // Several queuecomplete events can land in one tick, and each would
        // otherwise fire its own commit.
        if (ndmCommitInFlight && attempt === 0) return;
        ndmCommitInFlight = true;

        var url = ndmApi("/task/new/commit/" + uuid) + ndmTokenQs();
        if (ndmCommitAllowPartial) url += (url.indexOf("?") === -1 ? "?" : "&") + "allowPartial=1";
        var startedAt = Date.now();
        app.committing(true);
        app.uploading(true);
        if (attempt === 0) app.commitStatus("Starting the task…");

        $.ajax(url, {type: "POST", dataType: "json", timeout: NDM_COMMIT_TIMEOUT_MS})
            .done(function(json) {
                if (json && json.uuid) ndmCommitSucceeded(json.uuid);
                else ndmCommitRejected(uuid, (json && json.error) || "Cannot start processing.");
            })
            .fail(function(xhr, status) {
                ndmReportClientError({
                    phase: "commit",
                    taskId: uuid,
                    endpoint: "/task/new/commit",
                    message: ndmAjaxFailMessage(xhr, status, url),
                    status: (xhr && xhr.status) || 0,
                    attempt: attempt + 1,
                    elapsedMs: Date.now() - startedAt,
                    imagesCount: app.filesCount()
                });

                if (!ndmCommitIsTransientFail(xhr, status)) {
                    ndmCommitRejected(uuid, ndmAjaxFailMessage(xhr, status, url));
                    return;
                }

                app.commitStatus("Checking whether the server received the task…");
                ndmProbeCommitLanded(uuid).done(function(landed) {
                    if (landed) ndmCommitSucceeded(uuid);
                    else ndmScheduleCommitRetry(uuid, attempt, xhr, status);
                });
            });
    }

    function ndmSelectedUploadFiles() {
        return (dz.files || []).filter(function(f) {
            return !(ndmIsImageFile(f) && ndmDeselectedIds.has(ndmPhotoKey(f)));
        });
    }

    function ndmUploadErrorCount() {
        return (dz.files || []).filter(function(f) { return f.status === Dropzone.ERROR; }).length;
    }

    // bytesSent stops as soon as the photo has left the browser, so a request
    // that is only waiting for the reply must not be counted as a stall.
    function ndmFailUploadAttempt(file, retryMessage) {
        file._ndmAttempts = (file._ndmAttempts || 0) + 1;
        file._ndmBodySent = false;
        file._ndmStallSent = 0;
        file._ndmStallAt = Date.now();
        app.fileUploadStatus.remove(file.name);
        if (file._ndmAttempts >= NDM_UPLOAD_MAX_ATTEMPTS) {
            file.status = Dropzone.ERROR;
            app.uploading(false);
            app.failedUploads(ndmUploadErrorCount());
            app.error(file.name + " stalled and was not uploaded.");
            return;
        }
        var delay = NDM_UPLOAD_BACKOFF_MS[Math.min(file._ndmAttempts - 1, NDM_UPLOAD_BACKOFF_MS.length - 1)];
        file.status = "ndm-backoff";
        app.error(retryMessage || ("Upload of " + file.name + " stalled, retrying…"));
        window.setTimeout(function() {
            if (file.status !== "ndm-backoff") return;
            file.status = Dropzone.QUEUED;
            file.accepted = true;
            dz.processQueue();
        }, delay);
    }

    function ndmVerifyUploadsThenCommit(uuid) {
        $.ajax(ndmApi("/task/new/upload/" + uuid) + ndmTokenQs(), {
            type: "GET",
            dataType: "json",
            timeout: 20000
        }).done(function(list) {
            if (!list || !Array.isArray(list.files)) {
                app.uploading(false);
                app.error("Could not confirm the uploaded files. Nothing has been processed yet.");
                return;
            }
            var onServer = {};
            list.files.forEach(function(f) { onServer[f.name] = f.size; });
            var missing = ndmSelectedUploadFiles().filter(function(f) {
                return onServer[f.name] !== f.size;
            });
            if (!missing.length) {
                ndmVerifyPasses = 0;
                ndmCommitTask(uuid, 0);
                return;
            }
            ndmVerifyPasses++;
            if (ndmVerifyPasses > 2) {
                missing.forEach(function(f) { f.status = Dropzone.ERROR; });
                app.uploading(false);
                app.failedUploads(ndmUploadErrorCount());
                app.error(missing.length + " file(s) are still missing on the server. Nothing has been processed yet.");
                return;
            }
            missing.forEach(function(f) {
                f.status = Dropzone.QUEUED;
                f.accepted = true;
                f._ndmAttempts = 0;
                f._ndmBodySent = false;
            });
            app.uploading(true);
            dz.processQueue();
        }).fail(function() {
            app.uploading(false);
            app.error("Could not confirm the uploaded files. Nothing has been processed yet.");
        });
    }

    function ndmBeginRemainingUploads(uuid) {
        $.ajax(ndmApi("/task/new/upload/" + uuid) + ndmTokenQs(), {
            type: "GET",
            dataType: "json",
            timeout: 20000
        }).done(function(list) {
            if (!list || !Array.isArray(list.files)) {
                app.uploading(false);
                app.error("Could not read the files already on the server. Nothing has been processed yet.");
                return;
            }
            var onServer = {};
            list.files.forEach(function(f) { onServer[f.name] = f.size; });
            var pending = 0;
            ndmSelectedUploadFiles().forEach(function(f) {
                if (onServer[f.name] === f.size) {
                    f.status = Dropzone.SUCCESS;
                    f.accepted = true;
                    if (!f.upload) f.upload = { progress: 100, total: f.size, bytesSent: f.size };
                    else {
                        f.upload.progress = 100;
                        f.upload.bytesSent = f.size;
                        f.upload.total = f.size;
                    }
                } else {
                    f.status = Dropzone.QUEUED;
                    f.accepted = true;
                    f._ndmAttempts = 0;
                    f._ndmBodySent = false;
                    pending++;
                }
            });
            if (!pending) ndmVerifyUploadsThenCommit(uuid);
            else dz.processQueue();
        }).fail(function() {
            app.uploading(false);
            app.error("Could not read the files already on the server. Nothing has been processed yet.");
        });
    }

    function App(){
        this.mode = ko.observable("file");
        this.filesCount = ko.observable(0);
        this.error = ko.observable("");
        this.uploading = ko.observable(false);
        this.uuid = ko.observable("");
        this.uploadedFiles = ko.observable(0);
        this.fileUploadStatus = new ko.observableDictionary({});
        this.uploadedPercentage = ko.pureComputed(function(){
            return ((this.uploadedFiles() / this.filesCount()) * 100.0) + "%";
        }, this);

        // Commit recovery state. strandedUuid is an upload that reached the server
        // but never became a task, which used to be a dead end.
        this.committing = ko.observable(false);
        this.commitStatus = ko.observable("");
        this.strandedUuid = ko.observable("");
        this.failedUploads = ko.observable(0);
        this.pendingUploads = ko.observableArray();
    }
    App.prototype.toggleMode = function(){
        if (this.mode() === 'file') this.mode('url');
        else this.mode('file');
    };
    App.prototype.dismissError = function(){
        this.error("");
    };
    App.prototype.resetUpload = function(){
        this.filesCount(0);
        this.error("");
        this.uploading(false);
        this.uuid("");
        this.uploadedFiles(0);
        this.fileUploadStatus.removeAll();
        this.committing(false);
        this.commitStatus("");
        this.strandedUuid("");
        this.failedUploads(0);
        ndmCommitInFlight = false;
        ndmCommitAllowPartial = false;
        ndmResumeUploadUuid = null;
        ndmVerifyPasses = 0;
        clearNdmRtkState();
        ndmReprocessSanitizedName = null;
        dz.removeAllFiles(true);
    };
    App.prototype.retryFailedUploads = function(){
        var errored = (dz.files || []).filter(function(f){ return f.status === Dropzone.ERROR; });
        if (!errored.length) return;

        this.error("");
        this.failedUploads(0);
        this.uploading(true);
        errored.forEach(function(f){
            f.status = Dropzone.QUEUED;
            f.accepted = true;
            f._ndmAttempts = 0;
            f._ndmBodySent = false;
            f._ndmStallHandled = false;
        });
        ndmVerifyPasses = 0;
        dz.processQueue();
    };
    App.prototype.resumeCommit = function(){
        var uuid = this.strandedUuid();
        if (!uuid) return;

        this.commitStatus("Resuming…");
        ndmCommitInFlight = false;
        ndmCommitTask(uuid, 0);
    };
    App.prototype.discardStranded = function(){
        var uuid = this.strandedUuid();
        this.strandedUuid("");
        this.commitStatus("");
        if (uuid) ndmDiscardUpload(uuid);
        this.resetUpload();
    };
    App.prototype.resumePending = function(item){
        app.pendingUploads.remove(item);
        ndmCommitInFlight = false;
        ndmCommitAllowPartial = !!item.partial;
        ndmCommitTask(item.uuid, 0);
    };
    App.prototype.addRemainingFiles = function(item){
        ndmResumeUploadUuid = item.uuid;
        this.uuid(item.uuid);
        this.error("");
        this.commitStatus("Drop the same folder, then start. Files already on the server will be skipped.");
        var nameInput = document.getElementById("taskName");
        if (nameInput && !nameInput.value && item.name && item.name !== item.uuid) nameInput.value = item.name;
    };
    App.prototype.discardPending = function(item){
        app.pendingUploads.remove(item);
        ndmDiscardUpload(item.uuid);
    };
    App.prototype.startTask = function(){
        var self = this;
        var resumeUuid = ndmResumeUploadUuid;
        this.error("");
        if (!resumeUuid) this.uuid("");

        var die = function(err){
            self.error(err);
            self.uploading(false);
        };

        var projectName = ($("#taskName").val() || "").trim();
        if (!resumeUuid && !projectName) {
            die("Please enter a project name before starting a task.");
            $("#taskName").focus();
            return;
        }
        if (!resumeUuid && ndmGcsEnabled && ndmTaskNameGcsIsDuplicate(projectName)) {
            die(ndmTaskNameGcsDuplicateMessage(projectName));
            $("#taskName").focus();
            ndmTaskNameUpdateGcsStatus(projectName);
            return;
        }

        this.uploading(true);
        this.commitStatus("");
        this.strandedUuid("");
        this.failedUploads(0);
        ndmUploadSessionStartedAt = Date.now();
        ndmCommitInFlight = false;
        ndmVerifyPasses = 0;
        if (!resumeUuid) ndmCommitAllowPartial = false;

        // Start upload
        var formData = new FormData();
        formData.append("name", projectName);
        if (this.mode() === "file") {
            var expectedImages = (dz.files || []).filter(function(f) {
                return !(ndmIsImageFile(f) && ndmDeselectedIds.has(ndmPhotoKey(f)));
            }).length;
            formData.append("expectedImages", String(expectedImages));
        }
        if (ndmReprocessSanitizedName &&
            ndmSanitizeProjectName(projectName) === ndmReprocessSanitizedName) {
            formData.append("reprocessProject", "true");
        }
        formData.append("webhook", $("#webhook").val());
        formData.append("skipPostProcessing", !$("#doPostProcessing").prop('checked'));
        formData.append("options", JSON.stringify(buildTaskOptions()));
        // formData.append("outputs", JSON.stringify(['odm_orthophoto/odm_orthophoto.tif']));

        if (this.mode() === 'file'){
            if (this.filesCount() > 0){
                if (resumeUuid) {
                    ndmResumeUploadUuid = null;
                    ndmCommitAllowPartial = false;
                    self.uuid(resumeUuid);
                    ndmBeginRemainingUploads(resumeUuid);
                    return;
                }
                $.ajax(ndmApi("/task/new/init") + ndmTokenQs(), {
                    type: "POST",
                    data: formData,
                    processData: false,
                    contentType: false
                }).done(function(result){
                    if (result.uuid){
                        self.uuid(result.uuid);
                        dz.processQueue();
                    }else{
                        die(result.error || result);
                    }
                }).fail(function(xhr, status){
                    ndmReportClientError({
                        phase: "init",
                        endpoint: "/task/new/init",
                        message: ndmAjaxFailMessage(xhr, status, ndmApi("/task/new/init")),
                        status: (xhr && xhr.status) || 0,
                        imagesCount: self.filesCount()
                    });
                    die("Cannot start task. Is the server available and are you connected to the internet?");
                });
            }else{
                die("No files selected");
            }
        } else if (this.mode() === 'url'){
            this.uploading(true);
            formData.append("zipurl", $("#zipurl").val());

            $.ajax(ndmApi("/task/new") + ndmTokenQs(), {
                type: "POST",
                data: formData,
                processData: false,
                contentType: false
            }).done(function(json){
                if (json.uuid){
                    taskList.add(new Task(json.uuid));
                    self.resetUpload();
                }else{
                    die(json.error || result);
                }
            }).fail(function(){
                die("Cannot start task. Is the server available and are you connected to the internet?");
            });
        }
    }

    Dropzone.autoDiscover = false;

    var dz = new Dropzone("div#images", {
        paramName: function(){ return "images"; },
        url : ndmApi("/task/new/upload/"),
        method: "PUT",
        parallelUploads: 4,
        uploadMultiple: false,
        acceptedFiles: "image/*,text/*,application/*,.las,.laz,video/*,.srt",
        autoProcessQueue: false,
        createImageThumbnails: false,
        previewTemplate: '<div style="display:none"></div>',
        clickable: true,
        dictDefaultMessage: "Drop files here or click to browse<br><span class=\"dz-hint\">Images, GCP, or other supported inputs.</span>",
        chunkSize: 2147483647,
        timeout: 0
    });

    (function() {
        dz.submitRequest = function(xhr, formData, files) {
            var f = files && files[0];
            if (f && ndmIsImageFile(f) && ndmDeselectedIds.has(ndmPhotoKey(f))) {
                var self = this;
                window.setTimeout(function() {
                    if (!f.upload) f.upload = { progress: 0, total: f.size, bytesSent: 0 };
                    f.upload.progress = 100;
                    f.upload.bytesSent = f.size;
                    f.upload.total = f.size;
                    self.emit("uploadprogress", f, 100, f.size);
                    f.status = Dropzone.SUCCESS;
                    self.emit("success", f, "", null);
                    self.emit("complete", f);
                }, 0);
                return;
            }
            xhr.send(f);
        };
    })();

    var DEFAULT_GPS_VIEW = { center: [20, 0], zoom: 2 };
    var ndmMapboxAccessToken = null;
    var MAPBOX_ATTR =
        '&copy; <a href="https://www.mapbox.com/about/maps/">Mapbox</a> ' +
        '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> ' +
        '<strong><a href="https://www.mapbox.com/map-feedback/" target="_blank" rel="noopener">Improve this map</a></strong>';
    var MAPBOX_SATELLITE_ATTR =
        '&copy; <a href="https://www.mapbox.com/about/maps/">Mapbox</a> ' +
        '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> ' +
        '&copy; <a href="https://www.maxar.com/" target="_blank" rel="noopener">Maxar</a> ' +
        '<strong><a href="https://www.mapbox.com/map-feedback/" target="_blank" rel="noopener">Improve this map</a></strong>';
    var ndmGpsMap = null;
    var ndmGpsMarkers = null;
    var gpsMapTimer = null;
    var rtkMapTimer = null;
    var ndmRtkXhr = null;
    var ndmRtkRequestSeq = 0;
    var ndmRtkSessionId = null;
    var ndmRtkActiveXhrs = [];
    var ndmRtkByFilename = Object.create(null);
    var ndmRtkSessionUpload = null;
    var ndmRtkAjaxOpts = { xhrFields: { withCredentials: true } };
    var ndmRtkEnabled = true;
    /** Blob URLs for map popup previews; revoked when markers refresh */
    var ndmGpsPreviewUrls = [];
    var ndmLastGpsResults = [];
    var ndmGpsPoints = [];
    var ndmMarkersById = Object.create(null);
    var ndmDeselectedIds = new Set();
    var ndmDeselectMode = false;
    var ndmPolygonDrawing = false;
    var ndmPolyVertices = [];
    var ndmDrawPolyline = null;
    var ndmBtnDeselectEl = null;
    var ndmBtnPolyEl = null;
    var ndmDeselectToolsAdded = false;
    var ndmOrthoPreviewMap = null;
    var ndmOrthoPreviewLayer = null;
    var ndmOrthoPreviewReturnFocus = null;
    var ndmOrthoPreviewProject = null;

    function ndmMapboxToken() {
        return (ndmMapboxAccessToken && String(ndmMapboxAccessToken).trim()) || "";
    }

    function ndmEnsureMapboxWordmark(map) {
        if (!map || !map.getContainer) return;
        var container = map.getContainer();
        if (!container || container.querySelector(".ndm-mapbox-wordmark")) return;
        var a = document.createElement("a");
        a.className = "ndm-mapbox-wordmark";
        a.href = "https://www.mapbox.com/about/maps/";
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        a.textContent = "Mapbox";
        a.setAttribute("aria-label", "Mapbox");
        container.appendChild(a);
    }

    // Credits stay in the control. The bar starts as an info button so it does not cover the map.
    function ndmApplyCollapsedAttribution(box) {
        if (!box || box.querySelector(".ndm-attr-toggle")) return;
        var credits = document.createElement("span");
        credits.className = "ndm-attr-credits";
        while (box.firstChild) credits.appendChild(box.firstChild);
        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "ndm-attr-toggle";
        btn.setAttribute("aria-expanded", "false");
        btn.setAttribute("aria-label", "Map credits");
        btn.textContent = "i";
        box.appendChild(credits);
        box.appendChild(btn);
        box.classList.add("ndm-attr-collapsed");
    }

    function ndmCollapseMapAttribution(map) {
        var ctrl = map && map.attributionControl;
        if (!ctrl || !ctrl._container || ctrl._ndmCollapsed) return;
        ctrl._ndmCollapsed = true;
        var box = ctrl._container;
        if (typeof ctrl._update === "function") {
            var orig = ctrl._update;
            ctrl._update = function() {
                orig.call(ctrl);
                ndmApplyCollapsedAttribution(box);
            };
        }
        box.addEventListener("click", function(ev) {
            var btn = ev.target && ev.target.closest ? ev.target.closest(".ndm-attr-toggle") : null;
            if (!btn || !box.contains(btn)) return;
            ev.preventDefault();
            ev.stopPropagation();
            var open = box.classList.contains("ndm-attr-collapsed");
            box.classList.toggle("ndm-attr-collapsed", !open);
            btn.setAttribute("aria-expanded", open ? "true" : "false");
        });
        ndmApplyCollapsedAttribution(box);
    }

    function ndmMapboxTileLayer(style, attribution) {
        return L.tileLayer(
            "https://api.mapbox.com/styles/v1/" + style + "/tiles/256/{z}/{x}/{y}@2x?access_token=" +
                encodeURIComponent(ndmMapboxToken()),
            {
                attribution: attribution,
                tileSize: 256,
                maxZoom: 22,
                maxNativeZoom: 22
            }
        );
    }

    // Tile layers above the basemaps. The layers control gives each basemap
    // its own z-index as it is added, so a plain overlay ends up underneath
    // whichever basemap is picked next.
    var NDM_OVERLAY_TILE_ZINDEX = 10;

    // Dark stays the default. Satellite Streets keeps road labels; Maxar is in that layer's credits.
    // onBaseChange runs after every basemap switch so the caller can put its
    // overlays back on top.
    function ndmAddMapboxBasemaps(map, onBaseChange) {
        if (!map || !ndmMapboxToken() || typeof L === "undefined") return false;
        var dark = ndmMapboxTileLayer("mapbox/dark-v11", MAPBOX_ATTR);
        var satellite = ndmMapboxTileLayer("mapbox/satellite-streets-v12", MAPBOX_SATELLITE_ATTR);
        dark.addTo(map);
        L.control.layers(
            { "Dark": dark, "Satellite": satellite },
            null,
            { position: "topleft", collapsed: true }
        ).addTo(map);
        ndmEnsureMapboxWordmark(map);
        if (typeof onBaseChange === "function") {
            map.on("baselayerchange", function() {
                onBaseChange(map);
            });
        }
        return true;
    }

    function ndmReapplyGpsOverlays() {
        if (!ndmGpsMap) return;
        if (ndmGpsMarkers) {
            if (ndmGpsMap.hasLayer(ndmGpsMarkers)) ndmGpsMap.removeLayer(ndmGpsMarkers);
            ndmGpsMarkers.addTo(ndmGpsMap);
        }
        if (ndmDrawPolyline && ndmDrawPolyline.bringToFront) ndmDrawPolyline.bringToFront();
    }

    function ndmReapplyOrthoPreviewOverlay() {
        if (!ndmOrthoPreviewMap || !ndmOrthoPreviewLayer) return;
        if (!ndmOrthoPreviewMap.hasLayer(ndmOrthoPreviewLayer)) ndmOrthoPreviewLayer.addTo(ndmOrthoPreviewMap);
        ndmOrthoPreviewLayer.setZIndex(NDM_OVERLAY_TILE_ZINDEX);
        ndmOrthoPreviewLayer.bringToFront();
    }

    function ndmSetMapGpsBasemapStatus() {
        var el = document.getElementById("mapGpsStatus");
        if (!el || !ndmGpsMap) return;
        if (!ndmMapboxToken()) {
            el.textContent = "Mapbox token not configured — GPS pins still work; basemap tiles will not load.";
            el.classList.remove("loading");
        }
    }

    function ndmPhotoKey(file) {
        if (!file) return "";
        return file.name + "\0" + String(file.size);
    }

    function revokeNdmGpsPreviewUrls() {
        ndmGpsPreviewUrls.forEach(function(u) {
            try {
                URL.revokeObjectURL(u);
            } catch (e) { /* ignore */ }
        });
        ndmGpsPreviewUrls = [];
    }

    /** Formats usually displayable in &lt;img&gt; (avoid broken icons for TIFF/HEIC in most browsers) */
    function ndmFileLikelyDisplayableInImgTag(file) {
        if (!file) return false;
        var t = (file.type || "").toLowerCase();
        if (t.indexOf("image/jpeg") === 0 || t.indexOf("image/jpg") === 0) return true;
        if (t === "image/png" || t === "image/webp" || t === "image/gif" || t === "image/avif") return true;
        return /\.(jpe?g|png|gif|webp|avif)$/i.test(file.name);
    }

    function setMapGpsStatus(text, loading) {
        var el = document.getElementById("mapGpsStatus");
        if (!el) return;
        el.textContent = text;
        if (loading) el.classList.add("loading");
        else el.classList.remove("loading");
    }

    function ndmIsImageFile(file) {
        if (file.type && file.type.indexOf("image/") === 0) return true;
        return /\.(jpe?g|png|tiff?|heic|heif|webp|avif)$/i.test(file.name);
    }

    function ndmPointInGpsPolygon(latlng, ring) {
        var x = latlng.lng;
        var y = latlng.lat;
        var inside = false;
        var i;
        var j;
        for (i = 0, j = ring.length - 1; i < ring.length; j = i++) {
            var xi = ring[i].lng;
            var yi = ring[i].lat;
            var xj = ring[j].lng;
            var yj = ring[j].lat;
            var denom = yj - yi;
            if (denom === 0) denom = 1e-12;
            var intersect = (yi > y) !== (yj > y) &&
                x < ((xj - xi) * (y - yi)) / denom + xi;
            if (intersect) inside = !inside;
        }
        return inside;
    }

    function ndmGpsMarkerIcon(selected) {
        var html = selected
            ? "<div class=\"map-pin map-pin--selected\"></div>"
            : "<div class=\"map-pin map-pin--deselected\"><span aria-hidden=\"true\">×</span></div>";
        return L.divIcon({
            className: "map-marker-wrap",
            html: html,
            iconSize: [26, 26],
            iconAnchor: [13, 13],
            popupAnchor: [0, -12]
        });
    }

    function ndmGpsPopupFullHtml(p) {
        var ex = ndmDeselectedIds.has(p.key);
        var incl = ex ? "<em>Excluded from processing</em>" : "<em>Included in processing</em>";
        return "<div class=\"map-popup\">" + (p._previewBlock || "") +
            "<strong>" + ndmEscapeHtml(p.file.name) + "</strong><br>" +
            "Lat " + ndmFormatCoord(p.lat) + ", Lng " + ndmFormatCoord(p.lng) + "<br>" +
            incl + "</div>";
    }

    function ndmSyncGpsMarkerPopups() {
        var k;
        for (k in ndmMarkersById) {
            if (!Object.prototype.hasOwnProperty.call(ndmMarkersById, k)) continue;
            var m = ndmMarkersById[k];
            var pt = m._photoPoint;
            if (!pt) continue;
            if (ndmDeselectMode) {
                m.unbindPopup();
            } else {
                m.bindPopup(ndmGpsPopupFullHtml(pt), { maxWidth: 320, className: "ndm-gps-popup" });
            }
        }
    }

    function ndmUpdateDeselectToolbarButtons() {
        if (ndmBtnDeselectEl) {
            ndmBtnDeselectEl.disabled = !ndmGpsPoints.length;
        }
        if (ndmBtnPolyEl) {
            ndmBtnPolyEl.disabled = !ndmDeselectMode || !ndmGpsPoints.length;
            if (ndmBtnPolyEl.disabled) ndmBtnPolyEl.classList.remove("active");
        }
    }

    function ndmEndPolygonDraw(apply) {
        var polygonBanner = document.getElementById("ndmPolygonBanner");
        ndmPolygonDrawing = false;
        if (polygonBanner) polygonBanner.hidden = true;
        if (ndmGpsMap) ndmGpsMap.doubleClickZoom.enable();
        if (ndmBtnPolyEl) ndmBtnPolyEl.classList.remove("active");
        if (ndmDrawPolyline && ndmGpsMap) {
            ndmGpsMap.removeLayer(ndmDrawPolyline);
            ndmDrawPolyline = null;
        }
        if (apply && ndmPolyVertices.length >= 3) {
            ndmGpsPoints.forEach(function(p) {
                if (ndmPointInGpsPolygon(L.latLng(p.lat, p.lng), ndmPolyVertices)) {
                    ndmDeselectedIds.add(p.key);
                }
            });
            ndmRefreshAllGpsMarkerIcons();
            renderNdmFileRows(ndmLastGpsResults);
        }
        ndmPolyVertices = [];
        ndmUpdateDeselectToolbarButtons();
    }

    function ndmStartPolygonDraw() {
        var polygonBanner = document.getElementById("ndmPolygonBanner");
        if (!ndmDeselectMode || !ndmGpsPoints.length || !ndmGpsMap) return;
        ndmPolygonDrawing = true;
        ndmPolyVertices = [];
        if (ndmDrawPolyline) {
            ndmGpsMap.removeLayer(ndmDrawPolyline);
            ndmDrawPolyline = null;
        }
        ndmDrawPolyline = L.polyline([], { color: "#ff6b6b", weight: 2, dashArray: "6 8" }).addTo(ndmGpsMap);
        if (polygonBanner) polygonBanner.hidden = false;
        ndmGpsMap.doubleClickZoom.disable();
        if (ndmBtnPolyEl) ndmBtnPolyEl.classList.add("active");
    }

    function ndmOnMapGpsClickPolygon(e) {
        if (!ndmPolygonDrawing) return;
        ndmPolyVertices.push(e.latlng);
        ndmDrawPolyline.setLatLngs(ndmPolyVertices);
    }

    function ndmSetDeselectMode(on) {
        ndmDeselectMode = !!on;
        if (!ndmDeselectMode) {
            ndmEndPolygonDraw(false);
        }
        if (ndmBtnDeselectEl) {
            ndmBtnDeselectEl.classList.toggle("active", ndmDeselectMode);
            ndmBtnDeselectEl.setAttribute("aria-pressed", ndmDeselectMode ? "true" : "false");
        }
        var mapEl = document.getElementById("mapGps");
        if (mapEl) mapEl.classList.toggle("deselect-mode", ndmDeselectMode);
        ndmSyncGpsMarkerPopups();
        ndmUpdateDeselectToolbarButtons();
    }

    function ndmToggleGpsDeselectKey(key) {
        if (ndmDeselectedIds.has(key)) ndmDeselectedIds.delete(key);
        else ndmDeselectedIds.add(key);
        var m = ndmMarkersById[key];
        if (m) m.setIcon(ndmGpsMarkerIcon(!ndmDeselectedIds.has(key)));
        renderNdmFileRows(ndmLastGpsResults);
    }

    function ndmRefreshAllGpsMarkerIcons() {
        var k;
        for (k in ndmMarkersById) {
            if (!Object.prototype.hasOwnProperty.call(ndmMarkersById, k)) continue;
            ndmMarkersById[k].setIcon(ndmGpsMarkerIcon(!ndmDeselectedIds.has(k)));
        }
    }

    function initNdmGpsMap() {
        if (ndmGpsMap || typeof L === "undefined" || !document.getElementById("mapGps")) return;
        ndmGpsMap = L.map("mapGps", { scrollWheelZoom: true }).setView(DEFAULT_GPS_VIEW.center, DEFAULT_GPS_VIEW.zoom);
        if (!ndmAddMapboxBasemaps(ndmGpsMap, ndmReapplyGpsOverlays)) ndmSetMapGpsBasemapStatus();
        ndmCollapseMapAttribution(ndmGpsMap);
        ndmGpsMarkers = L.layerGroup().addTo(ndmGpsMap);
        $(window).on("resize.ndmGps", function() {
            if (ndmGpsMap) ndmGpsMap.invalidateSize();
        });
        ndmGpsMap.on("click", ndmOnMapGpsClickPolygon);

        var polyDone = document.getElementById("ndmPolyDone");
        var polyCancel = document.getElementById("ndmPolyCancel");
        if (polyDone) {
            polyDone.addEventListener("click", function() {
                if (!ndmPolygonDrawing) return;
                if (ndmPolyVertices.length < 3) {
                    window.alert("Add at least three corners before finishing the area.");
                    return;
                }
                ndmEndPolygonDraw(true);
            });
        }
        if (polyCancel) {
            polyCancel.addEventListener("click", function() {
                ndmEndPolygonDraw(false);
            });
        }

        if (!ndmDeselectToolsAdded) {
            ndmDeselectToolsAdded = true;
            var ICON_DESELECT = "<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" aria-hidden=\"true\"><circle cx=\"12\" cy=\"12\" r=\"10\"/><path d=\"M4.93 4.93l14.14 14.14\"/></svg>";
            var ICON_POLYGON = "<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linejoin=\"round\" aria-hidden=\"true\"><path d=\"M12 3l7 4v10l-7 4-7-4V7l7-4z\"/></svg>";
            var DeselectTools = L.Control.extend({
                options: { position: "topright" },
                onAdd: function() {
                    var el = L.DomUtil.create("div", "map-deselect-control leaflet-control");
                    L.DomEvent.disableClickPropagation(el);
                    L.DomEvent.disableScrollPropagation(el);
                    ndmBtnDeselectEl = L.DomUtil.create("button", "", el);
                    ndmBtnDeselectEl.type = "button";
                    ndmBtnDeselectEl.title = "Deselect mode — click photos or draw an area to exclude from processing";
                    ndmBtnDeselectEl.setAttribute("aria-label", "Toggle deselect mode");
                    ndmBtnDeselectEl.setAttribute("aria-pressed", "false");
                    ndmBtnDeselectEl.innerHTML = ICON_DESELECT;
                    ndmBtnPolyEl = L.DomUtil.create("button", "", el);
                    ndmBtnPolyEl.type = "button";
                    ndmBtnPolyEl.title = "Draw polygon — exclude every photo inside the shape";
                    ndmBtnPolyEl.setAttribute("aria-label", "Draw exclusion polygon");
                    ndmBtnPolyEl.disabled = true;
                    ndmBtnPolyEl.innerHTML = ICON_POLYGON;
                    L.DomEvent.on(ndmBtnDeselectEl, "click", function(ev) {
                        L.DomEvent.stopPropagation(ev);
                        if (!ndmGpsPoints.length) return;
                        ndmSetDeselectMode(!ndmDeselectMode);
                    });
                    L.DomEvent.on(ndmBtnPolyEl, "click", function(ev) {
                        L.DomEvent.stopPropagation(ev);
                        if (!ndmDeselectMode || !ndmGpsPoints.length) return;
                        if (ndmPolygonDrawing) ndmEndPolygonDraw(false);
                        else ndmStartPolygonDraw();
                    });
                    return el;
                }
            });
            ndmGpsMap.addControl(new DeselectTools());
            ndmUpdateDeselectToolbarButtons();
        }
    }

    function ndmEscapeHtml(s) {
        var div = document.createElement("div");
        div.textContent = s;
        return div.innerHTML;
    }

    function ndmFormatCoord(n) {
        return (typeof n === "number" && !isNaN(n)) ? n.toFixed(6) : "—";
    }

    function ndmRtkQualityClass(quality) {
        if (quality === "PASS") return "rtk-pass";
        if (quality === "WARN") return "rtk-warn";
        if (quality === "FAIL") return "rtk-fail";
        return "";
    }

    function ndmRtkLabelForRecord(rec) {
        if (!rec) return "RTK pending";
        if (rec.quality === "PASS") return "RTK " + (rec.rtk_solution || "PASS");
        return "RTK " + (rec.quality || "?") + " — " + (rec.rtk_solution || "unknown");
    }

    function setNdmRtkBadge(text, kind) {
        var badge = document.getElementById("ndmRtkBadge");
        if (!badge) return;
        badge.textContent = text;
        badge.className = "ndm-rtk-badge ndm-rtk-badge--" + (kind || "pending");
    }

    function setNdmRtkPanelVisible(visible) {
        var panel = document.getElementById("ndmRtkPanel");
        if (panel) panel.hidden = !visible;
    }

    function setNdmRtkLoading(loading) {
        var overlay = document.getElementById("ndmRtkLoading");
        var panel = document.getElementById("ndmRtkPanel");
        var status = document.getElementById("ndmRtkStatus");
        if (overlay) overlay.hidden = !loading;
        if (panel) panel.classList.toggle("ndm-rtk-panel--loading", !!loading);
        if (status) status.classList.toggle("loading", !!loading);
    }

    function abortNdmRtkWork() {
        ndmRtkActiveXhrs.forEach(function(x) {
            if (x && x.abort) {
                try { x.abort(); } catch (e) { /* ignore */ }
            }
        });
        ndmRtkActiveXhrs = [];
        if (ndmRtkXhr && ndmRtkXhr.abort) {
            try { ndmRtkXhr.abort(); } catch (e) { /* ignore */ }
        }
        ndmRtkXhr = null;
    }

    function destroyNdmRtkSession() {
        if (!ndmRtkSessionId) return;
        var sid = ndmRtkSessionId;
        ndmRtkSessionId = null;
        $.ajax($.extend({
            url: ndmApi("/rtk/session/" + sid) + ndmTokenQs(),
            type: "DELETE"
        }, ndmRtkAjaxOpts));
    }

    function trackNdmRtkXhr(xhr) {
        ndmRtkActiveXhrs.push(xhr);
        xhr.always(function() {
            var i = ndmRtkActiveXhrs.indexOf(xhr);
            if (i >= 0) ndmRtkActiveXhrs.splice(i, 1);
        });
        return xhr;
    }

    function clearNdmRtkState() {
        clearTimeout(rtkMapTimer);
        abortNdmRtkWork();
        destroyNdmRtkSession();
        ndmRtkByFilename = Object.create(null);
        var banner = document.getElementById("ndmRtkBanner");
        var stats = document.getElementById("ndmRtkStats");
        var details = document.getElementById("ndmRtkDetails");
        var flagged = document.getElementById("ndmRtkFlagged");
        var report = document.getElementById("ndmRtkReport");
        setNdmRtkPanelVisible(ndmRtkEnabled);
        if (banner) { banner.hidden = true; banner.textContent = ""; banner.className = "ndm-rtk-banner"; }
        if (stats) { stats.hidden = true; stats.innerHTML = ""; }
        if (details) details.hidden = true;
        if (flagged) flagged.innerHTML = "";
        if (report) report.textContent = "";
        setNdmRtkLoading(false);
        setNdmRtkStatus("Add DJI images in the drop zone to analyze RTK metadata automatically.");
        setNdmRtkBadge("Pending", "pending");
    }

    function setNdmRtkStatus(text) {
        var el = document.getElementById("ndmRtkStatus");
        if (el) el.textContent = text;
    }

    function updateNdmRtkUi(payload) {
        var panel = document.getElementById("ndmRtkPanel");
        var banner = document.getElementById("ndmRtkBanner");
        var stats = document.getElementById("ndmRtkStats");
        var details = document.getElementById("ndmRtkDetails");
        var flaggedEl = document.getElementById("ndmRtkFlagged");
        var reportEl = document.getElementById("ndmRtkReport");
        if (!panel) return;

        setNdmRtkLoading(false);
        setNdmRtkPanelVisible(true);
        var summary = payload.summary || {};
        var q = summary.quality || {};
        var severity = payload.severity || "ok";

        if (severity === "error") {
            setNdmRtkBadge("Issues found", "error");
        } else if (severity === "warn") {
            setNdmRtkBadge("Review recommended", "warn");
        } else {
            setNdmRtkBadge("All clear", "ok");
        }

        setNdmRtkStatus(payload.message || "RTK analysis complete.");

        if (banner) {
            if (payload.hasDiscrepancies) {
                banner.hidden = false;
                banner.textContent = payload.message || "RTK quality issues detected.";
                banner.className = "ndm-rtk-banner ndm-rtk-banner--" + (severity === "error" ? "error" : "warn");
            } else {
                banner.hidden = true;
                banner.textContent = "";
            }
        }

        if (stats) {
            stats.hidden = false;
            stats.innerHTML =
                "<span class=\"ndm-rtk-stat\"><strong>Images:</strong> " + (summary.total || 0) + "</span>" +
                "<span class=\"ndm-rtk-stat\"><strong>RTK fixed:</strong> " + (summary.fixed_pct != null ? summary.fixed_pct : "—") + "%</span>" +
                "<span class=\"ndm-rtk-stat\"><strong>PASS:</strong> " + (q.PASS || 0) + "</span>" +
                "<span class=\"ndm-rtk-stat\"><strong>WARN:</strong> " + (q.WARN || 0) + "</span>" +
                "<span class=\"ndm-rtk-stat\"><strong>FAIL:</strong> " + (q.FAIL || 0) + "</span>";
        }

        if (details && flaggedEl && reportEl) {
            var flagged = summary.flagged || [];
            flaggedEl.innerHTML = "";
            flagged.forEach(function(item) {
                var li = document.createElement("li");
                if (item.quality === "FAIL") li.classList.add("ndm-rtk-flagged--fail");
                var name = document.createElement("span");
                name.className = "name";
                name.textContent = item.filename;
                var issues = document.createElement("span");
                issues.className = "issues";
                issues.textContent = item.issues || item.rtk_solution || "";
                li.appendChild(name);
                li.appendChild(issues);
                flaggedEl.appendChild(li);
            });
            reportEl.textContent = payload.reportText || "";
            details.hidden = !(flagged.length || payload.reportText);
        }

        renderNdmFileRows(ndmLastGpsResults);
    }

    function uploadNdmRtkSessionFiles(sessionId, files, seq) {
        var def = $.Deferred();
        var uploaded = 0;
        var idx = 0;
        var active = 0;
        var concurrency = 4;
        var failed = null;

        function uploadOne(file) {
            var fd = new FormData();
            fd.append("images", file, file.name);
            return trackNdmRtkXhr($.ajax($.extend({
                url: ndmApi("/rtk/session/" + sessionId + "/upload") + ndmTokenQs(),
                type: "POST",
                data: fd,
                processData: false,
                contentType: false,
                timeout: 120000
            }, ndmRtkAjaxOpts)));
        }

        function pump() {
            if (failed || seq !== ndmRtkRequestSeq) {
                if (!failed) failed = { aborted: true };
                if (def.state() === "pending") def.reject(failed);
                return;
            }
            while (active < concurrency && idx < files.length) {
                var file = files[idx++];
                active++;
                uploadOne(file).done(function() {
                    active--;
                    uploaded++;
                    setNdmRtkStatus("Uploading " + uploaded + " / " + files.length + " for RTK analysis…");
                    if (uploaded >= files.length) {
                        def.resolve();
                    } else {
                        pump();
                    }
                }).fail(function(xhr, status) {
                    if (!failed) {
                        failed = {
                            xhr: xhr,
                            status: status,
                            url: ndmApi("/rtk/session/" + sessionId + "/upload")
                        };
                    }
                    active--;
                    if (def.state() === "pending") def.reject(failed);
                });
            }
        }

        if (!files.length) {
            def.resolve();
        } else {
            pump();
        }
        return def.promise();
    }

    function applyNdmRtkAnalysisResult(result, seq) {
        if (seq !== ndmRtkRequestSeq) return;
        setNdmRtkLoading(false);
        if (result.error) {
            setNdmRtkBadge("Unavailable", "pending");
            setNdmRtkStatus(result.error);
            return;
        }
        ndmRtkByFilename = Object.create(null);
        (result.records || []).forEach(function(rec) {
            ndmRtkByFilename[rec.filename] = rec;
        });
        updateNdmRtkUi(result);
    }

    function refreshRtkLegacyFromDropzone(files, seq) {
        setNdmRtkStatus("Uploading " + files.length + " image(s) for RTK analysis…");
        var formData = new FormData();
        files.forEach(function(f) {
            formData.append("images", f, f.name);
        });
        var analyzeUrl = ndmApi("/rtk/analyze");
        ndmRtkXhr = trackNdmRtkXhr($.ajax($.extend({
            url: analyzeUrl + ndmTokenQs(),
            type: "POST",
            data: formData,
            processData: false,
            contentType: false,
            timeout: 600000
        }, ndmRtkAjaxOpts))).done(function(result) {
            applyNdmRtkAnalysisResult(result, seq);
        }).fail(function(xhr, status) {
            if (seq !== ndmRtkRequestSeq || status === "abort") return;
            setNdmRtkLoading(false);
            setNdmRtkBadge("Error", "pending");
            setNdmRtkStatus(ndmAjaxFailMessage(xhr, status, analyzeUrl));
        });
    }

    function refreshRtkSessionFromDropzone(files, seq) {
        var analyzeUrl = "";

        ndmRtkXhr = trackNdmRtkXhr($.ajax($.extend({
            url: ndmApi("/rtk/session") + ndmTokenQs(),
            type: "POST"
        }, ndmRtkAjaxOpts))).done(function(sessionResp) {
            if (seq !== ndmRtkRequestSeq) return;
            if (sessionResp.error) {
                setNdmRtkLoading(false);
                setNdmRtkBadge("Unavailable", "pending");
                setNdmRtkStatus(sessionResp.error);
                return;
            }

            var sessionId = sessionResp.sessionId;
            ndmRtkSessionId = sessionId;
            analyzeUrl = ndmApi("/rtk/session/" + sessionId + "/analyze");

            uploadNdmRtkSessionFiles(sessionId, files, seq).done(function() {
                if (seq !== ndmRtkRequestSeq) return;
                setNdmRtkStatus("Running RTK analysis…");

                ndmRtkXhr = trackNdmRtkXhr($.ajax($.extend({
                    url: analyzeUrl + ndmTokenQs(),
                    type: "POST",
                    timeout: 600000
                }, ndmRtkAjaxOpts))).done(function(result) {
                    if (seq !== ndmRtkRequestSeq) return;
                    ndmRtkSessionId = null;
                    applyNdmRtkAnalysisResult(result, seq);
                }).fail(function(xhr, status) {
                    if (seq !== ndmRtkRequestSeq || status === "abort") return;
                    setNdmRtkLoading(false);
                    setNdmRtkBadge("Error", "pending");
                    setNdmRtkStatus(ndmAjaxFailMessage(xhr, status, analyzeUrl));
                });
            }).fail(function(err) {
                if (seq !== ndmRtkRequestSeq || (err && err.aborted)) return;
                setNdmRtkLoading(false);
                setNdmRtkBadge("Error", "pending");
                var failUrl = (err && err.url) || ndmApi("/rtk/session");
                setNdmRtkStatus(ndmAjaxFailMessage(err && err.xhr, err && err.status, failUrl));
            });
        }).fail(function(xhr, status) {
            if (seq !== ndmRtkRequestSeq || status === "abort") return;
            if (xhr && xhr.status === 404) {
                ndmRtkSessionUpload = false;
                refreshRtkLegacyFromDropzone(files, seq);
                return;
            }
            setNdmRtkLoading(false);
            setNdmRtkBadge("Error", "pending");
            setNdmRtkStatus(ndmAjaxFailMessage(xhr, status, ndmApi("/rtk/session")));
        });
    }

    function refreshRtkFromDropzone() {
        var files = (dz.files || []).filter(ndmIsImageFile);
        if (!ndmRtkEnabled) {
            setNdmRtkPanelVisible(false);
            if (!files.length) {
                clearNdmRtkState();
            } else {
                setNdmRtkPanelVisible(true);
                setNdmRtkBadge("Unavailable", "pending");
            }
            return;
        }

        setNdmRtkPanelVisible(true);
        if (app && app.uploading && app.uploading()) {
            return;
        }

        if (!files.length) {
            clearNdmRtkState();
            return;
        }

        abortNdmRtkWork();
        destroyNdmRtkSession();

        setNdmRtkBadge("Analyzing…", "busy");
        setNdmRtkLoading(true);

        var seq = ++ndmRtkRequestSeq;
        if (ndmRtkSessionUpload === false) {
            refreshRtkLegacyFromDropzone(files, seq);
            return;
        }
        refreshRtkSessionFromDropzone(files, seq);
    }

    function scheduleRtkFromDropzone() {
        clearTimeout(rtkMapTimer);
        rtkMapTimer = setTimeout(refreshRtkFromDropzone, 700);
    }

    function renderNdmFileRows(results) {
        var panel = document.getElementById("ndmFilePanel");
        var list = document.getElementById("ndmFileList");
        if (!panel || !list) return;
        list.innerHTML = "";

        if (!results.length) {
            panel.hidden = true;
            return;
        }
        panel.hidden = false;

        results.forEach(function(r) {
            var li = document.createElement("li");
            var hasGps = r.lat != null && r.lng != null;
            var key = ndmPhotoKey(r.file);
            if (hasGps && ndmDeselectedIds.has(key)) li.classList.add("excluded");

            var rtkRec = ndmRtkByFilename[r.file.name];
            if (rtkRec && rtkRec.quality) {
                var rtkClass = ndmRtkQualityClass(rtkRec.quality);
                if (rtkClass) li.classList.add(rtkClass);
            }

            var name = document.createElement("span");
            name.className = "name";
            name.textContent = r.file.name;

            var meta = document.createElement("span");
            meta.className = "meta";
            meta.textContent = (r.file.size / (1024 * 1024)).toFixed(2) + " MB";

            var gps = document.createElement("span");
            gps.className = "gps";
            if (hasGps) {
                gps.classList.add("has");
                gps.textContent = "GPS " + ndmFormatCoord(r.lat) + ", " + ndmFormatCoord(r.lng);
            } else {
                gps.classList.add("missing");
                gps.textContent = r.error ? ("Could not read GPS (" + r.error + ")") : "No GPS in EXIF";
            }

            li.appendChild(name);
            li.appendChild(meta);
            li.appendChild(gps);

            var rtk = document.createElement("span");
            rtk.className = "rtk";
            if (rtkRec) {
                rtk.classList.add(rtkRec.quality === "PASS" ? "has-pass" : (rtkRec.quality === "WARN" ? "has-warn" : "has-fail"));
                rtk.textContent = ndmRtkLabelForRecord(rtkRec);
            } else if (ndmRtkEnabled && (dz.files || []).filter(ndmIsImageFile).length) {
                rtk.classList.add("missing");
                rtk.textContent = "RTK pending";
            }
            if (rtk.textContent) li.appendChild(rtk);

            if (hasGps) {
                var proc = document.createElement("span");
                proc.className = "proc " + (ndmDeselectedIds.has(key) ? "out" : "in");
                proc.textContent = ndmDeselectedIds.has(key) ? "Excluded from job" : "Included in job";
                li.appendChild(proc);
            }

            list.appendChild(li);
        });
    }

    function readGpsForNdmFile(file) {
        if (typeof exifr === "undefined") {
            return Promise.resolve({ file: file, lat: null, lng: null, error: "exifr not loaded" });
        }
        return exifr.gps(file).then(function(gps) {
            if (gps && typeof gps.latitude === "number" && typeof gps.longitude === "number") {
                return { file: file, lat: gps.latitude, lng: gps.longitude };
            }
            return { file: file, lat: null, lng: null };
        }).catch(function(err) {
            return { file: file, lat: null, lng: null, error: (err && err.message) ? err.message : "parse error" };
        });
    }

    function updateNdmGpsMap(points) {
        initNdmGpsMap();
        if (!ndmGpsMap || !ndmGpsMarkers) return;
        ndmEndPolygonDraw(false);
        revokeNdmGpsPreviewUrls();
        ndmGpsMarkers.clearLayers();
        ndmMarkersById = Object.create(null);
        ndmDeselectedIds.clear();
        ndmGpsPoints = !points.length ? [] : points.map(function(r) {
            return {
                key: ndmPhotoKey(r.file),
                file: r.file,
                lat: r.lat,
                lng: r.lng,
                _previewBlock: ""
            };
        });
        ndmSetDeselectMode(false);

        if (!ndmGpsPoints.length) {
            ndmGpsMap.setView(DEFAULT_GPS_VIEW.center, DEFAULT_GPS_VIEW.zoom);
            ndmUpdateDeselectToolbarButtons();
            renderNdmFileRows(ndmLastGpsResults);
            setTimeout(function() { if (ndmGpsMap) ndmGpsMap.invalidateSize(); }, 100);
            return;
        }

        ndmGpsPoints.forEach(function(p) {
            p._previewBlock = "";
            if (p.file && ndmIsImageFile(p.file) && ndmFileLikelyDisplayableInImgTag(p.file) && typeof URL !== "undefined" && URL.createObjectURL) {
                try {
                    var blobUrl = URL.createObjectURL(p.file);
                    ndmGpsPreviewUrls.push(blobUrl);
                    p._previewBlock =
                        "<div class=\"map-popup-preview-wrap\"><img class=\"map-popup-preview\" src=\"" +
                        blobUrl + "\" alt=\"Preview: " + ndmEscapeHtml(p.file.name) + "\"></div>";
                } catch (e) {
                    p._previewBlock = "";
                }
            } else if (p.file && ndmIsImageFile(p.file)) {
                p._previewBlock = "<p class=\"map-popup-preview-note\">Preview not shown for this format (open the file locally to view).</p>";
            }
        });

        var latlngs = ndmGpsPoints.map(function(p) { return [p.lat, p.lng]; });
        ndmGpsPoints.forEach(function(p) {
            var selected = !ndmDeselectedIds.has(p.key);
            var m = L.marker([p.lat, p.lng], { icon: ndmGpsMarkerIcon(selected) });
            m._photoKey = p.key;
            m._photoPoint = p;
            m.bindPopup(ndmGpsPopupFullHtml(p), { maxWidth: 320, className: "ndm-gps-popup" });
            m.on("click", function() {
                if (!ndmDeselectMode) return;
                m.closePopup();
                ndmToggleGpsDeselectKey(p.key);
            });
            ndmGpsMarkers.addLayer(m);
            ndmMarkersById[p.key] = m;
        });

        if (latlngs.length === 1) {
            ndmGpsMap.setView(latlngs[0], 17);
        } else {
            ndmGpsMap.fitBounds(L.latLngBounds(latlngs), { padding: [40, 40], maxZoom: 18 });
        }
        ndmUpdateDeselectToolbarButtons();
        renderNdmFileRows(ndmLastGpsResults);
        setTimeout(function() { if (ndmGpsMap) ndmGpsMap.invalidateSize(); }, 100);
    }

    function refreshGpsFromDropzone() {
        initNdmGpsMap();
        var files = (dz.files || []).filter(ndmIsImageFile);
        if (!files.length) {
            ndmLastGpsResults = [];
            updateNdmGpsMap([]);
            renderNdmFileRows([]);
            setMapGpsStatus("Add images in the drop zone to read GPS from EXIF.", false);
            return;
        }
        setMapGpsStatus("Reading GPS from EXIF…", true);
        Promise.all(files.map(readGpsForNdmFile)).then(function(results) {
            ndmLastGpsResults = results;
            var withGps = results.filter(function(r) { return r.lat != null && r.lng != null; });
            updateNdmGpsMap(withGps);
            if (typeof exifr === "undefined") {
                setMapGpsStatus("GPS preview unavailable (exifr failed to load).", false);
            } else if (!withGps.length) {
                setMapGpsStatus("No GPS tags found in " + files.length + " image(s).", false);
            } else if (withGps.length < files.length) {
                setMapGpsStatus(withGps.length + " of " + files.length + " images have GPS — use the map tools to exclude any from the job.", false);
            } else {
                setMapGpsStatus(withGps.length + " images on the map. Toggle deselect mode to exclude photos by click or polygon.", false);
            }
        });
    }

    function scheduleGpsFromDropzone() {
        clearTimeout(gpsMapTimer);
        gpsMapTimer = setTimeout(refreshGpsFromDropzone, 220);
    }

    function ndmSyncDropzoneFileState() {
        app.filesCount((dz.files || []).length);
        scheduleGpsFromDropzone();
        scheduleRtkFromDropzone();
    }

    dz.on("processing", function(file){
        this.options.method = "PUT";
        this.options.url = ndmApi("/task/new/upload/" + app.uuid() + "/" + encodeURIComponent(file.name)) + ndmTokenQs();
        file._ndmBodySent = false;
        file._ndmStallSent = 0;
        file._ndmStallAt = Date.now();
        app.fileUploadStatus.set(file.name, 0);
    })
    .on("error", function(file, message, xhr){
        // abort() can emit error with status 0. The stall watchdog already
        // requeued or failed the file; status 0 here would stop every upload.
        if (file._ndmStallHandled) {
            file._ndmStallHandled = false;
            return;
        }
        if (xhr && xhr.responseJSON && xhr.responseJSON.noRetry) {
            app.error(message || xhr.responseJSON.error || "Upload failed.");
            app.uploading(false);
            return;
        }
        if (xhr && (xhr.status === 401 || xhr.status === 403 || xhr.status === 404)) {
            app.error(ndmAjaxFailMessage(xhr, "error", dz.options.url || ndmApi("/task/new/upload/")));
            app.uploading(false);
            ndmReportClientError({
                phase: "upload",
                taskId: app.uuid(),
                endpoint: "/task/new/upload",
                message: String(message || "Upload failed"),
                status: xhr.status,
                imagesCount: app.filesCount()
            });
            return;
        }
        ndmFailUploadAttempt(file, "Upload of " + file.name + " failed, retrying...");
    })
    .on("uploadprogress", function(file, progress){
        file._ndmStallSent = (file.upload && file.upload.bytesSent) || 0;
        file._ndmStallAt = Date.now();
        app.fileUploadStatus.set(file.name, progress);
    })
    .on("addedfile", function() {
        ndmSyncDropzoneFileState();
    })
    .on("addedfiles", function() {
        ndmSyncDropzoneFileState();
    })
    .on("complete", function(file){
        if (file.status === "success"){
            app.uploadedFiles(app.uploadedFiles() + 1);
        }
        app.fileUploadStatus.remove(file.name);
        dz.processQueue();
    })
    .on("queuecomplete", function(files){
        var uuid = app.uuid();
        if (!uuid) return;
        if ((dz.files || []).some(function(f){ return f.status === "ndm-backoff"; })) return;

        // queuecomplete fires whenever the queue drains, including when files ended
        // in ERROR. Committing here would quietly process a short dataset.
        var errored = (dz.files || []).filter(function(f){ return f.status === Dropzone.ERROR; });
        if (errored.length){
            app.uploading(false);
            app.failedUploads(errored.length);
            app.error(errored.length + " of " + (dz.files || []).length +
                      " file(s) failed to upload. The task has not been started — retry the failed files, " +
                      "or remove them if you meant to leave them out.");
            return;
        }

        ndmVerifyUploadsThenCommit(uuid);
    })
    .on("reset", function(){
        app.filesCount(0);
        scheduleGpsFromDropzone();
        scheduleRtkFromDropzone();
    })
    .on("removedfile", function(){
        scheduleGpsFromDropzone();
        scheduleRtkFromDropzone();
    });

    // Dropzone never hears xhr.abort(). While bytes are still leaving, 20s
    // of silence aborts the request. Once the body is out, wait 45s for the
    // reply — bytesSent stops growing as soon as the photo has been sent.
    setInterval(function() {
        if (!dz.getUploadingFiles) return;
        var now = Date.now();
        var stalled = false;
        dz.getUploadingFiles().forEach(function(file) {
            var sent = (file.upload && file.upload.bytesSent) || 0;
            var total = (file.upload && file.upload.total) || file.size || 0;
            if (!file._ndmBodySent && total > 0 && sent >= total) {
                file._ndmBodySent = true;
                file._ndmStallSent = sent;
                file._ndmStallAt = now;
                return;
            }
            if (file._ndmStallSent !== sent) {
                file._ndmStallSent = sent;
                file._ndmStallAt = now;
                return;
            }
            if (!file._ndmStallAt) file._ndmStallAt = now;
            var limit = file._ndmBodySent ? NDM_UPLOAD_REPLY_MS : NDM_UPLOAD_SEND_STALL_MS;
            if (now - file._ndmStallAt < limit) return;
            file._ndmStallHandled = true;
            if (file.xhr && file.xhr.readyState !== 4) file.xhr.abort();
            ndmFailUploadAttempt(file, "Upload of " + file.name + " stalled, retrying…");
            stalled = true;
        });
        if (stalled) dz.processQueue();
    }, 2000);

    setTimeout(scheduleGpsFromDropzone, 400);

    $.ajax($.extend({
        url: ndmApi("/rtk/status") + ndmTokenQs(),
        type: "GET",
        dataType: "json"
    }, ndmRtkAjaxOpts)).done(function(st) {
        ndmRtkEnabled = !!(st && st.enabled && st.available);
        if (st && st.sessionUpload === false) {
            ndmRtkSessionUpload = false;
        } else if (st && st.sessionUpload === true) {
            ndmRtkSessionUpload = true;
        }
        setNdmRtkPanelVisible(ndmRtkEnabled);
        if (!ndmRtkEnabled && st && st.reason) {
            setNdmRtkStatus("RTK preview unavailable: " + st.reason);
        }
    }).fail(function(xhr, status) {
        if (xhr && xhr.status === 404) {
            ndmRtkSessionUpload = false;
        }
    }).always(function() {
        scheduleRtkFromDropzone();
    });

    app = new App();
    var appRoot = document.getElementById("app");
    if (appRoot) {
        ko.applyBindings(app, appRoot);
    }

    ndmRefreshPendingUploads();

    window.addEventListener("error", function(e){
        ndmReportClientError({
            source: "window.onerror",
            message: (e && e.message) || "unknown error",
            // Generated code (knockout binding expressions, eval) is attributed
            // to the document at line 1, so filename on its own can point
            // nowhere useful. The stack is what names the actual frame.
            endpoint: (e && e.filename) ? String(e.filename) + ":" + e.lineno : null,
            stack: (e && e.error && e.error.stack) || null,
            taskId: app.uuid() || null
        });
    });

    window.addEventListener("unhandledrejection", function(e){
        var reason = e && e.reason;
        ndmReportClientError({
            source: "unhandledrejection",
            message: (reason && (reason.message || reason)) || "unknown rejection",
            stack: (reason && reason.stack) || null,
            taskId: app.uuid() || null
        });
    });

    $.get(ndmApi("/auth/bootstrap")).done(function (d) {
        if (d.oauth && d.signedIn) {
            var bar = document.getElementById("ndmOAuthBar");
            if (bar) bar.hidden = false;
            if (d.user && d.user.email) {
                ndmSignedInEmail = d.user.email;
                var who = document.getElementById("ndmSignedInAs");
                if (who) {
                    who.textContent = d.user.email;
                    who.hidden = false;
                }
                ndmProjectsRerenderIfLoaded();
            }
        }
        if (d.gcsUpload) {
            ndmGcsApplyStatus(d.gcsUpload);
        }
        if (d.maps && d.maps.mapboxAccessToken) {
            ndmMapboxAccessToken = d.maps.mapboxAccessToken;
        }
        ndmFeedbackApplyStatus(d.feedback);
    });

    function hoursMinutesSecs(t) {
        var ch = 60 * 60 * 1000,
            cm = 60 * 1000,
            h = Math.floor(t / ch),
            m = Math.floor((t - h * ch) / cm),
            s = Math.round((t - h * ch - m * cm) / 1000),
            pad = function(n) { return n < 10 ? '0' + n : n; };
        if (s === 60) {
            m++;
            s = 0;
        }
        if (m === 60) {
            h++;
            m = 0;
        }
        return [pad(h), pad(m), pad(s)].join(':');
    }

    function TaskList() {
        var self = this;
        var url = ndmApi("/task/list") + ndmTokenQs();
        this.error = ko.observable("");
        this.listLoading = ko.observable(true);
        this.listLoadingSlow = ko.observable(false);
        this.tasks = ko.observableArray();

        var listSlowTimer = setTimeout(function() {
            if (self.listLoading()) self.listLoadingSlow(true);
        }, 280);

        $.ajax({ url: url, method: "GET", dataType: "json" })
            .done(function(tasksJson) {
                if (tasksJson.error){
                    self.error(tasksJson.error);
                }else{
                    for (var i in tasksJson){
                        self.tasks.push(new Task(tasksJson[i].uuid));
                    }
                }
            })
            .fail(function(xhr, textStatus) {
                self.error(ndmAjaxFailMessage(xhr, textStatus, url));
            })
            .always(function() {
                clearTimeout(listSlowTimer);
                self.listLoadingSlow(false);
                self.listLoading(false);
            });
    }
    TaskList.prototype.add = function(task) {
        this.tasks.push(task);
    };
    TaskList.prototype.remove = function(task) {
        this.tasks.remove(function(t) {
            return t === task;
        });
    };

    var codes = {
        QUEUED: 10,
        RUNNING: 20,
        FAILED: 30,
        COMPLETED: 40,
        CANCELED: 50
    };

    function Task(uuid) {
        var self = this;

        this.uuid = uuid;
        this.loading = ko.observable(true);
        this.info = ko.observable({});
        this.viewingOutput = ko.observable(false);
        this.output = ko.observableArray();
        this.resetOutput();
        this.timeElapsed = ko.observable("00:00:00");
        this.expanded = ko.observable(true);
        this.toggleExpanded = function() {
            self.expanded(!self.expanded());
        };

        var statusCodes = {
            10: { descr: "Queued" },
            20: { descr: "Running" },
            30: { descr: "Failed" },
            40: { descr: "Completed" },
            50: { descr: "Canceled" }
        };

        this.statusDescr = ko.pureComputed(function() {
            if (this.info().status && this.info().status.code) {
                if (statusCodes[this.info().status.code]) {
                    return statusCodes[this.info().status.code].descr;
                } else return "Unknown (Status Code: " + this.info().status.code + ")";
            } else return "-";
        }, this);
        this.iconSymbol = ko.pureComputed(function() {
            var code = this.info().status && this.info().status.code;
            if (!code) return "";
            if (code === 10) return "⏳";
            if (code === 20) return "⚙";
            if (code === 30) return "!";
            if (code === 40) return "✓";
            if (code === 50) return "⊘";
            return "?";
        }, this);
        this.showCancel = ko.pureComputed(function() {
            return this.info().status &&
                (this.info().status.code === codes.QUEUED || this.info().status.code === codes.RUNNING);
        }, this);
        // Cancel is final: pictures are dropped and the user starts a new upload.
        this.showRestart = ko.pureComputed(function() {
            return false;
        }, this);
        this.showRemove = ko.pureComputed(function() {
            return this.info().status &&
                (this.info().status.code === codes.FAILED || this.info().status.code === codes.COMPLETED || this.info().status.code === codes.CANCELED);
        }, this);
        this.showDownload = ko.pureComputed(function() {
            return this.info().status &&
                (this.info().status.code === codes.COMPLETED);
        }, this);
        // The gateway reports RUNNING as soon as a worker is requested, so there
        // is a window before the machine exists where no progress is reported.
        this.progressValue = ko.pureComputed(function() {
            var pct = parseFloat(this.info().progress);
            if (!isFinite(pct)) return null;
            return Math.max(0, Math.min(100, pct));
        }, this);
        this.progressPending = ko.pureComputed(function() {
            return this.progressValue() === null;
        }, this);
        this.progressLabel = ko.pureComputed(function() {
            var pct = this.progressValue();
            if (pct === null) return "Starting worker… this can take a few minutes";
            return Math.round(pct) + "%";
        }, this);
        this.progressWidth = ko.pureComputed(function() {
            var pct = this.progressValue();
            return (pct === null ? 100 : pct) + "%";
        }, this);
        this.startRefreshingInfo();
    }
    // A poll that never reached the gateway, or that the gateway could not
    // forward to a worker, says nothing about the job. Autoscaled workers are
    // deleted the moment they finish, so a successful task routinely produces
    // one of these on its last few polls.
    var NDM_TRANSIENT_INFO_ERROR = /proxy redirect error|etimedout|econnrefused|econnreset|socket hang up|network ?error|timeout of .* exceeded|gateway time-?out|bad gateway|service unavailable/i;

    function ndmIsTransientInfoError(message) {
        return NDM_TRANSIENT_INFO_ERROR.test(String(message || ""));
    }

    function ndmIsTransientInfoFetch(xhr, textStatus, message) {
        if (textStatus === "timeout") return true;
        var status = (xhr && xhr.status) || 0;
        // A gateway that drops the connection rather than answering is exactly
        // this case: the request never got a verdict on the task.
        if (status === 0 || status === 502 || status === 503 || status === 504) return true;
        return ndmIsTransientInfoError(message);
    }

    // Surfaced only once the task has never reported a status and the retries
    // have been given a chance; otherwise the last known good state stands.
    var NDM_INFO_FAILURES_BEFORE_SURFACING = 3;

    Task.prototype.handleInfoFailure = function(message) {
        this.infoFailures = (this.infoFailures || 0) + 1;
        if (this.info().status) return;
        if (this.infoFailures < NDM_INFO_FAILURES_BEFORE_SURFACING) return;
        this.info({ error: message });
    };

    Task.prototype.refreshInfo = function() {
        var self = this;
        var url = ndmApi("/task/" + this.uuid + "/info") + ndmTokenQs();
        $.get(url)
            .done(function(json) {
                if (json.error && ndmIsTransientInfoError(json.error)) {
                    self.handleInfoFailure(json.error);
                    return;
                }

                self.infoFailures = 0;

                // Track time

                if (json.processingTime && json.processingTime !== -1) {
                    self.timeElapsed(hoursMinutesSecs(json.processingTime));
                }
                if (json.status && json.status.code && [codes.COMPLETED, codes.FAILED, codes.CANCELED].indexOf(json.status.code) !== -1){
                    self.stopRefreshingInfo();
                    self.copyOutput();
                }

                self.info(json);

                if (json.status && json.status.code === codes.COMPLETED) {
                    setTimeout(function() { self.populateQuickDownloads(); }, 100);
                }
            })
            .fail(function(xhr, textStatus) {
                var message = ndmAjaxFailMessage(xhr, textStatus, url);
                if (ndmIsTransientInfoFetch(xhr, textStatus, message)) {
                    self.handleInfoFailure(message);
                } else {
                    self.info({ error: message });
                }
            })
            .always(function() { self.loading(false); });
    };
    Task.prototype.consoleMouseOver = function() { this.autoScrollOutput = false; };
    Task.prototype.consoleMouseOut = function() { this.autoScrollOutput = true; };
    Task.prototype.resetOutput = function() {
        this.viewOutputLine = 0;
        this.autoScrollOutput = true;
        this.output.removeAll();
    };
    Task.prototype.openInfo = function(){
        location.href = ndmApi("/task/" + this.uuid + "/info") + ndmTokenQs();
    };
    // Nothing cached reads back as null, and the gateway answers {error:...}
    // rather than an array once a task has no worker. Both have to come back as
    // an empty list: this is called from a 5s poll, and a throw here escapes the
    // jQuery callback, kills the refresh and reaches window.onerror.
    function ndmCachedOutput(uuid) {
        try {
            var raw = localStorage.getItem(uuid + "_output");
            var parsed = raw ? JSON.parse(raw) : null;
            return Array.isArray(parsed) ? parsed : [];
        } catch (e) {
            return [];
        }
    }

    Task.prototype.copyOutput = function(){
        var self = this;
        var url = ndmApi("/task/" + self.uuid + "/output");
            $.get(url, { token: token })
                .done(function(output) {
                    if (!Array.isArray(output)) return;
                    try {
                        localStorage.setItem(self.uuid + '_output', JSON.stringify(output));
                    } catch (e) {
                        console.warn("Cannot cache output for " + self.uuid + ": " + e.message);
                    }
                })
                .fail(function() {
                    console.warn("Cannot copy output for " + self.uuid);
                });
    };
    Task.prototype.downloadOutput = function(){
        var self = this;
        var url = ndmApi("/task/" + self.uuid + "/output");
            $.get(url, { token: token })
                .done(function(output) {
                    var wnd = window.open("about:blank", "", "_blank");
                    if (!Array.isArray(output) || !output.length){
                        output = ndmCachedOutput(self.uuid);
                    }
                    wnd.document.write(output.join("<br/>"));
                })
                .fail(function(xhr, textStatus) {
                    self.info({ error: ndmAjaxFailMessage(xhr, textStatus, url) });
                });
    };
    Task.prototype.viewOutput = function() {
        var self = this;

        function fetchOutput() {
            var url = ndmApi("/task/" + self.uuid + "/output");
            $.get(url, { line: -9, token: token })
                .done(function(output) {
                    if (!Array.isArray(output) || !output.length){
                        output = ndmCachedOutput(self.uuid);
                    }
                    self.output(output);
                })
                .fail(function(xhr, textStatus) {
                    self.info({ error: ndmAjaxFailMessage(xhr, textStatus, url) });
                });
        }
        this.fetchOutputInterval = setInterval(fetchOutput, 5000);
        fetchOutput();

        this.viewingOutput(true);
    };
    Task.prototype.hideOutput = function() {
        if (this.fetchOutputInterval) clearInterval(this.fetchOutputInterval);
        this.viewingOutput(false);
    };
    Task.prototype.startRefreshingInfo = function() {
        var self = this;
        this.stopRefreshingInfo();
        this.refreshInfo();
        this.refreshInterval = setInterval(function() {
            self.refreshInfo();
        }, 2000);
    };
    Task.prototype.stopRefreshingInfo = function() {
        if (this.refreshInterval) {
            clearInterval(this.refreshInterval);
            this.refreshInterval = null;
        }
    };
    // A gateway that has already released the job reports it as unroutable.
    // Removing it should still clear the row rather than replace the status
    // with an error the user cannot act on.
    function ndmTaskAlreadyGone(error) {
        if (!error) return false;
        return /no nodes in routing table|no task table entry|task no longer exists/i.test(String(error));
    }

    Task.prototype.remove = function() {
        var self = this;
        var url = ndmApi("/task/remove") + ndmTokenQs();

        function doRemove() {
            localStorage.removeItem(self.uuid + '_output');

            $.post(url, {
                    uuid: self.uuid
                })
                .done(function(json) {
                    if (json.success || self.info().error || ndmTaskAlreadyGone(json.error)) {
                        taskList.remove(self);
                    } else {
                        self.info({ error: json.error });
                    }

                    self.stopRefreshingInfo();
                })
                .fail(function(xhr, textStatus) {
                    self.info({ error: ndmAjaxFailMessage(xhr, textStatus, url) });
                    self.stopRefreshingInfo();
                });
        }

        if (this.info().status && this.info().status.code === codes.COMPLETED) {
            if (confirm("Are you sure?")) doRemove();
        } else {
            doRemove();
        }
    };

    function genApiCall(url, onSuccess) {
        return function() {
            var self = this;

            $.post(url, {
                    uuid: this.uuid
                })
                .done(function(json) {
                    if (json.success) {
                        if (onSuccess !== undefined) onSuccess(self, json);
                        self.startRefreshingInfo();
                    } else {
                        self.stopRefreshingInfo();
                        self.info({ error: json.error });
                    }
                })
                .fail(function(xhr, textStatus) {
                    self.info({ error: ndmAjaxFailMessage(xhr, textStatus, url) });
                    self.stopRefreshingInfo();
                });
        };
    }
    // Cancel frees the cloud project name, so the local list has to drop it too
    // or the operator is told the name is taken when it no longer is.
    Task.prototype.cancel = genApiCall(ndmApi("/task/cancel") + ndmTokenQs(), function(self) {
        var info = self.info();
        ndmGcsForgetProjectFromCache(info && info.name);
    });
    // Restart is hidden in the UI (cancel is final). Kept for API callers and
    // for the rare case a live worker still accepts it; the gateway refuses a
    // canceled uuid and may return a GCS reprocess hint when images exist.
    Task.prototype.restart = function() {
        var self = this;
        var url = ndmApi("/task/restart") + ndmTokenQs();

        $.post(url, { uuid: this.uuid })
            .done(function(json) {
                if (json && (json.success || json.uuid)) {
                    self.resetOutput();
                    self.startRefreshingInfo();
                    return;
                }

                if (json && json.reprocess && json.reprocess.project) {
                    var project = json.reprocess.project;
                    var displayName = json.reprocess.name || project;
                    if (!confirm(
                        "This job's worker is gone. Load the images for \"" + displayName +
                        "\" from cloud storage so you can start a new run?"
                    )) {
                        self.stopRefreshingInfo();
                        self.info({ error: json.error || "Restart was canceled." });
                        return;
                    }
                    self.stopRefreshingInfo();
                    ndmReprocessFromCloud(project, displayName).fail(function(err) {
                        var msg = err && err.message ? err.message : String(err || "Failed to load images from cloud storage.");
                        self.info({ error: msg });
                    });
                    return;
                }

                self.stopRefreshingInfo();
                self.info({ error: (json && json.error) || "Restart failed." });
            })
            .fail(function(xhr, textStatus) {
                self.info({ error: ndmAjaxFailMessage(xhr, textStatus, url) });
                self.stopRefreshingInfo();
            });
    };
    Task.prototype.downloadLink = function(){
        return ndmApi("/task/" + this.uuid + "/download/all.zip") + ndmTokenQs();
    };
    Task.prototype.download = function() {
        location.href = this.downloadLink();
    };

    function ndmOrthoPreviewEl(id) {
        return document.getElementById(id);
    }

    function ndmOrthoPreviewSetStatus(msg) {
        var el = ndmOrthoPreviewEl("ndmOrthoPreviewStatus");
        if (el) el.textContent = msg || "";
    }

    function ndmOrthoTileUrlTemplate(projectName) {
        var qs = ndmTokenQs();
        return ndmApi("/gcs/projects/" + encodeURIComponent(projectName) + "/orthophoto-tiles/{z}/{x}/{y}.png") + qs;
    }

    function ndmOrthoClearPreviewLayer() {
        if (ndmOrthoPreviewMap && ndmOrthoPreviewLayer) {
            try { ndmOrthoPreviewMap.removeLayer(ndmOrthoPreviewLayer); } catch (e) { /* ignore */ }
        }
        ndmOrthoPreviewLayer = null;
    }

    function ndmOrthoEnsurePreviewMap() {
        if (ndmOrthoPreviewMap || typeof L === "undefined") return ndmOrthoPreviewMap;
        var el = ndmOrthoPreviewEl("ndmOrthoPreviewMap");
        if (!el) return null;
        ndmOrthoPreviewMap = L.map(el, { scrollWheelZoom: true }).setView(DEFAULT_GPS_VIEW.center, DEFAULT_GPS_VIEW.zoom);
        ndmAddMapboxBasemaps(ndmOrthoPreviewMap, ndmReapplyOrthoPreviewOverlay);
        ndmCollapseMapAttribution(ndmOrthoPreviewMap);
        return ndmOrthoPreviewMap;
    }

    function ndmOrthoPreviewClose() {
        var modal = ndmOrthoPreviewEl("ndmOrthoPreviewModal");
        if (modal) {
            modal.hidden = true;
            modal.setAttribute("aria-hidden", "true");
        }
        document.body.classList.remove("ndm-modal-open");
        ndmOrthoClearPreviewLayer();
        ndmOrthoPreviewProject = null;
        ndmOrthoPreviewSetStatus("");
        if (ndmOrthoPreviewReturnFocus && ndmOrthoPreviewReturnFocus.focus) {
            ndmOrthoPreviewReturnFocus.focus();
        }
        ndmOrthoPreviewReturnFocus = null;
    }

    function ndmOrthoPreviewOpen(projectName, trigger) {
        var name = String(projectName || "").trim();
        if (!name || typeof L === "undefined") return;
        var modal = ndmOrthoPreviewEl("ndmOrthoPreviewModal");
        if (!modal) return;

        ndmOrthoPreviewReturnFocus = trigger || document.activeElement;
        ndmOrthoPreviewProject = name;
        modal.hidden = false;
        modal.setAttribute("aria-hidden", "false");
        document.body.classList.add("ndm-modal-open");

        var title = ndmOrthoPreviewEl("ndmOrthoPreviewTitle");
        if (title) title.textContent = "Orthophoto preview — " + name;
        ndmOrthoPreviewSetStatus("Loading orthophoto tiles…");

        var map = ndmOrthoEnsurePreviewMap();
        ndmOrthoClearPreviewLayer();
        if (!ndmMapboxToken()) {
            ndmOrthoPreviewSetStatus("Loading orthophoto tiles… (Mapbox basemap token not configured)");
        }

        setTimeout(function() {
            if (map) map.invalidateSize();
        }, 50);

        var infoUrl = ndmApi("/gcs/projects/" + encodeURIComponent(name) + "/orthophoto-tiles/info") + ndmTokenQs();
        ndmGcsGet(infoUrl).done(function(meta) {
            if (ndmOrthoPreviewProject !== name) return;
            if (!meta || !meta.bounds || !meta.bounds.length) {
                ndmOrthoPreviewSetStatus("Orthophoto tiles are not available for this project.");
                return;
            }
            var bounds = meta.bounds;
            var latLngBounds = L.latLngBounds(
                [bounds[1], bounds[0]],
                [bounds[3], bounds[2]]
            );
            var layer = L.tileLayer(ndmOrthoTileUrlTemplate(name), {
                tms: true,
                opacity: 0.95,
                zIndex: NDM_OVERLAY_TILE_ZINDEX,
                minZoom: typeof meta.minZoom === "number" ? Math.max(0, meta.minZoom - 2) : 0,
                maxZoom: 22,
                maxNativeZoom: typeof meta.maxZoom === "number" ? meta.maxZoom : 22,
                bounds: latLngBounds,
                errorTileUrl: ""
            });
            var tileErrors = 0;
            layer.on("tileerror", function() {
                tileErrors += 1;
                if (tileErrors === 3) {
                    ndmOrthoPreviewSetStatus("Some orthophoto tiles failed to load. Check auth or that --tiles ran for this job.");
                }
            });
            layer.addTo(map);
            ndmOrthoPreviewLayer = layer;
            map.fitBounds(latLngBounds, { padding: [24, 24], maxZoom: (meta.maxZoom || 18) });
            ndmOrthoPreviewSetStatus(meta.title ? ("Showing " + meta.title) : "Orthophoto overlay ready.");
            setTimeout(function() {
                if (map) map.invalidateSize();
            }, 100);
        }).fail(function(xhr) {
            if (ndmOrthoPreviewProject !== name) return;
            var status = xhr && xhr.status;
            if (status === 401 || status === 403) {
                ndmOrthoPreviewSetStatus("Not authorized to load orthophoto tiles.");
            } else if (status === 404) {
                ndmOrthoPreviewSetStatus("No orthophoto tiles found (job may have run without --tiles).");
            } else {
                ndmOrthoPreviewSetStatus("Failed to load orthophoto preview.");
            }
        });

        var closeBtn = ndmOrthoPreviewEl("ndmOrthoPreviewClose");
        if (closeBtn) closeBtn.focus();
    }

    function ndmFilesHaveOrthophotoTiles(files) {
        return !!(files || []).find(function(f) {
            return f && f.path === "orthophoto_tiles/tilemapresource.xml";
        });
    }

    function ndmMakeOrthoPreviewButton(projectName, className) {
        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = className || "btn-ghost";
        btn.textContent = "Preview orthophoto";
        btn.style.fontSize = "0.8125rem";
        btn.addEventListener("click", function(ev) {
            ev.preventDefault();
            ndmOrthoPreviewOpen(projectName, btn);
        });
        return btn;
    }


    Task.prototype.populateQuickDownloads = function() {
        var self = this;
        var name = self.info() && self.info().name;
        if (!name || !ndmGcsEnabled) return;
        var sanitized = ndmSanitizeProjectName(name);
        if (!sanitized) return;
        // Match on the attribute value instead of interpolating the raw task
        // name into a selector, which a quote in the title would break.
        var el = null;
        var candidates = document.querySelectorAll('.ndm-task-quick-downloads');
        for (var i = 0; i < candidates.length; i++) {
            if (candidates[i].getAttribute('data-task-name') === name) {
                el = candidates[i];
                break;
            }
        }
        if (!el || el.dataset.loaded) return;
        el.dataset.loaded = "1";
        var url = ndmApi("/gcs/projects/" + encodeURIComponent(sanitized) + "/files") + ndmTokenQs();
        ndmGcsGet(url).done(function(data) {
            var files = (data && data.files) || [];
            if (!files.length) return;
            var links = [];
            var ortho = files.find(function(f) { return f.path === "odm_orthophoto/odm_orthophoto.tif"; });
            var hasTiles = ndmFilesHaveOrthophotoTiles(files);
            var pc = files.find(function(f) {
                return f.path === "odm_filterpoints/point_cloud.ply" ||
                    f.path === "odm_georeferencing/odm_georeferenced_model.laz" ||
                    f.path === "odm_georeferencing/odm_georeferenced_model.las";
            });
            var report = files.find(function(f) { return f.path === "odm_report/report.pdf"; });
            function makeLink(label, filePath) {
                var qs = ndmTokenQs();
                var sep = qs.indexOf("?") >= 0 ? "&" : "?";
                var href = ndmApi("/gcs/projects/" + encodeURIComponent(sanitized) + "/download") +
                    qs + sep + "path=" + encodeURIComponent(filePath);
                return '<a href="' + href + '" style="margin-right:0.7rem;font-size:0.8125rem">' + label + '</a>';
            }
            if (hasTiles) {
                links.push('<button type="button" class="ndm-ortho-preview-link btn-ghost" data-ndm-ortho-preview="' +
                    sanitized.replace(/"/g, "") +
                    '" style="margin-right:0.7rem;font-size:0.8125rem">Preview orthophoto</button>');
            }
            if (ortho) links.push(makeLink("Orthophoto (GeoTIFF)", ortho.path));
            ndmCadOrthoFiles(files).forEach(function(cadOrtho) {
                links.push(makeLink(ndmCadOrthoLabel(cadOrtho.path), cadOrtho.path));
            });
            if (pc) links.push(makeLink("Point Cloud", pc.path));
            if (report) links.push(makeLink("Report PDF", report.path));
            if (links.length) {
                el.innerHTML = '<strong style="display:block;margin-top:0.25rem">Quick:</strong> ' + links.join("");
                var previewBtn = el.querySelector("[data-ndm-ortho-preview]");
                if (previewBtn) {
                    previewBtn.addEventListener("click", function(ev) {
                        ev.preventDefault();
                        ndmOrthoPreviewOpen(previewBtn.getAttribute("data-ndm-ortho-preview"), previewBtn);
                    });
                }
            }
        });
    };

    var taskList = new TaskList();
    var taskListRoot = document.getElementById("taskList");
    if (taskListRoot) {
        ko.applyBindings(taskList, taskListRoot);
    }

    $('#resetWebhook').on('click', function(){
        $("#webhook").val('');
    });

    $('#resetDoPostProcessing').on('click', function(){
        $("#doPostProcessing").prop('checked', false);
    });
    $('#resetTaskName').on('click', function(){
        $("#taskName").val('');
        ndmTaskNameUpdateGcsStatus("");
    });

    $("#taskName").on("input change", function() {
        var val = ($("#taskName").val() || "").trim();
        if (ndmReprocessSanitizedName && ndmSanitizeProjectName(val) !== ndmReprocessSanitizedName) {
            ndmReprocessSanitizedName = null;
        }
        ndmTaskNameScheduleGcsCheck();
    });


    function mergeUiDefaultsIntoOptionRows(rows, defaultsMap) {
        if (!Array.isArray(rows) || !defaultsMap || typeof defaultsMap !== "object" || defaultsMap.error) return;
        for (var i = 0; i < rows.length; i++) {
            var row = rows[i];
            if (!row || typeof row.name !== "string") continue;
            if (!Object.prototype.hasOwnProperty.call(defaultsMap, row.name)) continue;
            var v = String(defaultsMap[row.name]);
            row.value = v;
            if (row.type === "enum" && Array.isArray(row.domain) && row.domain.indexOf(v) === -1) {
                row.domain = [v].concat(row.domain.slice());
            }
        }
    }

    function deepCloneOptionRow(row) {
        return $.extend(true, {}, row);
    }

    // Load options: /options + /option-ui-defaults (same token as this page) merged on the client so the form always matches odmUiDefaults.js.
    function Option(properties) {
        this.properties = properties;

        var raw = properties.value;
        if (properties.type === 'bool' && typeof raw !== 'string') {
            properties.value = raw === true || raw === 1 || raw === '1' ? 'true' : 'false';
        } else if ((properties.type === 'int' || properties.type === 'integer' || properties.type === 'float' || properties.type === 'double') && typeof raw === 'number') {
            properties.value = String(raw);
        }

        this.defaultValue = undefined;
        if (properties.type === 'bool') {
            this.defaultValue = properties.value === true || properties.value === 'true' ||
                properties.value === 1 || properties.value === '1';
        } else if (properties.type === 'enum') {
            this.defaultValue = properties.value != null ? String(properties.value) : undefined;
        } else if (properties.type === 'int' || properties.type === 'integer') {
            var vi = typeof properties.value === 'number' ? properties.value : parseInt(properties.value, 10);
            this.defaultValue = typeof vi === 'number' && !isNaN(vi) ? String(vi) : undefined;
        } else if (properties.type === 'float' || properties.type === 'double') {
            var vf = typeof properties.value === 'number' ? properties.value : parseFloat(properties.value);
            this.defaultValue = typeof vf === 'number' && !isNaN(vf) ? String(vf) : undefined;
        } else if (properties.type === 'string' || properties.type === 'path') {
            this.defaultValue = properties.value;
        }

        if (this.defaultValue === undefined && properties.type !== 'bool' &&
                properties.value !== undefined && properties.value !== null && String(properties.value) !== '') {
            this.defaultValue = properties.value;
        }

        if (this.properties.help !== undefined && this.properties.domain !== undefined){
            var choicesStr = typeof this.properties.domain === "object" ? this.properties.domain.join(", ") : this.properties.domain;

            this.properties.help = this.properties.help.replace(/\%\(choices\)s/g, choicesStr);
            this.properties.help = this.properties.help.replace(/\%\(default\)s/g, String(this.properties.value));
        }

        var dom = this.properties.domain;
        this.domainTooltipText = "";
        if (dom !== undefined && dom !== null && dom !== "") {
            this.domainTooltipText = Array.isArray(dom) ? dom.join(", ") : String(dom);
        }

        var helpStr = this.properties.help;
        this.hasHelpDetail = typeof helpStr === "string" && helpStr.trim().length > 0;

        if (!this.hasHelpDetail) {
            var bits = [];
            bits.push("OpenDroneMap option — " + (properties.name || ""));
            bits.push("Type: " + (properties.type || "string"));
            if (this.domainTooltipText) {
                var dt = this.domainTooltipText;
                if (dt.length > 320) dt = dt.slice(0, 317) + "…";
                bits.push("Domain / allowed values: " + dt);
            }
            if (this.defaultValue !== undefined && this.defaultValue !== null && String(this.defaultValue) !== "") {
                bits.push("Default in this form: " + String(this.defaultValue));
            }
            bits.push("Full CLI help comes from your ODM build when available.");
            helpStr = bits.join("\n");
        }
        this.helpDisplayText = helpStr;
        /* Native title tooltips: single line reads reliably (newlines look broken in many browsers). */
        this.helpTitleText = String(helpStr).replace(/\r?\n+/g, " ").replace(/\s{2,}/g, " ").trim();

        this.value = ko.observable(this.defaultValue);
    }
    Option.prototype.resetToDefault = function() {
        this.value(this.defaultValue);
    };

    function OptionsModel() {
        var self = this;

        this.options = ko.observableArray();
        this.showOptions = ko.observable(false);
        this.error = ko.observable();

        var ts = Date.now();
        var optUrl = ndmApi("/options") + (token ? "?token=" + encodeURIComponent(token) + "&_=" : "?_=") + ts;
        var staticDefUrl = "/js/ndm-ui-defaults.json?_=" + ts;
        var apiDefUrl = ndmApi("/option-ui-defaults") + (token ? "?token=" + encodeURIComponent(token) + "&_=" : "?_=") + ts;

        function finishBuild(rows) {
            self.options.removeAll();
            for (var i = 0; i < rows.length; i++) {
                self.options.push(new Option(deepCloneOptionRow(rows[i])));
            }
        }

        function fetchDefaultsMap(cb) {
            $.ajax({ url: staticDefUrl, dataType: "json", cache: false })
                .done(function(d) { cb(d); })
                .fail(function() {
                    $.ajax({ url: apiDefUrl, dataType: "json", cache: false })
                        .done(function(d) { cb(d); })
                        .fail(function() { cb(null); });
                });
        }

        $.ajax({ url: optUrl, dataType: "json" })
            .done(function(json) {
                if (json.error) {
                    self.error(json.error);
                    return;
                }
                if (!Array.isArray(json)) {
                    self.error("options are not available.");
                    return;
                }
                fetchDefaultsMap(function(defMap) {
                    if (defMap) mergeUiDefaultsIntoOptionRows(json, defMap);
                    finishBuild(json);
                });
            })
            .fail(function() {
                self.error("options are not available.");
            });
    }
    OptionsModel.prototype.getUserOptions = function() {
        var result = [];
        for (var i = 0; i < this.options().length; i++) {
            var opt = this.options()[i];
            if (opt.properties.type === 'enum'){
                if (opt.value() !== opt.defaultValue){
                    result.push({
                        name: opt.properties.name,
                        value: opt.value()
                    });
                }
            }else{
                if (opt.value() !== undefined) {
                    /* Leave max-concurrency out when unchanged so the server uses RAM-based parallelism (see odmInfo.filterOptions). */
                    if (opt.properties.name === "max-concurrency" &&
                            String(opt.value()) === String(opt.defaultValue)) {
                        continue;
                    }
                    result.push({
                        name: opt.properties.name,
                        value: opt.value()
                    });
                }
            }
        }
        return result;
    };

    function ndmNormOptionName(n) {
        if (n == null || n === "") return "";
        return String(n).replace(/^--+/, "").trim().toLowerCase();
    }

    function buildTaskOptions() {
        var raw = optionsModel.getUserOptions();
        var filtered = raw.filter(function(o) {
            if (!o || !o.name) return false;
            var nn = ndmNormOptionName(o.name);
            if (nn === "fast-orthophoto" || nn === "optimize-disk-space") return false;
            // Advanced CLI JSON/path flags; the web UI does not edit these reliably (hidden bindings).
            // REST/API clients can still pass them. Omitting avoids spurious filterOptions errors.
            if (nn === "cameras" || nn === "boundary") return false;
            // Optional ClusterODM URL; /options default is often the literal string "None" from Python.
            if (nn === "sm-cluster") return false;
            return true;
        });
        function ndmEnsureTaskOption(arr, name, value) {
            var k = ndmNormOptionName(name);
            for (var i = 0; i < arr.length; i++) {
                if (arr[i] && ndmNormOptionName(arr[i].name) === k) {
                    arr[i].value = value;
                    return;
                }
            }
            arr.push({ name: name, value: value });
        }
        /* No ortho-only preset; always keep raw uploads under images/ (optimize-disk-space off). */
        ndmEnsureTaskOption(filtered, "fast-orthophoto", false);
        ndmEnsureTaskOption(filtered, "optimize-disk-space", false);
        return filtered;
    }

    var optionsModel = new OptionsModel();
    var optionsRoot = document.getElementById("options");
    if (optionsRoot) {
        ko.applyBindings(optionsModel, optionsRoot);
    }

    (function setupNdmMapCollapse() {
        var key = "ndmGpsMapCollapsed";
        var panel = document.getElementById("ndmGpsPanel");
        var btn = document.getElementById("ndmMapToggle");
        if (!panel || !btn) return;

        var stored = null;
        try { stored = localStorage.getItem(key); } catch (e) {}
        var startCollapsed = stored === "1";
        panel.classList.toggle("ndm-map-panel--collapsed", startCollapsed);
        btn.setAttribute("aria-expanded", startCollapsed ? "false" : "true");
        btn.textContent = startCollapsed ? "Show map" : "Hide map";

        btn.addEventListener("click", function() {
            var collapsed = !panel.classList.contains("ndm-map-panel--collapsed");
            panel.classList.toggle("ndm-map-panel--collapsed", collapsed);
            btn.setAttribute("aria-expanded", collapsed ? "false" : "true");
            btn.textContent = collapsed ? "Show map" : "Hide map";
            try { localStorage.setItem(key, collapsed ? "1" : "0"); } catch (e2) {}
            if (!collapsed) {
                setTimeout(function() {
                    if (ndmGpsMap) ndmGpsMap.invalidateSize();
                }, 200);
            }
        });
    })();

    // These must be declared before setupNdmAppNav runs: its initial view-sync
    // call can synchronously reach into GCS/Projects state (e.g. via
    // ndmGcsUploadOnView) on page load, before this point in the script would
    // otherwise have executed.
    var ndmReprocessSanitizedName = null;
    var ndmReprocessLoading = false;

    var ndmSignedInEmail = "";

    var ndmGcsEnabled = false;
    var ndmGcsFiles = [];
    var ndmGcsProjectsCache = [];
    var ndmGcsProjectsCacheMeta = { key: "", fetchedAt: 0 };
    var ndmGcsProjectsFetch = null;
    var ndmGcsCacheKeyStr = "";
    var ndmGcsSuggestIndex = -1;
    var ndmGcsAjaxOpts = {
        xhrFields: { withCredentials: true },
        cache: false,
        headers: { "Cache-Control": "no-cache", "Pragma": "no-cache" }
    };

    // jQuery 1.x reads the second $.get argument as query data, so passing
    // ndmGcsAjaxOpts there serializes the settings into the URL instead of
    // applying them. Every authenticated JSON GET must go through here.
    function ndmGcsGet(url) {
        return $.ajax($.extend({ url: url, type: "GET", dataType: "json" }, ndmGcsAjaxOpts));
    }
    var NDM_GCS_PROJECTS_CACHE_STORAGE = "ndmGcsProjectsCacheV1";
    var NDM_GCS_PROJECTS_CACHE_TTL_MS = 5 * 60 * 1000;
    var NDM_GCS_MAX_INDIVIDUAL_FILES = 2500;
    var NDM_GCS_STALL_MS = 5 * 60 * 1000;
    var NDM_GCS_FILE_LIST_PREVIEW = 30;
    var ndmGcsDirectUpload = false;
    var ndmGcsUploadStartedAt = 0;
    var ndmGcsUploadElapsedTimer = null;
    var NDM_GCS_UPLOAD_CTX_KEY = "ndmGcsUploadCtxV1";
    var ndmGcsRecommitInFlight = false;

    (function setupNdmAppNav() {
        var layout = document.getElementById("ndmAppLayout");
        var collapseBtn = document.getElementById("ndmSidebarCollapse");
        var navItems = document.querySelectorAll("[data-ndm-view]");
        var views = document.querySelectorAll(".ndm-view");
        if (!layout || !views.length) return;

        var sidebarKey = "ndmSidebarCollapsed";
        try {
            if (localStorage.getItem(sidebarKey) === "1") {
                layout.classList.add("ndm-sidebar--collapsed");
                if (collapseBtn) collapseBtn.setAttribute("aria-expanded", "false");
            }
        } catch (e0) { /* ignore */ }

        if (collapseBtn) {
            collapseBtn.addEventListener("click", function() {
                var collapsed = layout.classList.toggle("ndm-sidebar--collapsed");
                collapseBtn.setAttribute("aria-expanded", collapsed ? "false" : "true");
                try { localStorage.setItem(sidebarKey, collapsed ? "1" : "0"); } catch (e1) { /* ignore */ }
                setTimeout(function() {
                    if (ndmGpsMap) ndmGpsMap.invalidateSize();
                }, 220);
            });
        }

        function ndmViewFromPath(pathname) {
            var path = String(pathname || "/").replace(/\/+$/, "") || "/";
            if (path === "/uploads") return "uploads";
            if (path === "/projects") return "projects";
            if (path === "/incomplete" || path === "/history") return "projects";
            return "home";
        }

        function ndmPathForView(name) {
            if (name === "uploads") return "/uploads";
            if (name === "projects") return "/projects";
            return "/";
        }

        function showView(name, opts) {
            opts = opts || {};
            name = name || "home";
            views.forEach(function(v) {
                var match = v.getAttribute("data-ndm-view") === name;
                v.hidden = !match;
            });
            document.querySelectorAll(".ndm-nav-item").forEach(function(btn) {
                var active = btn.getAttribute("data-ndm-view") === name;
                btn.classList.toggle("ndm-nav-item--active", active);
            });
            if (!opts.skipHistory) {
                var targetPath = ndmPathForView(name);
                if (location.pathname !== targetPath) {
                    history.pushState({ ndmView: name }, "", targetPath);
                }
            }
            if (name === "home") {
                setTimeout(function() {
                    if (ndmGpsMap) ndmGpsMap.invalidateSize();
                }, 200);
            }
            if (name === "uploads" && typeof ndmGcsUploadOnView === "function") {
                ndmGcsUploadOnView();
            }
            if (name === "projects" && typeof ndmProjectsOnView === "function") {
                ndmProjectsOnView();
            } else if (typeof ndmProjectsStopPolling === "function") {
                ndmProjectsStopPolling();
            }
        }

        document.querySelectorAll(".ndm-nav-item[data-ndm-view]").forEach(function(btn) {
            btn.addEventListener("click", function() {
                showView(btn.getAttribute("data-ndm-view"));
            });
        });

        window.addEventListener("popstate", function() {
            showView(ndmViewFromPath(location.pathname), { skipHistory: true });
        });

        var legacyHash = (location.hash || "").replace(/^#/, "");
        if (legacyHash === "uploads" || legacyHash === "projects") {
            history.replaceState({ ndmView: legacyHash }, "", ndmPathForView(legacyHash));
            showView(legacyHash, { skipHistory: true });
        } else if (legacyHash === "incomplete" || legacyHash === "history") {
            history.replaceState({ ndmView: "projects" }, "", "/projects");
            showView("projects", { skipHistory: true });
        } else {
            showView(ndmViewFromPath(location.pathname), { skipHistory: true });
        }

        window.ndmShowView = showView;
    })();

    // Category labels and severity/priority options match Ayer. Message content is
    // collected as separate required fields per category (composed into one message
    // body at submit), rather than a single templated textarea.
    var NDM_FEEDBACK_CATEGORIES = [
        { value: "bug", label: "Bug Report" },
        { value: "feature", label: "Feature Request" },
        { value: "improvement", label: "Improvement Suggestion" },
        { value: "behavior", label: "Current Feature Behavior" }
    ];

    var NDM_FEEDBACK_SEVERITIES = [
        { value: "critical", label: "Critical (No Workaround)", ticketPriority: "Critical" },
        { value: "high", label: "High (Workaround Exists)", ticketPriority: "High" },
        { value: "medium", label: "Medium (Cosmetic/Minor)", ticketPriority: "Medium" },
        { value: "low", label: "Low (Enhancement)", ticketPriority: "Low" }
    ];

    var NDM_FEEDBACK_PRIORITIES = [
        { value: "critical", label: "Critical (Blocker)", ticketPriority: "Critical" },
        { value: "high", label: "High (Important)", ticketPriority: "High" },
        { value: "medium", label: "Medium (Nice to Have)", ticketPriority: "Medium" },
        { value: "low", label: "Low (Future Consideration)", ticketPriority: "Low" }
    ];

    var NDM_FEEDBACK_DETAIL_FIELDS = {
        bug: [
            { key: "steps", label: "Steps to Reproduce", placeholder: "1. [Step 1]\n2. [Step 2]\n3. [Step 3]", multiline: true },
            { key: "expected", label: "Expected Behavior", placeholder: "[What should happen?]", multiline: true },
            { key: "actual", label: "Actual Behavior", placeholder: "[What actually happens?]", multiline: true },
            { key: "context", label: "Additional Context", placeholder: "[Browser, device, etc.]", multiline: true }
        ],
        feature: [
            { key: "problem", label: "Problem/Need", placeholder: "[What problem does this solve?]", multiline: true },
            { key: "solution", label: "Proposed Solution", placeholder: "[How would you like this to work?]", multiline: true },
            { key: "alternatives", label: "Alternatives Considered", placeholder: "[Any other approaches?]", multiline: true },
            { key: "context", label: "Additional Context", placeholder: "[Mockups, examples, etc.]", multiline: true }
        ],
        improvement: [
            { key: "current", label: "Current Behavior", placeholder: "[How does it work now?]", multiline: true },
            { key: "suggested", label: "Suggested Improvement", placeholder: "[How should it work instead?]", multiline: true },
            { key: "benefit", label: "Benefit", placeholder: "[Why would this be valuable?]", multiline: true }
        ],
        behavior: [
            { key: "feature", label: "Feature/Area", placeholder: "[Which feature are you asking about?]", multiline: false },
            { key: "question", label: "Question/Clarification", placeholder: "[What would you like to know?]", multiline: true },
            { key: "context", label: "Context", placeholder: "[What are you trying to accomplish?]", multiline: true }
        ]
    };

    var ndmFeedbackEnabled = false;
    var ndmFeedbackSubmitting = false;
    var ndmFeedbackReturnFocus = null;

    function ndmFeedbackEl(id) {
        return document.getElementById(id);
    }

    function ndmFeedbackApplyStatus(st) {
        ndmFeedbackEnabled = !!(st && st.enabled);
        var footer = ndmFeedbackEl("ndmSidebarFooter");
        var projectsBtn = ndmFeedbackEl("ndmFeedbackOpenProjects");
        if (footer) footer.hidden = !ndmFeedbackEnabled;
        if (projectsBtn) projectsBtn.hidden = !ndmFeedbackEnabled;
    }

    function ndmFeedbackFillSelect(el, options, placeholder) {
        if (!el) return;
        el.innerHTML = "";
        var blank = document.createElement("option");
        blank.value = "";
        blank.textContent = placeholder;
        el.appendChild(blank);
        options.forEach(function(opt) {
            var o = document.createElement("option");
            o.value = opt.value;
            o.textContent = opt.label;
            el.appendChild(o);
        });
        el.value = "";
    }

    function ndmFeedbackCategoryLabel(value) {
        for (var i = 0; i < NDM_FEEDBACK_CATEGORIES.length; i++) {
            if (NDM_FEEDBACK_CATEGORIES[i].value === value) return NDM_FEEDBACK_CATEGORIES[i].label;
        }
        return value || "";
    }

    function ndmFeedbackTicketPriority(category, severityOrPriority) {
        if (!severityOrPriority) return "Low";
        var list = category === "bug" ? NDM_FEEDBACK_SEVERITIES
            : (category === "feature" ? NDM_FEEDBACK_PRIORITIES : []);
        for (var i = 0; i < list.length; i++) {
            if (list[i].value === severityOrPriority) return list[i].ticketPriority;
        }
        return "Low";
    }

    function ndmFeedbackSetError(msg) {
        var el = ndmFeedbackEl("ndmFeedbackError");
        if (!el) return;
        el.textContent = msg || "";
        el.hidden = !msg;
    }

    function ndmFeedbackDetailInputs() {
        var wrap = ndmFeedbackEl("ndmFeedbackDetailFields");
        if (!wrap) return [];
        return Array.prototype.slice.call(wrap.querySelectorAll("[data-ndm-feedback-field]"));
    }

    function ndmFeedbackRenderDetailFields(category) {
        var wrap = ndmFeedbackEl("ndmFeedbackDetailFields");
        var hint = ndmFeedbackEl("ndmFeedbackMessageHint");
        if (!wrap) return;
        wrap.innerHTML = "";
        var fields = NDM_FEEDBACK_DETAIL_FIELDS[category] || [];
        if (!category || !fields.length) {
            wrap.hidden = true;
            if (hint) hint.hidden = false;
            return;
        }
        wrap.hidden = false;
        if (hint) hint.hidden = true;
        fields.forEach(function(field) {
            var row = document.createElement("div");
            row.className = "ndm-feedback-field";
            var inputId = "ndmFeedbackField_" + field.key;
            var label = document.createElement("label");
            label.className = "ndm-label";
            label.setAttribute("for", inputId);
            label.innerHTML = field.label +
                ' <span class="ndm-label__req" aria-hidden="true">(required)</span>';
            var input;
            if (field.multiline) {
                input = document.createElement("textarea");
                input.className = "ndm-input ndm-feedback-textarea";
                input.rows = 4;
            } else {
                input = document.createElement("input");
                input.type = "text";
                input.className = "ndm-input";
            }
            input.id = inputId;
            input.placeholder = field.placeholder;
            input.required = true;
            input.setAttribute("data-ndm-feedback-field", field.key);
            input.setAttribute("data-ndm-feedback-label", field.label);
            input.disabled = ndmFeedbackSubmitting;
            row.appendChild(label);
            row.appendChild(input);
            wrap.appendChild(row);
        });
    }

    function ndmFeedbackCollectMessage() {
        var parts = [];
        var missing = null;
        ndmFeedbackDetailInputs().forEach(function(input) {
            var value = String(input.value || "").trim();
            if (!value && !missing) missing = input;
            parts.push(input.getAttribute("data-ndm-feedback-label") + ":\n" + value);
        });
        return { message: parts.join("\n\n"), missing: missing };
    }

    function ndmFeedbackSetBusy(busy) {
        ndmFeedbackSubmitting = !!busy;
        var submitBtn = ndmFeedbackEl("ndmFeedbackSubmit");
        if (submitBtn) {
            submitBtn.disabled = !!busy;
            submitBtn.textContent = busy ? "Sending…" : "Send feedback";
        }
        ["ndmFeedbackEmail", "ndmFeedbackCategory", "ndmFeedbackSeverity",
            "ndmFeedbackPriority", "ndmFeedbackSubject"].forEach(function(id) {
            var el = ndmFeedbackEl(id);
            if (el) el.disabled = !!busy;
        });
        ndmFeedbackDetailInputs().forEach(function(input) {
            input.disabled = !!busy;
        });
        if (!busy) ndmFeedbackSyncCategoryDependentState(false);
    }

    function ndmFeedbackSyncCategoryDependentState(rebuildFields) {
        var category = (ndmFeedbackEl("ndmFeedbackCategory") || {}).value || "";
        var severityField = ndmFeedbackEl("ndmFeedbackSeverityField");
        var priorityField = ndmFeedbackEl("ndmFeedbackPriorityField");
        var subject = ndmFeedbackEl("ndmFeedbackSubject");

        if (severityField) severityField.hidden = category !== "bug";
        if (priorityField) priorityField.hidden = category !== "feature";
        if (subject) {
            subject.disabled = !category || ndmFeedbackSubmitting;
            subject.placeholder = category
                ? "Feedback - " + ndmFeedbackCategoryLabel(category)
                : "Enter subject (optional)";
        }
        if (rebuildFields !== false) ndmFeedbackRenderDetailFields(category);
    }

    function ndmFeedbackOnCategoryChange() {
        var severityEl = ndmFeedbackEl("ndmFeedbackSeverity");
        var priorityEl = ndmFeedbackEl("ndmFeedbackPriority");
        if (severityEl) severityEl.value = "";
        if (priorityEl) priorityEl.value = "";
        ndmFeedbackSyncCategoryDependentState(true);
    }

    function ndmFeedbackReset() {
        var emailField = ndmFeedbackEl("ndmFeedbackEmailField");
        var emailEl = ndmFeedbackEl("ndmFeedbackEmail");
        var form = ndmFeedbackEl("ndmFeedbackForm");
        var success = ndmFeedbackEl("ndmFeedbackSuccess");

        ndmFeedbackFillSelect(ndmFeedbackEl("ndmFeedbackCategory"), NDM_FEEDBACK_CATEGORIES, "Select a category");
        ndmFeedbackFillSelect(ndmFeedbackEl("ndmFeedbackSeverity"), NDM_FEEDBACK_SEVERITIES, "Select severity (optional)");
        ndmFeedbackFillSelect(ndmFeedbackEl("ndmFeedbackPriority"), NDM_FEEDBACK_PRIORITIES, "Select priority (optional)");

        if (ndmFeedbackEl("ndmFeedbackSubject")) ndmFeedbackEl("ndmFeedbackSubject").value = "";
        if (emailEl) emailEl.value = "";
        // OAuth identity wins; the editable field is only for the local
        // no-OAuth stack, where the server has no email to attribute.
        if (emailField) emailField.hidden = !!ndmSignedInEmail;

        if (form) form.hidden = false;
        if (success) success.hidden = true;
        var submitBtn = ndmFeedbackEl("ndmFeedbackSubmit");
        if (submitBtn) submitBtn.hidden = false;
        ndmFeedbackSetError("");
        ndmFeedbackSetBusy(false);
        ndmFeedbackRenderDetailFields("");
    }

    function ndmFeedbackOpen(trigger) {
        if (!ndmFeedbackEnabled) return;
        var modal = ndmFeedbackEl("ndmFeedbackModal");
        if (!modal) return;
        ndmFeedbackReturnFocus = trigger || document.activeElement;
        ndmFeedbackReset();
        modal.hidden = false;
        document.body.classList.add("ndm-modal-open");
        var first = ndmFeedbackEl("ndmFeedbackEmailField") && !ndmFeedbackEl("ndmFeedbackEmailField").hidden
            ? ndmFeedbackEl("ndmFeedbackEmail")
            : ndmFeedbackEl("ndmFeedbackCategory");
        if (first) first.focus();
    }

    function ndmFeedbackClose() {
        var modal = ndmFeedbackEl("ndmFeedbackModal");
        if (!modal || modal.hidden) return;
        modal.hidden = true;
        document.body.classList.remove("ndm-modal-open");
        if (ndmFeedbackReturnFocus && ndmFeedbackReturnFocus.focus) {
            ndmFeedbackReturnFocus.focus();
        }
        ndmFeedbackReturnFocus = null;
    }

    function ndmFeedbackRateLimitMessage(xhr) {
        var seconds = parseInt(xhr && xhr.getResponseHeader && xhr.getResponseHeader("Retry-After"), 10);
        if (!seconds && xhr && xhr.responseJSON) seconds = parseInt(xhr.responseJSON.retryAfter, 10);
        if (!seconds || seconds < 0) {
            return "Too many feedback submissions. Please try again later.";
        }
        var minutes = Math.ceil(seconds / 60);
        return "Too many feedback submissions. Please try again in " +
            (seconds < 60 ? seconds + " second(s)." : minutes + " minute(s).");
    }

    function ndmFeedbackSubmit() {
        if (ndmFeedbackSubmitting) return;

        var emailField = ndmFeedbackEl("ndmFeedbackEmailField");
        var emailEl = ndmFeedbackEl("ndmFeedbackEmail");
        var category = (ndmFeedbackEl("ndmFeedbackCategory") || {}).value || "";
        var subject = ((ndmFeedbackEl("ndmFeedbackSubject") || {}).value || "").trim();
        var severity = (ndmFeedbackEl("ndmFeedbackSeverity") || {}).value || "";
        var priority = (ndmFeedbackEl("ndmFeedbackPriority") || {}).value || "";
        var needsEmail = !!(emailField && !emailField.hidden);
        var email = needsEmail ? ((emailEl && emailEl.value) || "").trim() : "";

        if (needsEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            ndmFeedbackSetError("Enter a valid email address so we can follow up.");
            if (emailEl) emailEl.focus();
            return;
        }
        if (!category) {
            ndmFeedbackSetError("Select a feedback category.");
            var catEl = ndmFeedbackEl("ndmFeedbackCategory");
            if (catEl) catEl.focus();
            return;
        }

        var collected = ndmFeedbackCollectMessage();
        if (collected.missing) {
            var missingLabel = collected.missing.getAttribute("data-ndm-feedback-label") || "this field";
            ndmFeedbackSetError("Fill in \"" + missingLabel + "\".");
            collected.missing.focus();
            return;
        }

        var payload = {
            category: category,
            subject: subject || ("Feedback - " + ndmFeedbackCategoryLabel(category)),
            message: collected.message,
            ticketPriority: ndmFeedbackTicketPriority(category, severity || priority)
        };
        if (category === "bug" && severity) payload.severity = severity;
        if (needsEmail) payload.email = email;

        var url = ndmApi("/support/feedback") + ndmTokenQs();
        ndmFeedbackSetError("");
        ndmFeedbackSetBusy(true);

        $.ajax({
            url: url,
            type: "POST",
            contentType: "application/json",
            data: JSON.stringify(payload),
            dataType: "json",
            xhrFields: { withCredentials: true }
        }).done(function(res) {
            ndmFeedbackSetBusy(false);
            // NodeODM's token auth answers 200 with an {error} body, so the
            // status code alone can't tell success from a rejected request.
            if (res && res.error) {
                ndmFeedbackSetError(res.error);
                return;
            }
            var form = ndmFeedbackEl("ndmFeedbackForm");
            var success = ndmFeedbackEl("ndmFeedbackSuccess");
            var submitBtn = ndmFeedbackEl("ndmFeedbackSubmit");
            if (form) form.hidden = true;
            if (success) success.hidden = false;
            if (submitBtn) submitBtn.hidden = true;
            var closeBtn = ndmFeedbackEl("ndmFeedbackCancel");
            if (closeBtn) closeBtn.focus();
        }).fail(function(xhr, textStatus) {
            ndmFeedbackSetBusy(false);
            if (xhr && xhr.status === 429) {
                ndmFeedbackSetError(ndmFeedbackRateLimitMessage(xhr));
                return;
            }
            ndmFeedbackSetError(ndmAjaxFailMessage(xhr, textStatus, url));
        });
    }

    (function setupNdmFeedback() {
        var modal = ndmFeedbackEl("ndmFeedbackModal");
        if (!modal) return;

        var openNav = ndmFeedbackEl("ndmFeedbackOpenNav");
        var openProjects = ndmFeedbackEl("ndmFeedbackOpenProjects");
        if (openNav) {
            openNav.addEventListener("click", function() { ndmFeedbackOpen(openNav); });
        }
        if (openProjects) {
            openProjects.addEventListener("click", function() { ndmFeedbackOpen(openProjects); });
        }

        ["ndmFeedbackClose", "ndmFeedbackCancel", "ndmFeedbackBackdrop"].forEach(function(id) {
            var el = ndmFeedbackEl(id);
            if (el) el.addEventListener("click", ndmFeedbackClose);
        });

        var categoryEl = ndmFeedbackEl("ndmFeedbackCategory");
        if (categoryEl) categoryEl.addEventListener("change", ndmFeedbackOnCategoryChange);

        var submitBtn = ndmFeedbackEl("ndmFeedbackSubmit");
        if (submitBtn) submitBtn.addEventListener("click", ndmFeedbackSubmit);

        var form = ndmFeedbackEl("ndmFeedbackForm");
        if (form) {
            form.addEventListener("submit", function(e) {
                e.preventDefault();
                ndmFeedbackSubmit();
            });
        }

        modal.addEventListener("keydown", function(e) {
            if (e.key === "Escape") {
                e.stopPropagation();
                ndmFeedbackClose();
                return;
            }
            if (e.key !== "Tab") return;
            var panel = ndmFeedbackEl("ndmFeedbackPanel");
            if (!panel) return;
            var focusable = Array.prototype.filter.call(
                panel.querySelectorAll("button, input, select, textarea, [href]"),
                function(el) { return !el.disabled && el.offsetParent !== null; }
            );
            if (!focusable.length) return;
            var first = focusable[0];
            var last = focusable[focusable.length - 1];
            if (e.shiftKey && document.activeElement === first) {
                e.preventDefault();
                last.focus();
            } else if (!e.shiftKey && document.activeElement === last) {
                e.preventDefault();
                first.focus();
            }
        });

        ndmFeedbackReset();
    })();

    function ndmGcsPersistUploadContext(uploadId, patch) {
        if (!uploadId || typeof sessionStorage === "undefined") return;
        try {
            var raw = sessionStorage.getItem(NDM_GCS_UPLOAD_CTX_KEY);
            var all = raw ? JSON.parse(raw) : {};
            all[uploadId] = Object.assign({}, all[uploadId] || {}, patch, { uploadId: uploadId });
            sessionStorage.setItem(NDM_GCS_UPLOAD_CTX_KEY, JSON.stringify(all));
        } catch (e) { /* quota or private mode */ }
    }

    function ndmGcsLoadUploadContext(uploadId) {
        if (!uploadId || typeof sessionStorage === "undefined") return null;
        try {
            var raw = sessionStorage.getItem(NDM_GCS_UPLOAD_CTX_KEY);
            var all = raw ? JSON.parse(raw) : {};
            return all[uploadId] || null;
        } catch (e) {
            return null;
        }
    }

    function ndmGcsClearUploadContext(uploadId) {
        if (!uploadId || typeof sessionStorage === "undefined") return;
        try {
            var raw = sessionStorage.getItem(NDM_GCS_UPLOAD_CTX_KEY);
            var all = raw ? JSON.parse(raw) : {};
            delete all[uploadId];
            sessionStorage.setItem(NDM_GCS_UPLOAD_CTX_KEY, JSON.stringify(all));
        } catch (e) { /* ignore */ }
    }

    function ndmGcsRecoverUploadSession(uploadId) {
        var ctx = ndmGcsLoadUploadContext(uploadId);
        if (!ctx || !ctx.projectName || !ctx.relativePaths || !ctx.relativePaths.length) {
            return $.Deferred().reject("no recovery context").promise();
        }
        return $.ajax($.extend({
            url: ndmApi("/gcs/upload/" + uploadId + "/recover") + ndmTokenQs(),
            type: "POST",
            contentType: "application/json",
            data: JSON.stringify({
                projectName: ctx.projectName,
                sanitizedName: ctx.sanitizedName,
                relativePaths: ctx.relativePaths
            }),
            dataType: "json",
            timeout: 120000
        }, ndmGcsAjaxOpts));
    }

    // Called repeatedly from the progress poller, so it must not re-commit on top
    // of a commit that is already running, and must not commit at all when the
    // session could not be recovered.
    function ndmGcsTryRecoverAndCommit(uploadId) {
        if (ndmGcsRecommitInFlight) return $.Deferred().reject("recovery already running").promise();
        ndmGcsRecommitInFlight = true;

        return ndmGcsRecoverUploadSession(uploadId)
            .then(function(res) {
                if (res && res.error) return $.Deferred().reject(res.error).promise();
                return ndmGcsCommitUpload(uploadId);
            })
            .always(function() {
                ndmGcsRecommitInFlight = false;
            });
    }

    function ndmGcsIsRemoteHost() {
        if (typeof location === "undefined") return true;
        var h = location.hostname;
        return h !== "localhost" && h !== "127.0.0.1";
    }

    function ndmGcsFileStallBudgetMs(item) {
        var sizeMb = (item && item.file ? item.file.size : 0) / (1024 * 1024);
        var mult = ndmGcsIsRemoteHost() ? 2 : 1;
        if (sizeMb > 500) return 90 * 60 * 1000 * mult;
        if (sizeMb > 100) return 45 * 60 * 1000 * mult;
        if (sizeMb > 25) return 20 * 60 * 1000 * mult;
        return 10 * 60 * 1000;
    }

    function ndmGcsSetError(msg) {
        var el = document.getElementById("gcsUploadError");
        if (!el) return;
        if (msg) {
            el.textContent = "";
            var label = document.createElement("strong");
            label.className = "ndm-gcs-error-label";
            label.textContent = "Error:";
            el.appendChild(label);
            el.appendChild(document.createTextNode(" " + String(msg)));
            el.hidden = false;
            ndmGcsSetLiveStatus(String(msg), "error");
            ndmGcsSetProgress(0, "Error — " + String(msg), false, 0, "", true);
        } else {
            el.textContent = "";
            el.hidden = true;
        }
    }

    function ndmGcsRenderFileList() {
        var list = document.getElementById("gcsUploadFileList");
        var startBtn = document.getElementById("gcsUploadStart");
        if (!list) return;
        list.innerHTML = "";
        var total = ndmGcsFiles.length;
        var totalBytes = 0;
        ndmGcsFiles.forEach(function(item) { totalBytes += item.file.size; });
        var preview = total > NDM_GCS_FILE_LIST_PREVIEW
            ? ndmGcsFiles.slice(0, NDM_GCS_FILE_LIST_PREVIEW)
            : ndmGcsFiles;

        if (total > NDM_GCS_FILE_LIST_PREVIEW) {
            var summary = document.createElement("li");
            summary.className = "ndm-gcs-file-list__summary";
            summary.textContent = total + " file(s) selected (" +
                (totalBytes / (1024 * 1024 * 1024)).toFixed(2) + " GB total) — showing first " +
                NDM_GCS_FILE_LIST_PREVIEW;
            list.appendChild(summary);
        }

        preview.forEach(function(item) {
            var li = document.createElement("li");
            var name = document.createElement("span");
            name.className = "name";
            name.textContent = item.relativePath || item.file.name;
            var meta = document.createElement("span");
            meta.className = "meta";
            meta.textContent = (item.file.size / (1024 * 1024)).toFixed(2) + " MB";
            var rm = document.createElement("button");
            rm.type = "button";
            rm.className = "btn-ghost";
            rm.textContent = "Remove";
            rm.addEventListener("click", function() {
                ndmGcsFiles = ndmGcsFiles.filter(function(x) { return x !== item; });
                ndmGcsRenderFileList();
            });
            li.appendChild(name);
            li.appendChild(meta);
            li.appendChild(rm);
            list.appendChild(li);
        });
        if (startBtn) {
            startBtn.disabled = !ndmGcsEnabled || !ndmGcsFiles.length || !(document.getElementById("gcsProjectName") || {}).value.trim();
        }
    }

    function ndmGcsNormalizeRelativePath(raw, fallbackName) {
        var s = String(raw || fallbackName || "file").replace(/\\/g, "/").replace(/^\/+/, "");
        var parts = s.split("/").filter(function(p) { return p && p !== "." && p !== ".."; });
        return parts.join("/") || fallbackName || "file";
    }

    function ndmGcsReadAllDirectoryEntries(reader) {
        return new Promise(function(resolve, reject) {
            var all = [];
            function readBatch() {
                reader.readEntries(function(entries) {
                    if (!entries.length) return resolve(all);
                    all = all.concat(Array.prototype.slice.call(entries));
                    readBatch();
                }, reject);
            }
            readBatch();
        });
    }

    function ndmGcsTraverseEntry(entry, prefix) {
        if (entry.isFile) {
            return new Promise(function(resolve, reject) {
                entry.file(function(file) {
                    resolve([{ file: file, relativePath: ndmGcsNormalizeRelativePath(prefix + file.name) }]);
                }, reject);
            });
        }
        if (entry.isDirectory) {
            var dirPrefix = prefix + entry.name + "/";
            return ndmGcsReadAllDirectoryEntries(entry.createReader()).then(function(entries) {
                return Promise.all(entries.map(function(e) {
                    return ndmGcsTraverseEntry(e, dirPrefix);
                })).then(function(chunks) {
                    return Array.prototype.concat.apply([], chunks);
                });
            });
        }
        return Promise.resolve([]);
    }

    function ndmGcsCollectDroppedItems(dataTransfer) {
        if (!dataTransfer) return Promise.resolve([]);

        var items = dataTransfer.items;
        if (items && items.length && items[0].webkitGetAsEntry) {
            var entries = [];
            for (var i = 0; i < items.length; i++) {
                var entry = items[i].webkitGetAsEntry();
                if (entry) entries.push(entry);
            }
            if (entries.length) {
                return Promise.all(entries.map(function(entry) {
                    return ndmGcsTraverseEntry(entry, "");
                })).then(function(chunks) {
                    return Array.prototype.concat.apply([], chunks);
                });
            }
        }

        return Promise.resolve(Array.prototype.map.call(dataTransfer.files || [], function(f) {
            return {
                file: f,
                relativePath: ndmGcsNormalizeRelativePath(f.webkitRelativePath || f.name)
            };
        }));
    }

    function ndmGcsAddFileItems(items) {
        var seen = Object.create(null);
        ndmGcsFiles.forEach(function(it) {
            seen[it.relativePath] = true;
        });
        (items || []).forEach(function(it) {
            if (!it || !it.file) return;
            var rel = ndmGcsNormalizeRelativePath(it.relativePath, it.file.name);
            if (seen[rel]) return;
            seen[rel] = true;
            ndmGcsFiles.push({ file: it.file, relativePath: rel });
        });
        ndmGcsSetError("");
        ndmGcsRenderFileList();
    }

    function ndmGcsSetProjectStatus(text, kind) {
        var el = document.getElementById("gcsProjectStatus");
        if (!el) return;
        el.textContent = text || "";
        el.className = "file-meta ndm-gcs-project-status" + (kind ? " ndm-gcs-project-status--" + kind : "");
    }

    function ndmGcsHideSuggest() {
        var list = document.getElementById("gcsProjectSuggest");
        var input = document.getElementById("gcsProjectName");
        if (list) list.hidden = true;
        if (input) input.setAttribute("aria-expanded", "false");
        ndmGcsSuggestIndex = -1;
    }

    function ndmGcsShowSuggest() {
        var list = document.getElementById("gcsProjectSuggest");
        var input = document.getElementById("gcsProjectName");
        if (!list || !input || input.disabled) return;
        list.hidden = false;
        input.setAttribute("aria-expanded", "true");
    }

    function ndmGcsSelectProject(item) {
        var input = document.getElementById("gcsProjectName");
        if (!input || !item) return;
        input.value = item.displayName || item.name || "";
        ndmGcsHideSuggest();
        ndmGcsRenderFileList();
        ndmGcsUpdateProjectUriPreview();
    }

    function ndmGcsUpdateProjectUriPreview() {
        var uriEl = document.getElementById("gcsProjectUri");
        var input = document.getElementById("gcsProjectName");
        if (!uriEl || !input) return;
        var val = input.value.trim();
        if (!val || !ndmGcsEnabled) {
            uriEl.hidden = true;
            return;
        }
        uriEl.hidden = false;
        uriEl.textContent = "Will upload under project: " + val.replace(/\s+/g, "_").substring(0, 100);
    }

    function ndmGcsFilterProjects(query) {
        var q = String(query || "").trim().toLowerCase();
        if (!q) return ndmGcsProjectsCache.slice(0, 50);
        return ndmGcsProjectsCache.filter(function(p) {
            return (p.name && p.name.toLowerCase().indexOf(q) !== -1) ||
                (p.displayName && p.displayName.toLowerCase().indexOf(q) !== -1);
        }).slice(0, 50);
    }

    function ndmGcsRenderProjectSuggest(query) {
        var list = document.getElementById("gcsProjectSuggest");
        var input = document.getElementById("gcsProjectName");
        if (!list || !input) return;

        var matches = ndmGcsFilterProjects(query);
        list.innerHTML = "";
        ndmGcsSuggestIndex = -1;

        if (!ndmGcsEnabled) {
            list.innerHTML = "<li class=\"ndm-gcs-project-suggest__empty\">Cloud storage is not available on this server.</li>";
            ndmGcsShowSuggest();
            return;
        }

        if (!matches.length) {
            var empty = document.createElement("li");
            empty.className = "ndm-gcs-project-suggest__empty";
            empty.textContent = query
                ? "No matching projects — press Enter to use \"" + query + "\" as a new title."
                : (ndmGcsProjectsCache.length
                    ? "Type to search " + ndmGcsProjectsCache.length + " project(s)."
                    : "No projects yet — type a new title.");
            list.appendChild(empty);
            ndmGcsShowSuggest();
            return;
        }

        matches.forEach(function(item, i) {
            var li = document.createElement("li");
            var btn = document.createElement("button");
            btn.type = "button";
            btn.className = "ndm-gcs-project-suggest__item";
            btn.setAttribute("role", "option");
            btn.setAttribute("data-index", String(i));
            var title = document.createElement("span");
            title.textContent = item.displayName || item.name || "";
            var meta = document.createElement("span");
            meta.className = "ndm-gcs-project-suggest__meta";
            meta.textContent = item.name || "";
            btn.appendChild(title);
            btn.appendChild(meta);
            btn.addEventListener("mousedown", function(e) {
                e.preventDefault();
                ndmGcsSelectProject(item);
            });
            li.appendChild(btn);
            list.appendChild(li);
        });
        ndmGcsShowSuggest();
    }

    function ndmGcsProjectsCacheKey(st) {
        if (st && st.enabled) {
            return "gcs-enabled";
        }
        return ndmGcsCacheKeyStr || "";
    }

    function ndmGcsProjectsCacheFresh(cacheKey) {
        if (!cacheKey || ndmGcsProjectsCacheMeta.key !== cacheKey) return false;
        if (!ndmGcsProjectsCache.length && ndmGcsProjectsCacheMeta.fetchedAt === 0) return false;
        return Date.now() - ndmGcsProjectsCacheMeta.fetchedAt < NDM_GCS_PROJECTS_CACHE_TTL_MS;
    }

    function ndmGcsReadProjectsSessionCache(cacheKey) {
        try {
            var raw = sessionStorage.getItem(NDM_GCS_PROJECTS_CACHE_STORAGE);
            if (!raw) return null;
            var parsed = JSON.parse(raw);
            if (!parsed || parsed.key !== cacheKey) return null;
            if (Date.now() - parsed.fetchedAt > NDM_GCS_PROJECTS_CACHE_TTL_MS) return null;
            return parsed;
        } catch (e) {
            return null;
        }
    }

    function ndmGcsWriteProjectsSessionCache(cacheKey, projects) {
        try {
            sessionStorage.setItem(NDM_GCS_PROJECTS_CACHE_STORAGE, JSON.stringify({
                key: cacheKey,
                fetchedAt: Date.now(),
                projects: projects || []
            }));
        } catch (e) { /* quota / private mode */ }
    }

    function ndmGcsClearProjectsCache() {
        ndmGcsProjectsCache = [];
        ndmGcsProjectsCacheMeta = { key: "", fetchedAt: 0 };
        try { sessionStorage.removeItem(NDM_GCS_PROJECTS_CACHE_STORAGE); } catch (e) { /* ignore */ }
    }

    function ndmGcsStoreProjectsCache(projects, cacheKey) {
        ndmGcsProjectsCache = projects || [];
        ndmGcsProjectsCacheMeta = { key: cacheKey, fetchedAt: Date.now() };
        ndmGcsWriteProjectsSessionCache(cacheKey, ndmGcsProjectsCache);
        ndmTaskNameRefreshHint();
        var taskNameEl = document.getElementById("taskName");
        ndmTaskNameUpdateGcsStatus(taskNameEl ? taskNameEl.value : "");
    }

    function ndmGcsSetProjectStatusFromCache(fromSession) {
        var suffix = fromSession ? " (loaded from cache)" : " (cached)";
        ndmGcsSetProjectStatus(
            ndmGcsProjectsCache.length
                ? ndmGcsProjectsCache.length + " project(s) — type to search or pick from the list." + suffix
                : "No existing projects found — type a new title to create one." + suffix,
            ""
        );
    }

    function ndmGcsMergeProjectIntoCache(projectName, sanitizedName) {
        if (!sanitizedName) return;
        var displayName = projectName || sanitizedName.replace(/_/g, " ");
        var exists = ndmGcsProjectsCache.some(function(p) {
            return p.name === sanitizedName;
        });
        if (!exists) {
            ndmGcsProjectsCache.push({ name: sanitizedName, displayName: displayName });
            ndmGcsProjectsCache.sort(function(a, b) {
                return (a.displayName || a.name).localeCompare(b.displayName || b.name);
            });
            if (ndmGcsProjectsCacheMeta.key) {
                ndmGcsWriteProjectsSessionCache(ndmGcsProjectsCacheMeta.key, ndmGcsProjectsCache);
            }
        }
        ndmTaskNameRefreshHint();
        var taskNameEl = document.getElementById("taskName");
        ndmTaskNameUpdateGcsStatus(taskNameEl ? taskNameEl.value : "");
    }

    function ndmGcsForgetProjectFromCache(projectName) {
        var sanitized = ndmSanitizeProjectName(projectName);
        if (!sanitized) return;
        var before = ndmGcsProjectsCache.length;
        ndmGcsProjectsCache = ndmGcsProjectsCache.filter(function(p) {
            return p.name !== sanitized;
        });
        if (ndmGcsProjectsCache.length === before) return;
        if (ndmGcsProjectsCacheMeta.key) {
            ndmGcsWriteProjectsSessionCache(ndmGcsProjectsCacheMeta.key, ndmGcsProjectsCache);
        }
        ndmTaskNameRefreshHint();
        var taskNameEl = document.getElementById("taskName");
        ndmTaskNameUpdateGcsStatus(taskNameEl ? taskNameEl.value : "");
    }

    function ndmSanitizeProjectName(name, fallback) {
        var sanitized = String(name || "")
            .trim()
            .replace(/[^a-zA-Z0-9_\-\s]/g, "")
            .replace(/\s+/g, "_")
            .substring(0, 100);
        return sanitized || fallback || "";
    }

    function ndmGcsFindCachedProject(sanitized) {
        if (!sanitized) return null;
        for (var i = 0; i < ndmGcsProjectsCache.length; i++) {
            if (ndmGcsProjectsCache[i].name === sanitized) {
                return ndmGcsProjectsCache[i];
            }
        }
        return null;
    }

    function ndmTaskNameGcsIsDuplicate(rawName) {
        if (!ndmGcsEnabled) return false;
        var sanitized = ndmSanitizeProjectName(rawName);
        if (!sanitized) return false;
        if (ndmReprocessSanitizedName && sanitized === ndmReprocessSanitizedName) return false;
        return !!ndmGcsFindCachedProject(sanitized);
    }

    function ndmTaskNameGcsDuplicateMessage(rawName) {
        var sanitized = ndmSanitizeProjectName(rawName);
        var existing = ndmGcsFindCachedProject(sanitized);
        var label = existing && existing.displayName ? existing.displayName : sanitized;
        return 'A project named "' + label + '" already exists in cloud storage. Choose a different name.';
    }

    var ndmTaskNameCheckTimer = null;

    function ndmTaskNameRefreshHint() {
        var hint = document.getElementById("taskNameHint");
        if (!hint) return;
        if (!ndmGcsEnabled) {
            hint.textContent = "Required — shown in the task list so you can identify this job.";
            return;
        }
        var n = ndmGcsProjectsCache.length;
        if (n) {
            hint.textContent = "Required — must be unique. " + n + " existing cloud project(s); names match after removing special characters.";
        } else {
            hint.textContent = "Required — must be unique in cloud storage. No existing projects found yet.";
        }
    }

    function ndmTaskNameUpdateGcsStatus(rawName) {
        var statusEl = document.getElementById("taskNameGcsStatus");
        var inputEl = document.getElementById("taskName");
        if (!statusEl || !inputEl) return;

        if (!ndmGcsEnabled) {
            statusEl.hidden = true;
            statusEl.textContent = "";
            statusEl.className = "file-meta project-name-gcs-status";
            inputEl.classList.remove("ndm-input--duplicate-name");
            return;
        }

        var trimmed = String(rawName || "").trim();
        if (!trimmed) {
            statusEl.hidden = true;
            statusEl.textContent = "";
            statusEl.className = "file-meta project-name-gcs-status";
            inputEl.classList.remove("ndm-input--duplicate-name");
            return;
        }

        var sanitized = ndmSanitizeProjectName(trimmed);
        if (!sanitized) {
            statusEl.hidden = false;
            statusEl.textContent = "Enter letters or numbers — special characters are removed for cloud storage.";
            statusEl.className = "file-meta project-name-gcs-status project-name-gcs-status--warn";
            inputEl.classList.remove("ndm-input--duplicate-name");
            return;
        }

        var existing = ndmGcsFindCachedProject(sanitized);
        if (existing && !(ndmReprocessSanitizedName && sanitized === ndmReprocessSanitizedName)) {
            var label = existing.displayName || existing.name;
            statusEl.hidden = false;
            statusEl.textContent = 'Already in cloud storage as "' + label + '". Choose a different name.';
            statusEl.className = "file-meta project-name-gcs-status project-name-gcs-status--warn";
            inputEl.classList.add("ndm-input--duplicate-name");
            return;
        }

        if (ndmReprocessSanitizedName && sanitized === ndmReprocessSanitizedName) {
            statusEl.hidden = false;
            statusEl.textContent = 'Re-processing incomplete project — will update "' + sanitized + '" when the job completes.';
            statusEl.className = "file-meta project-name-gcs-status project-name-gcs-status--ok";
            inputEl.classList.remove("ndm-input--duplicate-name");
            return;
        }

        statusEl.hidden = false;
        statusEl.textContent = 'Will be stored as "' + sanitized + '" — name is available.';
        statusEl.className = "file-meta project-name-gcs-status project-name-gcs-status--ok";
        inputEl.classList.remove("ndm-input--duplicate-name");
    }

    function ndmTaskNameScheduleGcsCheck() {
        if (ndmTaskNameCheckTimer) clearTimeout(ndmTaskNameCheckTimer);
        ndmTaskNameCheckTimer = setTimeout(function() {
            ndmTaskNameCheckTimer = null;
            var inputEl = document.getElementById("taskName");
            ndmTaskNameUpdateGcsStatus(inputEl ? inputEl.value : "");
        }, 300);
    }

    function ndmGcsSetupHintHtml(st) {
        var base = (st && st.reason) ? st.reason : "GCS is not connected on this server.";
        var local = "";
        if (typeof location !== "undefined") {
            var host = location.hostname;
            if (host === "localhost" || host === "127.0.0.1") {
                local = " Local dev: set GCS_BUCKET in .env, run gcloud auth application-default login, then " +
                    "docker compose -f docker-compose.dev.yml -f docker-compose.gcs-adc.yml up -d --force-recreate " +
                    "(recreate after every gcloud login — the container only reads ADC at startup). " +
                    "If you see invalid_rapt / reauth errors, use a service-account JSON key with docker-compose.gcs.yml instead.";
            }
        }
        return base + local;
    }

    /** Load project list; uses memory + sessionStorage cache unless forceRefresh. */
    function ndmGcsLoadProjects(forceRefresh) {
        if (!ndmGcsEnabled) {
            return $.when();
        }

        var cacheKey = ndmGcsCacheKeyStr;
        var input = document.getElementById("gcsProjectName");
        var query = input ? input.value : "";

        if (!forceRefresh && ndmGcsProjectsCacheFresh(cacheKey)) {
            ndmGcsSetProjectStatusFromCache(false);
            ndmGcsRenderProjectSuggest(query);
            ndmTaskNameRefreshHint();
            ndmTaskNameUpdateGcsStatus((document.getElementById("taskName") || {}).value || "");
            return $.when();
        }

        if (!forceRefresh) {
            var stored = ndmGcsReadProjectsSessionCache(cacheKey);
            if (stored && stored.projects) {
                ndmGcsStoreProjectsCache(stored.projects, cacheKey);
                ndmGcsProjectsCacheMeta.fetchedAt = stored.fetchedAt;
                ndmGcsSetProjectStatusFromCache(true);
                ndmGcsRenderProjectSuggest(query);
                return $.when();
            }
        }

        if (ndmGcsProjectsFetch) {
            return ndmGcsProjectsFetch.then(function() {
                ndmGcsRenderProjectSuggest(query);
            });
        }

        ndmGcsSetProjectStatus("Loading projects…", "loading");
        var url = ndmApi("/gcs/projects") + ndmTokenQs();
        if (forceRefresh) {
            url += (url.indexOf("?") >= 0 ? "&" : "?") + "refresh=1";
        }

        ndmGcsProjectsFetch = ndmGcsGet(url).done(function(data) {
            if (data && data.error) {
                ndmGcsClearProjectsCache();
                ndmGcsSetProjectStatus(data.error, "error");
                return;
            }
            var projects = (data && data.projects) ? data.projects : [];
            if (data && data.projects) {
                ndmGcsCacheKeyStr = "gcs-enabled";
                cacheKey = ndmGcsCacheKeyStr;
            }
            ndmGcsStoreProjectsCache(projects, cacheKey);
            ndmGcsSetProjectStatus(
                ndmGcsProjectsCache.length
                    ? ndmGcsProjectsCache.length + " project(s) available — type to search or pick from the list."
                    : "No existing projects found — type a new title to create one.",
                ""
            );
        }).fail(function(xhr, status) {
            if (!ndmGcsProjectsCacheFresh(cacheKey)) {
                ndmGcsClearProjectsCache();
            }
            ndmGcsSetProjectStatus(ndmAjaxFailMessage(xhr, status, ndmApi("/gcs/projects")), "error");
        }).always(function() {
            ndmGcsProjectsFetch = null;
            ndmGcsRenderProjectSuggest(input ? input.value : "");
        });

        return ndmGcsProjectsFetch;
    }

    function ndmGcsRefreshProjects() {
        return ndmGcsLoadProjects(true);
    }

    function ndmGcsApplyStatus(st) {
        var view = document.getElementById("ndmViewUploads");
        var nameEl = document.getElementById("gcsProjectName");
        var refreshBtn = document.getElementById("gcsRefreshProjects");
        ndmGcsEnabled = !!(st && st.enabled);
        ndmGcsDirectUpload = !!(st && st.directUpload);
        if (view) view.setAttribute("aria-disabled", ndmGcsEnabled ? "false" : "true");
        if (nameEl) {
            nameEl.disabled = false;
            nameEl.placeholder = ndmGcsEnabled
                ? "Search or type project title…"
                : "Cloud storage unavailable on this server";
        }
        if (refreshBtn) refreshBtn.disabled = !ndmGcsEnabled;
        if (!ndmGcsEnabled) {
            ndmGcsHideSuggest();
            ndmGcsClearProjectsCache();
            ndmGcsSetError(ndmGcsSetupHintHtml(st));
            ndmGcsSetProjectStatus("Uploads unavailable until cloud storage is connected on this server.", "error");
            ndmTaskNameRefreshHint();
            ndmTaskNameUpdateGcsStatus("");
        } else {
            ndmGcsSetError("");
            ndmGcsCacheKeyStr = ndmGcsProjectsCacheKey(st);
            ndmGcsLoadProjects(false);
        }
        ndmGcsRenderFileList();
        ndmProjectsApplyGcsStatus();
    }

    var ndmProjectsAll = [];
    var ndmProjectsLoaded = false;
    var ndmProjectsFetch = null;
    var ndmProjectsFilter = "all";
    var ndmProjectsSearchQuery = "";
    var ndmProjectsTimer = null;
    var ndmProjectsPendingLoad = null;
    var ndmProjectsLastLoadAt = 0;
    var NDM_PROJECTS_REFRESH_MS = 30 * 1000;
    // Floor between background loads. The in-flight guard alone only prevents
    // overlap: repeated callers still produce one saturated batch after another.
    var NDM_PROJECTS_MIN_LOAD_GAP_MS = 2 * 1000;
    // name -> {li, signature}. Reused across re-renders so an open "Browse files"
    // or "Activity" <details> (and its scroll position) survives background polling
    // when that row's underlying data hasn't actually changed.
    var ndmProjectsItemNodes = {};

    function ndmReprocessDownloadUrl(projectName, filePath) {
        var qs = ndmTokenQs();
        var sep = qs.indexOf("?") >= 0 ? "&" : "?";
        return ndmApi("/gcs/projects/" + encodeURIComponent(projectName) + "/download") +
            qs + sep + "path=" + encodeURIComponent(filePath);
    }

    function ndmReprocessLoadIntoHome(project, files) {
        var def = $.Deferred();
        app.resetUpload();

        var displayName = project.displayName || project.name.replace(/_/g, " ");
        $("#taskName").val(displayName);
        ndmReprocessSanitizedName = project.name;
        ndmTaskNameUpdateGcsStatus(displayName);

        if (typeof window.ndmShowView === "function") {
            window.ndmShowView("home");
        }

        app.error("");
        setMapGpsStatus("Loading " + files.length + " file(s) from cloud storage…", true);

        var loaded = 0;
        var failed = null;
        var idx = 0;
        var active = 0;
        var concurrency = 4;

        function pump() {
            if (failed) {
                if (def.state() === "pending") def.reject(failed);
                return;
            }
            if (loaded >= files.length) {
                ndmSyncDropzoneFileState();
                setTimeout(function() {
                    if (ndmGpsMap) ndmGpsMap.invalidateSize();
                }, 350);
                if (def.state() === "pending") def.resolve();
                return;
            }
            while (active < concurrency && idx < files.length) {
                (function(fileMeta) {
                    active++;
                    var url = ndmReprocessDownloadUrl(project.name, fileMeta.path);
                    fetch(url, { credentials: "same-origin", cache: "no-store" })
                        .then(function(resp) {
                            if (!resp.ok) {
                                throw new Error("Failed to load " + fileMeta.name + " (HTTP " + resp.status + ")");
                            }
                            return resp.blob().then(function(blob) {
                                var type = fileMeta.contentType || blob.type || "application/octet-stream";
                                var file = new File([blob], fileMeta.name, {
                                    type: type,
                                    lastModified: Date.now()
                                });
                                dz.addFile(file);
                            });
                        })
                        .then(function() {
                            active--;
                            loaded++;
                            setMapGpsStatus(
                                "Loaded " + loaded + " of " + files.length + " file(s) from cloud storage…",
                                true
                            );
                            pump();
                        })
                        .catch(function(err) {
                            if (!failed) failed = err && err.message ? err.message : String(err);
                            active--;
                            pump();
                        });
                })(files[idx++]);
            }
        }

        pump();
        return def.promise();
    }

    var NDM_PROJECTS_STATUS_LABELS = {
        queued: "In progress",
        running: "In progress",
        succeeded: "Succeeded",
        failed: "Failed",
        canceled: "Failed",
        deleted: "Deleted",
        incomplete: "Incomplete",
        archived: "Archived"
    };

    var NDM_HISTORY_ACTIONS = {
        created: "created",
        uploaded: "uploaded images for",
        queued: "queued (waiting for capacity)",
        launching: "queued",
        routed: "started processing",
        finished: "finished",
        failed: "failed",
        canceled: "canceled",
        restarted: "restarted",
        deleted: "deleted"
    };

    function ndmProjectsSetStatus(text, kind) {
        var el = document.getElementById("ndmProjectsStatus");
        if (!el) return;
        el.textContent = text || "";
        el.className = "file-meta ndm-incomplete-status";
        if (kind === "loading") el.classList.add("ndm-incomplete-status--loading");
        if (kind === "error") el.classList.add("ndm-incomplete-status--error");
    }

    function ndmProjectsSetError(text) {
        var el = document.getElementById("ndmProjectsError");
        if (!el) return;
        if (text) {
            el.textContent = text;
            el.hidden = false;
        } else {
            el.textContent = "";
            el.hidden = true;
        }
    }

    function ndmProjectsFormatDate(ms) {
        if (!ms) return "—";
        try { return new Date(ms).toLocaleString(); } catch (e) { return String(ms); }
    }

    function ndmProjectsActorLabel(actor) {
        if (!actor) return "system";
        if (actor.email) {
            return actor.email === ndmSignedInEmail ? actor.email + " (you)" : actor.email;
        }
        if (actor.source === "api") return "API token";
        if (actor.source === "local") return "local user";
        return "system";
    }

    function ndmProjectsDeriveStatus(proj) {
        if (proj.archived) return "archived";
        // Legacy task deletion was attached to a UUID, not the project folder.
        // Keep surviving folder outputs visible by deriving their bucket state.
        if (proj.job && !(proj.hasFolder && proj.job.status === "deleted")) return proj.job.status;
        if (proj.isIncomplete) return "incomplete";
        return "succeeded";
    }

    function ndmProjectsMatchesFilter(proj) {
        var status = ndmProjectsDeriveStatus(proj);
        if (ndmProjectsFilter === "all") return status !== "deleted" && status !== "archived";
        if (ndmProjectsFilter === "archived") return status === "archived";
        if (ndmProjectsFilter === "active") return status === "queued" || status === "running";
        if (ndmProjectsFilter === "succeeded") return status === "succeeded";
        if (ndmProjectsFilter === "failed") return status === "failed" || status === "canceled";
        if (ndmProjectsFilter === "incomplete") return status === "incomplete";
        return true;
    }

    function ndmProjectsMatchesSearch(proj) {
        if (!ndmProjectsSearchQuery) return true;
        var q = ndmProjectsSearchQuery.toLowerCase();
        var name = (proj.displayName || proj.name || "").toLowerCase();
        return name.indexOf(q) >= 0;
    }

    function ndmProjectsArchiveUrl(projectName, paths) {
        var url = ndmApi("/gcs/projects/" + encodeURIComponent(projectName) + "/archive") + ndmTokenQs();
        if (paths && paths.length) {
            url += (url.indexOf("?") >= 0 ? "&" : "?") + "paths=" + paths.map(encodeURIComponent).join(",");
        }
        return url;
    }

    function ndmProjectsDownloadFileUrl(projectName, filePath) {
        var qs = ndmTokenQs();
        var sep = qs.indexOf("?") >= 0 ? "&" : "?";
        return ndmApi("/gcs/projects/" + encodeURIComponent(projectName) + "/download") +
            qs + sep + "path=" + encodeURIComponent(filePath);
    }

    function ndmProjectsFormatSize(bytes) {
        if (!bytes || bytes <= 0) return "";
        if (bytes < 1024) return bytes + " B";
        if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
        if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + " MB";
        return (bytes / (1024 * 1024 * 1024)).toFixed(2) + " GB";
    }

    // Turns a flat list of {path, size, contentType} into a nested tree so the
    // browser can navigate one folder at a time instead of dumping every path
    // as a single flat line.
    // Large projects (160k orthophoto tiles) are listed one folder page at a
    // time. A dir node is "fetched" once its first page is known and
    // "complete" once every page is.
    function ndmProjectsEnsureDir(root, dirPath) {
        var node = root;
        var acc = "";
        String(dirPath || "").split("/").forEach(function(part) {
            if (!part) return;
            acc += part + "/";
            var child = node.children[part];
            if (!child || child.type !== "dir") {
                child = { type: "dir", name: part, path: acc, children: {}, complete: false, fetched: false, nextPageToken: null };
                node.children[part] = child;
            }
            node = child;
        });
        return node;
    }

    function ndmProjectsAddFiles(root, files) {
        (files || []).forEach(function(f) {
            var p = String(f.path || "");
            var slash = p.lastIndexOf("/");
            var parent = slash >= 0 ? ndmProjectsEnsureDir(root, p.slice(0, slash + 1)) : root;
            var name = p.slice(slash + 1);
            if (name) parent.children[name] = { type: "file", name: name, path: f.path, size: f.size, contentType: f.contentType };
        });
    }

    function ndmProjectsAddFolders(root, folders) {
        (folders || []).forEach(function(f) {
            var node = ndmProjectsEnsureDir(root, f.path);
            node.complete = !!f.complete;
            node.nextPageToken = f.nextPageToken || null;
            node.fetched = node.complete || !!node.nextPageToken;
        });
    }

    function ndmProjectsBuildFileTree(files, folders) {
        var root = { type: "dir", name: "", path: "", children: {}, complete: true, fetched: true, nextPageToken: null };
        ndmProjectsAddFolders(root, folders);
        ndmProjectsAddFiles(root, files);
        return root;
    }

    function ndmProjectsDirKnown(node) {
        if (!node.complete) return false;
        return Object.keys(node.children).every(function(k) {
            var child = node.children[k];
            return child.type !== "dir" || ndmProjectsDirKnown(child);
        });
    }

    function ndmProjectsTreeNodeAtPath(root, pathParts) {
        var node = root;
        for (var i = 0; i < pathParts.length; i++) {
            node = node && node.children && node.children[pathParts[i]];
            if (!node || node.type !== "dir") return null;
        }
        return node;
    }

    function ndmProjectsCollectFiles(node) {
        var result = [];
        Object.keys(node.children).forEach(function(key) {
            var child = node.children[key];
            if (child.type === "file") result.push(child);
            else result = result.concat(ndmProjectsCollectFiles(child));
        });
        return result;
    }

    var NDM_CAD_EPSG = [
        [6416, "NAD83(2011) California zone 1 (ftUS)"],
        [6418, "NAD83(2011) California zone 2 (ftUS)"],
        [6420, "NAD83(2011) California zone 3 (ftUS)"],
        [6422, "NAD83(2011) California zone 4 (ftUS)"],
        [6424, "NAD83(2011) California zone 5 (ftUS)"],
        [6426, "NAD83(2011) California zone 6 (ftUS)"],
        [2225, "NAD83 California zone 1 (ftUS)"],
        [2226, "NAD83 California zone 2 (ftUS)"],
        [2227, "NAD83 California zone 3 (ftUS)"],
        [2228, "NAD83 California zone 4 (ftUS)"],
        [2229, "NAD83 California zone 5 (ftUS)"],
        [2230, "NAD83 California zone 6 (ftUS)"],
        [32610, "WGS 84 / UTM zone 10N"],
        [32611, "WGS 84 / UTM zone 11N"]
    ];

    function ndmCadOrthoFiles(files) {
        return (files || []).filter(function(f) {
            return f && /^odm_orthophoto\/odm_orthophoto_(small|\d+)\.tif$/.test(f.path);
        });
    }

    function ndmCadOrthoLabel(path) {
        var match = /odm_orthophoto_(\d+)\.tif$/.exec(path || "");
        if (match) return "CAD orthophoto (EPSG:" + match[1] + ")";
        return "CAD orthophoto (source CRS)";
    }

    function ndmCadExportUrl(projectName) {
        return ndmApi("/gcs/projects/" + encodeURIComponent(projectName) + "/ortho-export") + ndmTokenQs();
    }

    function ndmCadExportEstimateUrl(projectName) {
        return ndmApi("/gcs/projects/" + encodeURIComponent(projectName) + "/ortho-export/estimate") + ndmTokenQs();
    }

    function ndmCadExportDescribe(data) {
        var doc = data && data.status;
        if (!doc) return "";
        if (doc.status === "queued") return "Queued. The CAD orthophoto job is starting.";
        if (doc.status === "running") return "CAD orthophoto job running. A large orthophoto can take a while.";
        if (doc.status === "failed") return doc.error || "CAD orthophoto job failed.";
        if (doc.status === "succeeded") {
            var verify = doc.verify && doc.verify.message ? " " + doc.verify.message : "";
            return "CAD orthophoto is ready." + verify;
        }
        return "";
    }

    function ndmCadExportMount(host, projectName, onFinished) {
        if (host._ndmCadTimer) {
            clearInterval(host._ndmCadTimer);
            host._ndmCadTimer = null;
        }
        if (host._ndmEstimateTimer) {
            clearTimeout(host._ndmEstimateTimer);
            host._ndmEstimateTimer = null;
        }
        ndmGcsGet(ndmCadExportUrl(projectName)).done(function(data) {
            if (!data || data.configured === false) return;
            ndmCadExportRender(host, projectName, data, onFinished);
        });
    }

    function ndmCadExportRender(host, projectName, data, onFinished) {
        host.innerHTML = "";
        var title = document.createElement("div");
        title.textContent = "CAD orthophoto";
        title.style.cssText = "font-size:0.8125rem;font-weight:600;margin-bottom:0.35rem";
        host.appendChild(title);

        var row = document.createElement("div");
        row.style.cssText = "display:flex;flex-wrap:wrap;gap:0.5rem;align-items:center";

        var gsd = document.createElement("input");
        gsd.type = "number";
        gsd.min = "0.01";
        gsd.step = "any";
        gsd.value = "5";
        gsd.className = "ndm-input";
        gsd.style.cssText = "width:5rem";
        gsd.setAttribute("aria-label", "Ground resolution");

        var unit = document.createElement("select");
        unit.className = "ndm-select";
        unit.setAttribute("aria-label", "Ground resolution unit");
        [["cm", "cm"], ["m", "m"], ["ft (US survey)", "ft (US survey)"]].forEach(function(pair) {
            var opt = document.createElement("option");
            opt.value = pair[0];
            opt.textContent = pair[1];
            unit.appendChild(opt);
        });

        var keep = document.createElement("input");
        keep.type = "radio";
        keep.name = "ndm-cad-crs-" + projectName + "-" + Date.now();
        keep.checked = true;
        var reproject = document.createElement("input");
        reproject.type = "radio";
        reproject.name = keep.name;

        var keepLabel = document.createElement("label");
        keepLabel.className = "checkbox-row";
        keepLabel.appendChild(keep);
        var keepText = document.createElement("span");
        keepText.textContent = "Keep source CRS";
        keepLabel.appendChild(keepText);

        var reprojectLabel = document.createElement("label");
        reprojectLabel.className = "checkbox-row";
        reprojectLabel.appendChild(reproject);
        var reprojectText = document.createElement("span");
        reprojectText.textContent = "Reproject";
        reprojectLabel.appendChild(reprojectText);

        var epsg = document.createElement("select");
        epsg.className = "ndm-select";
        epsg.disabled = true;
        epsg.setAttribute("aria-label", "Target coordinate system");
        var placeholder = document.createElement("option");
        placeholder.value = "";
        placeholder.textContent = "Select a zone";
        epsg.appendChild(placeholder);
        NDM_CAD_EPSG.forEach(function(pair) {
            var opt = document.createElement("option");
            opt.value = String(pair[0]);
            opt.textContent = "EPSG:" + pair[0] + " " + pair[1];
            epsg.appendChild(opt);
        });
        var other = document.createElement("option");
        other.value = "other";
        other.textContent = "Other EPSG";
        epsg.appendChild(other);

        var epsgOther = document.createElement("input");
        epsgOther.type = "number";
        epsgOther.className = "ndm-input";
        epsgOther.placeholder = "EPSG";
        epsgOther.style.cssText = "width:6rem";
        epsgOther.hidden = true;
        epsgOther.setAttribute("aria-label", "Other EPSG code");

        function syncCrs() {
            var on = reproject.checked;
            epsg.disabled = !on;
            epsgOther.hidden = !on || epsg.value !== "other";
            epsgOther.disabled = !on || epsg.value !== "other";
        }
        keep.addEventListener("change", syncCrs);
        reproject.addEventListener("change", syncCrs);
        epsg.addEventListener("change", syncCrs);

        var warnEl = document.createElement("div");
        warnEl.className = "file-meta";
        warnEl.style.cssText = "margin-top:0.25rem";
        var estimateSeq = 0;

        var ESTIMATE_COLOR = "";
        var WARN_COLOR = "#ffb020";

        function setEstimateText(text, warn) {
            warnEl.textContent = text || "";
            warnEl.style.color = warn ? WARN_COLOR : ESTIMATE_COLOR;
        }

        function estimateText(res) {
            if (!res || res.unavailable || res.estimateBytes == null) {
                return { text: "Size estimate unavailable for these settings.", warn: false };
            }
            var mb = Math.max(1, Math.round(res.estimateBytes / 1e6));
            var size = mb >= 1000 ? (mb / 1000).toFixed(1) + " GB" : mb + " MB";
            var dims = res.width && res.height ? " (" + res.width.toLocaleString() + " x " + res.height.toLocaleString() + " px)" : "";
            if (res.warn) {
                return { text: "Expected TIF size: about " + size + dims + ". Over 300 MB is large for CAD; try a coarser resolution.", warn: true };
            }
            return { text: "Expected TIF size: about " + size + dims + ".", warn: false };
        }

        function exportBody() {
            var body = {
                gsd: Number(gsd.value),
                unit: unit.value,
                keepCrs: keep.checked
            };
            if (!keep.checked) {
                body.epsg = epsg.value === "other" ? Number(epsgOther.value) : Number(epsg.value);
            }
            if (!Number.isFinite(body.gsd) || body.gsd <= 0) return null;
            if (!body.keepCrs && !Number.isInteger(body.epsg)) return null;
            return body;
        }

        function runEstimate() {
            if (host._ndmCadBusy) return;
            var seq = estimateSeq;
            var body = exportBody();
            if (!body) {
                setEstimateText("Choose a ground resolution and a coordinate system to see the expected size.", false);
                return;
            }
            setEstimateText("Estimating TIF size…", false);
            $.ajax($.extend({
                url: ndmCadExportEstimateUrl(projectName),
                type: "POST",
                contentType: "application/json",
                data: JSON.stringify(body),
                dataType: "json"
            }, ndmGcsAjaxOpts)).done(function(res) {
                if (seq !== estimateSeq) return;
                var out = estimateText(res);
                setEstimateText(out.text, out.warn);
            }).fail(function() {
                if (seq === estimateSeq) setEstimateText("Size estimate unavailable right now.", false);
            });
        }

        function scheduleEstimate() {
            if (host._ndmCadBusy) return;
            if (host._ndmEstimateTimer) clearTimeout(host._ndmEstimateTimer);
            // Drop any response already in flight before the debounce. runEstimate
            // returns without sending when the new values are invalid, so the
            // sequence has to move here or that late reply still matches.
            estimateSeq++;
            host._ndmEstimateTimer = setTimeout(runEstimate, 700);
        }

        var button = document.createElement("button");
        button.type = "button";
        button.className = "btn-primary";
        button.textContent = "Create CAD orthophoto";
        button.title = "Starts a background job that writes a smaller GeoTIFF for CAD.";
        button.style.fontSize = "0.8125rem";

        var note = document.createElement("div");
        note.className = "file-meta";
        note.style.marginTop = "0.35rem";
        note.textContent = ndmCadExportDescribe(data);

        function setBusy(busy) {
            host._ndmCadBusy = busy;
            button.disabled = busy;
            gsd.disabled = busy;
            unit.disabled = busy;
            keep.disabled = busy;
            reproject.disabled = busy;
            if (!busy) {
                syncCrs();
                scheduleEstimate();
            } else {
                epsg.disabled = true;
                epsgOther.disabled = true;
            }
        }
        if (data && data.active) setBusy(true);

        function poll() {
            ndmGcsGet(ndmCadExportUrl(projectName)).done(function(next) {
                if (!next) return;
                note.textContent = ndmCadExportDescribe(next);
                if (next.active) return;
                if (host._ndmCadTimer) {
                    clearInterval(host._ndmCadTimer);
                    host._ndmCadTimer = null;
                }
                if (host._ndmEstimateTimer) {
                    clearTimeout(host._ndmEstimateTimer);
                    host._ndmEstimateTimer = null;
                }
                var finished = next.status && next.status.status === "succeeded";
                if (finished && typeof onFinished === "function") {
                    onFinished();
                    return;
                }
                setBusy(false);
                if (next.output) {
                    var link = host.querySelector("[data-ndm-cad-download]");
                    if (!link) {
                        link = document.createElement("a");
                        link.dataset.ndmCadDownload = "1";
                        link.className = "btn-ghost";
                        link.style.cssText = "font-size:0.8125rem;margin-left:0.5rem";
                        link.textContent = "Download CAD orthophoto";
                        button.parentNode.appendChild(link);
                    }
                    link.href = ndmProjectsDownloadFileUrl(projectName, next.output);
                }
            });
        }
        if (data && data.active) {
            host._ndmCadTimer = setInterval(poll, 8000);
        }

        [gsd, unit, keep, reproject, epsg, epsgOther].forEach(function(el) {
            el.addEventListener("input", scheduleEstimate);
            el.addEventListener("change", scheduleEstimate);
        });

        button.addEventListener("click", function() {
            var body = exportBody();
            if (!body) {
                note.textContent = "Choose a ground resolution and a coordinate system.";
                return;
            }
            setBusy(true);
            note.textContent = "Starting the CAD orthophoto job…";
            $.ajax($.extend({
                url: ndmCadExportUrl(projectName),
                type: "POST",
                contentType: "application/json",
                data: JSON.stringify(body),
                dataType: "json"
            }, ndmGcsAjaxOpts)).done(function(next) {
                note.textContent = ndmCadExportDescribe(next) || "Queued. The CAD orthophoto job is starting.";
                if (next && next.active && !host._ndmCadTimer) {
                    host._ndmCadTimer = setInterval(poll, 8000);
                }
            }).fail(function(xhr) {
                setBusy(false);
                var msg = "Could not start the CAD orthophoto job.";
                if (xhr && xhr.responseJSON && xhr.responseJSON.error) msg = xhr.responseJSON.error;
                note.textContent = msg;
            });
        });

        row.appendChild(gsd);
        row.appendChild(unit);
        row.appendChild(keepLabel);
        row.appendChild(reprojectLabel);
        row.appendChild(epsg);
        row.appendChild(epsgOther);
        row.appendChild(button);
        host.appendChild(row);
        host.appendChild(note);
        host.appendChild(warnEl);
        if (!(data && data.active)) scheduleEstimate();
        if (data && data.output && !(data.active)) {
            var ready = document.createElement("a");
            ready.dataset.ndmCadDownload = "1";
            ready.className = "btn-ghost";
            ready.style.cssText = "font-size:0.8125rem;margin-left:0.5rem";
            ready.textContent = "Download CAD orthophoto";
            ready.href = ndmProjectsDownloadFileUrl(projectName, data.output);
            button.parentNode.appendChild(ready);
        }
    }

    function ndmProjectsBuildFileBrowser(proj, container) {
        container.innerHTML = '<p class="file-meta" style="padding:0.5rem 0">Loading files…</p>';
        var url = ndmApi("/gcs/projects/" + encodeURIComponent(proj.name) + "/files") + ndmTokenQs();

        ndmGcsGet(url).done(function(data) {
            container.innerHTML = "";
            var files = (data && data.files) || [];
            if (!files.length) {
                container.innerHTML = '<p class="file-meta">No files found.</p>';
                return;
            }

            var shortcuts = [];
            var ortho = files.find(function(f) { return f.path === "odm_orthophoto/odm_orthophoto.tif"; });
            var pointCloud = files.find(function(f) {
                return f.path === "odm_filterpoints/point_cloud.ply" ||
                    f.path === "odm_georeferencing/odm_georeferenced_model.laz" ||
                    f.path === "odm_georeferencing/odm_georeferenced_model.las";
            });
            var report = files.find(function(f) { return f.path === "odm_report/report.pdf"; });

            var hasTiles = ndmFilesHaveOrthophotoTiles(files);
            var cadOrthos = ndmCadOrthoFiles(files);
            if (ortho || pointCloud || report || hasTiles || cadOrthos.length) {
                var quickDiv = document.createElement("div");
                quickDiv.className = "ndm-projects-quick-links";
                quickDiv.style.cssText = "margin-bottom:0.75rem;display:flex;gap:0.5rem;flex-wrap:wrap";
                if (hasTiles) {
                    quickDiv.appendChild(ndmMakeOrthoPreviewButton(proj.name));
                }
                if (ortho) {
                    var a = document.createElement("a");
                    a.href = ndmProjectsDownloadFileUrl(proj.name, ortho.path);
                    a.className = "btn-ghost";
                    a.textContent = "GeoTIFF Orthophoto";
                    a.style.fontSize = "0.8125rem";
                    quickDiv.appendChild(a);
                    shortcuts.push(ortho.path);
                }
                cadOrthos.forEach(function(cadOrtho) {
                    var cadLink = document.createElement("a");
                    cadLink.href = ndmProjectsDownloadFileUrl(proj.name, cadOrtho.path);
                    cadLink.className = "btn-ghost";
                    cadLink.textContent = ndmCadOrthoLabel(cadOrtho.path);
                    cadLink.style.fontSize = "0.8125rem";
                    quickDiv.appendChild(cadLink);
                    shortcuts.push(cadOrtho.path);
                });
                if (pointCloud) {
                    var a2 = document.createElement("a");
                    a2.href = ndmProjectsDownloadFileUrl(proj.name, pointCloud.path);
                    a2.className = "btn-ghost";
                    a2.textContent = "Point Cloud";
                    a2.style.fontSize = "0.8125rem";
                    quickDiv.appendChild(a2);
                    shortcuts.push(pointCloud.path);
                }
                if (report) {
                    var a3 = document.createElement("a");
                    a3.href = ndmProjectsDownloadFileUrl(proj.name, report.path);
                    a3.className = "btn-ghost";
                    a3.textContent = "Report PDF";
                    a3.style.fontSize = "0.8125rem";
                    quickDiv.appendChild(a3);
                    shortcuts.push(report.path);
                }
                container.appendChild(quickDiv);
            }

            if (ortho) {
                var exportHost = document.createElement("div");
                exportHost.className = "ndm-cad-export";
                exportHost.style.cssText = "margin-bottom:0.75rem";
                container.appendChild(exportHost);
                ndmCadExportMount(exportHost, proj.name, function() {
                    ndmProjectsBuildFileBrowser(proj, container);
                });
            }

            var selectedPaths = [];
            var selectActions = document.createElement("div");
            selectActions.className = "ndm-projects-select-actions";
            selectActions.style.cssText = "margin-bottom:0.5rem;display:none;gap:0.5rem;align-items:center";
            var selCount = document.createElement("span");
            selCount.className = "file-meta";
            var selZip = document.createElement("button");
            selZip.type = "button";
            selZip.className = "btn-ghost";
            selZip.textContent = "Download selected as ZIP";
            selZip.style.fontSize = "0.8125rem";
            selZip.addEventListener("click", function() {
                if (selectedPaths.length) {
                    window.location.href = ndmProjectsArchiveUrl(proj.name, selectedPaths);
                }
            });
            selectActions.appendChild(selCount);
            selectActions.appendChild(selZip);
            container.appendChild(selectActions);

            function updateSelectUI() {
                if (selectedPaths.length > 0) {
                    selectActions.style.display = "flex";
                    selCount.textContent = selectedPaths.length + " selected";
                } else {
                    selectActions.style.display = "none";
                }
            }

            var tree = ndmProjectsBuildFileTree(files, data && data.folders);
            var currentPath = [];
            var browserDiv = document.createElement("div");
            container.appendChild(browserDiv);

            function loadDir(node, pageToken) {
                node.loading = true;
                node.error = null;
                var dirUrl = url + (url.indexOf("?") >= 0 ? "&" : "?") + "dir=" + encodeURIComponent(node.path) +
                    (pageToken ? "&pageToken=" + encodeURIComponent(pageToken) : "");
                ndmGcsGet(dirUrl).done(function(page) {
                    node.loading = false;
                    if (page && page.error) {
                        node.error = page.error;
                    } else {
                        ndmProjectsAddFolders(tree, (page.folders || []).filter(function(f) {
                            var known = ndmProjectsTreeNodeAtPath(tree, f.path.split("/").filter(Boolean));
                            return !known || !known.fetched;
                        }));
                        ndmProjectsAddFiles(tree, page.files);
                        node.fetched = true;
                        node.nextPageToken = page.nextPageToken || null;
                        node.complete = !node.nextPageToken;
                    }
                    renderBrowser();
                }).fail(function(xhr, status) {
                    node.loading = false;
                    node.error = ndmAjaxFailMessage(xhr, status, dirUrl);
                    renderBrowser();
                });
            }

            function renderBrowser() {
                browserDiv.innerHTML = "";

                var crumb = document.createElement("div");
                crumb.className = "ndm-projects-breadcrumb";
                crumb.style.cssText = "display:flex;gap:0.25rem;flex-wrap:wrap;align-items:center;margin-bottom:0.5rem;font-size:0.8125rem";

                function addCrumb(label, depth) {
                    var link = document.createElement("a");
                    link.href = "#";
                    link.textContent = label;
                    link.style.fontWeight = depth === currentPath.length ? "600" : "normal";
                    link.addEventListener("click", function(e) {
                        e.preventDefault();
                        currentPath = currentPath.slice(0, depth);
                        renderBrowser();
                    });
                    crumb.appendChild(link);
                }
                addCrumb(proj.displayName || proj.name, 0);
                currentPath.forEach(function(seg, idx) {
                    var sep = document.createElement("span");
                    sep.textContent = "/";
                    sep.style.color = "var(--muted,#888)";
                    crumb.appendChild(sep);
                    addCrumb(seg, idx + 1);
                });
                browserDiv.appendChild(crumb);

                var node = ndmProjectsTreeNodeAtPath(tree, currentPath) || tree;
                if (!node.fetched && !node.loading && !node.error) {
                    loadDir(node, null);
                }
                if (node.loading || node.error) {
                    var stateP = document.createElement("p");
                    stateP.className = "file-meta";
                    if (node.error) stateP.style.color = "var(--danger,red)";
                    stateP.textContent = node.error || "Loading files…";
                    browserDiv.appendChild(stateP);
                    if (node.loading) return;
                }
                if (node.error && !Object.keys(node.children).length) return;
                var entries = Object.keys(node.children).map(function(k) { return node.children[k]; });
                entries.sort(function(a, b) {
                    if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
                    return a.name.localeCompare(b.name);
                });

                if (!entries.length) {
                    var emptyP = document.createElement("p");
                    emptyP.className = "file-meta";
                    emptyP.textContent = "This folder is empty.";
                    browserDiv.appendChild(emptyP);
                    return;
                }

                var fileList = document.createElement("ul");
                fileList.className = "ndm-projects-file-list";
                fileList.style.cssText = "list-style:none;padding:0;margin:0;max-height:20rem;overflow-y:auto";

                entries.forEach(function(entry) {
                    var li = document.createElement("li");
                    li.style.cssText = "display:flex;align-items:center;gap:0.5rem;padding:0.25rem 0;border-bottom:1px solid var(--border,#eee);font-size:0.8125rem";
                    var cb = document.createElement("input");
                    cb.type = "checkbox";
                    cb.style.margin = "0";

                    if (entry.type === "dir") {
                        var known = ndmProjectsDirKnown(entry);
                        var descendantPaths = known ? ndmProjectsCollectFiles(entry).map(function(f) { return f.path; }) : [];
                        if (known) {
                            cb.checked = descendantPaths.length > 0 && descendantPaths.every(function(p) { return selectedPaths.indexOf(p) >= 0; });
                            cb.indeterminate = !cb.checked && descendantPaths.some(function(p) { return selectedPaths.indexOf(p) >= 0; });
                            cb.title = "Select all files in this folder";
                        } else {
                            // Not listed in full, so the ZIP takes the folder itself.
                            cb.checked = selectedPaths.indexOf(entry.path) >= 0;
                            cb.title = "Select the whole folder";
                        }
                        cb.addEventListener("change", function() {
                            var targets = known ? descendantPaths : [entry.path];
                            targets.forEach(function(p) {
                                var i = selectedPaths.indexOf(p);
                                if (cb.checked && i < 0) selectedPaths.push(p);
                                else if (!cb.checked && i >= 0) selectedPaths.splice(i, 1);
                            });
                            updateSelectUI();
                            renderBrowser();
                        });

                        var folderLink = document.createElement("a");
                        folderLink.href = "#";
                        folderLink.style.cssText = "flex:1;text-decoration:none";
                        folderLink.textContent = "\uD83D\uDCC1 " + entry.name + (known ? " (" + descendantPaths.length + ")" : "");
                        folderLink.addEventListener("click", function(e) {
                            e.preventDefault();
                            currentPath = currentPath.concat(entry.name);
                            renderBrowser();
                        });

                        li.appendChild(cb);
                        li.appendChild(folderLink);
                    } else {
                        cb.checked = selectedPaths.indexOf(entry.path) >= 0;
                        cb.addEventListener("change", function() {
                            if (cb.checked) {
                                if (selectedPaths.indexOf(entry.path) < 0) selectedPaths.push(entry.path);
                            } else {
                                selectedPaths = selectedPaths.filter(function(p) { return p !== entry.path; });
                            }
                            updateSelectUI();
                        });
                        var label = document.createElement("span");
                        label.style.cssText = "flex:1;word-break:break-all";
                        label.textContent = entry.name;
                        var size = document.createElement("span");
                        size.style.cssText = "color:var(--muted,#888);white-space:nowrap";
                        size.textContent = ndmProjectsFormatSize(entry.size);
                        var dl = document.createElement("a");
                        dl.href = ndmProjectsDownloadFileUrl(proj.name, entry.path);
                        dl.textContent = "↓";
                        dl.title = "Download";
                        dl.style.textDecoration = "none";
                        li.appendChild(cb);
                        li.appendChild(label);
                        li.appendChild(size);
                        li.appendChild(dl);
                    }

                    fileList.appendChild(li);
                });

                browserDiv.appendChild(fileList);

                if (node.nextPageToken) {
                    var more = document.createElement("button");
                    more.type = "button";
                    more.className = "btn-ghost";
                    more.style.cssText = "font-size:0.8125rem;margin-top:0.5rem";
                    more.textContent = "Load more files";
                    more.addEventListener("click", function() {
                        loadDir(node, node.nextPageToken);
                    });
                    browserDiv.appendChild(more);
                }
            }

            renderBrowser();
        }).fail(function(xhr, status) {
            container.innerHTML = '<p class="file-meta" style="color:var(--danger,red)">' +
                ndmAjaxFailMessage(xhr, status, url) + '</p>';
        });
    }

    function ndmProjectsBuildItem(proj) {
        var li = document.createElement("li");
        var status = ndmProjectsDeriveStatus(proj);
        li.className = "ndm-history-item ndm-history-item--" + status;
        li.setAttribute("role", "listitem");

        var head = document.createElement("div");
        head.className = "ndm-history-item__head";

        var title = document.createElement("h3");
        title.className = "ndm-history-item__title";
        title.textContent = proj.displayName || proj.name;

        var badge = document.createElement("span");
        badge.className = "ndm-history-status ndm-history-status--" + status;
        badge.textContent = NDM_PROJECTS_STATUS_LABELS[status] || status;

        head.appendChild(title);
        head.appendChild(badge);
        li.appendChild(head);

        var meta = document.createElement("p");
        meta.className = "ndm-history-item__meta";
        var parts = [];
        if (proj.job) {
            if (proj.job.createdAt) parts.push("Started " + ndmProjectsFormatDate(proj.job.createdAt));
            if (proj.job.imagesCount) parts.push(proj.job.imagesCount + " image(s)");
            if (proj.job.createdBy) parts.push("by " + ndmProjectsActorLabel(proj.job.createdBy));
        } else {
            parts.push("Folder: " + proj.name);
            if (proj.hasRawImages) parts.push("has raw images");
        }
        meta.textContent = parts.join(" · ");
        li.appendChild(meta);

        if (proj.job && proj.job.events && proj.job.events.length) {
            var details = document.createElement("details");
            details.className = "ndm-history-item__audit";
            var summary = document.createElement("summary");
            summary.textContent = "Activity (" + proj.job.events.length + ")";
            details.appendChild(summary);
            var ul = document.createElement("ul");
            ul.className = "ndm-history-audit-list";
            proj.job.events.forEach(function(ev) {
                var row = document.createElement("li");
                var who = ndmProjectsActorLabel(ev.actor);
                var what = NDM_HISTORY_ACTIONS[ev.action] || ev.action;
                row.textContent = ndmProjectsFormatDate(ev.at) + " — " + who + " " + what;
                if (ev.detail) row.textContent += ": " + ev.detail;
                ul.appendChild(row);
            });
            details.appendChild(ul);
            li.appendChild(details);
        }

        var actions = document.createElement("div");
        actions.className = "ndm-history-item__actions";
        actions.style.cssText = "display:flex;gap:0.5rem;flex-wrap:wrap;margin-top:0.5rem";

        // proj.name is only a real bucket folder for folder-derived rows. Ledger-only
        // rows carry a display key, so every /gcs/projects/* action would miss.
        if (proj.hasFolder) {
            var dlBtn = document.createElement("a");
            dlBtn.href = ndmProjectsArchiveUrl(proj.name);
            dlBtn.className = "btn-ghost";
            dlBtn.textContent = "Download ZIP";
            dlBtn.style.fontSize = "0.8125rem";
            actions.appendChild(dlBtn);
        }

        if (proj.hasRawImages) {
            var reprocessBtn = document.createElement("button");
            reprocessBtn.type = "button";
            reprocessBtn.className = "btn-primary ndm-incomplete-reprocess";
            reprocessBtn.textContent = "Re-process";
            reprocessBtn.style.fontSize = "0.8125rem";
            reprocessBtn.addEventListener("click", function() {
                ndmProjectsReprocess(proj);
            });
            actions.appendChild(reprocessBtn);
        }

        if (proj.job && (proj.job.status === "queued" || proj.job.status === "running")) {
            var cancelBtn = document.createElement("button");
            cancelBtn.type = "button";
            cancelBtn.className = "btn-task";
            cancelBtn.textContent = "Cancel";
            cancelBtn.style.fontSize = "0.8125rem";
            cancelBtn.addEventListener("click", function() {
                ndmProjectsCancel(proj.job, cancelBtn);
            });
            actions.appendChild(cancelBtn);
        }

        if (proj.hasFolder && proj.projectArchivesSupported) {
            var archiveBtn = document.createElement("button");
            archiveBtn.type = "button";
            archiveBtn.className = "btn-task";
            archiveBtn.textContent = proj.archived ? "Restore" : "Archive";
            archiveBtn.style.fontSize = "0.8125rem";
            archiveBtn.title = proj.archived
                ? "Return this project to the main Projects list."
                : "Move this project to Archived. Cloud outputs are kept.";
            archiveBtn.addEventListener("click", function() {
                ndmProjectsSetArchived(proj, !proj.archived, archiveBtn);
            });
            actions.appendChild(archiveBtn);
        }

        li.appendChild(actions);

        if (proj.hasFolder) {
            var fileBrowserWrap = document.createElement("details");
            fileBrowserWrap.className = "ndm-history-item__audit";
            fileBrowserWrap.style.marginTop = "0.5rem";
            var fileSummary = document.createElement("summary");
            fileSummary.textContent = "Browse files";
            fileBrowserWrap.appendChild(fileSummary);
            var fileBrowserContent = document.createElement("div");
            fileBrowserContent.style.padding = "0.5rem 0";
            fileBrowserWrap.appendChild(fileBrowserContent);
            var fileBrowserLoaded = false;
            fileBrowserWrap.addEventListener("toggle", function() {
                if (fileBrowserWrap.open && !fileBrowserLoaded) {
                    fileBrowserLoaded = true;
                    ndmProjectsBuildFileBrowser(proj, fileBrowserContent);
                }
            });
            li.appendChild(fileBrowserWrap);
        }

        return li;
    }

    // Rows whose signature is unchanged since the last render are left completely
    // untouched (not even detached/reattached), so an open "Browse files" panel,
    // its scroll position, and any checkbox selections survive background polling.
    function ndmProjectsSignature(proj) {
        var job = proj.job;
        return JSON.stringify({
            name: proj.name,
            displayName: proj.displayName,
            isIncomplete: proj.isIncomplete,
            hasRawImages: proj.hasRawImages,
            hasFolder: proj.hasFolder,
            projectArchivesSupported: !!proj.projectArchivesSupported,
            archived: !!proj.archived,
            archivedAt: proj.archivedAt || null,
            job: job ? {
                uuid: job.uuid,
                status: job.status,
                createdAt: job.createdAt,
                imagesCount: job.imagesCount,
                createdBy: job.createdBy,
                events: (job.events || []).length
            } : null
        });
    }

    // When a row does have to be rebuilt, reopen any <details> panel (Browse
    // files, Activity) that was open on the row it's replacing, matched by
    // summary text (Activity's summary includes a count, so match by prefix).
    function ndmProjectsCopyOpenDetails(oldLi, newLi) {
        if (!oldLi) return;
        var oldDetails = oldLi.querySelectorAll("details");
        var newDetails = newLi.querySelectorAll("details");
        for (var i = 0; i < oldDetails.length; i++) {
            if (!oldDetails[i].open) continue;
            var oldSummary = oldDetails[i].querySelector("summary");
            oldSummary = oldSummary ? oldSummary.textContent : "";
            for (var j = 0; j < newDetails.length; j++) {
                if (newDetails[j].open) continue;
                var newSummary = newDetails[j].querySelector("summary");
                newSummary = newSummary ? newSummary.textContent : "";
                var samePanel = newSummary === oldSummary ||
                    (oldSummary.indexOf("Activity") === 0 && newSummary.indexOf("Activity") === 0);
                if (samePanel) {
                    newDetails[j].open = true;
                    // Fire manually too: the lazy-load listener is added via
                    // addEventListener before this runs, but dispatch keeps this
                    // robust even where a scripted `.open = true` doesn't imply one.
                    newDetails[j].dispatchEvent(new Event("toggle"));
                    break;
                }
            }
        }
    }

    function ndmProjectsRender() {
        var list = document.getElementById("ndmProjectsList");
        var empty = document.getElementById("ndmProjectsEmpty");
        if (!list || !empty) return;

        var visible = ndmProjectsAll.filter(function(p) {
            return ndmProjectsMatchesFilter(p) && ndmProjectsMatchesSearch(p);
        });

        if (!visible.length) {
            list.innerHTML = "";
            ndmProjectsItemNodes = {};
            list.hidden = true;
            empty.hidden = false;
            var emptyP = empty.querySelector("p");
            if (emptyP) {
                emptyP.textContent = ndmProjectsAll.length ?
                    "No projects match the current filter." :
                    "No projects found. Process a job from the Home page to see it here.";
            }
            return;
        }

        empty.hidden = true;
        list.hidden = false;

        var nextNodes = {};
        visible.forEach(function(proj) {
            var signature = ndmProjectsSignature(proj);
            var existing = ndmProjectsItemNodes[proj.name];
            var li;
            if (existing && existing.signature === signature) {
                li = existing.li;
            } else {
                li = ndmProjectsBuildItem(proj);
                if (existing) ndmProjectsCopyOpenDetails(existing.li, li);
            }
            nextNodes[proj.name] = { li: li, signature: signature };
        });

        var keep = new Set();
        Object.keys(nextNodes).forEach(function(name) { keep.add(nextNodes[name].li); });
        Array.prototype.slice.call(list.children).forEach(function(child) {
            if (!keep.has(child)) list.removeChild(child);
        });

        var ref = list.firstChild;
        visible.forEach(function(proj) {
            var node = nextNodes[proj.name].li;
            if (node === ref) {
                ref = ref.nextSibling;
            } else {
                list.insertBefore(node, ref);
            }
        });

        ndmProjectsItemNodes = nextNodes;
    }

    function ndmProjectsRerenderIfLoaded() {
        if (ndmProjectsLoaded) ndmProjectsRender();
    }

    function ndmProjectsJobTime(job) {
        if (!job) return 0;
        return job.createdAt || job.updatedAt || job.finishedAt || 0;
    }

    function ndmProjectsJoinData(folders, incompleteList, jobs, archivedProjects, projectArchivesSupported) {
        var incompleteSet = {};
        var incompleteHasRaw = {};
        (incompleteList || []).forEach(function(p) {
            incompleteSet[p.name] = true;
            if (p.hasRawImages) incompleteHasRaw[p.name] = true;
        });

        // Re-running a name creates a second ledger row rather than updating the
        // first, so a folder can match several jobs. Keep the most recent one:
        // an earlier failed attempt must not mask the run that produced the folder.
        var jobsByFolder = {};
        (jobs || []).forEach(function(j) {
            var key = ndmSanitizeProjectName(j.name);
            if (!key) return;
            var current = jobsByFolder[key];
            if (!current || ndmProjectsJobTime(j) > ndmProjectsJobTime(current)) {
                jobsByFolder[key] = j;
            }
        });

        var archivesByFolder = {};
        (archivedProjects || []).forEach(function(project) {
            if (project && project.name && project.archived) {
                archivesByFolder[project.name] = project;
            }
        });

        var result = [];
        var seen = {};

        (folders || []).forEach(function(f) {
            var name = typeof f === "string" ? f : (f.name || "");
            if (!name) return;
            var displayName = (f && f.displayName) || name.replace(/_/g, " ");
            var isIncomplete = !!incompleteSet[name];
            var archive = archivesByFolder[name] || null;
            // Completed folders keep images/ from the initial upload; incomplete
            // rows report hasRawImages explicitly. Optimistic true for succeeded
            // folders so Re-process stays available; /inputs confirms on click.
            var hasRaw = isIncomplete
                ? !!incompleteHasRaw[name]
                : true;
            result.push({
                name: name,
                displayName: displayName,
                isIncomplete: isIncomplete,
                hasRawImages: hasRaw,
                hasFolder: true,
                projectArchivesSupported: !!projectArchivesSupported,
                archived: !!archive,
                archivedAt: archive && archive.archivedAt,
                job: jobsByFolder[name] || null
            });
            seen[name] = true;
        });

        // Keep in-progress ledger rows that don't have a folder yet so Cancel works.
        // Settled ledger-only rows (no bucket content) are dropped.
        (jobs || []).forEach(function(j) {
            var key = ndmSanitizeProjectName(j.name) || j.uuid;
            if (!key || seen[key]) return;
            if (j.status !== "queued" && j.status !== "running") return;
            result.push({
                name: key,
                displayName: j.name || key.replace(/_/g, " "),
                isIncomplete: true,
                hasRawImages: false,
                hasFolder: false,
                projectArchivesSupported: false,
                archived: false,
                archivedAt: null,
                job: j
            });
            seen[key] = true;
        });

        result.sort(function(a, b) {
            var ta = (a.job && a.job.createdAt) || 0;
            var tb = (b.job && b.job.createdAt) || 0;
            if (tb !== ta) return tb - ta;
            return (a.name || "").localeCompare(b.name || "");
        });

        return result;
    }

    // jQuery 1.x .then(done, fail) keeps the rejected state, so a fail filter
    // returning a default still rejects the surrounding $.when. Wrap optional
    // requests so a failure resolves with a fallback instead.
    function ndmResolveWithFallback(req, extract, fallback) {
        var def = $.Deferred();
        req.done(function(data) {
            def.resolve(extract(data));
        }).fail(function() {
            def.resolve(fallback);
        });
        return def.promise();
    }

    function ndmProjectsLoad(forceRefresh) {
        var list = document.getElementById("ndmProjectsList");
        var empty = document.getElementById("ndmProjectsEmpty");
        var unavailable = document.getElementById("ndmProjectsUnavailable");

        if (!ndmGcsEnabled) {
            ndmProjectsSetStatus("", "");
            ndmProjectsSetError("");
            if (list) list.hidden = true;
            if (empty) empty.hidden = true;
            if (unavailable) unavailable.hidden = false;
            return $.when();
        }

        if (unavailable) unavailable.hidden = true;
        ndmProjectsSetError("");

        if (ndmProjectsFetch) return ndmProjectsFetch;

        var sinceLast = Date.now() - ndmProjectsLastLoadAt;
        if (!forceRefresh && sinceLast < NDM_PROJECTS_MIN_LOAD_GAP_MS) {
            ndmProjectsScheduleLoad(NDM_PROJECTS_MIN_LOAD_GAP_MS - sinceLast);
            return $.when();
        }
        ndmProjectsCancelScheduledLoad();
        ndmProjectsLastLoadAt = Date.now();

        if (!ndmProjectsLoaded) {
            ndmProjectsSetStatus("Loading projects…", "loading");
            if (list) list.hidden = true;
            if (empty) empty.hidden = true;
        }

        var foldersUrl = ndmApi("/gcs/projects") + ndmTokenQs();
        var incompleteUrl = ndmApi("/gcs/projects/incomplete") + ndmTokenQs();
        var historyUrl = ndmApi("/task/history") + ndmTokenQs();
        if (forceRefresh) {
            foldersUrl += (foldersUrl.indexOf("?") >= 0 ? "&" : "?") + "refresh=1";
            incompleteUrl += (incompleteUrl.indexOf("?") >= 0 ? "&" : "?") + "refresh=1";
        }

        var foldersReq = ndmGcsGet(foldersUrl);
        // Incomplete + history enrich the list; failures must not blank folders.
        // /task/history only exists on the ClusterODM gateway, so it 404s when
        // this UI is served by a standalone NodeODM.
        var incompleteReq = ndmResolveWithFallback(
            ndmGcsGet(incompleteUrl),
            function(data) { return (data && data.projects) || []; },
            []
        );
        var historyReq = ndmResolveWithFallback(
            ndmGcsGet(historyUrl),
            function(data) {
                return {
                    jobs: (data && data.jobs) || [],
                    archivedProjects: (data && data.archivedProjects) || [],
                    projectArchivesSupported: !!(data && data.projectArchivesSupported)
                };
            },
            { jobs: [], archivedProjects: [], projectArchivesSupported: false }
        );

        ndmProjectsFetch = $.when(foldersReq, incompleteReq, historyReq).then(
            function(fRes, incomplete, history) {
                var foldersData = fRes[0];
                if (foldersData && foldersData.error) {
                    ndmProjectsSetError(foldersData.error);
                    ndmProjectsSetStatus("", "error");
                    return;
                }
                var folders = (foldersData && foldersData.projects) || [];
                ndmProjectsAll = ndmProjectsJoinData(
                    folders,
                    incomplete || [],
                    (history && history.jobs) || [],
                    (history && history.archivedProjects) || [],
                    !!(history && history.projectArchivesSupported)
                );
                ndmProjectsLoaded = true;
                ndmProjectsSetStatus(ndmProjectsAll.length + " project(s).", "");
                ndmProjectsRender();
            },
            function(xhr, textStatus) {
                var msg = ndmAjaxFailMessage(xhr, textStatus, foldersUrl);
                ndmProjectsSetError(msg);
                ndmProjectsSetStatus(ndmProjectsLoaded ? "Showing cached list." : "", "error");
            }
        ).always(function() {
            ndmProjectsFetch = null;
        });

        return ndmProjectsFetch;
    }

    // Loads a project's cloud-stored inputs into the home dropzone for a new run.
    // Shared by Projects → Re-process and by Restart when the worker is gone.
    function ndmReprocessFromCloud(folderName, displayName) {
        var def = $.Deferred();
        if (!folderName || ndmReprocessLoading) {
            def.reject(new Error(ndmReprocessLoading ? "A re-process load is already in progress." : "Missing project name."));
            return def.promise();
        }

        ndmReprocessLoading = true;
        if (typeof ndmProjectsSetError === "function") ndmProjectsSetError("");
        if (typeof ndmProjectsSetStatus === "function") {
            ndmProjectsSetStatus(
                "Loading input list for \"" + (displayName || folderName) + "\"…",
                "loading"
            );
        }

        var listUrl = ndmApi("/gcs/projects/" + encodeURIComponent(folderName) + "/inputs") + ndmTokenQs();
        ndmGcsGet(listUrl).done(function(data) {
            if (data && data.error) {
                if (typeof ndmProjectsSetError === "function") ndmProjectsSetError(data.error);
                if (typeof ndmProjectsSetStatus === "function") ndmProjectsSetStatus("", "");
                def.reject(new Error(data.error));
                return;
            }
            var files = (data && data.files) ? data.files : [];
            if (!files.length) {
                var emptyMsg = "No input images found for this project.";
                if (typeof ndmProjectsSetError === "function") ndmProjectsSetError(emptyMsg);
                if (typeof ndmProjectsSetStatus === "function") ndmProjectsSetStatus("", "");
                def.reject(new Error(emptyMsg));
                return;
            }
            if (typeof ndmProjectsSetStatus === "function") ndmProjectsSetStatus("", "");
            ndmReprocessLoadIntoHome({ name: folderName, displayName: displayName || folderName }, files)
                .done(function() {
                    app.error("");
                    var drop = document.getElementById("images");
                    if (drop) drop.scrollIntoView({ behavior: "smooth", block: "center" });
                    def.resolve();
                })
                .fail(function(err) {
                    var msg = err && err.message ? err.message : String(err || "Failed to load images from cloud storage.");
                    app.error(msg);
                    if (typeof ndmProjectsSetError === "function") ndmProjectsSetError(msg);
                    def.reject(new Error(msg));
                });
        }).fail(function(xhr, status) {
            var msg = ndmAjaxFailMessage(xhr, status, listUrl);
            if (typeof ndmProjectsSetError === "function") ndmProjectsSetError(msg);
            if (typeof ndmProjectsSetStatus === "function") ndmProjectsSetStatus("", "");
            def.reject(new Error(msg));
        }).always(function() {
            ndmReprocessLoading = false;
            if (typeof ndmProjectsLoad === "function") ndmProjectsLoad(false);
        });

        return def.promise();
    }

    function ndmProjectsReprocess(proj) {
        if (!proj || ndmReprocessLoading) return;

        var isCompleted = !proj.isIncomplete && ndmProjectsDeriveStatus(proj) === "succeeded";
        if (isCompleted) {
            if (!confirm("Re-process \"" + (proj.displayName || proj.name) + "\"?\n\nExisting outputs will be replaced when the new job finishes.")) return;
        }

        if (!proj.hasRawImages) {
            ndmProjectsSetError("No raw images in cloud storage to re-process.");
            return;
        }

        ndmReprocessFromCloud(proj.name, proj.displayName || proj.name).fail(function(err) {
            // Errors are already surfaced by ndmReprocessFromCloud; keep a
            // reject handler so an unhandled rejection is not logged.
            void err;
        });
    }

    function ndmProjectsSetArchived(proj, archived, button) {
        var verb = archived ? "Archive" : "Restore";
        var explanation = archived
            ? "\n\nThe project will move to Archived. Cloud outputs are kept."
            : "\n\nThe project will return to the main Projects list.";
        if (!confirm(verb + " \"" + (proj.displayName || proj.name) + "\"?" + explanation)) return;

        var url = ndmApi(archived ? "/project/archive" : "/project/restore") + ndmTokenQs();
        button.disabled = true;
        $.post(url, { name: proj.name }).done(function(res) {
            if (!(res && res.success)) {
                ndmProjectsSetError((res && res.error) || (verb + " failed."));
                button.disabled = false;
                return;
            }
            ndmProjectsSetError("");
            proj.archived = archived;
            proj.archivedAt = archived ? Date.now() : null;
            ndmProjectsRender();
            ndmProjectsLoad(false);
        }).fail(function(xhr, textStatus) {
            ndmProjectsSetError(ndmAjaxFailMessage(xhr, textStatus, url));
            button.disabled = false;
        });
    }

    function ndmProjectsCancel(job, button) {
        if (!confirm("Cancel \"" + (job.name || job.uuid) + "\"?")) return;
        var url = ndmApi("/task/cancel") + ndmTokenQs();
        button.disabled = true;
        $.post(url, { uuid: job.uuid }).done(function(res) {
            if (!(res && res.success) && !ndmTaskAlreadyGone(res && res.error)) {
                ndmProjectsSetError((res && res.error) || "Cancel failed.");
                button.disabled = false;
                return;
            }
            ndmProjectsSetError("");
            job.status = "canceled";
            ndmProjectsRender();
            ndmProjectsLoad(false);
        }).fail(function(xhr, textStatus) {
            ndmProjectsSetError(ndmAjaxFailMessage(xhr, textStatus, url));
            button.disabled = false;
        });
    }

    function ndmProjectsScheduleLoad(delay) {
        if (ndmProjectsPendingLoad) return;
        ndmProjectsPendingLoad = setTimeout(function() {
            ndmProjectsPendingLoad = null;
            ndmProjectsLoad(false);
        }, delay);
    }

    function ndmProjectsCancelScheduledLoad() {
        if (!ndmProjectsPendingLoad) return;
        clearTimeout(ndmProjectsPendingLoad);
        ndmProjectsPendingLoad = null;
    }

    function ndmProjectsOnView() {
        ndmProjectsStopPolling();
        ndmProjectsLoad(false);
        ndmProjectsTimer = setInterval(function() { ndmProjectsLoad(false); }, NDM_PROJECTS_REFRESH_MS);
    }

    // Polling belongs to the Projects view only: without this the interval keeps
    // running for the life of the page once the view has been opened.
    function ndmProjectsStopPolling() {
        if (ndmProjectsTimer) {
            clearInterval(ndmProjectsTimer);
            ndmProjectsTimer = null;
        }
        ndmProjectsCancelScheduledLoad();
    }

    function ndmProjectsApplyGcsStatus() {
        if (!ndmGcsEnabled) {
            ndmProjectsAll = [];
            ndmProjectsLoaded = false;
            ndmProjectsSetStatus("", "");
            ndmProjectsSetError("");
            var unavailable = document.getElementById("ndmProjectsUnavailable");
            var empty = document.getElementById("ndmProjectsEmpty");
            var list = document.getElementById("ndmProjectsList");
            if (unavailable) unavailable.hidden = false;
            if (empty) empty.hidden = true;
            if (list) list.hidden = true;
            return;
        }
        var view = document.getElementById("ndmViewProjects");
        if (view && !view.hidden) {
            ndmProjectsLoad(false);
        }
    }

    function ndmGcsUploadOnView() {
        ndmGcsLoadProjects(false);
        var nameEl = document.getElementById("gcsProjectName");
        if (nameEl && !nameEl.disabled) {
            nameEl.focus();
            ndmGcsRenderProjectSuggest(nameEl.value || "");
        }
    }

    function ndmGcsLogLine(text, kind) {
        var log = document.getElementById("gcsUploadLog");
        if (!log) return;
        var li = document.createElement("li");
        if (kind) li.className = "ndm-gcs-log--" + kind;
        li.textContent = text;
        log.appendChild(li);
        log.scrollTop = log.scrollHeight;
    }

    function ndmGcsSetLiveStatus(text, kind) {
        var el = document.getElementById("gcsUploadLiveStatus");
        if (!el) return;
        el.textContent = text || "";
        el.classList.toggle("ndm-gcs-live-status--error", kind === "error");
    }

    function ndmGcsSetProgress(pct, label, indeterminate, indeterminateAt, indeterminateMode, isError) {
        var wrap = document.getElementById("gcsUploadProgress");
        var bar = document.getElementById("gcsUploadProgressBar");
        var lbl = document.getElementById("gcsUploadProgressLabel");
        var mode = indeterminateMode || (indeterminate ? "slide" : "");
        if (wrap) {
            wrap.hidden = false;
            wrap.classList.toggle("ndm-gcs-progress--busy", !!indeterminate && !isError);
            wrap.classList.toggle("ndm-gcs-progress--done", !indeterminate && pct >= 100 && !isError);
            wrap.classList.toggle("ndm-gcs-progress--error", !!isError);
        }
        if (bar) {
            bar.classList.toggle("ndm-gcs-progress__bar--indeterminate", !!indeterminate && mode === "slide");
            bar.classList.toggle("ndm-gcs-progress__bar--pulse", !!indeterminate && mode === "pulse");
            if (!indeterminate) {
                bar.style.marginLeft = "0";
                bar.style.width = Math.min(100, Math.max(0, pct)) + "%";
                bar.textContent = Math.round(pct) + "%";
            } else if (mode === "pulse") {
                bar.style.marginLeft = "0";
                var pulseW = Math.max(8, Math.min(24, pct));
                bar.style.width = pulseW + "%";
                bar.style.marginLeft = Math.max(0, Math.min(100 - pulseW, pct - pulseW / 2)) + "%";
                bar.textContent = "···";
            } else {
                var span = 12;
                var anchor = typeof indeterminateAt === "number" ? indeterminateAt : pct;
                bar.style.width = span + "%";
                bar.style.marginLeft = Math.max(0, Math.min(100 - span, anchor - span / 2)) + "%";
                bar.textContent = "···";
            }
        }
        if (lbl) {
            lbl.textContent = label || "";
            lbl.classList.toggle("ndm-gcs-progress-label--error", !!isError);
        }
    }

    function ndmGcsFormatElapsed(seconds) {
        var s = Math.max(0, Math.floor(seconds || 0));
        var hrs = Math.floor(s / 3600);
        var mins = Math.floor((s % 3600) / 60);
        var rem = s % 60;
        if (hrs > 0) return hrs + "h " + mins + "m " + rem + "s";
        if (mins > 0) return mins + "m " + rem + "s";
        return rem + "s";
    }

    function ndmGcsGetUploadElapsed() {
        if (!ndmGcsUploadStartedAt) return "0s";
        return ndmGcsFormatElapsed((Date.now() - ndmGcsUploadStartedAt) / 1000);
    }

    function ndmGcsUpdateElapsedDisplay(finalLabel) {
        var el = document.getElementById("gcsUploadElapsed");
        if (!el) return;
        if (finalLabel) {
            el.textContent = finalLabel;
            return;
        }
        if (!ndmGcsUploadStartedAt) {
            el.textContent = "";
            return;
        }
        el.textContent = "Elapsed: " + ndmGcsGetUploadElapsed();
    }

    function ndmGcsStartUploadTimer() {
        ndmGcsStopUploadTimer();
        ndmGcsUploadStartedAt = Date.now();
        var elapsedEl = document.getElementById("gcsUploadElapsed");
        if (elapsedEl) elapsedEl.hidden = false;
        ndmGcsUpdateElapsedDisplay();
        ndmGcsUploadElapsedTimer = setInterval(ndmGcsUpdateElapsedDisplay, 1000);
    }

    function ndmGcsStopUploadTimer(finalLabel) {
        if (ndmGcsUploadElapsedTimer) {
            clearInterval(ndmGcsUploadElapsedTimer);
            ndmGcsUploadElapsedTimer = null;
        }
        if (finalLabel) {
            ndmGcsUpdateElapsedDisplay(finalLabel);
        } else if (!ndmGcsUploadStartedAt) {
            var el = document.getElementById("gcsUploadElapsed");
            if (el) {
                el.textContent = "";
                el.hidden = true;
            }
        }
        ndmGcsUploadStartedAt = 0;
    }

    function ndmGcsPollCommitProgress(uploadId, expectedTotal, sessionForComplete, isZipUpload) {
        var def = $.Deferred();
        var lastLogged = 0;
        var lastDone = 0;
        var lastDownloadLogged = 0;
        var lastDownloadBytes = -1;
        var lastDownloadByteAt = 0;
        var uiFinished = false;
        var lastStatusMsg = "";
        var pollCount = 0;

        /** Step 2 spans 40–100% on the overall bar (step 1 uses 0–40%). */
        function step2OverallPct(subPhase, p, done, total) {
            if (subPhase === "preparing" || subPhase === "starting") {
                return { pct: 41, indeterminate: true, mode: "pulse" };
            }
            if (subPhase === "downloading_zip") {
                var bDone = (p && p.bytesCompleted) || 0;
                var bTotal = (p && p.bytesTotal) || 0;
                if (bTotal > 0) {
                    return {
                        pct: 40 + Math.round((bDone / bTotal) * 15),
                        indeterminate: false,
                        mode: ""
                    };
                }
                return { pct: 41, indeterminate: true, mode: "pulse" };
            }
            if (subPhase === "extracting") {
                return { pct: 58, indeterminate: true, mode: "pulse" };
            }
            if (p && p.done) {
                return { pct: 100, indeterminate: false, mode: "" };
            }
            if (total > 0) {
                if (done >= total) return { pct: 98, indeterminate: true, mode: "pulse" };
                return { pct: 62 + Math.round((done / total) * 36), indeterminate: false, mode: "" };
            }
            return { pct: 45, indeterminate: true, mode: "pulse" };
        }

        function pollDelayMs(subPhase) {
            if (subPhase === "downloading_zip" || subPhase === "uploading" || subPhase === "starting") return 1000;
            return 2000;
        }

        function showReconnecting(pollNum, detail) {
            var elapsed = ndmGcsGetUploadElapsed();
            var label = "Step 2/2 — Reconnecting to server… (poll #" + pollNum + ", " + elapsed + ")";
            ndmGcsSetProgress(41, label, true, 41, "pulse");
            ndmGcsSetLiveStatus((detail || "Reconnecting to server session…") +
                " (poll #" + pollNum + ") — do not close this tab");
        }

        function finishUi(commit) {
            if (uiFinished) return;
            uiFinished = true;
            var n = (commit && commit.filesUploaded) || expectedTotal || lastDone || 0;
            var projectLabel = sessionForComplete && (sessionForComplete.projectName || sessionForComplete.sanitizedName);
            var totalTime = ndmGcsGetUploadElapsed();
            ndmGcsStopUploadTimer("Total time: " + totalTime);
            ndmGcsSetProgress(100, "Done — " + n + " file(s) uploaded (" + totalTime + ")", false);
            ndmGcsSetLiveStatus("Complete — " + n + " file(s) uploaded · " + totalTime);
            ndmGcsLogLine("Upload complete.", "ok");
            ndmGcsLogLine(projectLabel
                ? "Complete: " + n + " file(s) added to project \"" + projectLabel + "\""
                : "Complete: " + n + " file(s) uploaded", "ok");
            if (sessionForComplete) {
                ndmGcsMergeProjectIntoCache(sessionForComplete.projectName, sessionForComplete.sanitizedName);
                ndmGcsSetProjectStatusFromCache(false);
            }
        }

        function finishSuccess(p) {
            finishUi(p);
            if (def.state() === "pending") {
                def.resolve(p || {
                    success: true,
                    filesUploaded: expectedTotal || lastDone
                });
            }
        }

        function finishWhenVerified(p) {
            if (uiFinished) return;
            if (!p || !p.success) return;
            if (!p.done && p.phase !== "complete") return;
            finishSuccess(p);
        }

        function poll() {
            if (uiFinished && def.state() !== "pending") return;
            var progressUrl = ndmApi("/gcs/upload/" + uploadId + "/progress") +
                ndmTokenQs() + (ndmTokenQs().indexOf("?") >= 0 ? "&" : "?") + "_=" + Date.now();
            $.ajax($.extend({
                url: progressUrl,
                type: "GET",
                dataType: "json",
                timeout: 60000
            }, ndmGcsAjaxOpts)).done(function(p) {
                    pollCount++;
                    if (!p || typeof p !== "object") {
                        ndmGcsSetLiveStatus("Waiting for server (poll #" + pollCount + ")…");
                        setTimeout(poll, 2000);
                        return;
                    }
                    if (p && p.phase === "waiting") {
                        showReconnecting(pollCount, p.statusMessage || "Reconnecting to server session…");
                        if (pollCount === 3 || pollCount % 10 === 0) {
                            ndmGcsTryRecoverAndCommit(uploadId);
                        }
                        setTimeout(poll, 2000);
                        return;
                    }
                    if (p && p.error && !p.done) {
                        if (p.phase === "error") {
                            ndmGcsSetLiveStatus(p.error, "error");
                            ndmGcsLogLine(p.error, "err");
                            def.reject(p.error);
                            return;
                        }
                        if (/not found or expired/i.test(String(p.error))) {
                            if (pollCount === 3 || pollCount % 10 === 0) {
                                ndmGcsTryRecoverAndCommit(uploadId);
                            }
                            if (pollCount > 60) {
                                def.reject(p.error +
                                    " — session folder was lost (deploy during upload?). Zip may still be in the bucket; retry upload.");
                                return;
                            }
                            showReconnecting(pollCount, "Reconnecting to server session…");
                            setTimeout(poll, 2000);
                            return;
                        }
                        ndmGcsSetLiveStatus(p.error + " · poll #" + pollCount, "error");
                        ndmGcsLogLine(p.error + " · poll #" + pollCount, "err");
                        setTimeout(poll, 2000);
                        return;
                    }
                    if (p && p.done && p.success && !p.error) {
                        finishWhenVerified(p);
                        return;
                    }
                    if (p && p.done && p.error) {
                        ndmGcsSetLiveStatus(p.error, "error");
                        ndmGcsLogLine(p.error, "err");
                        def.reject(p.error);
                        return;
                    }
                    var total = (p && p.filesTotal) || expectedTotal || 0;
                    var done = (p && p.filesCompleted) || 0;
                    var subPhase = (p && p.subPhase) || "";
                    var statusMsg = (p && p.statusMessage) || "";
                    if (done > lastDone) lastDone = done;

                    if (statusMsg && statusMsg !== lastStatusMsg) {
                        ndmGcsLogLine(statusMsg, subPhase === "error" ? "err" : "ok");
                        lastStatusMsg = statusMsg;
                    }

                    var elapsed = ndmGcsGetUploadElapsed();
                    var prog = step2OverallPct(subPhase, p, done, total);
                    var pct = prog.pct;
                    var indeterminate = prog.indeterminate;
                    var indMode = prog.mode || "slide";
                    var label = "Step 2/2 — Processing… (" + elapsed + ")";
                    var live = "Working · poll #" + pollCount + " · " + elapsed + " elapsed";

                    if (subPhase === "downloading_zip") {
                        var bDone = (p && p.bytesCompleted) || 0;
                        var bTotal = (p && p.bytesTotal) || 0;
                        if (bTotal > 0) {
                            var dlPct = Math.round((bDone / bTotal) * 100);
                            label = "Step 2/2 — Server downloading archive: " + dlPct + "% (" + elapsed + ")";
                            live = "VM ← GCS download · " + ndmGcsFormatBytes(bDone) + " / " +
                                ndmGcsFormatBytes(bTotal) + " · " + elapsed;
                            if (bDone > lastDownloadBytes) {
                                lastDownloadBytes = bDone;
                                lastDownloadByteAt = Date.now();
                            } else if (lastDownloadByteAt && Date.now() - lastDownloadByteAt > 20000 && bDone === 0) {
                                live += " · connecting to storage (large cross-project download can take 1–2 min to start)";
                            } else if (lastDownloadByteAt && Date.now() - lastDownloadByteAt > 45000 && bDone > 0) {
                                live += " · still downloading (large archives can take several minutes)";
                            }
                            if (bTotal > 0 && (dlPct - lastDownloadLogged >= 10 || (dlPct >= 99 && lastDownloadLogged < 99))) {
                                ndmGcsLogLine("Download: " + dlPct + "% · " + ndmGcsFormatBytes(bDone) +
                                    " / " + ndmGcsFormatBytes(bTotal), "ok");
                                lastDownloadLogged = dlPct;
                            }
                        } else {
                            label = "Step 2/2 — Connecting to download archive… (" + elapsed + ")";
                            live = "Preparing download from cloud storage to server · " + elapsed;
                        }
                    } else if (subPhase === "extracting") {
                        label = "Step 2/2 — Extracting archive on server… (" + elapsed + ")";
                        live = "Unzipping on server (large archives can take 2–5 min) · " + elapsed;
                    } else if (subPhase === "preparing" || subPhase === "starting") {
                        label = subPhase === "starting"
                            ? "Step 2/2 — Starting archive processing… (" + elapsed + ")"
                            : "Step 2/2 — Preparing archive… (" + elapsed + ")";
                        live = (statusMsg || "Starting archive processing on server") + " · " + elapsed;
                        if (pollCount > 30) {
                            live += " · if this persists, the archive may be missing or incomplete in storage";
                        }
                    } else if (subPhase === "error") {
                        label = "Step 2/2 — Error (" + elapsed + ")";
                        live = statusMsg || p.error || "Upload failed on server";
                    } else if (total > 0) {
                        var uploading = done < total;
                        label = uploading
                            ? "Step 2/2 — Uploading extracted files: " + done + " / " + total + " (" + elapsed + ")"
                            : "Step 2/2 — Finalizing… (" + elapsed + ")";
                        live = uploading
                            ? "Uploading extracted files · " + done + " / " + total + " · " + elapsed
                            : "Finalizing upload · " + elapsed;
                        if (isZipUpload && total === 1 && pollCount > 5) {
                            live += " · expected hundreds+ of files after extract — server may not have extracted the .zip";
                        }
                        if (p && p.currentFile && uploading) {
                            var short = p.currentFile;
                            if (short.length > 48) short = "…" + short.slice(-45);
                            label += " — " + short;
                            live += " · " + short;
                        }
                    } else if (statusMsg) {
                        label = "Step 2/2 — " + statusMsg + " (" + elapsed + ")";
                        live = statusMsg + " · " + elapsed;
                    }

                    var isErr = subPhase === "error";
                    ndmGcsSetProgress(pct, label, indeterminate && !isErr, pct, indMode, isErr);
                    ndmGcsSetLiveStatus(live, isErr ? "error" : undefined);

                    if (total > 0 && done > 0 && (done - lastLogged >= 10 || done === total)) {
                        if (!(isZipUpload && total <= 1 && done <= 1)) {
                            ndmGcsLogLine("Uploaded: " + done + "/" + total +
                                (p.currentFile ? " — " + p.currentFile : ""), "ok");
                            lastLogged = done;
                        }
                    }
                    setTimeout(poll, pollDelayMs(subPhase));
                })
                .fail(function(xhr, status) {
                    if (xhr && xhr.status === 304) {
                        ndmGcsLogLine("Progress cache skipped (304) — retrying…", "ok");
                        setTimeout(poll, 1000);
                        return;
                    }
                    if (ndmGcsUploadStartedAt && Date.now() - ndmGcsUploadStartedAt > 30 * 60 * 1000) {
                        def.reject(ndmAjaxFailMessage(xhr, status, ndmApi("/gcs/upload/" + uploadId + "/progress")));
                        return;
                    }
                    setTimeout(poll, 3000);
                });
        }

        poll();
        return def.promise();
    }

    function ndmGcsFormatBytes(n) {
        if (!n || n < 1024) return (n || 0) + " B";
        if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
        if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + " MB";
        return (n / (1024 * 1024 * 1024)).toFixed(2) + " GB";
    }

    function ndmGcsPutToGcs(uploadUrl, file, contentType, onUploadProgress) {
        var def = $.Deferred();
        var sessionUrl = uploadUrl;
        var total = file.size || 0;
        var chunkSize = 32 * 1024 * 1024;
        var ct = contentType || "application/octet-stream";

        function notifyProgress(loaded) {
            if (onUploadProgress) {
                onUploadProgress({ lengthComputable: true, loaded: loaded, total: total });
            }
        }

        function reject(msg) {
            ndmGcsLogLine(msg, "err");
            if (def.state() === "pending") def.reject(msg);
        }

        function resolveDone() {
            notifyProgress(total);
            if (def.state() === "pending") def.resolve();
        }

        function nextOffsetFrom308(xhr, endInclusive) {
            var rangeHdr = xhr.getResponseHeader("Range");
            if (rangeHdr) {
                var m = rangeHdr.match(/bytes=0-(\d+)/);
                if (m) return parseInt(m[1], 10) + 1;
            }
            return endInclusive + 1;
        }

        function putChunk(offset) {
            if (offset >= total) {
                resolveDone();
                return;
            }
            var end = Math.min(offset + chunkSize, total) - 1;
            var body = total === 0 ? new Blob([]) : file.slice(offset, end + 1);
            var xhr = new XMLHttpRequest();
            xhr.open("PUT", sessionUrl);
            xhr.setRequestHeader("Content-Type", ct);
            if (total === 0) {
                xhr.setRequestHeader("Content-Range", "bytes */0");
            } else {
                xhr.setRequestHeader("Content-Range", "bytes " + offset + "-" + end + "/" + total);
            }
            xhr.timeout = 0;
            if (xhr.upload && onUploadProgress) {
                xhr.upload.addEventListener("progress", function(e) {
                    if (e.lengthComputable) notifyProgress(offset + e.loaded);
                });
            }
            xhr.onload = function() {
                if (xhr.status === 200 || xhr.status === 201) {
                    resolveDone();
                    return;
                }
                if (xhr.status === 308) {
                    var next = nextOffsetFrom308(xhr, end);
                    if (next >= total) {
                        resolveDone();
                        return;
                    }
                    if (next <= offset) {
                        reject("GCS upload stalled (HTTP 308 at byte " + offset + " of " + total + ")");
                        return;
                    }
                    notifyProgress(next);
                    putChunk(next);
                    return;
                }
                reject("GCS upload failed (HTTP " + xhr.status + " at byte " + offset + " of " + total + ")");
            };
            xhr.onerror = function() {
                reject("GCS upload network error at byte " + offset + " of " + total);
            };
            xhr.ontimeout = function() {
                reject("GCS upload timed out at byte " + offset + " of " + total);
            };
            xhr.send(body);
        }

        putChunk(0);
        return def.promise();
    }

    function ndmGcsDirectUploadOne(uploadId, item, attempt, onUploadProgress) {
        attempt = attempt || 0;
        var def = $.Deferred();
        var rel = item.relativePath || item.file.name;
        var contentType = ndmGcsIsZipItem(item)
            ? "application/zip"
            : (item.file.type || "application/octet-stream");

        $.ajax($.extend({
            url: ndmApi("/gcs/upload/" + uploadId + "/sign") + ndmTokenQs(),
            type: "POST",
            contentType: "application/json",
            data: JSON.stringify({ relativePath: rel, contentType: contentType }),
            timeout: 120000
        }, ndmGcsAjaxOpts)).done(function(sig) {
            if (sig && sig.error) {
                def.reject(sig.error);
                return;
            }
            var putType = (sig && sig.contentType) || contentType;
            ndmGcsLogLine("Uploading to cloud: " + (rel.length > 64 ? "…" + rel.slice(-61) : rel) +
                " (" + ndmGcsFormatBytes(item.file.size) + ")", "ok");
            ndmGcsPutToGcs(sig.signedUrl, item.file, putType, onUploadProgress).done(function() {
                $.ajax($.extend({
                    url: ndmApi("/gcs/upload/" + uploadId + "/complete") + ndmTokenQs(),
                    type: "POST",
                    contentType: "application/json",
                    data: JSON.stringify({
                        relativePath: sig.relativePath || rel,
                        expectedBytes: item.file.size || 0
                    }),
                    timeout: 60000
                }, ndmGcsAjaxOpts)).done(function(doneRes) {
                    if (doneRes && doneRes.error) def.reject(doneRes.error);
                    else def.resolve(doneRes);
                }).fail(function(xhr, status) {
                    def.reject(ndmAjaxFailMessage(xhr, status, ndmApi("/gcs/upload/" + uploadId + "/complete")));
                });
            }).fail(function(err) {
                if (attempt < 2) {
                    ndmGcsDirectUploadOne(uploadId, item, attempt + 1, onUploadProgress).then(def.resolve, def.reject);
                } else {
                    def.reject(String(err) + " (" + rel + ")");
                }
            });
        }).fail(function(xhr, status) {
            if (attempt < 2 && status !== "abort") {
                ndmGcsDirectUploadOne(uploadId, item, attempt + 1, onUploadProgress).then(def.resolve, def.reject);
            } else {
                def.reject(ndmAjaxFailMessage(xhr, status, ndmApi("/gcs/upload/" + uploadId + "/sign")) +
                    " (" + rel + ")");
            }
        });
        return def.promise();
    }

    function ndmGcsShouldUploadZipViaServer(item) {
        if (!ndmGcsIsZipItem(item)) return false;
        if (ndmGcsIsRemoteHost() && item.file.size > 90 * 1024 * 1024) return false;
        return true;
    }

    function ndmGcsStageFilesDirect(uploadId, items, onProgress) {
        var def = $.Deferred();
        var totalFiles = items.length;
        var uploaded = 0;
        var failed = null;
        var queue = items.slice();
        var inFlight = {};
        var concurrency = ndmGcsIsRemoteHost() ? 8 : 12;
        var lastProgressAt = Date.now();

        function notifyProgress(res) {
            if (onProgress) {
                var keys = Object.keys(inFlight);
                var flights = keys.map(function(k) { return inFlight[k]; });
                onProgress(uploaded, totalFiles, null, res, flights);
            }
        }

        function failOne(err) {
            failed = err;
            clearInterval(stallTimer);
            if (def.state() === "pending") def.reject(failed);
        }

        function startOne(item) {
            var key = item.relativePath || item.file.name;
            inFlight[key] = {
                item: item,
                startedAt: Date.now(),
                lastByteAt: Date.now(),
                bytesLoaded: 0,
                bytesTotal: item.file.size || 0
            };
            notifyProgress(null);

            var uploadFn = ndmGcsShouldUploadZipViaServer(item) ? ndmGcsUploadOneFile : ndmGcsDirectUploadOne;
            uploadFn(uploadId, item, 0, function(e) {
                if (inFlight[key]) {
                    inFlight[key].lastByteAt = Date.now();
                    if (e && e.lengthComputable) inFlight[key].bytesLoaded = e.loaded;
                }
                lastProgressAt = Date.now();
                notifyProgress(null);
            }).done(function(res) {
                delete inFlight[key];
                uploaded++;
                lastProgressAt = Date.now();
                notifyProgress(res);
                pump();
            }).fail(function(err) {
                delete inFlight[key];
                if (!failed) failOne(err);
            });
        }

        function pump() {
            if (failed || def.state() !== "pending") return;
            while (queue.length && Object.keys(inFlight).length < concurrency) {
                startOne(queue.shift());
            }
            if (!queue.length && !Object.keys(inFlight).length) {
                clearInterval(stallTimer);
                def.resolve();
            }
        }

        var stallTimer = setInterval(function() {
            if (def.state() !== "pending") return;
            var now = Date.now();
            var keys = Object.keys(inFlight);
            if (keys.length) {
                var flight = inFlight[keys[0]];
                var lastActivity = flight.lastByteAt || flight.startedAt;
                if (now - lastActivity < 120000) return;
                if (now - flight.startedAt < ndmGcsFileStallBudgetMs(flight.item)) return;
            }
            if (now - lastProgressAt > 20 * 60 * 1000) {
                var hint = keys.length ? " Still waiting on: " + keys[0] + "." : "";
                failOne("Upload stalled (" + uploaded + " / " + totalFiles + " to GCS)." + hint);
            }
        }, 15000);

        if (!totalFiles) {
            def.resolve();
        } else {
            pump();
        }
        return def.promise();
    }

    function ndmGcsStageFiles(uploadId, items, onProgress, useDirect) {
        if (useDirect) return ndmGcsStageFilesDirect(uploadId, items, onProgress);
        return ndmGcsStageFilesParallel(uploadId, items, onProgress);
    }

    function ndmGcsUploadOneFile(uploadId, item, attempt, onUploadProgress) {
        attempt = attempt || 0;
        var def = $.Deferred();
        var fd = new FormData();
        fd.append("file", item.file, item.file.name);
        fd.append("relativePath", item.relativePath || item.file.name);
        var sizeMb = item.file.size / (1024 * 1024);
        var timeoutMs = sizeMb > 100 ? 3600000 : sizeMb > 25 ? 1800000 : 600000;
        var jqXhr = $.ajax($.extend({
            url: ndmApi("/gcs/upload/" + uploadId + "/file") + ndmTokenQs(),
            type: "POST",
            data: fd,
            processData: false,
            contentType: false,
            timeout: timeoutMs,
            xhr: function() {
                var xhr = $.ajaxSettings.xhr();
                if (xhr.upload && onUploadProgress) {
                    xhr.upload.addEventListener("progress", function(e) {
                        if (e.lengthComputable && e.loaded > 0) onUploadProgress(e);
                    });
                }
                return xhr;
            }
        }, ndmGcsAjaxOpts));
        jqXhr.done(function(res) {
            if (res && res.error) def.reject(res.error);
            else def.resolve(res, jqXhr);
        }).fail(function(xhr, status) {
            if (attempt < 2 && status !== "abort") {
                ndmGcsUploadOneFile(uploadId, item, attempt + 1, onUploadProgress).then(def.resolve, def.reject);
            } else {
                var label = item.relativePath || item.file.name;
                def.reject(ndmAjaxFailMessage(xhr, status, ndmApi("/gcs/upload/" + uploadId + "/file")) +
                    " (" + label + ")");
            }
        });
        return def.promise();
    }

    function ndmGcsCommitUpload(uploadId) {
        return $.ajax($.extend({
            url: ndmApi("/gcs/upload/" + uploadId + "/commit") + ndmTokenQs(),
            type: "POST",
            dataType: "json",
            timeout: 120000
        }, ndmGcsAjaxOpts));
    }

    function ndmGcsIsZipItem(item) {
        var name = (item && (item.relativePath || item.file.name)) || "";
        return /\.zip$/i.test(name);
    }

    function ndmGcsBuildUploadBatches(items) {
        var remote = ndmGcsIsRemoteHost();
        var maxFiles = remote ? 20 : 40;
        var maxBytes = remote ? 64 * 1024 * 1024 : 160 * 1024 * 1024;
        var largeThreshold = 25 * 1024 * 1024;
        var sorted = items.slice().sort(function(a, b) { return a.file.size - b.file.size; });
        var batches = [];
        var current = [];
        var currentBytes = 0;

        function flush() {
            if (current.length) {
                batches.push(current);
                current = [];
                currentBytes = 0;
            }
        }

        sorted.forEach(function(item) {
            if (ndmGcsIsZipItem(item)) {
                flush();
                batches.push([item]);
                return;
            }
            if (item.file.size > largeThreshold) {
                flush();
                batches.push([item]);
                return;
            }
            if (current.length >= maxFiles || (currentBytes + item.file.size > maxBytes && current.length)) {
                flush();
            }
            current.push(item);
            currentBytes += item.file.size;
        });
        flush();
        return batches;
    }

    function ndmGcsUploadBatch(uploadId, batchItems, attempt, onUploadProgress) {
        attempt = attempt || 0;
        if (batchItems.length === 1) {
            return ndmGcsUploadOneFile(uploadId, batchItems[0], attempt, onUploadProgress);
        }
        var def = $.Deferred();
        var fd = new FormData();
        var paths = [];
        var totalBytes = 0;
        batchItems.forEach(function(item) {
            fd.append("files", item.file, item.file.name);
            paths.push(item.relativePath || item.file.name);
            totalBytes += item.file.size;
        });
        fd.append("relativePaths", JSON.stringify(paths));
        var totalMb = totalBytes / (1024 * 1024);
        var timeoutMs = totalMb > 200 ? 3600000 : totalMb > 50 ? 1800000 : 900000;
        var jqXhr = $.ajax($.extend({
            url: ndmApi("/gcs/upload/" + uploadId + "/batch") + ndmTokenQs(),
            type: "POST",
            data: fd,
            processData: false,
            contentType: false,
            timeout: timeoutMs,
            xhr: function() {
                var xhr = $.ajaxSettings.xhr();
                if (xhr.upload && onUploadProgress) {
                    xhr.upload.addEventListener("progress", function(e) {
                        if (e.lengthComputable && e.loaded > 0) onUploadProgress(e);
                    });
                }
                return xhr;
            }
        }, ndmGcsAjaxOpts));
        jqXhr.done(function(res) {
            if (res && res.error) def.reject(res.error);
            else def.resolve(res);
        }).fail(function(xhr, status) {
            if (attempt < 2 && status !== "abort") {
                ndmGcsUploadBatch(uploadId, batchItems, attempt + 1, onUploadProgress).then(def.resolve, def.reject);
            } else {
                def.reject(ndmAjaxFailMessage(xhr, status, ndmApi("/gcs/upload/" + uploadId + "/batch")) +
                    " (batch of " + batchItems.length + " files)");
            }
        });
        return def.promise();
    }

    function ndmGcsStageFilesParallel(uploadId, items, onProgress) {
        var def = $.Deferred();
        var batches = ndmGcsBuildUploadBatches(items);
        var totalFiles = items.length;
        var uploaded = 0;
        var batchIdx = 0;
        var failed = null;
        var inFlight = null;
        var lastProgressAt = Date.now();
        var remote = ndmGcsIsRemoteHost();

        function notifyProgress(res) {
            if (onProgress) {
                onProgress(uploaded, totalFiles, null, res, inFlight ? [inFlight] : []);
            }
        }

        function failOne(err) {
            failed = err;
            clearInterval(stallTimer);
            clearInterval(heartbeatTimer);
            if (def.state() === "pending") def.reject(failed);
        }

        function uploadNextBatch() {
            if (failed || def.state() !== "pending") return;
            if (batchIdx >= batches.length) {
                clearInterval(stallTimer);
                clearInterval(heartbeatTimer);
                def.resolve();
                return;
            }
            var batch = batches[batchIdx++];
            var batchNum = batchIdx;
            var batchBytes = 0;
            batch.forEach(function(it) { batchBytes += it.file.size; });
            inFlight = {
                item: { relativePath: "batch " + batchNum + "/" + batches.length + " (" + batch.length + " files)", file: { size: batchBytes } },
                startedAt: Date.now(),
                lastByteAt: Date.now()
            };
            notifyProgress(null);

            ndmGcsUploadBatch(uploadId, batch, 0, function() {
                if (inFlight) inFlight.lastByteAt = Date.now();
                lastProgressAt = Date.now();
            }).done(function(res) {
                uploaded += batch.length;
                lastProgressAt = Date.now();
                inFlight = null;
                notifyProgress(res);
                uploadNextBatch();
            }).fail(function(err) {
                inFlight = null;
                if (!failed) failOne(err);
            });
        }

        var stallTimer = setInterval(function() {
            if (def.state() !== "pending") return;
            var now = Date.now();
            if (inFlight) {
                var lastActivity = inFlight.lastByteAt || inFlight.startedAt;
                if (now - lastActivity < 120000) return;
                if (now - inFlight.startedAt < ndmGcsFileStallBudgetMs(inFlight.item)) return;
            }
            var stalledMs = now - lastProgressAt;
            if (stalledMs > (inFlight ? 20 * 60 * 1000 : NDM_GCS_STALL_MS)) {
                var hint = inFlight ? " Still waiting on: " + (inFlight.item.relativePath || "current batch") + "." : "";
                var remoteHint = remote
                    ? " Try uploading one .zip instead of many files over HTTPS."
                    : " Large folders upload faster as one .zip.";
                failOne("Upload stalled (" + uploaded + " / " + totalFiles + " sent)." + hint + remoteHint);
            }
        }, 15000);

        var heartbeatTimer = setInterval(function() {
            if (def.state() !== "pending" || !inFlight) return;
            notifyProgress(null);
        }, 3000);

        if (!totalFiles) {
            def.resolve();
        } else {
            uploadNextBatch();
        }
        return def.promise();
    }

    function ndmGcsRunUpload() {
        var projectName = (document.getElementById("gcsProjectName") || {}).value.trim();
        if (!projectName) {
            ndmGcsSetError("Enter a project title.");
            return;
        }
        if (!ndmGcsFiles.length) {
            ndmGcsSetError("Add at least one file.");
            return;
        }
        var fileCount = ndmGcsFiles.length;
        var zipItems = ndmGcsFiles.filter(ndmGcsIsZipItem);
        if (zipItems.length > 1) {
            ndmGcsSetError("Upload one .zip file at a time.");
            return;
        }
        if (zipItems.length === 1 && fileCount > 1) {
            ndmGcsSetError("When uploading a .zip, add only that archive — not other files at the same time.");
            return;
        }
        if (fileCount > NDM_GCS_MAX_INDIVIDUAL_FILES) {
            ndmGcsSetError(
                "This selection has " + fileCount + " files. Uploading each file separately is not reliable at this scale " +
                "(folders like entwine/ept-data contain thousands of tiny tiles). " +
                "Zip the project folder on your computer, then upload that single .zip file here."
            );
            return;
        }
        ndmGcsSetError("");
        ndmGcsSetLiveStatus("");
        var startBtn = document.getElementById("gcsUploadStart");
        var clearBtn = document.getElementById("gcsUploadClear");
        if (startBtn) startBtn.disabled = true;
        if (clearBtn) clearBtn.disabled = true;

        var log = document.getElementById("gcsUploadLog");
        if (log) log.innerHTML = "";
        ndmGcsStartUploadTimer();
        ndmGcsSetProgress(0, "Starting upload session…");
        ndmGcsSetLiveStatus("Starting upload session…");

        $.ajax($.extend({
            url: ndmApi("/gcs/upload/init") + ndmTokenQs(),
            type: "POST",
            contentType: "application/json",
            data: JSON.stringify({ projectName: projectName })
        }, ndmGcsAjaxOpts)).done(function(session) {
            if (session.error) {
                ndmGcsStopUploadTimer();
                ndmGcsSetError(session.error);
                if (startBtn) startBtn.disabled = false;
                if (clearBtn) clearBtn.disabled = false;
                return;
            }

            ndmGcsUpdateProjectUriPreview();

            var uploadId = session.uploadId;
            var total = ndmGcsFiles.length;
            var useDirect = !!(session.directUpload || ndmGcsDirectUpload);
            var gcsUploadOk = false;

            ndmGcsPersistUploadContext(uploadId, {
                projectName: projectName,
                sanitizedName: session.sanitizedName,
                relativePaths: ndmGcsFiles.map(function(item) {
                    return item.relativePath || item.file.name;
                })
            });

            ndmGcsStageFiles(uploadId, ndmGcsFiles, function(done, tot, item, res, inFlight) {
                var phasePct = 0;
                if (tot > 0) {
                    var completedShare = (done / tot) * 40;
                    var inFlightShare = 0;
                    if (useDirect && inFlight && inFlight.length) {
                        var sumLoaded = 0;
                        var sumTotal = 0;
                        inFlight.forEach(function(flight) {
                            sumLoaded += flight.bytesLoaded || 0;
                            sumTotal += (flight.bytesTotal || (flight.item && flight.item.file && flight.item.file.size) || 0);
                        });
                        if (sumTotal > 0) {
                            inFlightShare = (sumLoaded / sumTotal) * (40 / tot);
                        }
                    }
                    phasePct = Math.min(40, Math.round(completedShare + inFlightShare));
                }
                var label = useDirect
                    ? (zipItems.length === 1 && tot === 1
                        ? "Step 1/2 — Uploading archive"
                        : "Step 1/2 — Uploading: " + done + " / " + tot)
                    : "Step 1/2 — Sending to server: " + done + " / " + tot;
                var elapsed = ndmGcsGetUploadElapsed();
                label += " (" + elapsed + ")";
                if (inFlight && inFlight.length) {
                    var flight = inFlight[0];
                    var name = flight.item.relativePath || flight.item.file.name || "";
                    if (name.length > 48) name = "…" + name.slice(-45);
                    label += " — " + name;
                    if (flight.bytesTotal > 0 && flight.bytesLoaded >= 0) {
                        label += " (" + ndmGcsFormatBytes(flight.bytesLoaded) + " / " + ndmGcsFormatBytes(flight.bytesTotal) + ")";
                    }
                }
                ndmGcsSetProgress(phasePct, label);
                if (inFlight && inFlight.length) {
                    var liveFlight = inFlight[0];
                    if (liveFlight.bytesTotal > 0) {
                        ndmGcsSetLiveStatus("Step 1 · uploading · " + ndmGcsFormatBytes(liveFlight.bytesLoaded) +
                            " / " + ndmGcsFormatBytes(liveFlight.bytesTotal) + " · " + elapsed);
                    } else {
                        ndmGcsSetLiveStatus("Step 1 · " + done + " / " + tot + " file(s) · " + elapsed);
                    }
                } else {
                    ndmGcsSetLiveStatus("Step 1 · " + done + " / " + tot + " file(s) · " + elapsed);
                }
                if (useDirect) {
                    if (zipItems.length === 1 && done === tot && tot > 0) {
                        ndmGcsLogLine("Archive uploaded — step 2 will extract and upload folder contents", "ok");
                    } else if (tot > 1 && done > 0 && (done === tot || done % 50 === 0)) {
                        ndmGcsLogLine("Uploaded: " + done + " / " + tot + " file(s)", "ok");
                    }
                } else if (res && res.extracted) {
                    ndmGcsLogLine("ZIP extracted on server (" + (res.stagedFiles || 0) + " files) — uploading contents in step 2…", "ok");
                } else if (res && res.batchSize) {
                    if (done > 0 && (done === tot || done % 50 === 0)) {
                        ndmGcsLogLine("Server received " + done + " / " + tot + " files (batch upload)", "ok");
                    }
                } else if (done > 0 && (done === tot || done % 50 === 0)) {
                    ndmGcsLogLine("Server received " + done + " / " + tot + " files", "ok");
                }
            }, useDirect).done(function() {
                var elapsed = ndmGcsGetUploadElapsed();
                ndmGcsSetProgress(40, useDirect
                    ? (zipItems.length === 1
                        ? "Step 1/2 complete — archive received (" + elapsed + ")"
                        : "Step 1/2 complete — starting step 2… (" + elapsed + ")")
                    : "Step 1/2 complete — starting upload to Google Cloud… (" + elapsed + ")");
                ndmGcsSetLiveStatus("Step 1 complete — starting step 2 on server… · " + elapsed);
                ndmGcsLogLine(useDirect
                    ? (zipItems.length === 1
                        ? "Step 1/2 complete — archive in cloud, starting extraction…"
                        : "Step 1/2 complete — verifying upload…")
                    : "All files on server. Uploading folder structure to GCS…", "ok");
                return ndmGcsCommitUpload(uploadId);
            }).done(function(start) {
                if (start && start.error) {
                    return $.Deferred().reject(start.error).promise();
                }
                var n = (start && start.filesTotal != null) ? start.filesTotal : total;
                var isZip = zipItems.length === 1;
                var elapsed = ndmGcsGetUploadElapsed();
                ndmGcsSetProgress(41, isZip
                    ? "Step 2/2 — Preparing archive… (" + elapsed + ")"
                    : "Step 2/2 — Processing… (" + elapsed + ")", true, 41);
                ndmGcsSetLiveStatus(isZip
                    ? "Step 2 started — server will download, extract, and upload contents… · " + elapsed
                    : "Step 2 started — processing on server… · " + elapsed);
                ndmGcsLogLine(isZip
                    ? "Step 2/2 — archive received; download, extract, and upload will run on the server…"
                    : "Step 2/2 — processing " + n + " file(s)…", "ok");
                return ndmGcsPollCommitProgress(uploadId, isZip ? null : n, session, isZip);
            }).done(function() {
                gcsUploadOk = true;
                ndmGcsClearUploadContext(uploadId);
            }).fail(function(err) {
                if (err) ndmGcsSetError(String(err));
            }).always(function() {
                if (!gcsUploadOk) {
                    ndmGcsStopUploadTimer();
                }
                var wrap = document.getElementById("gcsUploadProgress");
                if (wrap) wrap.classList.remove("ndm-gcs-progress--busy");
                var bar = document.getElementById("gcsUploadProgressBar");
                if (bar) bar.classList.remove("ndm-gcs-progress__bar--indeterminate");
                if (uploadId) {
                    var delQs = ndmTokenQs();
                    if (!gcsUploadOk) {
                        delQs += (delQs.indexOf("?") >= 0 ? "&" : "?") + "abandon=1";
                    }
                    $.ajax($.extend({
                        url: ndmApi("/gcs/upload/" + uploadId) + delQs,
                        type: "DELETE"
                    }, ndmGcsAjaxOpts));
                }
                if (startBtn) startBtn.disabled = !ndmGcsEnabled || !ndmGcsFiles.length;
                if (clearBtn) clearBtn.disabled = false;
            });
        }).fail(function(xhr, status) {
            ndmGcsStopUploadTimer();
            ndmGcsSetError(ndmAjaxFailMessage(xhr, status, ndmApi("/gcs/upload/init")));
            if (startBtn) startBtn.disabled = false;
            if (clearBtn) clearBtn.disabled = false;
        });
    }

    (function setupNdmGcsUpload() {
        var drop = document.getElementById("gcsUploadDropzone");
        var input = document.getElementById("gcsUploadInput");
        var folderInput = document.getElementById("gcsUploadFolderInput");
        var chooseFolderBtn = document.getElementById("gcsChooseFolder");
        var nameEl = document.getElementById("gcsProjectName");
        var startBtn = document.getElementById("gcsUploadStart");
        var clearBtn = document.getElementById("gcsUploadClear");
        var refreshBtn = document.getElementById("gcsRefreshProjects");
        if (!drop || !input) return;

        input.addEventListener("change", function() {
            ndmGcsAddFileItems(Array.prototype.map.call(input.files || [], function(f) {
                return { file: f, relativePath: f.name };
            }));
            input.value = "";
        });

        if (folderInput) {
            folderInput.addEventListener("change", function() {
                ndmGcsAddFileItems(Array.prototype.map.call(folderInput.files || [], function(f) {
                    return {
                        file: f,
                        relativePath: ndmGcsNormalizeRelativePath(f.webkitRelativePath || f.name)
                    };
                }));
                folderInput.value = "";
            });
        }

        if (chooseFolderBtn && folderInput) {
            chooseFolderBtn.addEventListener("click", function(e) {
                e.preventDefault();
                e.stopPropagation();
                folderInput.click();
            });
        }

        drop.addEventListener("dragover", function(e) {
            e.preventDefault();
            drop.classList.add("ndm-gcs-dropzone--drag");
        });
        drop.addEventListener("dragleave", function() {
            drop.classList.remove("ndm-gcs-dropzone--drag");
        });
        drop.addEventListener("drop", function(e) {
            e.preventDefault();
            drop.classList.remove("ndm-gcs-dropzone--drag");
            ndmGcsCollectDroppedItems(e.dataTransfer).then(function(items) {
                ndmGcsAddFileItems(items);
            }).catch(function() {
                ndmGcsSetError("Could not read dropped folder.");
            });
        });

        if (nameEl) {
            nameEl.addEventListener("input", function() {
                ndmGcsRenderFileList();
                ndmGcsUpdateProjectUriPreview();
                ndmGcsRenderProjectSuggest(nameEl.value);
            });
            nameEl.addEventListener("focus", function() {
                ndmGcsLoadProjects(false).always(function() {
                    ndmGcsRenderProjectSuggest(nameEl.value);
                });
            });
            nameEl.addEventListener("keydown", function(e) {
                var list = document.getElementById("gcsProjectSuggest");
                if (!list || list.hidden) return;
                var items = list.querySelectorAll(".ndm-gcs-project-suggest__item");
                if (!items.length) return;
                if (e.key === "ArrowDown") {
                    e.preventDefault();
                    ndmGcsSuggestIndex = Math.min(ndmGcsSuggestIndex + 1, items.length - 1);
                } else if (e.key === "ArrowUp") {
                    e.preventDefault();
                    ndmGcsSuggestIndex = Math.max(ndmGcsSuggestIndex - 1, 0);
                } else if (e.key === "Enter" && ndmGcsSuggestIndex >= 0) {
                    e.preventDefault();
                    var picked = ndmGcsFilterProjects(nameEl.value)[ndmGcsSuggestIndex];
                    if (picked) ndmGcsSelectProject(picked);
                    return;
                } else if (e.key === "Escape") {
                    ndmGcsHideSuggest();
                    return;
                } else {
                    return;
                }
                items.forEach(function(el, i) {
                    el.classList.toggle("ndm-gcs-project-suggest__item--active", i === ndmGcsSuggestIndex);
                });
                if (ndmGcsSuggestIndex >= 0) items[ndmGcsSuggestIndex].scrollIntoView({ block: "nearest" });
            });
        }

        document.addEventListener("click", function(e) {
            var field = document.querySelector(".ndm-gcs-project-field");
            if (field && !field.contains(e.target)) {
                ndmGcsHideSuggest();
            }
        });

        if (startBtn) startBtn.addEventListener("click", ndmGcsRunUpload);
        if (clearBtn) {
            clearBtn.addEventListener("click", function() {
                ndmGcsFiles = [];
                ndmGcsRenderFileList();
                ndmGcsSetError("");
            });
        }
        if (refreshBtn) refreshBtn.addEventListener("click", ndmGcsRefreshProjects);

        var projectsRefreshBtn = document.getElementById("ndmProjectsRefresh");
        if (projectsRefreshBtn) {
            projectsRefreshBtn.addEventListener("click", function() {
                ndmGcsClearProjectsCache();
                ndmProjectsLoad(true);
            });
        }

        document.querySelectorAll("[data-ndm-projects-filter]").forEach(function(chip) {
            chip.addEventListener("click", function() {
                ndmProjectsFilter = chip.getAttribute("data-ndm-projects-filter");
                document.querySelectorAll("[data-ndm-projects-filter]").forEach(function(other) {
                    other.classList.toggle("ndm-history-chip--active", other === chip);
                });
                ndmProjectsRender();
            });
        });

        var projectsSearchInput = document.getElementById("ndmProjectsSearch");
        if (projectsSearchInput) {
            projectsSearchInput.addEventListener("input", function() {
                ndmProjectsSearchQuery = (projectsSearchInput.value || "").trim();
                ndmProjectsRender();
            });
        }

        ndmGcsGet(ndmApi("/gcs/upload/status") + ndmTokenQs()).done(ndmGcsApplyStatus).fail(function() {
            ndmGcsApplyStatus({ enabled: false, reason: "Could not reach GCS upload API." });
        });
    })();

    (function ndmOrthoPreviewBindUi() {
        var closeIds = ["ndmOrthoPreviewClose", "ndmOrthoPreviewDone", "ndmOrthoPreviewBackdrop"];
        closeIds.forEach(function(id) {
            var el = document.getElementById(id);
            if (!el) return;
            el.addEventListener("click", function(ev) {
                ev.preventDefault();
                ndmOrthoPreviewClose();
            });
        });
        document.addEventListener("keydown", function(ev) {
            if (ev.key !== "Escape") return;
            var modal = document.getElementById("ndmOrthoPreviewModal");
            if (modal && !modal.hidden) ndmOrthoPreviewClose();
        });
        $(window).on("resize.ndmOrthoPreview", function() {
            var modal = document.getElementById("ndmOrthoPreviewModal");
            if (ndmOrthoPreviewMap && modal && !modal.hidden) {
                ndmOrthoPreviewMap.invalidateSize();
            }
        });
    })();

});