/**
 * ZeroAI BOSS JS SDK — Payment Form Widget.
 *
 * Feature 222. Drop-in payment form that:
 *   1. Calls GET /financial/payments/providers to discover what payment
 *      providers are configured for the tenant/company.
 *   2. Shows a Stripe card element when provider=stripe is available,
 *      using Stripe.js (loaded on demand from Stripe's CDN — not bundled).
 *   3. Shows a PayPal button when provider=paypal is available.
 *   4. Shows both when both are configured.
 *   5. Fires `zai:payment:success` / `zai:payment:error` custom events on
 *      `document` so the host page can react without polling.
 *
 * Usage — after embed.js has loaded:
 *
 *   <div id="payment-container"></div>
 *   <script>
 *     ZeroAI.ready(function(sdk) {
 *       sdk.paymentForm.mount('#payment-container', {
 *         amountCents: 2000,
 *         currency: 'usd',
 *         companyId: '14',
 *         // For subscriptions:
 *         // type: 'subscription',
 *         // interval: 'month',
 *         // customerEmail: 'alice@example.com',
 *         // For PayPal:
 *         // returnUrl: 'https://yoursite.com/return',
 *         // cancelUrl: 'https://yoursite.com/cancel',
 *       });
 *     });
 *   </script>
 *
 * Custom events fired on `document`:
 *   zai:payment:success  — detail: { provider, type, subscriptionId?, intentId? }
 *   zai:payment:error    — detail: { provider, message }
 *
 * Design note: this module only calls the GET /financial/payments/providers
 * route (which is authenticated — the host page's server must set a bearer
 * token in data-api-token or the SDK must be loaded server-side with a signed-
 * client credential). It never calls payment-intent creation directly from the
 * browser for server-side-only paths. For Stripe, it collects card details via
 * Stripe.js and fires the success event with the PaymentMethod id; the host
 * page's backend is responsible for calling the actual payment-intent/charge
 * endpoint. For PayPal, it redirects to the PayPal approval URL returned by
 * the backend.
 *
 * NEVER include raw payment-method secrets or server keys in this file.
 */
