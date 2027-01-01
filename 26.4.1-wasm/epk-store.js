/*
 * Eaglercraft 26.4 web — lazy EPK staging for audio packs.
 *
 * assets.epk is small (10 MB on disk / 22 MB of files) and is read synchronously by the
 * vanilla ResourceManager during resource reload, so it keeps the original in-memory Java
 * path. sounds.epk (90 MB) and music.epk (295 MB) are different: they are only consulted
 * when a sound/music track starts. Their EPK entry index is shipped as a small generated
 * script (epk-index.js, ~450 KB, injected by selectPack() below), so at boot we know
 * every path -> {pack, offset, len} without touching the pack bytes.
 *
 * Two packs: the original (default) and the opt-in lite Opus pack under lite/ (same
 * file names, its own lite/epk-index.js). ?audio=lite or ?audio=original chooses and
 * is remembered in localStorage; only the chosen pack is downloaded. The lite pack is
 * used only if the browser decodes Ogg Opus.
 *
 * The packs themselves are downloaded ONCE and streamed into browser storage (OPFS
 * preferred, IndexedDB in 1 MiB chunks otherwise) in the background. Without storage,
 * each entry is read with an HTTP Range request. Only the small path index lives
 * in memory. Files are served on demand:
 *
 *   read(path, cb)      -> ArrayBuffer of one entry (sound effects, decoded on first play)
 *   streamUrl(path, cb) -> blob: URL for one entry (music/records, played by an <audio>
 *                          element + MediaElementAudioSourceNode and never decoded into
 *                          an AudioBuffer)
 *
 * The staged copies are keyed by the page build id (sha256 over classes.wasm, this shell
 * and the EPK files), so a new build invalidates them. If a file is requested before its
 * pack finished staging, a bounded HTTP Range request fetches only that entry (servers
 * that ignore Range are detected and we wait for staging instead of pulling the whole
 * pack into memory).
 *
 * Audio bytes are stored byte-for-byte as shipped in the EPK (no re-encoding, no trimming).
 * The uncompressed EPK layout is random access (compression '0'): every FILE entry is
 *   type(4) nameLen(1) name len(4) crc(4) data(len-5) ':' '>'
 */
