// `src/core/ids.ts` reads `globalThis.crypto`; Workers types declare `crypto` as a `const`, which is
// not a property of `typeof globalThis`. Declaration files are skipped by skipLibCheck.
// oxlint-disable-next-line no-var -- only `var` adds a property to `typeof globalThis`
declare var crypto: Crypto;
