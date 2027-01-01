// Fetch the Camoufox browser when it is the selected browser. Skipped on
// CI and on the Apify platform, where the image ships its own browser.
const browser = process.env.NAVVI_BROWSER ?? "camoufox";
const skip = process.env.CI || process.env.APIFY_IS_AT_HOME || process.env.NAVVI_SKIP_BROWSER_DOWNLOAD;
if (browser !== "camoufox" || skip) {
  process.exit(0);
}
const { readFileSync } = await import("node:fs");
const pins = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
// The same command src/browser/relaunch.ts prints; this script runs before anything is built.
const fetchCamoufox = `npx camoufox-js@${pins.optionalDependencies["camoufox-js"]} fetch`;
try {
  const { execSync } = await import("node:child_process");
  execSync(fetchCamoufox, { stdio: "inherit" });
} catch (error) {
  console.warn(
    `[navvi] Camoufox download failed; retry with \`${fetchCamoufox}\`, ` +
      `or run \`npx playwright@${pins.dependencies.playwright} install chromium\` and pass \`--browser chromium\`.`,
  );
}