(function () {
	"use strict";

	var STORE_DIR = "eaglercraft26-epk-v1";
	var DB_NAME = "eaglercraft26.4-epk";
	var DB_STORE = "packs";

	function log(s) {
		try { (window.__log || []).push("L:[epk-store] " + s); } catch (e) {}
	}
	function warn(s) {
		try { (window.__log || []).push("W:[epk-store] " + s); } catch (e) {}
	}

	var CHUNK = 1048576;
	var PREF_KEY = "eaglercraft.audioPack";
	var variant = "original";
	function rawIndex() {
		return (window.__eaglerEpkIndex && window.__eaglerEpkIndex.packs) || null;
	}
	var index = Object.create(null);   // full EPK path -> { pack, offset, len }
	var packs = Object.create(null);   // pack name -> pack record
	var urls = Object.create(null);    // object URL -> true (revoke bookkeeping)
	var indexCount = 0;
	var configured = false;

	function basename(u) {
		try {
			var s = String(u || "").split("/").pop();
			return s.split("?")[0].split("#")[0];
		} catch (e) { return ""; }
	}

	function buildId() {
		return (typeof window.__eaglerBuildId === "string" && window.__eaglerBuildId)
			? window.__eaglerBuildId : "dev";
	}

	// ---- storage backends ---------------------------------------------------

	var opfsRootPromise = null;
	function opfsRoot() {
		if (opfsRootPromise) return opfsRootPromise;
		opfsRootPromise = (async function () {
			try {
				if (typeof navigator === "undefined" || !navigator.storage
						|| typeof navigator.storage.getDirectory !== "function") return null;
				var root = await navigator.storage.getDirectory();
				return await root.getDirectoryHandle(STORE_DIR, { create: true });
			} catch (e) {
				warn("OPFS unavailable: " + e);
				return null;
			}
		})();
		return opfsRootPromise;
	}

	var dbPromise = null;
	function idb() {
		if (dbPromise) return dbPromise;
		dbPromise = new Promise(function (resolve) {
			try {
				if (typeof indexedDB === "undefined") { resolve(null); return; }
				var req = indexedDB.open(DB_NAME, 1);
				req.onupgradeneeded = function () {
					var db = req.result;
					if (!db.objectStoreNames.contains(DB_STORE)) db.createObjectStore(DB_STORE);
				};
				req.onsuccess = function () { resolve(req.result); };
				req.onerror = function () { warn("IndexedDB unavailable: " + req.error); resolve(null); };
			} catch (e) { resolve(null); }
		});
		return dbPromise;
	}
	function idbGet(key) {
		return idb().then(function (db) {
			if (!db) return null;
			return new Promise(function (resolve) {
				try {
					var tx = db.transaction(DB_STORE, "readonly");
					var req = tx.objectStore(DB_STORE).get(key);
					req.onsuccess = function () { resolve(req.result || null); };
					req.onerror = function () { resolve(null); };
				} catch (e) { resolve(null); }
			});
		});
	}
	function idbPut(key, blob) {
		return idb().then(function (db) {
			if (!db) return false;
			return new Promise(function (resolve) {
				try {
					var tx = db.transaction(DB_STORE, "readwrite");
					tx.objectStore(DB_STORE).put(blob, key);
					tx.oncomplete = function () { resolve(true); };
					tx.onerror = function () { resolve(false); };
					tx.onabort = function () { resolve(false); };
				} catch (e) { resolve(false); }
			});
		});
	}

	function idbDelete(key) {
		return idb().then(function (db) {
			if (!db) return;
			try { db.transaction(DB_STORE, "readwrite").objectStore(DB_STORE).delete(key); } catch (e) {}
		});
	}

	function keyFor(pack) {
		return buildId() + "-" + (variant === "lite" ? "lite-" : "") + pack.name;
	}

	// Copies staged by earlier builds are never read again and would fill the quota.
	var purgePromise = null;
	function purgeOldBuilds(root) {
		if (purgePromise) return purgePromise;
		purgePromise = (async function () {
			var keep = buildId() + "-";
			if (buildId() === "dev") return;
			try {
				if (root && root.keys) {
					var old = [];
					for await (var name of root.keys()) if (name.indexOf(keep) !== 0) old.push(name);
					for (var i = 0; i < old.length; ++i) {
						try { await root.removeEntry(old[i]); log("removed old-build pack " + old[i]); } catch (e) {}
					}
				}
				var db = await idb();
				if (db) {
					var store = db.transaction(DB_STORE, "readwrite").objectStore(DB_STORE);
					var req = store.getAllKeys();
					req.onsuccess = function () {
						req.result.forEach(function (k) { if (String(k).indexOf(keep) !== 0) store.delete(k); });
					};
				}
			} catch (e) { warn("old-build cleanup failed: " + e); }
		})();
		return purgePromise;
	}

	// The bytes [start, end) of a staged pack, as a Blob. Only that range is touched.
	async function packSlice(pack, start, end) {
		if (pack.mode === "opfs") {
			if (!pack.fileObj) pack.fileObj = await pack.file.getFile();
			return pack.fileObj.slice(start, end);
		}
		if (pack.mode === "idb") {
			var first = Math.floor(start / CHUNK), last = Math.floor((end - 1) / CHUNK), parts = [];
			for (var i = first; i <= last; ++i) {
				var part = await idbGet(keyFor(pack) + "/" + i);
				if (!part) throw new Error("missing chunk " + i + " of " + pack.name);
				parts.push(part);
			}
			return new Blob(parts).slice(start - first * CHUNK, end - first * CHUNK);
		}
		if (pack.mode === "blob") return pack.blob.slice(start, end);
		throw new Error("pack not available: " + pack.name);
	}
	async function packReadRange(pack, start, end) {
		return await (await packSlice(pack, start, end)).arrayBuffer();
	}
	function blobForRange(pack, start, end) {
		return packSlice(pack, start, end).then(function (part) {
			// Blob parts list is metadata-only; tag the Ogg MIME type for <audio>.
			return new Blob([part], { type: "audio/ogg" });
		});
	}

	// ---- remote Range fallback (only used before/without local staging) ----

	async function remoteRange(pack, start, end) {
		if (pack.rangeUnsupported) throw new Error("server does not support Range for " + pack.name);
		var resp;
		try {
			resp = await fetch(pack.url, {
				headers: { Range: "bytes=" + start + "-" + (end - 1) },
				cache: "force-cache"
			});
		} catch (e) {
			throw new Error("range fetch network error for " + pack.name + ": " + e);
		}
		if (resp.status === 206) {
			var buf = await resp.arrayBuffer();
			if (buf.byteLength !== end - start) {
				throw new Error("short range response for " + pack.name + ": " + buf.byteLength + " != " + (end - start));
			}
			return buf;
		}
		if (resp.status === 200) {
			// Server ignored Range and started sending the whole pack. Never buffer a
			// 90-295 MB pack in JS memory: cancel and remember to wait for staging.
			pack.rangeUnsupported = true;
			try { if (resp.body && resp.body.cancel) resp.body.cancel(); } catch (e) {}
			throw new Error("server ignored Range for " + pack.name);
		}
		throw new Error("range fetch failed for " + pack.name + ": HTTP " + resp.status);
	}

	// ---- background staging -------------------------------------------------

	async function fetchPack(pack) {
		var resp = await fetch(pack.url, { cache: "force-cache" });
		if (!resp.ok) throw new Error("HTTP " + resp.status + " for " + pack.url);
		return resp;
	}

	function staged(pack, mode) {
		pack.mode = mode;
		pack.ready = true;
		log("pack ready: " + pack.name + " mode=" + mode + " size=" + pack.size + " variant=" + variant);
		return pack;
	}

	// Hand every chunk of the body to sink(), reading into one reused 1 MB buffer. The
	// default reader allocates an array per chunk, which left the whole download as
	// uncollected garbage in the page at the title screen. sink() must be done with the
	// view (copied it) when its promise resolves.
	async function pumpBody(resp, sink) {
		var reader, buf = null;
		try {
			reader = resp.body.getReader({ mode: "byob" });
			buf = new ArrayBuffer(CHUNK);
		} catch (e) {
			reader = resp.body.getReader();
		}
		try {
			for (;;) {
				var r = await (buf ? reader.read(new Uint8Array(buf)) : reader.read());
				if (r.done) break;
				await sink(r.value);
				if (buf) buf = r.value.buffer;
			}
		} catch (e) {
			try { await reader.cancel(); } catch (e1) {}
			throw e;
		}
	}

	async function stageOpfs(pack, root, resp, onProgress) {
		var key = keyFor(pack);
		var fh = await root.getFileHandle(key, { create: true });
		var w = null, loaded = 0;
		try {
			w = await fh.createWritable();
			await pumpBody(resp, async function (view) {
				await w.write(view);
				loaded += view.byteLength;
				if (onProgress) onProgress(loaded, pack.size);
			});
			if (loaded !== pack.size) throw new Error("staged size mismatch: " + loaded + " != " + pack.size);
			await w.close();
		} catch (e) {
			try { if (w) await w.abort(); } catch (e2) {}
			try { await root.removeEntry(key); } catch (e3) {}
			throw e;
		}
		pack.file = fh;
		return staged(pack, "opfs");
	}

	async function stageIdb(pack, resp, onProgress) {
		if (!(await idb())) throw new Error("IndexedDB unavailable");
		var key = keyFor(pack), n = 0, loaded = 0;
		// One chunk buffer for the whole download: put() copies it before resolving.
		var chunk = new Uint8Array(CHUNK), filled = 0;
		async function put(bytes) {
			if (!(await idbPut(key + "/" + n, bytes))) throw new Error("IndexedDB write failed (storage full?)");
			++n;
		}
		try {
			await pumpBody(resp, async function (view) {
				for (var at = 0; at < view.byteLength;) {
					var take = Math.min(CHUNK - filled, view.byteLength - at);
					chunk.set(view.subarray(at, at + take), filled);
					filled += take;
					at += take;
					if (filled === CHUNK) {
						await put(chunk);
						filled = 0;
					}
				}
				loaded += view.byteLength;
				if (onProgress) onProgress(loaded, pack.size);
			});
			if (filled) await put(chunk.slice(0, filled));
			if (loaded !== pack.size) throw new Error("downloaded size mismatch: " + loaded + " != " + pack.size);
			if (!(await idbPut(key, { size: loaded, chunk: CHUNK }))) throw new Error("IndexedDB write failed (storage full?)");
		} catch (e) {
			for (var i = 0; i < n; ++i) await idbDelete(key + "/" + i);
			throw e;
		}
		return staged(pack, "idb");
	}

	async function stageNowhere(pack) {
		var probe = await fetch(pack.url, { headers: { Range: "bytes=0-0" } });
		if (probe.status === 206) {
			await probe.arrayBuffer();
			pack.mode = "range";
			warn("no usable storage; " + pack.name + " is read per sound with Range requests");
			return pack;
		}
		try { await probe.body.cancel(); } catch (e) {}
		// Last resort: neither storage nor Range. A Blob is held by the browser, not by
		// the JS or Wasm heap.
		pack.blob = await (await fetchPack(pack)).blob();
		if (pack.blob.size !== pack.size) throw new Error("downloaded size mismatch for " + pack.name);
		warn("no usable storage and no Range support; " + pack.name + " is held as a browser Blob");
		return staged(pack, "blob");
	}

	async function stageOne(pack, onProgress) {
		if (pack.stagePromise) return pack.stagePromise;
		pack.stagePromise = (async function () {
			var key = keyFor(pack);
			var root = await opfsRoot();
			await purgeOldBuilds(root);
			// Reuse an existing staged copy (same build id key), but only if its size
			// matches the EPK index (guards against a partial write from a killed tab).
			if (root) {
				try {
					var fh = await root.getFileHandle(key);
					var f = await fh.getFile();
					if (f && f.size === pack.size) {
						pack.file = fh; pack.fileObj = f;
						log("reused OPFS " + pack.name + " (" + f.size + " B)");
						return staged(pack, "opfs");
					}
				} catch (e) { /* not staged yet */ }
			}
			var meta = await idbGet(key);
			if (meta && meta.size === pack.size && meta.chunk === CHUNK) {
				log("reused IndexedDB " + pack.name + " (" + meta.size + " B)");
				return staged(pack, "idb");
			}
			var full = false;
			// Older Safari has OPFS without createWritable: go straight to IndexedDB.
			if (root && typeof FileSystemFileHandle !== "undefined" && FileSystemFileHandle.prototype.createWritable) {
				var resp = await fetchPack(pack);
				try {
					return await stageOpfs(pack, root, resp, onProgress);
				} catch (e) {
					full = e && e.name === "QuotaExceededError";
					warn("OPFS write failed for " + pack.name + ": " + e);
				}
			}
			if (!full && (await idb())) {
				var resp2 = await fetchPack(pack);
				try {
					return await stageIdb(pack, resp2, onProgress);
				} catch (e) {
					warn("IndexedDB staging failed for " + pack.name + ": " + e);
				}
			}
			return await stageNowhere(pack);
		})().catch(function (e) {
			pack.failed = true;
			warn("staging failed for " + pack.name + ": " + e);
			throw e;
		});
		return pack.stagePromise;
	}

	function startStaging(pack, onProgress) {
		if (pack.stageStarted) return pack.stagePromise;
		pack.stageStarted = true;
		stageOne(pack, onProgress).catch(function () {});
		// allow retry later if the first attempt failed before any bytes existed
		return pack.stagePromise;
	}

	function waitForStage(pack, timeoutMs) {
		if (pack.ready) return Promise.resolve(true);
		if (!pack.stagePromise) return Promise.resolve(false);
		if (!(timeoutMs > 0)) {
			return pack.stagePromise.then(function () { return pack.ready; }, function () { return false; });
		}
		return new Promise(function (resolve) {
			var settled = false;
			var timer = setTimeout(function () {
				if (settled) return;
				settled = true; resolve(false);
			}, timeoutMs);
			pack.stagePromise.then(function () {
				if (settled) return;
				settled = true; clearTimeout(timer); resolve(pack.ready);
			}, function () {
				if (settled) return;
				settled = true; clearTimeout(timer); resolve(false);
			});
		});
	}

	function progressFor(pack) {
		return function (loaded, total) {
			try {
				if (window.__eaglerAssetDownloadProgress && total > 0) {
					window.__eaglerAssetDownloadProgress(pack.url, loaded);
				}
			} catch (e) {}
		};
	}

	// Build the in-memory path index for the audio packs described by assetsURI and
	// begin staging their bytes to OPFS/IndexedDB in the background.
	function configure(entriesJson) {
		var entries;
		try {
			entries = typeof entriesJson === "string" ? JSON.parse(entriesJson) : entriesJson;
		} catch (e) {
			warn("bad configure payload: " + e);
			return false;
		}
		if (!entries || !entries.length || !rawIndex()) return false;
		configured = true;
		var found = 0;
		for (var i = 0; i < entries.length; ++i) {
			var e = entries[i];
			var nm = basename(e && e.url);
			if (!/^(sounds|music)\.epk$/i.test(nm)) continue;
			var raw = rawIndex()[nm];
			if (!raw || !raw.entries) {
				warn("no index for " + nm + " (epk-index.js missing this pack)");
				continue;
			}
			var pack = {
				name: nm,
				url: e.url,
				path: e.path || "",
				kind: /music/i.test(nm) ? "music" : "sounds",
				size: Number(raw.size) || 0,
				entries: raw.entries,
				mode: null, ready: false, failed: false, stageStarted: false,
				stagePromise: null, file: null, fileObj: null, blob: null,
				rangeUnsupported: false
			};
			packs[nm] = pack;
			var prefix = pack.path ? (pack.path.endsWith("/") ? pack.path : pack.path + "/") : "";
			var list = raw.entries;
			for (var j = 0; j < list.length; ++j) {
				var ent = list[j];
				var full = prefix + ent[0];
				if (!index[full]) {
					index[full] = { pack: nm, offset: ent[1], len: ent[2] };
					++indexCount;
				}
			}
			++found;
		}
		if (!found) return false;
		// Start staging in the background (sounds first so effects win any bandwidth
		// contention, music right after; both are streams to disk, not JS buffers).
		var soundPacks = [], musicPacks = [];
		for (var k in packs) (packs[k].kind === "sounds" ? soundPacks : musicPacks).push(packs[k]);
		for (var s = 0; s < soundPacks.length; ++s) {
			startStaging(soundPacks[s], progressFor(soundPacks[s]));
		}
		for (var m = 0; m < musicPacks.length; ++m) {
			// Do not await: music staging runs while the title screen is up.
			startStaging(musicPacks[m], progressFor(musicPacks[m]));
		}
		log("configured: " + indexCount + " audio entries indexed; staging " + soundPacks.length
			+ " sounds + " + musicPacks.length + " music pack(s)");
		return true;
	}

	// ---- public API ---------------------------------------------------------

	function streamUrlLocal(pack, ent, cb) {
		blobForRange(pack, ent.offset, ent.offset + ent.len).then(function (blob) {
			var url = URL.createObjectURL(blob);
			urls[url] = true;
			cb(url);
		}).catch(function (e) {
			warn("local stream failed " + pack.name + ": " + e);
			cb(null);
		});
	}

	function streamUrlRemote(pack, ent, cb, onRemoteFail) {
		remoteRange(pack, ent.offset, ent.offset + ent.len).then(function (buf) {
			var url = URL.createObjectURL(new Blob([buf], { type: "audio/ogg" }));
			urls[url] = true;
			cb(url);
		}).catch(function (e) {
			if (onRemoteFail) onRemoteFail(e); else cb(null);
		});
	}

	var api = {
		isIndexed: function () {
			return !!(configured && indexCount > 0);
		},
		configure: configure,
		has: function (path) {
			return !!index[path];
		},
		paths: function () {
			return Object.keys(index);
		},
		read: function (path, cb) {
			var ent = index[path];
			if (!ent) { cb(null); return; }
			var pack = packs[ent.pack];
			if (!pack) { cb(null); return; }
			function local() {
				return packReadRange(pack, ent.offset, ent.offset + ent.len);
			}
			function remote() {
				return remoteRange(pack, ent.offset, ent.offset + ent.len);
			}
			function finish(promise) {
				promise.then(function (buf) { cb(buf); }).catch(function (e) {
					warn("read failed " + path + ": " + e);
					cb(null);
				});
			}
			if (pack.ready) { finish(local()); return; }
			if (pack.stagePromise && !pack.failed) {
				// Small entry: try a direct Range read now so first-play sounds do not
				// wait for the whole pack, then fall back to waiting for staging.
				remote().then(function (buf) {
					cb(buf);
				}).catch(function () {
					finish(waitForStage(pack, 0).then(function (ok) {
						if (!ok) throw new Error("pack unavailable: " + pack.name);
						return local();
					}));
				});
				return;
			}
			finish(remote());
		},
		streamUrl: function (path, cb) {
			var ent = index[path];
			if (!ent) { cb(null); return; }
			var pack = packs[ent.pack];
			if (!pack) { cb(null); return; }
			var called = false;
			function ok(url) { if (called) return; called = true; cb(url); }
			if (pack.ready) {
				blobForRange(pack, ent.offset, ent.offset + ent.len).then(function (blob) {
					var url = URL.createObjectURL(blob);
					urls[url] = true;
					ok(url);
				}).catch(function (e) {
					warn("local streamUrl failed " + path + ": " + e);
					ok(null);
				});
				return;
			}
			function remoteOrWait() {
				streamUrlRemote(pack, ent, ok, function () {
					// Range unavailable/failed: wait for the background staging.
					if (pack.stagePromise) {
						waitForStage(pack, 0).then(function (ready) {
							if (!ready) { ok(null); return; }
							blobForRange(pack, ent.offset, ent.offset + ent.len).then(function (blob) {
								var url = URL.createObjectURL(blob);
								urls[url] = true;
								ok(url);
							}).catch(function (e) {
								warn("streamUrl after stage failed " + path + ": " + e);
								ok(null);
							});
						});
					} else {
						ok(null);
					}
				});
			}
			if (pack.stagePromise && !pack.failed) {
				// Try a quick direct Range fetch of just this track first (music starts
				// long before the 295 MB pack may finish on a slow link); if the server
				// ignores Range, wait for staging.
				if (pack.rangeUnsupported) {
					waitForStage(pack, 0).then(function (ready) {
						if (!ready) { ok(null); return; }
						blobForRange(pack, ent.offset, ent.offset + ent.len).then(function (blob) {
							var url = URL.createObjectURL(blob);
							urls[url] = true;
							ok(url);
						}).catch(function () { ok(null); });
					});
				} else {
					remoteOrWait();
				}
			} else {
				streamUrlRemote(pack, ent, ok, null);
			}
		},
		releaseUrl: function (url) {
			if (!url || !urls[url]) return;
			delete urls[url];
			try { URL.revokeObjectURL(url); } catch (e) {}
		},
		stats: function () {
			var out = { build: buildId(), variant: variant, configured: configured, indexEntries: indexCount, packs: {} };
			for (var k in packs) {
				var p = packs[k];
				out.packs[k] = {
					mode: p.mode, size: p.size, ready: p.ready, failed: p.failed,
					rangeUnsupported: p.rangeUnsupported,
					kind: p.kind, entries: p.entries ? p.entries.length : 0
				};
			}
			return out;
		},
		_build: function () { return buildId(); }
	};
	window.__eaglerEpkStore = api;

	// ---- original / lite selection ------------------------------------------

	// 17 ms of Ogg Opus, to ask the browser whether it can decode the lite pack.
	var OPUS_PROBE = "T2dnUwACAAAAAAAAAAAAAAAAAAAAAAIotXIBE09wdXNIZWFkAQE4AYC7AAAAAABPZ2dTAAAAAAAAAAAAAAAAAAABAAAASZW+VAEuT3B1c1RhZ3MGAAAAZmZtcGVnAQAAABQAAABlbmNvZGVyPUxhdmMgbGlib3B1c09nZ1MABHgMAAAAAAAAAAAAAAIAAABxjzTDBBcVEBEIguI0RUVYmrfgiUNkSggw4yMgEAlOzgijQR5+wPen8+BNO6Er9ZuRrzd3HgidX7B3Mqpm9oObOlSo7yAIg/kBhaHMmSNOOPeAMwdPCA==";

	function wantedPack() {
		var m = /[?&]audio=(lite|original)(?=[&#]|$)/.exec(window.location.search);
		try {
			if (m) window.localStorage.setItem(PREF_KEY, m[1]);
			else return window.localStorage.getItem(PREF_KEY) || "original";
		} catch (e) {}
		return m ? m[1] : "original";
	}

	// null if the browser can play Ogg Opus both ways we use it, else the reason.
	function opusProblem() {
		return new Promise(function (resolve) {
			try {
				if (!new Audio().canPlayType('audio/ogg; codecs="opus"')) {
					resolve("<audio> cannot play Ogg Opus"); return;
				}
				var bin = atob(OPUS_PROBE), bytes = new Uint8Array(bin.length);
				for (var i = 0; i < bin.length; ++i) bytes[i] = bin.charCodeAt(i);
				var Ctx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
				setTimeout(function () { resolve("Ogg Opus decode test timed out"); }, 5000);
				var p = new Ctx(1, 1, 48000).decodeAudioData(bytes.buffer,
					function () { resolve(null); },
					function (e) { resolve("decodeAudioData rejects Ogg Opus: " + e); });
				if (p && p.catch) p.catch(function () {});
			} catch (e) { resolve("Ogg Opus decode test failed: " + e); }
		});
	}

	function loadIndex(src) {
		return new Promise(function (resolve) {
			var s = document.createElement("script");
			s.src = src + "?v=" + buildId();
			s.onload = function () { resolve(!!rawIndex()); };
			s.onerror = function () { resolve(false); };
			document.head.appendChild(s);
		});
	}

	async function selectPack() {
		if (wantedPack() === "lite") {
			var problem = await opusProblem();
			if (problem) {
				warn("lite audio requested but " + problem + "; using the original pack");
			} else if (!(await loadIndex("lite/epk-index.js"))) {
				warn("lite audio requested but lite/epk-index.js is missing; using the original pack");
			} else {
				variant = "lite";
				var list = (window.eaglercraftXOpts && window.eaglercraftXOpts.assetsURI) || [];
				for (var i = 0; i < list.length; ++i) {
					if (/^(sounds|music)\.epk$/i.test(basename(list[i].url))) list[i].url = "lite/" + list[i].url;
				}
				var doc = window.__eaglerEpkIndex;
				window.__eaglerAssetBytesSaved = doc.originalBytes - doc.packs["sounds.epk"].size - doc.packs["music.epk"].size;
			}
		}
		if (variant !== "lite") await loadIndex("epk-index.js");
		log("audio pack: " + variant + " (index " + (rawIndex() ? Object.keys(rawIndex()).length : 0)
			+ " pack(s), build " + buildId() + ")");
		return variant;
	}
	// The loader awaits this before main(), so Java sees the final assetsURI.
	window.__eaglerAudioReady = selectPack();
})();
