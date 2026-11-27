// Runs scripts/test-cohort-app.ts with the project's "@/" alias. See that file.
const path = require("node:path");
const root = path.join(__dirname, "..");
const jiti = require("jiti")(__filename, { alias: { "@": root }, interopDefault: true });
jiti("./test-cohort-app.ts");
