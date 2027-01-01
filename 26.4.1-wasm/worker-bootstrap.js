/*
 * Shared Wasm-GC bootstrap for the page and worker realms (TeaVM 0.17.1 runtime).
 * Workers reuse a page-compiled module and queue messages until main is ready. Server
 * workers receive the full image; mesh workers receive the DCE-stripped mesh image.
 *
 * TeaVM 0.17.1 exposes a single loader, TeaVM.wasmGC.load(src, options), which accepts
 * either a URL/BufferSource or (with the packaging-time runtime patch) a precompiled
 * WebAssembly.Module. The page compiles classes.wasm / server-worker.wasm /
 * mesh-worker.wasm once with the js-string builtins and structured-clones the module
 * into each worker; the worker instantiates it with its own imports/heap.
 */
(function () {
	"use strict";

	var isWorkerRealm = (typeof importScripts === "function") && (typeof document === "undefined");

	if (!isWorkerRealm) {
		// Page realm: nothing to install; the page loader calls TeaVM.wasmGC.load directly.
		return;
	}

	// TeaVM may construct WeakReference(null), which native WeakRef rejects.
	(function () {
		var RealWeakRef = self.WeakRef;
		if (!RealWeakRef) { return; }
		function strongRef(t) { return { deref: function () { return t; } }; }
		self.WeakRef = class {
			// Test instead of catching: the fallback closure would keep the caught TypeError alive, and
			// with it that error's captured stack, which held the whole downloaded EPK (10 MB).
			constructor(t) {
				this._r = t !== null && (typeof t === "object" || typeof t === "function" || typeof t === "symbol")
					? new RealWeakRef(t) : strongRef(t);
			}
			deref() { return this._r.deref(); }
		};
	})();

	var queued = [];   // Messages received during instantiation.
	var booting = false;

	// The worker role is unknown until its queued role message is replayed.
	function postBootError(msg) {
		try { self.postMessage({ meta: "mesh-worker:compile-boot-error:wasm-bootstrap: " + msg }); } catch (e) {}
		try { self.postMessage({ meta: "server-worker:boot-error:wasm-bootstrap: " + msg }); } catch (e) {}
	}

	function errString(e) {
		try {
			var stack = e && e.stack ? String(e.stack).split("\n") : [];
			var stackLimit = self.__eaglerPerfEnabled === true ? 128 : 4;
			return (e && (e.name + ": " + e.message))
					+ (stack.length ? " | " + stack.slice(0, stackLimit).join(" <- ") : "");
		} catch (x) { return String(e); }
	}

	self.onmessage = function (ev) {
		var d = ev && ev.data;
		if (!booting && d && d.eaglerWasmBoot) {
			booting = true;
			bootWasm(d.eaglerWasmBoot);
		} else {
			// Replay startup messages after main installs the real handler.
			queued.push(ev);
		}
	};

	function bootWasm(boot) {
		try {
			self.__eaglerPerfEnabled = boot.perfDebug === true;
			self.__eaglerChunkUnloadHardCap = boot.chunkUnloadHardCap === true;
			if (self.__eaglerPerfEnabled === true) {
				// ErrorEvent.error is not exposed reliably to the parent Worker object in
				// Chromium. Capture the exception inside the worker realm so a recursive
				// Wasm stack retains all function frames in local diagnostic builds.
				self.addEventListener("error", function (evt) {
					try {
						console.error("[wasm-worker] uncaught: " + errString(evt && (evt.error || evt)));
					} catch (ignored) {}
				});
			}
			if (boot.logForward) {
				// Forward worker logs to the page when requested.
				(function () {
					var _l = console.log, _e = console.error, _w = console.warn;
					function fwd(tag, a) {
						try { self.postMessage({ meta: "wlog:" + tag + Array.prototype.join.call(a, " ") }); } catch (x) {}
					}
					console.log = function () { fwd("L:", arguments); _l.apply(console, arguments); };
					console.error = function () { fwd("E:", arguments); _e.apply(console, arguments); };
					console.warn = function () { fwd("W:", arguments); _w.apply(console, arguments); };
				})();
			}
			if (!boot.module) {
				postBootError("boot payload has no WebAssembly.Module");
				return;
			}
			// Single-file builds load the runtime before this script.
			if (typeof TeaVM === "undefined" || !TeaVM.wasmGC || typeof TeaVM.wasmGC.load !== "function") {
				importScripts(boot.runtime || "classes.wasm-runtime.js");
			}
			if (typeof TeaVM === "undefined" || !TeaVM.wasmGC || typeof TeaVM.wasmGC.load !== "function") {
				postBootError("runtime js did not define TeaVM.wasmGC.load");
				return;
			}
			console.log("[wasm-worker] runtime loaded, instantiating shared module...");
			TeaVM.wasmGC.load(boot.module, {
				stackDeobfuscator: { enabled: false }
			}).then(function (tv) {
				var main = tv.exports && tv.exports.main;
				if (typeof main !== "function") {
					postBootError("no exports.main after instantiation");
					return;
				}
				// Zeus: read the mod registration snapshot from IndexedDB before main() so the
				// server worker can register mod blocks/items/mobs/recipes before registries freeze.
				function zeusLoadSnapshot(done) {
					try {
						if (typeof indexedDB === "undefined") { done(""); return; }
						var req = indexedDB.open("_eaglercraftX_zeus_boot", 1);
						req.onupgradeneeded = function () { try { req.result.createObjectStore("kv"); } catch (e) {} };
						req.onerror = function () { done(""); };
						req.onsuccess = function () {
							try {
								var db = req.result;
								var tx = db.transaction("kv", "readonly");
								var rq = tx.objectStore("kv").get("regs");
								rq.onsuccess = function () { done(typeof rq.result === "string" ? rq.result : ""); };
								rq.onerror = function () { done(""); };
							} catch (e) { done(""); }
						};
					} catch (e) { done(""); }
				}
				zeusLoadSnapshot(function (snapshot) {
					try { self.__zeusBootSnapshot = snapshot || ""; } catch (e) {}
					console.log("[wasm-worker] instantiated; entering main(" + JSON.stringify(boot.args || ["_worker_process_"]) + ")");
					main(boot.args || ["_worker_process_"]);
					// main installs the worker handler synchronously.
					var q = queued;
					queued = [];
					for (var k = 0; k < q.length; ++k) {
						try { self.onmessage(q[k]); } catch (e) { console.error("[wasm-worker] replay handler threw: " + errString(e)); }
					}
				});
			}).catch(function (e) {
				postBootError("instantiate/main failed: " + errString(e));
			});
		} catch (e) {
			postBootError("bootstrap threw: " + errString(e));
		}
	}
})();
