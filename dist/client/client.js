"use strict";
window.__ModuleLoader__.load({ id: "dsh-understudy", factory: (require) => {
        // Identity shared with the host half: the settings section key and the
        // route prefix both derive from the package name, so the two halves can
        // only ever name this plugin in one way.
        var PLUGIN_ID = "dsh-understudy";
        var ROUTE_PREFIX = "/plugins/" + PLUGIN_ID;
        // The host's own UI kit, declared in package.json's `dsh.client.external`.
        // Resolved defensively: a host that does not serve the module gets a
        // degraded page (plain controls) rather than a plugin that fails to load.
        var primitives = null;
        try {
            primitives = require("@deepseek-ai/dsh-client-ui-primitives");
        }
        catch (e) {
            primitives = null;
        }
        // The build this bundle is. Kept in step with package.json by
        // scripts/check_manifest.py.
        var BUILD = "0.1.0";
        // Placeholder until the settings page port lands.
        var inject = ["slots"];
        function apply(ctx, logger) {
            // `primitives` is what the settings page will draw with once it lands.
            void primitives;
        }
        return { name: PLUGIN_ID, inject, apply };
    } });
