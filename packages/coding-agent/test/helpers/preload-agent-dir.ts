/**
 * `bun test` preload: give every test process a throwaway agent directory.
 *
 * Without this, any test that resolves the *default* agent dir writes into the
 * developer's real `~/.omp/agent` — most visibly as junk session directories
 * (`~/.omp/agent/sessions/-tmp-pi-<fixture>-XXXXXX/`) that then show up in the
 * session picker forever. That is not always test sloppiness: some contracts
 * are *about* the default dir (`SessionManager.createEmptySessionFile(cwd)`
 * takes no session dir; `getDefaultSessionDir()` is the asserted fallback when
 * a resumed session's project directory is gone), so the only place to isolate
 * them is the process environment.
 *
 * `PI_CODING_AGENT_DIR` must be set before anything imports `@oh-my-pi/pi-utils`
 * — `dirs.ts` freezes its resolver at module load — hence a preload with no
 * package imports at all.
 *
 * An inherited value is left alone: a parent harness (or a test that calls
 * `setAgentDir`) has already chosen a location, and stomping it would break the
 * save/restore pattern those tests rely on.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** A dir whose owner is gone is reapable, but only once PID reuse can no longer alias a live process. */
const REAP_AFTER_MS = 5 * 60 * 1000;

if (!process.env.PI_CODING_AGENT_DIR) {
	const root = path.join(os.tmpdir(), "omp-test-agent");
	fs.mkdirSync(root, { recursive: true });

	// `bun test` exits without running `process.on("exit")` handlers (and forks a
	// process per file), so each run reaps its predecessors instead of cleaning
	// up after itself: one shared parent, dirs named after their owning pid, and
	// anything whose owner has exited goes. Age alone would either strand a
	// suite's worth of dirs or delete a live one; liveness makes it exact.
	try {
		const cutoff = Date.now() - REAP_AFTER_MS;
		for (const entry of fs.readdirSync(root)) {
			const owner = Number(/^run-(\d+)-/.exec(entry)?.[1]);
			const dir = path.join(root, entry);
			const stat = fs.statSync(dir, { throwIfNoEntry: false });
			if (!stat || stat.mtimeMs > cutoff) continue;
			if (Number.isFinite(owner)) {
				// EPERM means the pid exists under another uid, i.e. reused — still alive.
				let alive = true;
				try {
					process.kill(owner, 0);
				} catch (err) {
					alive = (err as NodeJS.ErrnoException).code === "EPERM";
				}
				if (alive) continue;
			}
			fs.rmSync(dir, { recursive: true, force: true });
		}
	} catch {}

	process.env.PI_CODING_AGENT_DIR = fs.mkdtempSync(path.join(root, `run-${process.pid}-`));
}