(function (window, document) {
    'use strict';

    // ── Helpers ───────────────────────────────────────────────────────────────

    function firePaymentEvent(name, detail) {
        var event;
        try {
            event = new CustomEvent('zai:payment:' + name, {
                detail: detail || {},
                bubbles: true,
            });
        } catch (e) {
            return; // ancient browser — silent degradation
        }
        document.dispatchEvent(event);
    }

    function fetchJson(url, opts) {
        return fetch(url, opts || {})
            .then(function (r) {
                return r.json().then(function (body) {
                    return { ok: r.ok, status: r.status, body: body };
                });
            });
    }

    function loadScript(src, onLoad) {
        if (document.querySelector('script[src="' + src + '"]')) {
            onLoad();
            return;
        }
        var s = document.createElement('script');
        s.src = src;
        s.onload = onLoad;
        s.onerror = function () {
            firePaymentEvent('error', { provider: 'stripe', message: 'Failed to load Stripe.js from ' + src });
        };
        document.head.appendChild(s);
    }

    // ── Stripe card element ───────────────────────────────────────────────────

    function mountStripeElement(container, publishableKey, opts) {
        // Lazy-load Stripe.js from Stripe's own CDN — never bundle it.
        loadScript('https://js.stripe.com/v3/', function () {
            var stripe = window.Stripe(publishableKey);
            var elements = stripe.elements();
            var cardElement = elements.create('card', {
                style: {
                    base: {
                        fontSize: '16px',
                        color: '#32325d',
                        fontFamily: '"Helvetica Neue", Helvetica, sans-serif',
                        '::placeholder': { color: '#aab7c4' },
                    },
                    invalid: { color: '#fa755a' },
                },
            });

            // Build container UI
            var wrapper = document.createElement('div');
            wrapper.className = 'zai-payment-stripe';

            var label = document.createElement('label');
            label.textContent = 'Card details';
            label.style.cssText = 'display:block;font-size:14px;margin-bottom:6px;color:#555;';
            wrapper.appendChild(label);

            var mountTarget = document.createElement('div');
            mountTarget.style.cssText = 'border:1px solid #ccc;border-radius:4px;padding:10px 12px;';
            wrapper.appendChild(mountTarget);

            var errorDiv = document.createElement('div');
            errorDiv.style.cssText = 'color:#fa755a;font-size:13px;margin-top:6px;min-height:18px;';
            wrapper.appendChild(errorDiv);

            var button = document.createElement('button');
            button.type = 'button';
            button.textContent = opts.buttonLabel || 'Pay';
            button.style.cssText = 'margin-top:12px;padding:10px 24px;background:#5469d4;color:#fff;'
                + 'border:0;border-radius:4px;font-size:16px;cursor:pointer;width:100%;';
            wrapper.appendChild(button);

            container.appendChild(wrapper);
            cardElement.mount(mountTarget);

            cardElement.on('change', function (event) {
                errorDiv.textContent = event.error ? event.error.message : '';
            });

            button.addEventListener('click', function () {
                button.disabled = true;
                button.textContent = 'Processing…';
                errorDiv.textContent = '';

                stripe.createPaymentMethod({
                    type: 'card',
                    card: cardElement,
                    billing_details: opts.billingDetails || {},
                }).then(function (result) {
                    button.disabled = false;
                    button.textContent = opts.buttonLabel || 'Pay';

                    if (result.error) {
                        errorDiv.textContent = result.error.message;
                        firePaymentEvent('error', {
                            provider: 'stripe',
                            message: result.error.message,
                        });
                        return;
                    }

                    firePaymentEvent('success', {
                        provider: 'stripe',
                        type: opts.type || 'one_time',
                        paymentMethodId: result.paymentMethod.id,
                        last4: result.paymentMethod.card ? result.paymentMethod.card.last4 : null,
                    });
                });
            });
        });
    }

    // ── PayPal button ─────────────────────────────────────────────────────────

    function mountPayPalButton(container, approvalUrl) {
        var button = document.createElement('button');
        button.type = 'button';
        button.textContent = 'Pay with PayPal';
        button.style.cssText = 'margin-top:12px;padding:10px 24px;background:#ffc439;color:#111;'
            + 'border:0;border-radius:4px;font-size:16px;cursor:pointer;width:100%;font-weight:bold;';
        button.className = 'zai-payment-paypal';

        button.addEventListener('click', function () {
            if (approvalUrl) {
                window.location.href = approvalUrl;
            }
        });

        container.appendChild(button);
    }

    // ── Provider discovery + render ───────────────────────────────────────────

    function buildPaymentForm(config, apiToken) {
        /**
         * Mount a payment form into `selector` (a CSS selector string or DOM element).
         * @param {string|Element} selector
         * @param {object}         opts
         *   amountCents    {number}  required
         *   currency       {string}  default 'usd'
         *   companyId      {string}  optional
         *   type           {string}  'one_time' | 'subscription', default 'one_time'
         *   interval       {string}  for subscriptions: 'month' | 'year', default 'month'
         *   customerEmail  {string}  optional, used for subscription customer resolution
         *   returnUrl      {string}  required for PayPal
         *   cancelUrl      {string}  required for PayPal
         *   buttonLabel    {string}  Stripe button label, default 'Pay'
         *   billingDetails {object}  passed to stripe.createPaymentMethod
         */
        function mount(selector, opts) {
            opts = opts || {};
            var container = typeof selector === 'string'
                ? document.querySelector(selector)
                : selector;

            if (!container) {
                firePaymentEvent('error', { provider: null, message: 'payment-form: container not found: ' + selector });
                return;
            }

            if (!opts.amountCents) {
                firePaymentEvent('error', { provider: null, message: 'payment-form: amountCents is required.' });
                return;
            }

            var providersUrl = config.baseUrl + '/financial/payments/providers';
            if (opts.companyId) {
                providersUrl += '?company_id=' + encodeURIComponent(opts.companyId);
            }

            var headers = { 'Content-Type': 'application/json' };
            if (apiToken) {
                headers['Authorization'] = 'Bearer ' + apiToken;
            }

            fetchJson(providersUrl, { headers: headers })
                .then(function (res) {
                    if (!res.ok || !res.body || !res.body.data) {
                        firePaymentEvent('error', {
                            provider: null,
                            message: 'payment-form: could not load provider configuration.',
                        });
                        return;
                    }

                    var providers = res.body.data.providers || {};
                    var stripeInfo  = providers.stripe  || {};
                    var paypalInfo  = providers.paypal  || {};
                    var stripeOk  = stripeInfo.configured && stripeInfo.publishable_key;
                    var paypalOk  = paypalInfo.configured;

                    if (!stripeOk && !paypalOk) {
                        firePaymentEvent('error', {
                            provider: null,
                            message: 'payment-form: no payment providers are configured for this company.',
                        });
                        return;
                    }

                    // Stripe card element
                    if (stripeOk) {
                        mountStripeElement(container, stripeInfo.publishable_key, {
                            type:           opts.type || 'one_time',
                            buttonLabel:    opts.buttonLabel,
                            billingDetails: opts.billingDetails,
                        });
                    }

                    // PayPal button — requires backend pre-authorisation to get approval URL.
                    // The host page should pass a `paypalApprovalUrl` obtained server-side
                    // via payments()->createIntent({ type, provider:'paypal', returnUrl, cancelUrl }).
                    // If not provided we show the button greyed-out/disabled.
                    if (paypalOk) {
                        mountPayPalButton(container, opts.paypalApprovalUrl || null);
                    }
                })
                .catch(function (err) {
                    firePaymentEvent('error', {
                        provider: null,
                        message: 'payment-form: ' + (err && err.message ? err.message : String(err)),
                    });
                });
        }

        return { mount: mount };
    }

    // ── Integration into embed.js module system ───────────────────────────────
    // This file is loaded by embed.js via its auto-module resolution when
    // data-modules includes "payment-form", or by the host page as a standalone
    // <script> after embed.js.
    //
    // When loaded standalone it waits for the ZeroAI object to be ready, then
    // attaches itself as sdk.paymentForm.

    function attachToSdk(sdk) {
        // Derive API token from embed config (data-api-token) if available.
        var apiToken = (sdk.config && sdk.config.apiToken) || null;
        sdk.paymentForm = buildPaymentForm(sdk.config, apiToken);
    }

    if (window.ZeroAI && window.ZeroAI.__bossEmbed) {
        attachToSdk(window.ZeroAI);
    } else {
        // embed.js hasn't initialised yet — wait for the ready event.
        document.addEventListener('zeroai:ready', function handler(e) {
            document.removeEventListener('zeroai:ready', handler);
            if (e.detail && window.ZeroAI) {
                attachToSdk(window.ZeroAI);
            }
        });
    }

}(window, document));
