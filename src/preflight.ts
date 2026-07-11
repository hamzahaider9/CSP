/**
 * Runs before anything else (first import in index.ts). Baileys 6.7.23 is
 * ESM-only while this service compiles to CommonJS; require() of an ES
 * module only works on Node 20.19+ / 22.12+ / 23+. On older runtimes the
 * require would die with an inscrutable ERR_REQUIRE_ESM — fail fast with a
 * message an operator can act on instead.
 */
const [major, minor] = process.versions.node.split('.').map(Number);

const supported =
  (major === 20 && minor >= 19) || (major === 22 && minor >= 12) || major >= 23;

if (!supported) {
  // Logger isn't up yet — stderr is correct here.
  console.error(
    `[csp-bridge] Node ${process.versions.node} cannot run this service: ` +
      `require() of the ESM-only Baileys library needs Node 20.19+, 22.12+ or 23+. ` +
      `Install a supported Node version and restart.`,
  );
  process.exit(1);
}

export {};
