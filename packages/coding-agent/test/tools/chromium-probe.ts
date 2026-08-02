import { resolveSystemChromiumSync } from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import { getPuppeteerDir } from "@oh-my-pi/pi-utils";
import { Browser, computeExecutablePath, detectBrowserPlatform } from "@puppeteer/browsers";
import { PUPPETEER_REVISIONS } from "puppeteer-core/internal/revisions.js";

/**
 * Whether the Chromium puppeteer resolves can actually execute on this host.
 * CI runners without Chrome's system libraries (libnspr4 & co.) hold the
 * downloaded binary but cannot exec it — probe with --version and skip
 * instead of failing.
 *
 * Resolution mirrors `ensureChromiumExecutable()` (system Chrome, then
 * PUPPETEER_EXECUTABLE_PATH, then the cached download) minus its async install
 * step, because the probe has to stay synchronous: a top-level `await` in this
 * module is not settled before an importing test file evaluates its
 * `describe.skipIf(...)` gate (bun 1.3.14), which fails the whole file with a
 * `Cannot access 'CHROMIUM_AVAILABLE' before initialization` TDZ error.
 */
function chromiumCanLaunch(): boolean {
	try {
		const platform = detectBrowserPlatform();
		const executable =
			resolveSystemChromiumSync() ??
			process.env.PUPPETEER_EXECUTABLE_PATH ??
			(platform
				? computeExecutablePath({
						browser: Browser.CHROME,
						buildId: PUPPETEER_REVISIONS.chrome,
						cacheDir: getPuppeteerDir(),
						platform,
					})
				: undefined);
		if (!executable) return false;
		const probe = Bun.spawnSync([executable, "--version"], { stdout: "ignore", stderr: "ignore" });
		return probe.exitCode === 0;
	} catch {
		return false;
	}
}

let probe: boolean | undefined;

/**
 * Gate for tests that launch a real Chromium:
 *
 *     const CHROMIUM_AVAILABLE = await chromiumAvailable();
 *     describe.skipIf(!CHROMIUM_AVAILABLE)(…);
 *
 * The result is a promise rather than an awaited `export const`. A module whose
 * exports are initialized by top-level await hands the test runner a binding
 * that is still in its temporal dead zone when a second test file in the same
 * process imports it, and that file dies during registration with "Cannot
 * access 'CHROMIUM_AVAILABLE' before initialization". Awaiting in the importer
 * makes the wait part of that file's own evaluation, which the runner does
 * sequence. The probe itself is synchronous and runs once per process.
 */
export function chromiumAvailable(): Promise<boolean> {
	probe ??= chromiumCanLaunch();
	return Promise.resolve(probe);
}
