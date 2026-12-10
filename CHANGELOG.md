# Changelog

## 0.4.0

### Breaking

- The `pageBundle` string export is removed. Use `loadPageBundle()`, which reads `page-bundle.js` beside the module on first use and returns the same string on every later call (#444, #445).

  Importing omowright no longer reads the page bundle, so a program compiled with `bun build --compile` (which has no `page-bundle.js` beside the module) starts instead of failing with ENOENT at import. It fails only when the bundle is actually requested.

  Migration:

  ```ts
  // before (0.3.x)
  import { pageBundle } from "omowright";
  inject(pageBundle);

  // after (0.4.0)
  import { loadPageBundle } from "omowright";
  inject(loadPageBundle());
  ```
