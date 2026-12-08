import { createRequire } from "node:module";

import type * as SentryNextjs from "@sentry/nextjs";

/**
 * `@sentry/nextjs` for scripts that tsx runs under Node rather than Next's bundler.
 *
 * Under Node the package resolves to its CommonJS build, and Node's ESM loader sees none of that
 * build's exports by name but `init`, so an app module's `import { captureMessage } from
 * "@sentry/nextjs"` fails to link (its ESM build does not load under Node either). A script that
 * imports such modules runs with `tsconfig.node-scripts.json`, which points `@sentry/nextjs` here,
 * and gets the same functions from the CommonJS build by `require`. Add a name here when an app
 * module a script imports starts using it: the script then fails at once, before doing anything.
 */
const Sentry = createRequire(import.meta.url)(
  "../node_modules/@sentry/nextjs/build/cjs/index.server.js",
) as typeof SentryNextjs;

export const {
  captureException,
  captureMessage,
  defaultStackParser,
  flush,
  getCurrentScope,
  getDefaultIntegrationsWithoutPerformance,
  init,
  makeNodeTransport,
  NodeClient,
  setTag,
} = Sentry;
