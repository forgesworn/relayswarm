// The warm-ahead suite with every fixture on the committed Rust core: the
// loader fixtures pass coreWasm, and the startup harness computes its policy
// in the core. Works on every platform, unlike an environment assignment in
// an npm script.
process.env.RELAYSWARM_TEST_CORE = "1";
await import("./warm-ahead.test.mjs");
