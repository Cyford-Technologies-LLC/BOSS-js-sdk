/**
 * ZeroAI BOSS JS SDK - embeddable client for third-party websites.
 *
 * Loaded via a single script tag (async, deferred), reads config from the
 * tag's data-* attributes, and never requires a build step or npm install on
 * the consuming site - the same "drop a script tag in, done" model as GA4 or
 * a Meta Pixel:
 *
 *   <script async src="https://zeroaiboss.com/v1/embed.js"
 *           data-client-id="YOUR_CLIENT_ID"></script>
 *
 * Design constraints (project 43 planning, 2026-08-29):
 *  - Vanilla JS, no framework, no bundler required to consume this file -
 *    keeps the embed tiny, since it ships to every visitor's browser.
 *  - Public/origin-restricted routes only (visitor tracking) - this file
 *    never holds or transmits a private bearer token or client secret.
 *  - Tenant identity for tracking calls is org_id/company_id in the request
 *    body (matches TrackingHandler's public_system auth - see ad-pixels
 *    manifest), not a signed-client HMAC, since a page-embedded script can't
 *    keep a secret from the visitor viewing page source.
 *  - CustomEvents on `document` so a host page's own analytics/marketing
 *    code can react without polling anything.
 */
(function (window, document) {
    'use strict';

    if (window.ZeroAI && window.ZeroAI.__bossEmbed) {
        return; // Already loaded on this page - never double-init.
    }

    var STORAGE_KEY = 'zeroai_visitor_id';
    // Bump alongside the git tag/CHANGELOG entry on every release - sent as X-Client-Version
    // on fetch-based requests so BOSS can see which SDK version is actually in use (BOSS
    // project 43 feature #113). Single source of truth - sdk.version below reads this too.
    var SDK_VERSION = '0.5.2';
    var readyCallbacks = [];
    var isReady = false;

    // ---- Config -------------------------------------------------------------

    function currentScriptTag() {
        // document.currentScript is null once this file runs asynchronously in
        // some browsers/timing conditions - fall back to the last <script> whose
        // src points at this file.
        if (document.currentScript) {
            return document.currentScript;
        }
        var scripts = document.getElementsByTagName('script');
        for (var i = scripts.length - 1; i >= 0; i--) {
            if (/embed\.js/.test(scripts[i].src || '')) {
                return scripts[i];
            }
        }
        return null;
    }

    var bootstrapTag = currentScriptTag();

    function readConfig(tag) {
        var data = (tag && tag.dataset) || {};
        var environment = data.environment || 'production';
        var modulesRaw = data.modules || 'auto';
        return {
            clientId: data.clientId || '',
            orgId: data.orgId || data.clientId || '',
            environment: environment,
            baseUrl: data.baseUrl || defaultBaseUrl(environment),
            modules: modulesRaw === 'auto' ? ['auto'] : modulesRaw.split(',').map(trim),
            locale: data.locale || (navigator.language || 'en'),
            theme: parseThemeTokens(data),
            chatAgentId: data.chatAgentId || '',
            companyId: data.companyId || '',
        };
    }

    function defaultBaseUrl(environment) {
        // Production is the only fixed default - a sandbox/self-hosted BOSS has
        // no single fixed host, so data-base-url is required there (fails loud
        // via missingOrgId-style console warning below, not a guessed URL).
        return environment === 'production' ? 'https://zeroaiboss.com/api/v2' : '';
    }

    function parseThemeTokens(data) {
        var theme = {};
        for (var key in data) {
            if (Object.prototype.hasOwnProperty.call(data, key) && key.indexOf('theme') === 0 && key !== 'theme') {
                var tokenName = key.slice('theme'.length);
                tokenName = tokenName.charAt(0).toLowerCase() + tokenName.slice(1);
                theme[tokenName] = data[key];
            }
        }
        return theme;
    }

    function trim(s) {
        return (s || '').replace(/^\s+|\s+$/g, '');
    }

    // ---- Visitor identity -----------------------------------------------------

    function getOrCreateVisitorId() {
        // A stable per-browser random id, not true device fingerprinting - no
        // fingerprinting library dependency, and arguably more privacy-respecting
        // while still letting the backend recognize a returning visitor across
        // page loads on the same site. Falls back to a cookie if localStorage is
        // unavailable (private browsing, storage blocked).
        try {
            var existing = window.localStorage.getItem(STORAGE_KEY);
            if (existing) {
                return existing;
            }
            var generated = generateId();
            window.localStorage.setItem(STORAGE_KEY, generated);
            return generated;
        } catch (e) {
            return getOrCreateVisitorIdCookie();
        }
    }

    function getOrCreateVisitorIdCookie() {
        var match = document.cookie.match(/(?:^|;\s*)zeroai_vid=([^;]+)/);
        if (match) {
            return match[1];
        }
        var generated = generateId();
        var oneYear = 365 * 24 * 60 * 60;
        document.cookie = 'zeroai_vid=' + generated + '; max-age=' + oneYear + '; path=/; SameSite=Lax';
        return generated;
    }

    function generateId() {
        if (window.crypto && window.crypto.randomUUID) {
            return window.crypto.randomUUID();
        }
        var id = '';
        for (var i = 0; i < 32; i++) {
            id += Math.floor(Math.random() * 16).toString(16);
        }
        return id;
    }

    // ---- Transport --------------------------------------------------------

    function publicApiUrl(config, path) {
        var url = config.baseUrl + path;
        return config.clientId && config.orgId !== config.clientId
            ? url + (url.indexOf('?') === -1 ? '?' : '&') + 'client_id=' + encodeURIComponent(config.clientId)
            : url;
    }

    function sendTrackingRequest(config, path, payload, useBeacon) {
        var body = JSON.stringify(mergeTenantIdentity(config, payload));
        var url = publicApiUrl(config, path);

        if (useBeacon && navigator.sendBeacon) {
            var blob = new Blob([body], { type: 'application/json' });
            var sent = navigator.sendBeacon(url, blob);
            if (sent) {
                return Promise.resolve({ ok: true, beacon: true });
            }
            // Beacon queuing can fail (payload too large, browser limits) - fall
            // through to fetch rather than silently dropping the event.
        }

        return fetch(url, {
            method: 'POST',
            // X-Client-Name/X-Client-Version identify this SDK+version (BOSS project 43 feature
            // #113) - only reaches the fetch path since the Beacon API (used above when
            // available) does not support custom headers. NOTE: as of 2026-08-29,
            // Kernel::isStorageLightRoute() skips usage logging entirely for public_system
            // routes (everything /track/* uses) for volume/cost reasons, so these headers do
            // not yet produce visible usage stats - that requires a separate, deliberate
            // decision to record light-route usage, not assumed here.
            headers: { 'Content-Type': 'application/json', 'X-Client-Name': 'boss-js-sdk', 'X-Client-Version': SDK_VERSION },
            body: body,
            keepalive: true, // survives a page unload shortly after the call
        }).catch(function (err) {
            dispatchEvent(config, 'error', { source: 'track', path: path, message: String(err && err.message || err) });
            return null;
        });
    }

    function mergeTenantIdentity(config, payload) {
        var merged = {};
        for (var k in payload) {
            if (Object.prototype.hasOwnProperty.call(payload, k)) {
                merged[k] = payload[k];
            }
        }
        if (!merged.org_id) {
            merged.org_id = config.orgId;
        }
        if (!merged.page_url) {
            merged.page_url = window.location.href;
        }
        if (!merged.referrer) {
            merged.referrer = document.referrer || '';
        }
        return merged;
    }

    // ---- Events -------------------------------------------------------------

    function dispatchEvent(config, name, detail) {
        var event;
        var fullDetail = detail || {};
        try {
            event = new CustomEvent('zeroai:' + name, { detail: fullDetail, bubbles: true });
        } catch (e) {
            // Ancient browsers without CustomEvent constructor support - degrade
            // silently rather than throwing and breaking the host page.
            return;
        }
        document.dispatchEvent(event);
    }

    // ---- Public API -----------------------------------------------------------

    function buildSdk(config) {
        var visitorId = getOrCreateVisitorId();

        var sdk = {
            __bossEmbed: true,
            version: SDK_VERSION,
            config: config,
            visitorId: visitorId,

            ready: function (callback) {
                if (typeof callback !== 'function') {
                    return;
                }
                if (isReady) {
                    callback(sdk);
                } else {
                    readyCallbacks.push(callback);
                }
            },

            track: {
                visitor: function (data) {
                    return sendTrackingRequest(config, '/track/visitor', withVisitorId(data), false);
                },
                event: function (eventType, data) {
                    return sendTrackingRequest(config, '/track/visitor-event', withVisitorId(mergeInto({ event_type: eventType }, data)), true);
                },
                identify: function (data) {
                    return sendTrackingRequest(config, '/track/visitor-identity', withVisitorId(data), false).then(function (result) {
                        if (result) {
                            dispatchEvent(config, 'visitor-identified', data);
                        }
                        return result;
                    });
                },
                bindLead: function (data) {
                    return sendTrackingRequest(config, '/track/visitor-lead', withVisitorId(data), false).then(function (result) {
                        if (result) {
                            dispatchEvent(config, 'lead-captured', data);
                        }
                        return result;
                    });
                },
            },
        };

        function withVisitorId(data) {
            return mergeInto({ visitor_object_id: visitorId, fingerprint_hash: visitorId }, data);
        }

        return sdk;
    }

    function mergeInto(base, extra) {
        var out = {};
        for (var k in base) {
            if (Object.prototype.hasOwnProperty.call(base, k)) { out[k] = base[k]; }
        }
        for (var k2 in extra) {
            if (Object.prototype.hasOwnProperty.call(extra, k2)) { out[k2] = extra[k2]; }
        }
        return out;
    }

    // ---- Forms --------------------------------------------------------------

    // BOSS project 43 feature #127: unify the lead_capture integration's embed-key
    // form submission under the JS SDK's object/event vocabulary, rather than every
    // page hand-rolling its own fetch() + org_id/form_id plumbing. Hits the existing
    // public www/api/lead_capture/submit.php endpoint directly (org_id + form_id
    // query params, field values in the body) - no new BOSS-side route needed, since
    // that endpoint is already public/CORS-open by design for embed use.
    function formsSubmitUrl(config) {
        return config.baseUrl.replace(/\/api\/v2\/?$/, '') + '/api/lead_capture/submit.php';
    }

    function buildForms(config, sdk) {
        return {
            submit: function (formId, data) {
                var url = formsSubmitUrl(config) + '?org_id=' + encodeURIComponent(config.orgId) + '&form_id=' + encodeURIComponent(formId);
                return fetch(url, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(data || {}),
                })
                    .then(function (r) { return r.json().then(function (body) { return { ok: r.ok, body: body }; }); })
                    .then(function (result) {
                        if (result.ok && result.body && result.body.success) {
                            dispatchEvent(config, 'lead-captured', { formId: formId, leadId: result.body.lead_id, source: 'form' });
                        } else {
                            dispatchEvent(config, 'error', { source: 'forms', formId: formId, message: (result.body && result.body.error) || 'Form submission failed' });
                        }
                        return result.body;
                    })
                    .catch(function (err) {
                        dispatchEvent(config, 'error', { source: 'forms', formId: formId, message: String(err && err.message || err) });
                        return null;
                    });
            },
        };
    }

    // ---- Web push -------------------------------------------------------------

    // BOSS project 43 feature #128. GET /firebase/web-config is public_system - safe
    // to call directly from a browser. GET-ting the config is as far as this SDK goes:
    // registering the resulting FCM token BOSS-side (communications.devices.register)
    // is bearer/session-only by design (a device-token registry is not something an
    // anonymous embed should be able to write to), so the site's own backend must
    // relay the token via the PHP SDK's communications()->registerDevice() - this SDK
    // only hands back the config needed to obtain that token client-side via
    // Firebase's own JS SDK (not bundled here, to keep this embed dependency-free).
    function buildPush(config) {
        return {
            getWebConfig: function () {
                var url = publicApiUrl(config, '/firebase/web-config?org_id=' + encodeURIComponent(config.orgId))
                    + (config.companyId ? '&company_id=' + encodeURIComponent(config.companyId) : '');
                return fetch(url)
                    .then(function (r) { return r.json(); })
                    .catch(function (err) {
                        dispatchEvent(config, 'error', { source: 'push', message: String(err && err.message || err) });
                        return null;
                    });
            },
        };
    }

    // ---- Errors ---------------------------------------------------------------

    // BOSS project 43 feature #130. POST /errors/browser is the public_system
    // sibling of the PHP SDK's errors()->report() - org_id/page context in the
    // body, no signed-client credential needed, since a visitor's own browser
    // has none. The backend always forces source_type=browser_js and ignores
    // any project_link_id/project_id a caller might send (a public embed must
    // never be able to attach a report to an arbitrary internal BOSS project),
    // so this module doesn't bother exposing those fields at all.
    function buildErrors(config) {
        var installed = false;

        function report(details) {
            var d = details || {};
            var payload = mergeTenantIdentity(config, {
                title: d.title || '',
                message: d.message || '',
                file: d.file || '',
                line: d.line || null,
                stack_trace: d.stack || '',
                severity: d.severity || 'error',
                context: d.context || { url: window.location.href },
                user_agent: navigator.userAgent,
            });
            if (config.companyId) {
                payload.company_id = config.companyId;
            }
            return fetch(publicApiUrl(config, '/errors/browser'), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
                keepalive: true,
            })
                .then(function (r) { return r.json(); })
                .catch(function () {
                    // Deliberately no dispatchEvent(config, 'error', ...) here - a
                    // page listening for zeroai:error to report ITS OWN errors
                    // could otherwise recurse into itself via window.onerror.
                    return null;
                });
        }

        function install() {
            if (installed) {
                return;
            }
            installed = true;
            window.addEventListener('error', function (evt) {
                report({
                    title: evt.message || 'Uncaught error',
                    message: evt.message || '',
                    file: evt.filename || '',
                    line: evt.lineno || null,
                    stack: (evt.error && evt.error.stack) || '',
                });
            });
            window.addEventListener('unhandledrejection', function (evt) {
                var reason = evt.reason;
                var message = (reason && (reason.message || String(reason))) || 'Unhandled promise rejection';
                report({
                    title: message,
                    message: message,
                    stack: (reason && reason.stack) || '',
                });
            });
        }

        return { report: report, install: install };
    }

    // ---- Funnels ----------------------------------------------------------------

    // BOSS project 43 feature #131. POST /funnels/event/browser is the
    // public_system sibling of dynamic/funnels.event - org_id in the body, no
    // signed-client credential. The backend restricts event_type to
    // page_visit/form_submit/field_changed/visitor_captured (rejecting
    // lead_created/email_click/email_open/booking_event with a 422) since
    // those read as authoritative signals a public caller must not be able to
    // fabricate - this module intentionally does not re-validate that list
    // client-side, it just passes through whatever the backend decides.
    function buildFunnels(config, visitorId) {
        return {
            event: function (eventType, data) {
                var payload = mergeTenantIdentity(config, mergeInto({
                    event_type: eventType,
                    fingerprint_hash: visitorId,
                }, data || {}));
                return fetch(publicApiUrl(config, '/funnels/event/browser'), {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload),
                    keepalive: true,
                })
                    .then(function (r) { return r.json(); })
                    .catch(function (err) {
                        dispatchEvent(config, 'error', { source: 'funnels', message: String(err && err.message || err) });
                        return null;
                    });
            },
        };
    }

    // ---- Chat widget -----------------------------------------------------------

    function chatFrameUrl(config, visitorId) {
        // Strip /api/v2 suffix to derive the BOSS web origin (same host, different path).
        var base = config.baseUrl.replace(/\/api\/v2\/?$/, '');
        var url = base + '/widget/chat.php'
            + '?client_id=' + encodeURIComponent(config.clientId)
            + '&org_id=' + encodeURIComponent(config.orgId)
            + '&locale=' + encodeURIComponent(config.locale)
            + '&visitor_id=' + encodeURIComponent(visitorId);
        if (config.chatAgentId) {
            url += '&agent_id=' + encodeURIComponent(config.chatAgentId);
        }
        if (config.companyId) {
            url += '&company_id=' + encodeURIComponent(config.companyId);
        }
        return url;
    }

    function buildChatWidget(config, sdk) {
        var LAUNCH_ID = 'zeroai-chat-launcher';
        var OVERLAY_ID = 'zeroai-chat-overlay';
        var isOpen = false;
        var launcherEl = null;
        var overlayEl = null;
        var iframeEl = null;
        var mounted = false;

        function mount() {
            if (mounted || document.getElementById(LAUNCH_ID)) {
                return;
            }
            mounted = true;

            launcherEl = document.createElement('button');
            launcherEl.id = LAUNCH_ID;
            launcherEl.type = 'button';
            launcherEl.setAttribute('aria-label', 'Open chat');
            launcherEl.setAttribute('aria-expanded', 'false');
            launcherEl.setAttribute('aria-haspopup', 'dialog');
            launcherEl.style.cssText = [
                'position:fixed', 'bottom:20px', 'right:20px', 'z-index:2147483646',
                'width:56px', 'height:56px', 'border-radius:50%', 'border:none',
                'background:#6563ff', 'color:#fff', 'cursor:pointer',
                'box-shadow:0 2px 12px rgba(0,0,0,.24)',
                'display:flex', 'align-items:center', 'justify-content:center',
                'padding:0', 'transition:transform .15s',
            ].join(';');
            launcherEl.innerHTML = '<svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M20 2H4c-1.1 0-2 .9-2 2v18l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2z"/></svg>';

            overlayEl = document.createElement('div');
            overlayEl.id = OVERLAY_ID;
            overlayEl.setAttribute('role', 'dialog');
            overlayEl.setAttribute('aria-label', 'Chat');
            overlayEl.style.cssText = [
                'position:fixed', 'bottom:84px', 'right:20px', 'z-index:2147483645',
                'width:min(360px,calc(100vw - 24px))', 'height:min(520px,calc(100dvh - 110px))', 'border-radius:8px',
                'box-shadow:0 8px 32px rgba(0,0,0,.18)',
                'overflow:hidden', 'display:none',
                'border:1px solid rgba(0,0,0,.08)',
            ].join(';');

            iframeEl = document.createElement('iframe');
            iframeEl.src = chatFrameUrl(config, sdk.visitorId);
            iframeEl.title = 'Chat';
            iframeEl.referrerPolicy = 'origin';
            iframeEl.setAttribute('aria-label', 'Chat with us');
            iframeEl.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms');
            iframeEl.style.cssText = 'width:100%;height:100%;border:none;background:#fff;';
            overlayEl.appendChild(iframeEl);

            document.body.appendChild(overlayEl);
            document.body.appendChild(launcherEl);

            launcherEl.addEventListener('click', toggle);
            launcherEl.addEventListener('keydown', function (e) {
                if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    toggle();
                }
            });

            // postMessage bridge: relay close/lead events from the iframe to the SDK.
            window.addEventListener('message', function (evt) {
                if (!iframeEl || evt.source !== iframeEl.contentWindow) {
                    return;
                }
                var msg = evt.data;
                if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') {
                    return;
                }
                if (msg.type === 'zeroai:close') {
                    close();
                } else if (msg.type === 'zeroai:lead-captured') {
                    sdk.track.bindLead(msg.payload || {});
                }
            });
        }

        function toggle() {
            if (isOpen) {
                close();
            } else {
                open();
            }
        }

        function open() {
            if (isOpen) {
                return;
            }
            isOpen = true;
            if (overlayEl) {
                overlayEl.style.display = 'block';
            }
            if (launcherEl) {
                launcherEl.setAttribute('aria-expanded', 'true');
                launcherEl.style.transform = 'rotate(45deg)';
            }
            dispatchEvent(config, 'chat-opened', { visitorId: sdk.visitorId });
        }

        function close() {
            if (!isOpen) {
                return;
            }
            isOpen = false;
            if (overlayEl) {
                overlayEl.style.display = 'none';
            }
            if (launcherEl) {
                launcherEl.setAttribute('aria-expanded', 'false');
                launcherEl.style.transform = '';
            }
            dispatchEvent(config, 'chat-closed', {});
        }

        return { mount: mount, open: open, close: close, toggle: toggle };
    }

    // ---- Bootstrap ------------------------------------------------------------

    function init() {
        var config = readConfig(bootstrapTag);

        if (!config.orgId) {
            // Fail loud in the console (a silently-inert pixel is a worse debugging
            // experience for the integrator than a startup this loud), but never
            // throw - a misconfigured embed must not break the host page.
            if (window.console && console.warn) {
                console.warn('[ZeroAI BOSS] embed.js loaded without data-client-id - tracking calls will be dropped by the server.');
            }
        }
        if (config.environment !== 'production' && !config.baseUrl) {
            if (window.console && console.warn) {
                console.warn('[ZeroAI BOSS] environment="' + config.environment + '" requires data-base-url - there is no fixed sandbox host.');
            }
        }

        var sdk = buildSdk(config);
        window.ZeroAI = sdk;

        // Forms/push modules - always available, no separate opt-in module flag
        // (matches sdk.track.* always being available regardless of data-modules).
        sdk.forms = buildForms(config, sdk);
        sdk.push = buildPush(config);
        sdk.errors = buildErrors(config);
        sdk.funnels = buildFunnels(config, sdk.visitorId);

        // Auto-hook window.onerror/onunhandledrejection when 'errors' or 'auto' is
        // enabled - matches sdk.track.visitor's own 'tracking'/'auto' auto-fire
        // below. A page that wants manual-only reporting can set data-modules to
        // exclude both and call sdk.errors.report() itself.
        if (config.modules.indexOf('auto') !== -1 || config.modules.indexOf('errors') !== -1) {
            sdk.errors.install();
        }

        // Chat widget: mount when 'chat' or 'auto' module is enabled.
        if (config.clientId && (config.modules.indexOf('auto') !== -1 || config.modules.indexOf('chat') !== -1)) {
            var chatWidget = buildChatWidget(config, sdk);
            sdk.chat = chatWidget;
            if (document.body) {
                chatWidget.mount();
            } else {
                document.addEventListener('DOMContentLoaded', chatWidget.mount);
            }
        }

        isReady = true;
        dispatchEvent(config, 'ready', { visitorId: sdk.visitorId });
        for (var i = 0; i < readyCallbacks.length; i++) {
            readyCallbacks[i](sdk);
        }
        readyCallbacks = [];

        // Fire-and-forget page-view capture on load - the common case for a
        // pixel-style embed. A page that wants to suppress this can do so by
        // setting data-modules to a list that excludes "auto" before loading.
        if (config.modules.indexOf('auto') !== -1 || config.modules.indexOf('tracking') !== -1) {
            sdk.track.visitor({});

            // Load pixel-boot.js (GA4 + Meta Pixel + fingerprint) when a
            // company_id is provided via data-company-id on the script tag.
            // pixel-boot.js is a served IIFE that handles its own consent gate
            // and CSP requirements - this SDK only needs to inject the script tag.
            if (config.companyId) {
                var pixelSrc = config.baseUrl + '/crm/pixel-boot.js?company_id='
                    + encodeURIComponent(config.companyId);
                if (config.orgId) {
                    pixelSrc += '&org_id=' + encodeURIComponent(config.orgId);
                }
                var ps = document.createElement('script');
                ps.async = true;
                ps.src = pixelSrc;
                document.head.appendChild(ps);
            }
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})(window, document);
